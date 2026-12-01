'use strict';
/**
 * lib/liveSessions.js — persistent live browser sessions for the
 * Nexus website-builder agent's Muse-like live browser tab.
 *
 * One session = one pooled Playwright context + one page, held open
 * across many HTTP calls (unlike /api/browse, which opens a fresh
 * page per call and closes it). Sessions count against the existing
 * 4-context pool cap (lib/contexts.js): creating a session acquires
 * a context and closing it releases it, so a full pool refuses new
 * sessions with the pool's own 429 message instead of crashing.
 *
 * Screencast: CDP Page.startScreencast over the session's page
 * (context.newCDPSession(page)). Every frame is acked with
 * Page.screencastFrameAck and forwarded as a base64 JPEG to the
 * session's WebSocket subscribers. The screencast runs only while
 * at least one subscriber is attached, so an idle session costs no
 * capture CPU. GET /api/live/:id/frame is the one-shot fallback
 * (plain page.screenshot, independent of the screencast).
 *
 * Agent-pause: each session has a `paused` flag. While paused, the
 * agent's /action calls are rejected (409) so agent steps and user
 * input never race; the user's /input calls are always allowed —
 * that is the takeover path. The site sets the flag with
 * POST /api/live/:id/pause {paused: true} on Take over and clears
 * it on Give back.
 *
 * Lifetime: idle timeout (default 10 min, env LIVE_SESSION_IDLE_MS)
 * and max lifetime (default 60 min, env LIVE_SESSION_MAX_MS); a
 * sweep (default every 60 s, env LIVE_SESSION_SWEEP_MS) closes
 * idle/expired sessions. Every input/action/frame/WS event touches
 * the session's lastActivityAt. No state is persisted to disk.
 *
 * Only Node built-ins + Playwright + the pool passed in are used.
 * No credentials, cookies or page content are ever logged here.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mimeForFilename, safeBasename } = require('./downloads');

const DEFAULT_WIDTH = 1366;
const DEFAULT_HEIGHT = 768;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_MS = 60 * 60 * 1000;
const DEFAULT_SWEEP_MS = 60 * 1000;
const ACTION_TIMEOUT_MS = 15000;
const MAX_EVALUATE_CHARS = 4000;
const MAX_TYPE_CHARS = 20000;
// Phase 3 — live-tab file upload: the worker's express.json limit is
// 1 MB, so a base64 upload must stay well under it (500 KB of file is
// ~684 KB of base64 + JSON overhead). The site enforces the same cap
// before forwarding; this is defence in depth.
const MAX_UPLOAD_BYTES = 500 * 1024;
// Phase 3 — live-tab downloads: at most 10 files per session, 50 MB
// each; anything bigger is dropped (never stored) so one tab cannot
// fill the worker's disk.
const MAX_LIVE_DOWNLOADS = 10;
const MAX_LIVE_DOWNLOAD_BYTES = 50 * 1024 * 1024;

function envMs(name, fallback) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

class LiveSession {
  constructor(id, context, page, url) {
    this.id = id;
    this.context = context;
    this.page = page;
    this.url = url || 'about:blank';
    this.width = DEFAULT_WIDTH;
    this.height = DEFAULT_HEIGHT;
    this.paused = false;
    this.createdAt = Date.now();
    this.lastActivityAt = Date.now();
    this.closed = false;
    // Serialises all input/action work on this session so two
    // concurrent calls can never interleave mouse/keyboard steps.
    this._chain = Promise.resolve();
    // CDP screencast state.
    this._cdp = null;
    this._screencastOn = false;
    this._subscribers = new Set();
    this._onFrame = null;
    this._onDisconnect = null;
    // Last known navigation-history state (CDP Page.getNavigationHistory).
    // Fresh tab: no back, no forward — updated after every navigation.
    this._lastHistory = { canGoBack: false, canGoForward: false };
    // Phase 3 — live-tab downloads: files the page downloads are saved
    // into a per-session temp dir (created lazily on the first download)
    // and listed via downloads(); the dir is removed when the session
    // closes. Entries are {id, fileName, size, mimeType, savedAt, path}.
    this._downloadDir = null;
    this._downloads = [];
    this._onDownload = (download) => { void this._handleDownload(download); };
    page.on('download', this._onDownload);
  }

  touch() {
    this.lastActivityAt = Date.now();
  }

  idleMs(now) {
    return (now || Date.now()) - this.lastActivityAt;
  }

  ageMs(now) {
    return (now || Date.now()) - this.createdAt;
  }

  /** Public status view — no page content, no cookies. */
  status() {
    return {
      ok: true,
      sessionId: this.id,
      url: this.url,
      width: this.width,
      height: this.height,
      paused: this.paused,
      subscribers: this._subscribers.size,
      screencast: this._screencastOn,
      createdAt: new Date(this.createdAt).toISOString(),
      lastActivityAt: new Date(this.lastActivityAt).toISOString(),
    };
  }

  /** Run fn after all earlier session work has finished. */
  _enqueue(fn) {
    const run = this._chain.then(fn);
    // Keep the chain alive after a failure; the caller still sees it.
    this._chain = run.catch(() => {});
    return run;
  }

  // -- Screencast ---------------------------------------------------------
  async _startScreencast() {
    if (this._screencastOn || this.closed) return;
    try {
      const cdp = await this.context.newCDPSession(this.page);
      this._cdp = cdp;
      this._onFrame = (params) => {
        // Ack FIRST so the renderer never stalls waiting on us.
        cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
        if (!params.data) return;
        const msg = JSON.stringify({ type: 'frame', data: params.data, ts: Date.now() });
        for (const ws of [...this._subscribers]) {
          try {
            if (ws.readyState === 1) ws.send(msg);
          } catch (_) { /* dead socket — pruned on close */ }
        }
      };
      this._onDisconnect = () => {
        this._screencastOn = false;
        this._cdp = null;
      };
      cdp.on('Page.screencastFrame', this._onFrame);
      cdp.on('disconnect', this._onDisconnect);
      await cdp.send('Page.enable');
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 60,
        everyNthFrame: 1,
        maxWidth: 1366,
        maxHeight: 768,
      });
      this._screencastOn = true;
    } catch (err) {
      // Screencast is best-effort: the session still works via
      // one-shot /frame. Log the reason, never the page content.
      console.warn('[live] screencast start failed for ' + this.id.slice(0, 8) + ': ' + err.message);
      await this._stopScreencast().catch(() => {});
    }
  }

  async _stopScreencast() {
    if (!this._screencastOn && !this._cdp) return;
    const cdp = this._cdp;
    this._cdp = null;
    this._screencastOn = false;
    if (cdp) {
      try {
        if (this._onFrame) cdp.off('Page.screencastFrame', this._onFrame);
        if (this._onDisconnect) cdp.off('disconnect', this._onDisconnect);
        await cdp.send('Page.stopScreencast').catch(() => {});
      } catch (_) { /* already gone */ }
      await cdp.detach().catch(() => {});
    }
    this._onFrame = null;
    this._onDisconnect = null;
  }

  /** Attach a WebSocket subscriber; starts the screencast on first one. */
  async addSubscriber(ws) {
    this.touch();
    this._subscribers.add(ws);
    if (this._subscribers.size === 1) await this._startScreencast();
    try {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({
          type: 'hello', sessionId: this.id,
          width: this.width, height: this.height, paused: this.paused,
        }));
      }
    } catch (_) { /* socket already closing */ }
  }

  /** Detach a subscriber; stops the screencast when the last one leaves. */
  async removeSubscriber(ws) {
    this._subscribers.delete(ws);
    if (this._subscribers.size === 0) await this._stopScreencast();
  }

  subscriberCount() {
    return this._subscribers.size;
  }

  // -- Input --------------------------------------------------------------
  /**
   * Apply one user input event. Always allowed, even while paused —
   * this is the user's takeover path.
   * body: { type: 'mouse'|'key'|'type', x, y, button, clickCount,
   *         kind, key, text, deltaX, deltaY }
   * 'type' types text into the currently focused element.
   * mouse kinds: 'move' | 'down' | 'up' | 'click' | 'wheel'
   *   (default: move to x,y then click; clickCount >= 2 = double-click)
   * key kinds: 'press' (default) | 'down' | 'up'
   */
  input(body) {
    return this._enqueue(async () => {
      this.touch();
      const page = this.page;
      if (!body || typeof body !== 'object') throw new Error('input body is required');
      if (body.type === 'mouse') {
        const x = Number(body.x);
        const y = Number(body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          throw new Error('mouse input needs numeric x and y');
        }
        const button = body.button || 'left';
        const kind = body.kind || 'click';
        if (kind === 'move') {
          await page.mouse.move(x, y);
        } else if (kind === 'down') {
          await page.mouse.move(x, y);
          await page.mouse.down({ button });
        } else if (kind === 'up') {
          await page.mouse.move(x, y);
          await page.mouse.up({ button });
        } else if (kind === 'wheel') {
          await page.mouse.move(x, y);
          await page.mouse.wheel(Number(body.deltaX) || 0, Number(body.deltaY) || 0);
        } else {
          // click (default): move first so hover state matches the point.
          await page.mouse.move(x, y);
          await page.mouse.click(x, y, {
            button,
            clickCount: Math.max(1, Math.min(2, parseInt(body.clickCount, 10) || 1)),
          });
        }
        return { ok: true, sessionId: this.id, url: page.url() };
      }
      if (body.type === 'key') {
        if (typeof body.key !== 'string' || !body.key) {
          throw new Error('key input needs a key string');
        }
        const kind = body.kind || 'press';
        if (kind === 'down') await page.keyboard.down(body.key);
        else if (kind === 'up') await page.keyboard.up(body.key);
        else await page.keyboard.press(body.key);
        return { ok: true, sessionId: this.id, url: page.url() };
      }
      if (body.type === 'type') {
        // Type text into the currently focused element (the Browser tab's
        // type box). Same length guard as the agent 'type' action.
        if (typeof body.text !== 'string' || !body.text || body.text.length > MAX_TYPE_CHARS) {
          throw new Error('type input needs text (max ' + MAX_TYPE_CHARS + ' chars)');
        }
        await page.keyboard.type(body.text);
        return { ok: true, sessionId: this.id, url: page.url() };
      }
      throw new Error("input type must be 'mouse', 'key' or 'type'");
    });
  }

  // -- Navigation history -------------------------------------------------
  /**
   * Where the tab sits in its history, via CDP Page.getNavigationHistory
   * (Playwright exposes no canGoBack/canGoForward). A short-lived CDP
   * session is used so the screencast session is never disturbed. On
   * any CDP failure the last known state is returned (fresh tab: no
   * back, no forward) — the panel treats an unknown state as "buttons
   * enabled" and back/forward report navigated:false when there is
   * nothing to go to, so a stale state can never strand the user.
   *
   * The tab's birth entry is about:blank — going back to it shows a
   * blank page, so it never counts as a back/forward target. A fresh
   * tab (history [about:blank, url]) therefore reports canGoBack:false.
   */
  async _navHistory() {
    const fallback = this._lastHistory;
    let cdp = null;
    try {
      cdp = await this.context.newCDPSession(this.page);
      await cdp.send('Page.enable');
      const { currentIndex, entries } = await cdp.send('Page.getNavigationHistory');
      const before = entries.slice(0, currentIndex).filter((e) => e.url !== 'about:blank');
      const after = entries.slice(currentIndex + 1).filter((e) => e.url !== 'about:blank');
      const state = {
        canGoBack: before.length > 0,
        canGoForward: after.length > 0,
      };
      this._lastHistory = state;
      return state;
    } catch (_) {
      return fallback;
    } finally {
      if (cdp) await cdp.detach().catch(() => {});
    }
  }

  /**
   * Navigation-history state (read-only). NOT gated by the pause flag:
   * the Browser tab reads it while the user drives, and it never
   * touches the page — it only asks CDP where the tab sits in its
   * history. Used for the back/forward buttons' disabled state and to
   * keep the URL bar in step with link clicks.
   */
  history() {
    return this._enqueue(async () => {
      this.touch();
      const state = await this._navHistory();
      return { ok: true, sessionId: this.id, url: this.page.url(), ...state };
    });
  }

  // -- Agent action -------------------------------------------------------
  /**
   * Run one agent action. Rejected with status 409 while paused.
   * action: 'goto'|'click'|'type'|'press'|'screenshot'|'evaluate'|'back'|'forward'|'reload'|'hover'
   */
  action(body) {
    return this._enqueue(async () => {
      this.touch();
      if (this.paused) {
        const err = new Error('session paused — agent actions are rejected while the user has control');
        err.status = 409;
        throw err;
      }
      const page = this.page;
      if (!body || typeof body !== 'object' || typeof body.action !== 'string') {
        throw new Error('action is required');
      }
      const timeout = ACTION_TIMEOUT_MS;
      switch (body.action) {
        case 'goto': {
          if (typeof body.url !== 'string' || !body.url) throw new Error('goto needs a url');
          await page.goto(body.url, { waitUntil: 'domcontentloaded', timeout });
          await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
          this.url = page.url();
          return { ok: true, sessionId: this.id, url: page.url(), title: await page.title().catch(() => '') };
        }
        case 'click': {
          if (Number.isFinite(Number(body.x)) && Number.isFinite(Number(body.y))) {
            await page.mouse.click(Number(body.x), Number(body.y), { button: body.button || 'left' });
          } else if (typeof body.selector === 'string' && body.selector) {
            await page.click(body.selector, { timeout });
          } else {
            throw new Error('click needs x/y or a selector');
          }
          this.url = page.url();
          return { ok: true, sessionId: this.id, url: page.url(), title: await page.title().catch(() => '') };
        }
        case 'hover': {
          // Phase 3 — move the pointer without clicking, so hover menus
          // and tooltips open. x/y or a selector, like 'click'.
          if (Number.isFinite(Number(body.x)) && Number.isFinite(Number(body.y))) {
            await page.mouse.move(Number(body.x), Number(body.y));
          } else if (typeof body.selector === 'string' && body.selector) {
            await page.hover(body.selector, { timeout });
          } else {
            throw new Error('hover needs x/y or a selector');
          }
          return { ok: true, sessionId: this.id, url: page.url() };
        }
        case 'type': {
          if (typeof body.text !== 'string' || body.text.length > MAX_TYPE_CHARS) {
            throw new Error('type needs text (max ' + MAX_TYPE_CHARS + ' chars)');
          }
          if (typeof body.selector === 'string' && body.selector) {
            await page.fill(body.selector, body.text, { timeout });
          } else if (Number.isFinite(Number(body.x)) && Number.isFinite(Number(body.y))) {
            await page.mouse.click(Number(body.x), Number(body.y));
            await page.keyboard.type(body.text);
          } else {
            throw new Error('type needs a selector or x/y to focus first');
          }
          return { ok: true, sessionId: this.id, url: page.url() };
        }
        case 'press': {
          if (typeof body.key !== 'string' || !body.key) throw new Error('press needs a key');
          await page.keyboard.press(body.key);
          return { ok: true, sessionId: this.id, url: page.url() };
        }
        case 'screenshot': {
          const buf = await page.screenshot({ type: 'jpeg', quality: 60 });
          return {
            ok: true, sessionId: this.id, url: page.url(),
            screenshotBase64: buf.toString('base64'),
          };
        }
        case 'evaluate': {
          if (typeof body.expression !== 'string' || !body.expression.trim()
            || body.expression.length > MAX_EVALUATE_CHARS) {
            throw new Error('evaluate needs an expression (max ' + MAX_EVALUATE_CHARS + ' chars)');
          }
          const result = await page.evaluate(body.expression);
          return { ok: true, sessionId: this.id, url: page.url(), result: result === undefined ? null : result };
        }
        case 'back': {
          // Guarded by history first: at the start of history (only
          // about:blank behind) this is a normal no-op (navigated:
          // false), not an error — and the tab never lands on blank.
          const before = await this._navHistory();
          if (!before.canGoBack) {
            return { ok: true, sessionId: this.id, url: page.url(), title: await page.title().catch(() => ''), navigated: false, ...before };
          }
          const resp = await page.goBack({ timeout });
          await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
          this.url = page.url();
          const state = await this._navHistory();
          return { ok: true, sessionId: this.id, url: page.url(), title: await page.title().catch(() => ''), navigated: resp !== null, ...state };
        }
        case 'forward': {
          const before = await this._navHistory();
          if (!before.canGoForward) {
            return { ok: true, sessionId: this.id, url: page.url(), title: await page.title().catch(() => ''), navigated: false, ...before };
          }
          const resp = await page.goForward({ timeout });
          await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
          this.url = page.url();
          const state = await this._navHistory();
          return { ok: true, sessionId: this.id, url: page.url(), title: await page.title().catch(() => ''), navigated: resp !== null, ...state };
        }
        case 'reload': {
          await page.reload({ waitUntil: 'domcontentloaded', timeout });
          await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
          this.url = page.url();
          const state = await this._navHistory();
          return { ok: true, sessionId: this.id, url: page.url(), title: await page.title().catch(() => ''), navigated: true, ...state };
        }
        default:
          throw new Error('unknown action: ' + body.action);
      }
    });
  }

  // -- File upload (Phase 3) ------------------------------------------------
  /**
   * Set a file on the page's file input. NOT pause-gated: this is the
   * user's own upload from the Browser tab (the agent has no upload
   * tool), like /input. body: {selector?, fileName, mimeType?, base64}.
   * No selector = the focused file input if one is focused, else the
   * first visible file input, else the first file input at all. The
   * file is written to a temp file, handed to setInputFiles (which
   * copies it into the browser), then deleted — nothing is kept.
   */
  upload(body) {
    return this._enqueue(async () => {
      this.touch();
      if (!body || typeof body.base64 !== 'string' || !body.base64) {
        throw new Error('upload needs base64 file data');
      }
      const buf = Buffer.from(body.base64, 'base64');
      if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) {
        throw new Error('upload file must be between 1 byte and 500 KB');
      }
      const fileName = safeBasename(body.fileName);
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'live-upload-'));
      const filePath = path.join(dir, fileName);
      try {
        await fs.promises.writeFile(filePath, buf);
        const selector = typeof body.selector === 'string' && body.selector ? body.selector : null;
        if (selector) {
          await this.page.locator(selector).first().setInputFiles(filePath, { timeout: ACTION_TIMEOUT_MS });
          return { ok: true, sessionId: this.id, fileName, size: buf.length, selector };
        }
        // No selector: resolve the target element in-page (focused file
        // input wins, then the first visible one) and hand the element
        // handle to setInputFiles — a selector string cannot express
        // "the focused one".
        const handle = await this.page.evaluateHandle(() => {
          const ae = document.activeElement;
          if (ae && ae.tagName === 'INPUT' && ae.type === 'file') return ae;
          const inputs = document.querySelectorAll('input[type=file]');
          for (const el of inputs) {
            const r = el.getBoundingClientRect();
            const cs = window.getComputedStyle(el);
            if (r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none') return el;
          }
          return inputs[0] || null;
        });
        const el = handle.asElement();
        if (!el) throw new Error('no file input on this page — open the upload form first');
        await el.setInputFiles(filePath, { timeout: ACTION_TIMEOUT_MS });
        return { ok: true, sessionId: this.id, fileName, size: buf.length, selector: 'auto' };
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  // -- Downloads (Phase 3) --------------------------------------------------
  /**
   * A download the live page started: save it into the session's temp
   * dir and record it. Runs outside the serialised chain (download
   * events are independent of input/action work) and never throws —
   * a failed save is logged and the download is dropped, never stored.
   * Over-cap downloads (more than 10 per session, or over 50 MB) are
   * dropped the same way so one tab cannot fill the worker's disk.
   */
  async _handleDownload(download) {
    this.touch();
    if (this._downloads.length >= MAX_LIVE_DOWNLOADS) return;
    try {
      if (!this._downloadDir) {
        this._downloadDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'live-dl-'));
      }
      const id = crypto.randomUUID();
      const fileName = safeBasename(download.suggestedFilename() || 'download');
      const filePath = path.join(this._downloadDir, id);
      await download.saveAs(filePath);
      const stat = await fs.promises.stat(filePath);
      if (stat.size > MAX_LIVE_DOWNLOAD_BYTES) {
        await fs.promises.unlink(filePath).catch(() => {});
        return;
      }
      this._downloads.push({
        id,
        fileName,
        size: stat.size,
        mimeType: mimeForFilename(fileName),
        savedAt: Date.now(),
        path: filePath,
      });
    } catch (err) {
      console.warn('[live] download save failed for ' + this.id.slice(0, 8) + ': ' + err.message);
    }
  }

  /** Files this tab has downloaded (metadata only — no paths leak out). */
  downloads() {
    this.touch();
    return {
      ok: true,
      sessionId: this.id,
      downloads: this._downloads.map((d) => ({
        id: d.id,
        fileName: d.fileName,
        size: d.size,
        mimeType: d.mimeType,
        savedAt: new Date(d.savedAt).toISOString(),
      })),
    };
  }

  /** One downloaded file's local path (or null). The id comes from
   * downloads() — it is a server-generated UUID, never a user path,
   * so a lookup can never escape the session's temp dir. */
  downloadFile(id) {
    const found = this._downloads.find((d) => d.id === id);
    if (!found) return null;
    this.touch();
    return { fileName: found.fileName, mimeType: found.mimeType, size: found.size, path: found.path };
  }

  /** Accessibility-tree snapshot of the live page (refs for the
   * agent/site to click/type by ref instead of guessing x/y). */
  snapshot() {
    return this._enqueue(async () => {
      this.touch();
      // page.ariaSnapshot() needs Playwright >= 1.59 (it does not exist
      // on 1.49, where only locator.ariaSnapshot() exists — and without
      // refs). mode:'ai' is what adds the [ref=eN] markers the site
      // clicks/types through (aria-ref=eN); the default mode has none.
      const ariaSnapshot = await this.page.ariaSnapshot({ mode: 'ai' });
      return {
        ok: true,
        sessionId: this.id,
        url: this.page.url(),
        title: await this.page.title().catch(() => ''),
        ariaSnapshot,
      };
    });
  }

  /** One-shot JPEG of the live page (fallback when no WS stream). */
  async frame() {
    this.touch();
    const buf = await this.page.screenshot({ type: 'jpeg', quality: 60 });
    return buf;
  }

  /** Close the CDP session, subscribers and the pooled context. */
  async close(release) {
    if (this.closed) return;
    this.closed = true;
    for (const ws of [...this._subscribers]) {
      try { ws.close(1001, 'session closed'); } catch (_) { /* ignore */ }
    }
    this._subscribers.clear();
    await this._stopScreencast().catch(() => {});
    // Phase 3: stop collecting downloads and delete the session's
    // download dir — downloaded files never outlive their tab.
    try { this.page.off('download', this._onDownload); } catch (_) { /* already gone */ }
    if (this._downloadDir) {
      await fs.promises.rm(this._downloadDir, { recursive: true, force: true }).catch(() => {});
      this._downloadDir = null;
    }
    this._downloads = [];
    await this.page.close().catch(() => {});
    if (release) await release(this.context);
  }
}

class LiveSessionManager {
  /**
   * @param {object} deps
   * @param {() => Promise<import('./contexts').ContextPool>} deps.getPool
   * @param {(page: import('playwright').Page) => Promise<void>} deps.applyStealth
   * @param {(context: import('playwright').BrowserContext, cookies: Array) => Promise<void>} [deps.applyCookies]
   *   optional — applies cookies to a fresh context (lib/sessions.js).
   * @param {() => Array} [deps.getStoredCookies]
   *   optional — returns the server-stored sign-in cookies
   *   (lib/googleCookies.js + lib/siteCookies.js); auto-applied to
   *   every new live session so signed-in sites stay signed in.
   *   Best-effort: a failure never blocks session creation.
   * @param {(url: string) => boolean} deps.isHttpUrl
   */
  constructor(deps) {
    this._getPool = deps.getPool;
    this._applyStealth = deps.applyStealth;
    this._applyCookies = typeof deps.applyCookies === 'function' ? deps.applyCookies : null;
    this._getStoredCookies = typeof deps.getStoredCookies === 'function' ? deps.getStoredCookies : null;
    this._isHttpUrl = deps.isHttpUrl;
    this._sessions = new Map();
    this._pool = null; // pool the sessions were created from (see close())
    this.idleMs = envMs('LIVE_SESSION_IDLE_MS', DEFAULT_IDLE_MS);
    this.maxMs = envMs('LIVE_SESSION_MAX_MS', DEFAULT_MAX_MS);
    this._sweepTimer = setInterval(() => {
      this.sweep().catch(() => {});
    }, envMs('LIVE_SESSION_SWEEP_MS', DEFAULT_SWEEP_MS));
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  /** Create a session; throws the pool's 429 error when contexts are full.
   * @param {string} [url]
   * @param {{ cookies?: Array }} [opts] per-request cookies, applied to
   *   the fresh context before navigation (same wire shape as /api/job).
   */
  async create(url, opts) {
    const targetUrl = typeof url === 'string' && url ? url : 'about:blank';
    if (targetUrl !== 'about:blank' && !this._isHttpUrl(targetUrl)) {
      const err = new Error('url must start with http:// or https://');
      err.status = 400;
      throw err;
    }
    const pool = await this._getPool();
    this._pool = pool;
    let context;
    try {
      // Phase 3: acceptDownloads so Chromium never cancels a download
      // before the session's download handler saves it (the handler
      // still saves each file explicitly into the session temp dir).
      context = await pool.acquire({ acceptDownloads: true });
    } catch (err) {
      const e = new Error(err.message);
      e.status = 429;
      throw e;
    }
    const id = crypto.randomUUID();
    let page;
    try {
      // Stored sign-in cookies (Google + all-sites, server-stored +
      // per-request) go into the fresh context BEFORE any navigation,
      // so signed-in sites see a signed-in session instead of a fresh
      // anonymous browser. Best-effort: a cookie failure must never
      // block the session.
      if (this._applyCookies) {
        const stored = this._getStoredCookies ? this._getStoredCookies() : [];
        const extra = opts && Array.isArray(opts.cookies) ? opts.cookies : [];
        const all = [...stored, ...extra];
        if (all.length > 0) {
          await this._applyCookies(context, all).catch((err) => {
            console.warn('[live] cookie apply failed for ' + id.slice(0, 8) + ': ' + err.message);
          });
        }
      }
      page = await context.newPage();
      await this._applyStealth(page);
      if (targetUrl !== 'about:blank') {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: ACTION_TIMEOUT_MS });
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      }
    } catch (err) {
      await pool.release(context);
      throw err;
    }
    const session = new LiveSession(id, context, page, page.url());
    // If the page/context dies under us, drop the session so later
    // calls get a clean 404 instead of hanging on a dead page.
    page.on('close', () => { this._remove(id, 'page-closed'); });
    context.on('close', () => { this._remove(id, 'context-closed'); });
    this._sessions.set(id, session);
    return session;
  }

  get(id) {
    return this._sessions.get(id) || null;
  }

  /** Inject cookies into an existing live session's context.
   * Returns { applied, skipped } from applyCookies. Best-effort
   * on the caller to validate the array shape first. */
  async addCookies(id, cookies) {
    const session = this._sessions.get(id);
    if (!session) return null;
    if (!this._applyCookies) throw new Error('cookie apply is not configured');
    const result = await this._applyCookies(session.context, cookies);
    session.touch();
    return result;
  }

  /** Harvest a live session's current cookies (same wire shape as
   * /api/job responses, so the phone can refresh its stored copy). */
  async harvestCookies(id) {
    const session = this._sessions.get(id);
    if (!session) return null;
    session.touch();
    const all = await session.context.cookies();
    return all.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
    }));
  }

  list() {
    return [...this._sessions.values()].map((s) => s.status());
  }

  count() {
    return this._sessions.size;
  }

  async close(id) {
    const session = this._sessions.get(id);
    if (!session) return false;
    this._sessions.delete(id);
    // Use the pool the session was created from — never getPool() here:
    // after a browser disconnect that would relaunch a browser just to
    // release a dead context.
    await session.close(this._pool ? (ctx) => this._pool.release(ctx) : null);
    return true;
  }

  /** Close every session (browser disconnect / shutdown). */
  async closeAll() {
    const ids = [...this._sessions.keys()];
    for (const id of ids) {
      await this.close(id).catch(() => {});
    }
  }

  /** Remove a session whose page/context died; best-effort cleanup. */
  _remove(id, reason) {
    const session = this._sessions.get(id);
    if (!session || session.closed) return;
    this._sessions.delete(id);
    session.closed = true;
    session._subscribers.clear();
    // Phase 3: a dead page leaves its download dir behind — remove it
    // (fire-and-forget; the page is gone so nothing can download more).
    if (session._downloadDir) {
      fs.promises.rm(session._downloadDir, { recursive: true, force: true }).catch(() => {});
      session._downloadDir = null;
    }
    session._downloads = [];
    console.warn('[live] session ' + id.slice(0, 8) + ' removed (' + reason + ')');
  }

  /** Sweep idle/expired sessions. Returns the number closed. */
  async sweep() {
    const now = Date.now();
    let closed = 0;
    for (const [id, session] of [...this._sessions]) {
      if (session.idleMs(now) >= this.idleMs || session.ageMs(now) >= this.maxMs) {
        await this.close(id).catch(() => {});
        closed += 1;
      }
    }
    if (closed > 0) console.log('[live] sweep closed ' + closed + ' idle/expired session(s)');
    return closed;
  }

  stopSweep() {
    clearInterval(this._sweepTimer);
  }
}

module.exports = { LiveSessionManager, LiveSession };
