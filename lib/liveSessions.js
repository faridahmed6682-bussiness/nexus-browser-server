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
const { isAdTrackerUrl } = require('./adblock');

const DEFAULT_WIDTH = 1366;
const DEFAULT_HEIGHT = 768;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_MS = 60 * 60 * 1000;
const DEFAULT_SWEEP_MS = 60 * 1000;
const ACTION_TIMEOUT_MS = 15000;
const MAX_EVALUATE_CHARS = 4000;
const MAX_TYPE_CHARS = 20000;
// Accessibility refs (aria snapshots): page.ariaSnapshot({mode:'ai'})
// marks elements [ref=eN]. A ref is only ever e + digits — anything
// else is a malformed client value, never a guessable target.
const REF_PATTERN = /^e\d+$/;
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

// Phase 5 — permission prompts: the in-page hook installed on every
// live context (context.addInitScript, so popups get it too). Playwright
// has no permission-request event — a page that wants geolocation /
// camera / mic / notifications would otherwise be auto-denied with
// nothing to show the user. The hook intercepts the four prompt APIs,
// stashes the pending request (callbacks included) in
// window.__nexusPermissions, and does NOT call through until the user
// answers: the page waits exactly as it would behind a real browser
// prompt. resolve(id, allow) either calls the original API (after the
// worker grants the context permission) or rejects with the matching
// denial error, so the page never hangs. list() is the serializable
// view the worker polls ({id, type, origin} only — no callbacks leak).
// Iframe requests are NOT seen (the worker reads the main frame only);
// a page that captured the originals before this script ran is also
// missed — init scripts run before page scripts, so that needs a page
// that re-defines the APIs itself.
function permissionHookSource() {
  return [
    '(function () {',
    '  if (window.__nexusPermissions) return;',
    '  var pending = [];',
    '  var nextId = 1;',
    '  var watchIds = {};',
    '  function originOf() { try { return window.location.origin || ""; } catch (e) { return ""; } }',
    '  function stash(entry) { entry.id = "perm-" + (nextId++); entry.origin = originOf(); pending.push(entry); return entry.id; }',
    '  function take(id) { for (var i = 0; i < pending.length; i++) { if (pending[i].id === id) return pending.splice(i, 1)[0]; } return null; }',
    '  var origGetCurrentPosition = null;',
    '  var origWatchPosition = null;',
    '  var origClearWatch = null;',
    '  try {',
    '    if (navigator.geolocation) {',
    '      origGetCurrentPosition = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);',
    '      origWatchPosition = navigator.geolocation.watchPosition.bind(navigator.geolocation);',
    '      origClearWatch = navigator.geolocation.clearWatch.bind(navigator.geolocation);',
    '      navigator.geolocation.getCurrentPosition = function (success, error, options) {',
    '        stash({ type: "geolocation", kind: "once", success: success, error: error, options: options || null });',
    '      };',
    '      navigator.geolocation.watchPosition = function (success, error, options) {',
    '        return stash({ type: "geolocation", kind: "watch", success: success, error: error, options: options || null });',
    '      };',
    '      navigator.geolocation.clearWatch = function (id) {',
    '        if (typeof id === "string" && watchIds[id] !== undefined) { origClearWatch(watchIds[id]); delete watchIds[id]; return; }',
    '        origClearWatch(id);',
    '      };',
    '    }',
    '  } catch (e) {}',
    '  var origGetUserMedia = null;',
    '  try {',
    '    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {',
    '      origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);',
    '      navigator.mediaDevices.getUserMedia = function (constraints) {',
    '        var kinds = [];',
    '        try {',
    '          if (constraints && constraints.video) kinds.push("camera");',
    '          if (constraints && constraints.audio) kinds.push("microphone");',
    '        } catch (e2) {}',
    '        if (kinds.length === 0) kinds.push("camera");',
    '        var type = kinds.length > 1 ? "camera+microphone" : kinds[0];',
    '        return new Promise(function (resolve, reject) {',
    '          stash({ type: type, kinds: kinds, constraints: constraints || {}, resolve: resolve, reject: reject });',
    '        });',
    '      };',
    '    }',
    '  } catch (e) {}',
    '  var origRequestPermission = null;',
    '  try {',
    '    if (typeof Notification !== "undefined" && Notification.requestPermission) {',
    '      origRequestPermission = Notification.requestPermission.bind(Notification);',
    '      Notification.requestPermission = function () {',
    '        return new Promise(function (resolve) {',
    '          stash({ type: "notifications", resolve: resolve });',
    '        });',
    '      };',
    '    }',
    '  } catch (e) {}',
    '  function deny(entry) {',
    '    try {',
    '      if (entry.type === "geolocation") {',
    '        var err = { code: 1, message: "User denied Geolocation", PERMISSION_DENIED: 1 };',
    '        if (entry.error) entry.error(err);',
    '      } else if (entry.type === "notifications") {',
    '        if (entry.resolve) entry.resolve("denied");',
    '      } else if (entry.reject) {',
    '        entry.reject(new DOMException("Permission denied", "NotAllowedError"));',
    '      }',
    '    } catch (e) {}',
    '  }',
    '  function allow(entry) {',
    '    try {',
    '      if (entry.type === "geolocation") {',
    '        if (entry.kind === "watch" && origWatchPosition) {',
    '          watchIds[entry.id] = origWatchPosition(entry.success, entry.error, entry.options || undefined);',
    '        } else if (origGetCurrentPosition) {',
    '          origGetCurrentPosition(entry.success, entry.error, entry.options || undefined);',
    '        }',
    '      } else if (entry.type === "notifications") {',
    '        if (origRequestPermission) {',
    '          origRequestPermission().then(function (r) { if (entry.resolve) entry.resolve(r); }, function () { if (entry.resolve) entry.resolve("denied"); });',
    '        } else if (entry.resolve) { entry.resolve("granted"); }',
    '      } else if (origGetUserMedia) {',
    '        origGetUserMedia(entry.constraints).then(function (s) { if (entry.resolve) entry.resolve(s); }, function (e) { if (entry.reject) entry.reject(e); });',
    '      }',
    '    } catch (e) {',
    '      try {',
    '        if (entry.type === "geolocation") { if (entry.error) entry.error({ code: 2, message: String((e && e.message) || e), POSITION_UNAVAILABLE: 2 }); }',
    '        else if (entry.type === "notifications") { if (entry.resolve) entry.resolve("denied"); }',
    '        else if (entry.reject) entry.reject(e);',
    '      } catch (e2) {}',
    '    }',
    '  }',
    '  window.__nexusPermissions = {',
    '    pending: pending,',
    '    list: function () { return pending.map(function (p) { return { id: p.id, type: p.type, origin: p.origin }; }); },',
    '    resolve: function (id, allowIt) { var e = take(id); if (!e) return false; if (allowIt) allow(e); else deny(e); return true; }',
    '  };',
    '})();',
  ].join('\n');
}

// Phase 5 — worker permission names for one hooked request type.
// 'camera+microphone' (getUserMedia with audio+video) grants both.
function permissionNamesFor(type) {
  if (type === 'geolocation') return ['geolocation'];
  if (type === 'camera') return ['camera'];
  if (type === 'microphone') return ['microphone'];
  if (type === 'camera+microphone') return ['camera', 'microphone'];
  if (type === 'notifications') return ['notifications'];
  return [];
}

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
    // Phase 6 — ad-block toggle (default off, per session). The route
    // handler is kept so 'adblock' off can unroute exactly it.
    this.adblockEnabled = false;
    this._adblockRouteHandler = null;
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
    // Phase 5 — popups: a window.open / target=_blank page is adopted
    // as its own live session (same context — no pool context spent)
    // instead of being lost. _popups is every adopted child (listed via
    // popups()); _pendingPopups is the ones no agent action has reported
    // yet (drained into the next action's result). _popupWaiters lets a
    // just-finished action wait briefly for a popup that is still on
    // its way (the renderer fires it ~100-200 ms after the click
    // resolves). openerId is set by the manager for adopted sessions;
    // _ownsContext=false means closing this session must NOT release
    // the shared context.
    this._popups = [];
    this._pendingPopups = [];
    this._popupWaiters = new Set();
    this._ownsContext = true;
    this.openerId = null;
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
      // Phase 5: how many popups this tab adopted (the list itself is
      // on popups() — status stays a small shape for GET /api/live).
      popups: this._popups.length,
      openerSessionId: this.openerId,
    };
  }

  /** Push a popup notice to this session's WS subscribers (the Browser
   * tab shows it as an "open as tab" banner the moment it happens).
   * Best-effort — a dead socket never fails the adoption itself. */
  _notifyPopup(meta) {
    const msg = JSON.stringify({
      type: 'popup',
      sessionId: meta.sessionId,
      url: meta.url,
      title: meta.title || '',
      openerSessionId: this.id,
    });
    for (const ws of [...this._subscribers]) {
      try {
        if (ws.readyState === 1) ws.send(msg);
      } catch (_) { /* dead socket — pruned on close */ }
    }
  }

  /** Popups this tab adopted (read-only — answers even while paused,
   * like history). The panel polls it as the SSE fallback for the WS
   * popup notice, and to catch popups that opened while it watched
   * another tab. */
  popups() {
    this.touch();
    return {
      ok: true,
      sessionId: this.id,
      popups: this._popups.map((p) => ({
        sessionId: p.sessionId,
        url: p.url,
        title: p.title || '',
      })),
    };
  }

  /** Pending permission requests, read from the in-page hook (main
   * frame only). Raw read — callers serialise via _enqueue; never
   * throws, so a page that navigated away mid-read just reports none. */
  async _readPendingPermissions() {
    try {
      const list = await this.page.evaluate(() => {
        const store = window.__nexusPermissions;
        if (!store || typeof store.list !== 'function') return [];
        return store.list();
      });
      if (!Array.isArray(list)) return [];
      return list
        .filter((p) => p && typeof p.id === 'string' && typeof p.type === 'string')
        .map((p) => ({ id: p.id, type: p.type, origin: typeof p.origin === 'string' ? p.origin : '' }));
    } catch (_) {
      return [];
    }
  }

  /** Pending permission requests for this tab (read-only — answers
   * even while paused, like history; the panel polls it with the
   * history/downloads refresh). */
  permissions() {
    return this._enqueue(async () => {
      this.touch();
      return { ok: true, sessionId: this.id, permissions: await this._readPendingPermissions() };
    });
  }

  /** Answer one pending permission request (the user's Allow/Deny from
   * the Browser tab — never the agent's call). Allow grants the context
   * permission for the request's origin first, then lets the stashed
   * call through to the real API; deny rejects it with the matching
   * denial error. Either way the page stops waiting. Unknown (already
   * answered) ids are a 404, not a silent success. */
  decidePermission(requestId, allow) {
    return this._enqueue(async () => {
      this.touch();
      if (typeof requestId !== 'string' || !requestId) throw new Error('decidePermission needs a requestId');
      if (typeof allow !== 'boolean') throw new Error('decidePermission needs allow (boolean)');
      const pending = await this._readPendingPermissions();
      const entry = pending.find((p) => p.id === requestId);
      if (!entry) {
        const err = new Error('permission request not found — it may already have been answered');
        err.status = 404;
        throw err;
      }
      if (allow) {
        const names = permissionNamesFor(entry.type);
        if (names.length > 0) {
          try {
            const origin = typeof entry.origin === 'string' && /^https?:\/\//.test(entry.origin)
              ? { origin: entry.origin }
              : undefined;
            await this.context.grantPermissions(names, origin);
          } catch (err) {
            // A grant failure must not leave the page hanging: fall
            // through to resolve() anyway — the original call then
            // fails with the browser's own error, which the page sees.
            console.warn('[live] permission grant failed for ' + this.id.slice(0, 8) + ': ' + err.message);
          }
        }
      }
      const resolved = await this.page.evaluate(([id, allowIt]) => {
        const store = window.__nexusPermissions;
        if (!store || typeof store.resolve !== 'function') return false;
        return store.resolve(id, allowIt);
      }, [requestId, allow]).catch(() => false);
      return { ok: true, sessionId: this.id, requestId, allowed: allow, resolved: Boolean(resolved) };
    });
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
      const result = await this._runInput(body);
      // Only inputs that can open a popup pay the settle wait: a mouse
      // click (or press) and a key press (Enter submits / opens); a
      // hover, scroll or plain typing never opens one.
      const settle = typeof body === 'object' && body !== null
        && ((body.type === 'mouse' && (body.kind === 'click' || body.kind === 'down' || body.kind === undefined))
          || body.type === 'key');
      return this._attachPhase5Surfacing(result, settle);
    });
  }

  // The input switch itself. Split out of input() so the wrapper above
  // can attach Phase 5 surfacing (a user click can open a popup or a
  // permission prompt just like an agent action can).
  async _runInput(body) {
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
   * action: 'goto'|'click'|'type'|'press'|'screenshot'|'evaluate'|'back'|'forward'|'reload'|'hover'|'viewport'|'pdf'|'adblock'
   */
  action(body) {
    return this._enqueue(async () => {
      const result = await this._runAction(body);
      // Only verbs that can open a popup pay the settle wait (click /
      // goto / press / type); a hover or evaluate never opens one.
      const settle = typeof body === 'object' && body !== null
        && (body.action === 'click' || body.action === 'goto' || body.action === 'press' || body.action === 'type');
      return this._attachPhase5Surfacing(result, settle);
    });
  }

  /** Phase 5 surfacing, shared by action() and input(): drain newly
   * opened popups into the result and attach permission requests still
   * waiting on the page. Both are best-effort and only attached when
   * non-empty, so quiet calls keep their exact old shape. */
  async _attachPhase5Surfacing(result, settleForPopup = false) {
    if (settleForPopup) await this._waitForPopupSettle();
    const opened = this._pendingPopups.splice(0, this._pendingPopups.length);
    if (opened.length > 0) {
      result.popupsOpened = opened.map((p) => ({ sessionId: p.sessionId, url: p.url }));
    }
    const waiting = await this._readPendingPermissions();
    if (waiting.length > 0) result.pendingPermissions = waiting;
    return result;
  }

  /** Short settle after a popup-capable call: the renderer's popup
   * event lands ~100-200 ms AFTER the click resolves, so draining
   * immediately would miss it. Waits (max 400 ms) for an adoption, or
   * returns at once when one already arrived. */
  _waitForPopupSettle(timeoutMs = 400) {
    if (this._pendingPopups.length > 0) return Promise.resolve();
    return new Promise((resolve) => {
      let done;
      const timer = setTimeout(() => {
        this._popupWaiters.delete(done);
        resolve();
      }, timeoutMs);
      done = () => {
        clearTimeout(timer);
        this._popupWaiters.delete(done);
        resolve();
      };
      this._popupWaiters.add(done);
    });
  }

  /** Resolve an aria-snapshot ref (eN) to a Playwright locator via
   * the built-in aria-ref engine (Playwright >= 1.49; the worker
   * pins 1.59). The engine reads the page's LAST aria snapshot, so
   * the caller must have snapshotted first (GET /api/live/:id/snapshot).
   * Validates the shape first — a malformed ref is a client error,
   * never a guessed element. Then requires exactly one match: 0
   * means the element is gone or the snapshot is stale, so the
   * caller must re-snapshot (the error says so); 2+ cannot happen
   * for a snapshot ref, but is treated the same way rather than
   * clicking the first match. Never falls back to coordinates. */
  async _refLocator(ref) {
    if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
      throw new Error('ref must look like e12 (from an aria snapshot)');
    }
    const locator = this.page.locator('aria-ref=' + ref);
    let count;
    try {
      count = await locator.count();
    } catch (_) {
      count = 0;
    }
    if (count !== 1) {
      throw new Error('ref ' + ref + ' no longer resolves — re-snapshot');
    }
    return locator;
  }

  // The action switch itself (pause-gated). Split out of action() so
  // the wrapper above can attach Phase 5 surfacing to its result.
  async _runAction(body) {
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
        if (body.ref !== undefined && body.ref !== null) {
          const locator = await this._refLocator(body.ref);
          await locator.click({ timeout, button: body.button || 'left' });
        } else if (Number.isFinite(Number(body.x)) && Number.isFinite(Number(body.y))) {
          await page.mouse.click(Number(body.x), Number(body.y), { button: body.button || 'left' });
        } else if (typeof body.selector === 'string' && body.selector) {
          await page.click(body.selector, { timeout });
        } else {
          throw new Error('click needs x/y, a selector, or a ref');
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
        if (body.ref !== undefined && body.ref !== null) {
          const locator = await this._refLocator(body.ref);
          await locator.fill(body.text, { timeout });
        } else if (typeof body.selector === 'string' && body.selector) {
          await page.fill(body.selector, body.text, { timeout });
        } else if (Number.isFinite(Number(body.x)) && Number.isFinite(Number(body.y))) {
          await page.mouse.click(Number(body.x), Number(body.y));
          await page.keyboard.type(body.text);
        } else {
          throw new Error('type needs a selector, x/y, or a ref to focus first');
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
      case 'viewport': {
        // Phase 6 — one-tap viewport switch (desktop 1366x768 or
        // mobile 360x800, or any size in range). Layout width only:
        // setViewportSize cannot change the context's isMobile / UA,
        // so the worker stays a desktop Chromium — the site says so
        // plainly in the tool + panel copy.
        const w = Number(body.width);
        const h = Number(body.height);
        if (!Number.isInteger(w) || !Number.isInteger(h) || w < 200 || w > 2000 || h < 200 || h > 2000) {
          throw new Error('Viewport must be 200–2000 px on each side');
        }
        await page.setViewportSize({ width: w, height: h });
        this.width = w;
        this.height = h;
        return { ok: true, sessionId: this.id, url: page.url(), width: w, height: h };
      }
      case 'pdf': {
        // Phase 6 — print the page to PDF (Chromium page.pdf, A4,
        // backgrounds on). Base64 in JSON — the site route turns it
        // into a download, the panel into a print view.
        const buf = await page.pdf({ format: 'A4', printBackground: true });
        return { ok: true, sessionId: this.id, url: page.url(), pdfBase64: buf.toString('base64'), bytes: buf.length };
      }
      case 'adblock': {
        // Phase 6 — ad-block toggle (default off, per session). On
        // registers one '**/*' route that aborts known ad/tracker
        // hosts (lib/adblock.js) and continues everything else; off
        // unroutes exactly that handler. Either way the page reloads
        // so the change takes effect at once. Pause-gated like every
        // other action verb — the panel surfaces the 409 plainly.
        const enabled = body.enabled === true;
        if (enabled && !this._adblockRouteHandler) {
          this._adblockRouteHandler = (route) => {
            const u = route.request().url();
            if (isAdTrackerUrl(u)) route.abort().catch(() => {});
            else route.continue().catch(() => {});
          };
          await page.route('**/*', this._adblockRouteHandler);
        } else if (!enabled && this._adblockRouteHandler) {
          await page.unroute('**/*', this._adblockRouteHandler);
          this._adblockRouteHandler = null;
        }
        this.adblockEnabled = enabled;
        await page.reload({ waitUntil: 'domcontentloaded', timeout }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        this.url = page.url();
        return { ok: true, sessionId: this.id, url: page.url(), adblockEnabled: this.adblockEnabled };
      }
      default:
        throw new Error('unknown action: ' + body.action);
    }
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
      // Phase 5 — permission prompts: install the in-page hook on the
      // context (every page in it, popups included) BEFORE the first
      // page exists, so a page that asks on load is caught too.
      // Best-effort: a hook failure must never block the session.
      try {
        await context.addInitScript(permissionHookSource());
      } catch (err) {
        console.warn('[live] permission hook install failed for ' + id.slice(0, 8) + ': ' + err.message);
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
    // Phase 5 — popups: a window.open / target=_blank page is adopted
    // as its own live session (same context) instead of being lost.
    this._watchPopups(session);
    return session;
  }

  /** Watch one session's page for popups; each popup is adopted as a
   * live session of its own (same context — no pool context spent).
   * Attached to popup pages too, so a popup can itself open a popup. */
  _watchPopups(session) {
    session.page.on('popup', (popupPage) => {
      void this._adoptPopup(session, popupPage).catch((err) => {
        console.warn('[live] popup adopt failed for ' + session.id.slice(0, 8) + ': ' + err.message);
      });
    });
  }

  /** Adopt a popup page as a live session: same context as its opener
   * (ownsContext=false — closing it closes the popup page only, never
   * releases the shared context), recorded on the opener so the panel
   * can list it and the agent's next action can report it, and
   * announced to the opener's WS subscribers the moment it opens. */
  async _adoptPopup(parentSession, popupPage) {
    if (!popupPage || popupPage.isClosed()) return null;
    const id = crypto.randomUUID();
    try {
      await this._applyStealth(popupPage);
    } catch (_) { /* stealth is best-effort — the popup still works */ }
    const session = new LiveSession(id, parentSession.context, popupPage, popupPage.url());
    session._ownsContext = false;
    session.openerId = parentSession.id;
    this._sessions.set(id, session);
    this._watchPopups(session);
    popupPage.on('close', () => { this._remove(id, 'popup-closed'); });
    const meta = { sessionId: id, url: popupPage.url(), title: '' };
    parentSession._popups.push(meta);
    parentSession._pendingPopups.push({ sessionId: id, url: popupPage.url() });
    parentSession.touch();
    // Wake any action/input that is settling for a popup (see
    // _waitForPopupSettle): the adoption landed, no need to wait out
    // the timer.
    for (const done of [...parentSession._popupWaiters]) done();
    parentSession._notifyPopup(meta);
    popupPage.title().then((t) => { meta.title = t || ''; }).catch(() => {});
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
    // Phase 5 — closing a tab closes its popups too: they share its
    // context, so a popup must never outlive its opener.
    const children = [...this._sessions.values()].filter((s) => s.openerId === id);
    for (const child of children) {
      await this.close(child.id).catch(() => {});
    }
    this._sessions.delete(id);
    // Use the pool the session was created from — never getPool() here:
    // after a browser disconnect that would relaunch a browser just to
    // release a dead context. An adopted popup shares its opener's
    // context, so it releases nothing (release=null closes its page
    // only).
    const release = session._ownsContext && this._pool ? (ctx) => this._pool.release(ctx) : null;
    await session.close(release);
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
    // Phase 5 — a dead tab's popups die with it (shared context); their
    // pages are closed so they cannot linger in a still-live context.
    for (const child of [...this._sessions.values()].filter((s) => s.openerId === id)) {
      child.page.close().catch(() => {});
      this._remove(child.id, 'opener-closed');
    }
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
