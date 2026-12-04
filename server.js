'use strict';
/**
 * Nexus Browser Worker — heavy browser work for the Nexus AI Android app.
 *
 * The Android app cannot run full Chrome automation on-device, so this
 * server does it: full Chromium (Playwright), logins, file uploads,
 * multi-step flows — the same role Muse's cloud browser plays.
 *
 * Free-tier friendly by design:
 *  - one Chromium instance, one task at a time (simple queue, max 5 waiting)
 *  - a fresh browser context per task (no cookies/state leak between tasks)
 *  - pages/contexts closed after every task, 60s task timeout
 *  - launch args --no-sandbox --disable-dev-shm-usage for small containers
 *  - /api/read tries Moli first (lib/moli.js, ~40 MB RSS), then Jina
 *    Reader (lib/jina.js, plain fetch, free tier), and only then the
 *    Chromium read — same one-at-a-time queue, so Moli and Chromium
 *    never run concurrently in 512 MB
 *
 * Auth: every /api/* call must send header `x-api-key: <BROWSER_WORKER_KEY>`.
 * The key lives ONLY in the BROWSER_WORKER_KEY env var — never in code.
 * If the env var is not set, the API refuses everything (503).
 *
 * No state is kept between tasks: each task starts logged out. A login flow
 * must be scripted as steps (goto -> type user -> type pass -> click) every
 * time. Credentials pass through the server in the request; they are never
 * stored or logged.
 *
 * GitHub App support (optional): the Nexus app can connect to GitHub the
 * way Meta Muse does — via a GitHub App installation instead of a personal
 * token. GitHub sends installation events to POST /github/webhook (verified
 * with GITHUB_WEBHOOK_SECRET); the app requests a short-lived installation
 * access token from POST /api/github/installation-token (auth: x-api-key),
 * which this server mints by signing a JWT with GITHUB_APP_ID +
 * GITHUB_APP_PRIVATE_KEY and exchanging it at api.github.com. Installation
 * records live in memory and in github-installations.json (runtime state,
 * never committed). All GitHub secrets come only from env vars.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { chromium } = require('./lib/stealthBrowser'); // playwright-extra + stealth plugin (lib/stealthBrowser.js); plain 'playwright' no longer launched anywhere
const { JobQueue, TOO_MANY_JOBS_BN_EN } = require('./lib/jobQueue');
const { ContextPool } = require('./lib/contexts');
const { LiveSessionManager } = require('./lib/liveSessions');
const { applyCookies, harvestCookies } = require('./lib/sessions');
const { applyStealth, VIEWPORT, LOCALE, TIMEZONE_ID, buildDesktopUserAgent } = require('./lib/stealth');
const googleCookies = require('./lib/googleCookies');
const siteCookies = require('./lib/siteCookies');
const { takeSmallScreenshot } = require('./lib/screenshot');
const { captureDownload } = require('./lib/downloads');
const { fillForm } = require('./lib/formfill');
const { sendPush, maskToken } = require('./lib/push');
const { runAiStudioBuild, agentLlmStatus } = require('./lib/aistudio-agent');
const { runMiniAgent } = require('./lib/mini-agent');
const { searchWeb, searchStatus } = require('./lib/search');
const { fetchRead } = require('./lib/jina');
const { fetchMoli, getMoliStatus } = require('./lib/moli');
const { OPENCODE_MODEL_RE, OPENCODE_RUN_TIMEOUT_MS, opencodeConfigured, opencodeInstalled, opencodeStatus, runOpencodePrompt, stopOpencodeServer } = require('./lib/opencode');
const PORT = parseInt(process.env.PORT || '3000', 10);
const TASK_TIMEOUT_MS = parseInt(process.env.TASK_TIMEOUT_MS || '60000', 10);
const MAX_QUEUE = parseInt(process.env.MAX_QUEUE || '5', 10);
const API_KEY = process.env.BROWSER_WORKER_KEY || '';
const STEP_TIMEOUT_DEFAULT = 15000;
const MAX_TEXT_CHARS = 20000;
// runTask contract (Android BrowserWorkerClient): POST /api/browse with
// {"task": "...", "url": "..."}. The task is the job instruction — e.g.
// "Open this Google Translate page and return ONLY the translated text".
// This server has no LLM, so it cannot interpret the instruction itself;
// it honours it by browsing the page the task names and returning the
// page text, which the app's model then uses. A task with no url field
// may name its page inside the task text ("Page: https://...").
const MAX_TASK_CHARS = 4000;
// OpenCode runs: prompt cap matches the agent-build prompt cap (8000),
// model must be a 'provider/model' string when given, title is a
// short session label. The run itself is capped by
// OPENCODE_RUN_TIMEOUT_MS (lib/opencode.js, default 120 s).
const OPENCODE_MAX_PROMPT_CHARS = 8000;
const OPENCODE_MAX_TITLE_CHARS = 200;

// GitHub App credentials — env vars only, never hardcoded or logged.
// The private key is often stored as one line with literal \n separators
// (Railway/Render env vars); convert those to real newlines for crypto.
const GITHUB_APP_ID = process.env.GITHUB_APP_ID || '';
const GITHUB_APP_PRIVATE_KEY = (process.env.GITHUB_APP_PRIVATE_KEY || '').replace(/\\n/g, '\n');
const GITHUB_WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || '';

const app = express();
app.use(express.json({
  limit: '1mb',
  // Keep the raw body: GitHub webhook signatures are computed over it.
  verify: (req, res, buf) => { req.rawBody = buf; },
}));

// Minimal request log (no bodies, no headers — the API key must never be logged).
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    console.log(new Date().toISOString(), req.method, req.path, res.statusCode, Date.now() - started + 'ms');
  });
  next();
});

// ---------------------------------------------------------------------------
// Browser lifecycle: one shared Chromium instance, one context per task.
// ---------------------------------------------------------------------------
let browser = null;
let browserLaunching = null;
// Real Chromium version ("147.0.7727.15") from the launched browser —
// the context user agent is built from it so the UA version always
// matches the engine (a version mismatch is itself a bot signal).
let chromeVersion = '';

async function getBrowser() {
  if (browser) return browser;
  if (!browserLaunching) {
    // chromium here is the stealth-patched playwright-extra build
    // (lib/stealthBrowser.js) — the plugin's evasions apply to every
    // context created from this browser, on top of the launch args
    // and the per-page lib/stealth.js init script.
    browserLaunching = chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        // Blink-level automation flag OFF: without this, Chromium sets
        // navigator.webdriver=true at the engine level (the init
        // script in lib/stealth.js also hides it — defence in depth).
        '--disable-blink-features=AutomationControlled',
      ],
    }).then((b) => {
      browser = b;
      browserLaunching = null;
      try { chromeVersion = b.version() || ''; } catch (_) { /* ignore */ }
      b.on('disconnected', () => {
        browser = null;
        pool = null;
        // Live sessions held contexts from the dead browser — drop them
        // so later calls get a clean 404 instead of a dead page.
        if (typeof live !== 'undefined' && live) live.closeAll().catch(() => {});
      });
      return b;
    }).catch((err) => {
      browserLaunching = null;
      throw err;
    });
  }
  return browserLaunching;
}

async function closeBrowser() {
  const b = browser;
  browser = null;
  pool = null;
  if (typeof live !== 'undefined' && live) await live.closeAll().catch(() => {});
  if (b) await b.close().catch(() => {});
}

// ---------------------------------------------------------------------------
// One-task-at-a-time queue (free-tier RAM) + per-task timeout.
// ---------------------------------------------------------------------------
let queue = Promise.resolve();
let queueLength = 0;

function runExclusive(fn) {
  if (queueLength >= MAX_QUEUE) {
    const err = new Error('busy: too many queued tasks, try again shortly');
    err.status = 429;
    return Promise.reject(err);
  }
  queueLength += 1;
  const task = queue.then(fn).finally(() => { queueLength -= 1; });
  queue = task.catch(() => {}); // keep the chain alive after failures
  return task;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('task timed out after ' + ms + 'ms')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Job queue + pooled contexts (new /api/job, /api/screenshot, /api/fill).
// The old /api/browse and /api/read endpoints keep their own one-at-a-time
// runExclusive() queue and are untouched. Cookies, keys, field values and
// request bodies are never logged anywhere in this section.
// ---------------------------------------------------------------------------
const jobs = new JobQueue({
  // Best-effort push on job completion: when a job finishes ('done') or
  // pauses needing the user ('paused-needs-user'), notify the app via FCM
  // if the job carried an fcmToken. A push failure never fails the job —
  // lib/jobQueue swallows callback errors, and this handler itself also
  // catches everything. No Firestore lookup here (follow-up): the token
  // must come in the job request body for now (see docs/PUSH_NOTIFICATIONS.md).
  onJobEvent: async (event, job) => {
    const token = job && job.params && typeof job.params.fcmToken === 'string'
      ? job.params.fcmToken
      : '';
    if (!token) return; // no device token known — nothing to notify
    const isPaused = event === 'paused-needs-user';
    const title = isPaused
      ? 'Nexus: আপনার সাহায্য দরকার · Needs you'
      : 'Nexus: কাজ শেষ · Job done';
    const body = isPaused
      ? 'কাজটি থেমে গেছে — ' + (job.result && job.result.reason ? job.result.reason : 'আপনার সাহায্য দরকার') + ' · Job ' + job.id.slice(0, 8) + ' paused and needs you.'
      : 'কাজটি শেষ হয়েছে · Job ' + job.id.slice(0, 8) + ' (' + job.type + ') is done.';
    try {
      await sendPush(token, {
        title,
        body,
        data: { jobId: job.id, type: job.type, event, status: job.status },
      });
    } catch (err) {
      // Best-effort only: log (token masked) and move on.
      console.warn('[push] job notify failed for ' + maskToken(token) + ': ' + (err && err.message ? err.message : err));
    }
  },
});
let pool = null;

// Lazily build the pool against the shared Chromium instance (created on
// first new-endpoint use). Reset to null on browser disconnect / shutdown
// (see getBrowser / closeBrowser) so a fresh pool is built next time.
async function getPool() {
  const b = await getBrowser();
  if (!pool) pool = new ContextPool(b, {
    maxContexts: 4,
    minFreeMemMB: 150,
    // Stealth desktop fingerprint at context level, so pooled contexts
    // carry the same UA/locale/timezone as one-off contexts (see
    // lib/stealth.js). applyStealth(page) still covers viewport +
    // init script on every page. The UA version is built from the
    // real launched Chromium (browser.version()) so it can never
    // disagree with the engine.
    newContextOptions: {
      userAgent: buildDesktopUserAgent(chromeVersion),
      locale: LOCALE,
      timezoneId: TIMEZONE_ID,
      viewport: { ...VIEWPORT },
    },
  });
  return pool;
}

// ---------------------------------------------------------------------------
// Live browser sessions (Muse-like live tab, lib/liveSessions.js).
// One session = one pooled context + one page, held open across calls.
// Created lazily here because getPool/isHttpUrl/applyStealth are the
// manager's dependencies; isHttpUrl is a hoisted function declaration
// below, so passing it here is safe.
// ---------------------------------------------------------------------------
const live = new LiveSessionManager({
  getPool,
  applyStealth,
  applyCookies,
  getStoredCookies: () => [...googleCookies.getAll(), ...siteCookies.getAll()],
  isHttpUrl,
});

const JOB_TYPES = new Set(['browse', 'read', 'screenshot', 'fill', 'download', 'aistudio-build', 'mini-agent']);
const INVALID_URL_BN_EN = 'সঠিক URL দিন — http:// বা https:// দিয়ে শুরু হতে হবে · Invalid URL — must start with http:// or https://';
const INVALID_JOB_TYPE_BN_EN = 'অজানা কাজের ধরন — browse, read, screenshot, fill বা download হতে হবে · Unknown job type — must be browse, read, screenshot, fill, or download';
const JOB_NOT_FOUND_BN_EN = 'কাজটি পাওয়া যায়নি · Job not found';
const JOB_NOT_PAUSED_BN_EN = 'এই কাজটি থেমে নেই — শুধু থেমে থাকা কাজ আবার শুরু করা যায় · Job is not paused — only a paused-needs-user job can be resumed';
const CAPTCHA_PAUSE_BN_EN = 'ক্যাপচা যাচাই দরকার — আপনার ব্রাউজারে যাচাইটি সম্পূর্ণ করুন · CAPTCHA verification needed — please complete it in your browser';
const SYNC_TIMEOUT_BN_EN = 'সময় শেষ — ৬০ সেকেন্ড পেরিয়ে গেছে · Timed out after 60 seconds';
const INVALID_FIELDS_BN_EN = 'fields একটি অ্যারে হতে হবে · fields must be an array';
const INVALID_PROMPT_BN_EN = 'প্রম্পট দরকার — খালি নয়, সর্বোচ্চ ৮০০০ অক্ষর · prompt is required — non-empty string, max 8000 characters';
const INVALID_COOKIES_BN_EN = 'cookies একটি অ্যারে হতে হবে · cookies must be an array';
const INVALID_MAX_MINUTES_BN_EN = 'maxMinutes একটি সংখ্যা হতে হবে · maxMinutes must be a number';
const INVALID_FCM_TOKEN_BN_EN = 'fcmToken একটি স্ট্রিং হতে হবে · fcmToken must be a string';
const INVALID_SEARCH_QUERY_BN_EN = 'খোঁজার কথা দিন — খালি নয়, সর্বোচ্চ ৫০০ অক্ষর · q is required — a non-empty string, max 500 characters';
const JOB_ALREADY_TERMINAL_BN_EN = 'কাজটি ইতিমধ্যে শেষ হয়ে গেছে — বাতিল করা যাবে না · Job is already finished — it cannot be cancelled';

function isHttpUrl(u) {
  if (typeof u !== 'string' || !u) return false;
  try {
    const parsed = new URL(u);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

// Validate a caller-requested screenshot viewport. Integers only, inside
// sane bounds; anything else returns null so the caller falls back to
// the default viewport. Used by POST /api/screenshot — the site's 360px
// mobile visual-QA check asks for { width: 360, height: 800 }.
function normalizeViewport(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const width = v.width;
  const height = v.height;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width < 320 || width > 1920 || height < 480 || height > 2160) return null;
  return { width, height };
}

// Cheap CAPTCHA / bot-challenge sniff: page title + a short slice of the
// visible body text. Runs after navigation, before any result is stored.
const CHALLENGE_TITLE_RE = /captcha|verify you are human|are you a robot|just a moment|attention required|checking your browser/i;
const CHALLENGE_BODY_RE = /captcha|verify you are human|are you a robot/i;

async function isChallengePage(page) {
  try {
    const title = await page.title().catch(() => '');
    if (title && CHALLENGE_TITLE_RE.test(title)) return true;
  } catch (_) { /* ignore */ }
  try {
    const snippet = await page.evaluate(
      () => (document.body ? (document.body.innerText || '') : '').slice(0, 3000),
    ).catch(() => '');
    if (snippet && CHALLENGE_BODY_RE.test(snippet)) return true;
  } catch (_) { /* ignore */ }
  return false;
}

// Acquire one pooled context, run fn(context), always release it.
// A pool refusal (cap / low memory) is rethrown with status 429 and the
// module's exact BN+EN message so routes can answer 429 verbatim.
async function runPooled(fn) {
  const p = await getPool();
  let context;
  try {
    context = await p.acquire();
  } catch (err) {
    const e = new Error(err.message);
    e.status = 429;
    throw e;
  }
  try {
    return await fn(context);
  } finally {
    await p.release(context);
  }
}

// One job's browser work, inside a pooled context. Calls jobs.pauseJob()
// (and stops, returning null) when a CAPTCHA / challenge page is found;
// runJob() keeps the paused status instead of marking the job done/failed.
async function executeJobTask(job, update) {
  const p = job.params || {};
  const pPool = await getPool();
  let context;
  try {
    context = await pPool.acquire();
    await applyCookies(context, p.cookies);
    const page = await context.newPage();
    await applyStealth(page);

    if (p.type === 'download') {
      update('ডাউনলোড হচ্ছে · Downloading…', 20);
      const dl = await captureDownload(page, p.url, {});
      if (dl && dl.notAFile && (await isChallengePage(page))) {
        jobs.pauseJob(job.id, CAPTCHA_PAUSE_BN_EN, p.url);
        return null;
      }
      const cookies = await harvestCookies(context).catch(() => []);
      return { ...dl, cookies };
    }

    update('পৃষ্ঠা খোলা হচ্ছে · Opening page…', 10);
    await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_DEFAULT });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    if (await isChallengePage(page)) {
      jobs.pauseJob(job.id, CAPTCHA_PAUSE_BN_EN, p.url);
      return null;
    }

    let result;
    if (p.type === 'screenshot') {
      update('স্ক্রিনশট নেওয়া হচ্ছে · Taking screenshot…', 60);
      result = await takeSmallScreenshot(page, { selector: p.selector, clip: p.clip });
    } else if (p.type === 'fill') {
      update('ফর্ম পূরণ করা হচ্ছে · Filling form…', 60);
      result = await fillForm(page, Array.isArray(p.fields) ? p.fields : [], {
        submit: Boolean(p.submit),
        allowPassword: Boolean(p.allowPassword),
        checkoutApproved: Boolean(p.checkoutApproved),
      });
    } else {
      // browse / read — same text-extraction path, inside a pooled context.
      update('পাঠ্য পড়া হচ্ছে · Reading text…', 60);
      const text = await readVisibleText(page);
      const clipped = truncate(text);
      result = {
        text: clipped.text,
        truncated: clipped.truncated,
        title: await page.title().catch(() => ''),
        url: page.url(),
      };
    }
    const cookies = await harvestCookies(context).catch(() => []);
    return { ...result, cookies };
  } finally {
    await pPool.release(context);
  }
}

// Sync (single-request) runners for POST /api/screenshot and /api/fill.
async function runPooledScreenshot(url, opts) {
  return runPooled(async (context) => {
    await applyCookies(context, opts.cookies);
    const page = await context.newPage();
    await applyStealth(page);
    // A caller-requested viewport must be applied AFTER applyStealth
    // (which resets the viewport to 1366x768) and BEFORE goto, or the
    // page lays out at the wrong size. Invalid/absent -> default.
    const viewport = normalizeViewport(opts.viewport);
    if (viewport) {
      await page.setViewportSize(viewport);
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_DEFAULT });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    const shot = await takeSmallScreenshot(page, { selector: opts.selector, clip: opts.clip, viewport });
    const cookies = await harvestCookies(context);
    return { ok: true, url: page.url(), title: await page.title().catch(() => ''), ...shot, cookies };
  });
}

async function runPooledFill(url, opts) {
  return runPooled(async (context) => {
    await applyCookies(context, opts.cookies);
    const page = await context.newPage();
    await applyStealth(page);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_DEFAULT });
    const r = await fillForm(page, opts.fields, {
      submit: Boolean(opts.submit),
      allowPassword: Boolean(opts.allowPassword),
      checkoutApproved: Boolean(opts.checkoutApproved),
    });
    const cookies = await harvestCookies(context);
    return { ok: true, ...r, cookies };
  });
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function requireAuth(req, res, next) {
  if (!API_KEY) {
    return res.status(503).json({ ok: false, error: 'server misconfigured: BROWSER_WORKER_KEY is not set' });
  }
  const key = req.header('x-api-key');
  if (!key || key !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  next();
}

// ---------------------------------------------------------------------------
// Step execution
// ---------------------------------------------------------------------------
async function readVisibleText(page) {
  const text = await page.evaluate(() => (document.body ? document.body.innerText : ''));
  return (text || '').trim();
}

function truncate(text) {
  if (text.length <= MAX_TEXT_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_TEXT_CHARS), truncated: true };
}

async function runSteps(page, steps) {
  let lastText = null;
  let screenshotBase64 = null;

  for (const step of steps || []) {
    const timeout = step.timeoutMs || STEP_TIMEOUT_DEFAULT;
    switch (step.action) {
      case 'goto':
        await page.goto(step.url || step.text, { waitUntil: 'domcontentloaded', timeout });
        break;
      case 'click':
        await page.click(step.selector, { timeout });
        break;
      case 'type':
        // fill = clear + type (dispatches real input events, works for React forms)
        await page.fill(step.selector, step.text || '', { timeout });
        break;
      case 'select': {
        try {
          await page.selectOption(step.selector, step.text, { timeout });
        } catch (_) {
          await page.selectOption(step.selector, { label: step.text }, { timeout });
        }
        break;
      }
      case 'wait':
        if (step.selector) {
          await page.waitForSelector(step.selector, { timeout });
        } else {
          await page.waitForTimeout(Math.min(step.timeoutMs || 1000, 30000));
        }
        break;
      case 'readText':
        lastText = await readVisibleText(page);
        break;
      case 'screenshot': {
        const buf = await page.screenshot({ type: 'png' });
        screenshotBase64 = buf.toString('base64');
        break;
      }
      default:
        throw new Error('unknown step action: ' + step.action);
    }
  }
  return { lastText, screenshotBase64 };
}

async function runBrowse(url, steps, task, cookies) {
  const b = await getBrowser();
  const context = await b.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    // Shared Google login: the phone stores the Google session cookies
    // encrypted and sends them per request; the server keeps nothing
    // after the context closes (see lib/sessions.js). Cookies need a
    // domain — applyCookies silently skips domain-less entries.
    await applyCookies(context, cookies);
    const page = await context.newPage();
    const targetUrl = url || extractUrlFromTask(task);
    if (targetUrl) {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_DEFAULT });
    }
    const { lastText, screenshotBase64 } = await runSteps(page, steps);
    const text = lastText !== null ? lastText : await readVisibleText(page);
    const clipped = truncate(text);
    const out = {
      ok: true,
      url: page.url(),
      title: await page.title().catch(() => ''),
      text: clipped.text,
      truncated: clipped.truncated,
      result: clipped.text,
    };
    if (typeof task === 'string' && task) out.task = task;
    if (screenshotBase64) out.screenshotBase64 = screenshotBase64;
    // Return the refreshed session cookies so the phone can store them
    // back (same shape as the /api/job result).
    out.cookies = await harvestCookies(context).catch(() => []);
    return out;
  } finally {
    await context.close().catch(() => {});
  }
}

// First http(s) URL mentioned inside a task string, or null. Lets a
// task-only call (no url field) name its own page, e.g. translate and
// free-chat tasks that carry "Page: https://...".
function extractUrlFromTask(task) {
  if (typeof task !== 'string') return null;
  const m = task.match(/https?:\/\/[^\s"'<>]+/);
  return m ? m[0] : null;
}

async function runRead(url) {
  const b = await getBrowser();
  const context = await b.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_DEFAULT });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    const text = await readVisibleText(page);
    const clipped = truncate(text);
    return {
      ok: true,
      url: page.url(),
      title: await page.title().catch(() => ''),
      text: clipped.text,
      truncated: clipped.truncated,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Moli first leg for reads (lib/moli.js). Moli renders the page and dumps
// Markdown at ~40 MB RSS — far lighter than a Chromium launch on the
// 512 MB free tier — so /api/read tries it first. ANY Moli failure
// (binary missing, timeout, empty output, non-zero exit) falls through
// to the Chromium read; the response `provider` field says which engine
// actually served the page ('moli' | 'chromium' | 'chromium-fallback').
// Moli NEVER runs concurrently with Chromium: both legs run inside the
// same runExclusive() queue. Moli is never used for live sessions,
// logins, or Cloudflare pages — those stay Chromium-only in
// /api/browse, /api/job and /api/live, and Moli has no cookie-import
// path (its fetch takes no session cookies).
// ---------------------------------------------------------------------------
async function runMoliFetch(url, allowFallback) {
  try {
    // Keep Moli's own deadline comfortably inside TASK_TIMEOUT_MS so
    // the withTimeout() wrapper still has room to report a failure.
    const timeoutMs = Math.max(5000, Math.min(TASK_TIMEOUT_MS - 5000, 25000));
    const { markdown } = await fetchMoli(url, { timeoutMs });
    const clipped = truncate(markdown.trim());
    return {
      ok: true,
      url,
      title: '',
      text: clipped.text,
      truncated: clipped.truncated,
      provider: 'moli',
    };
  } catch (err) {
    if (!allowFallback) {
      err.status = 502;
      throw err;
    }
    console.warn('[moli] fetch failed, falling back to Chromium: ' + err.message);
    const result = await runRead(url);
    return { ...result, provider: 'chromium-fallback' };
  }
}

// ---------------------------------------------------------------------------
// GitHub App support
//
//  1. GitHub sends installation events to POST /github/webhook. The HMAC
//     SHA-256 signature (x-hub-signature-256) is verified against
//     GITHUB_WEBHOOK_SECRET over the raw request body.
//  2. Records live in memory and in github-installations.json (runtime
//     state file, written on every event). Railway/Render filesystems are
//     ephemeral without a volume, so the file is a convenience, not a
//     guarantee — the app should treat an empty list as "unknown", not
//     "no installations".
//  3. POST /api/github/installation-token mints a short-lived installation
//     access token (GitHub expires these within ~1 hour) by signing a JWT
//     (RS256, max 10 min lifetime) and exchanging it at api.github.com.
// ---------------------------------------------------------------------------
const GITHUB_STATE_FILE = path.join(__dirname, 'github-installations.json');
const MAX_RECENT_EVENTS = 50;

// installationId (string) -> { installationId, account, repositories, status, updatedAt, lastEvent }
const installations = new Map();
let recentEvents = [];

function loadInstallations() {
  try {
    if (!fs.existsSync(GITHUB_STATE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(GITHUB_STATE_FILE, 'utf8'));
    if (Array.isArray(data.installations)) {
      for (const rec of data.installations) {
        if (rec && rec.installationId) installations.set(String(rec.installationId), rec);
      }
    }
    if (Array.isArray(data.recentEvents)) recentEvents = data.recentEvents.slice(0, MAX_RECENT_EVENTS);
  } catch (err) {
    console.warn('could not load GitHub installation state:', err.message);
  }
}

function saveInstallations() {
  try {
    const tmp = GITHUB_STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ installations: [...installations.values()], recentEvents }, null, 2));
    fs.renameSync(tmp, GITHUB_STATE_FILE);
  } catch (err) {
    console.warn('could not save GitHub installation state:', err.message);
  }
}

loadInstallations();

function recordEvent(type, installationId, detail) {
  recentEvents.unshift({
    type,
    installationId: installationId != null ? String(installationId) : null,
    detail: detail || null,
    at: new Date().toISOString(),
  });
  if (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.length = MAX_RECENT_EVENTS;
}

function repoNames(repos) {
  if (!Array.isArray(repos)) return [];
  return repos.map((r) => (typeof r === 'string' ? r : r.full_name || r.name)).filter(Boolean);
}

function upsertInstallation(payload, eventType) {
  const inst = payload.installation;
  if (!inst || inst.id == null) return null;
  const id = String(inst.id);
  const existing = installations.get(id) || { installationId: id, repositories: [], status: 'active' };
  if (inst.account) {
    existing.account = { id: inst.account.id, login: inst.account.login, type: inst.account.type };
  }
  if (Array.isArray(payload.repositories)) existing.repositories = repoNames(payload.repositories);
  existing.status = 'active';
  existing.updatedAt = new Date().toISOString();
  existing.lastEvent = eventType;
  installations.set(id, existing);
  return existing;
}

// -- Webhook signature (HMAC SHA-256 over the raw body, timing-safe) --------
function verifyGitHubSignature(req) {
  const signature = req.header('x-hub-signature-256') || '';
  if (!signature.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', GITHUB_WEBHOOK_SECRET)
    .update(req.rawBody || Buffer.alloc(0)).digest('hex');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// -- GitHub App JWT (RS256, issued 60s in the past, valid 9 minutes) ---------
function buildGitHubAppJwt() {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const data = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iat: now - 60, exp: now + 540, iss: GITHUB_APP_ID });
  const sig = crypto.sign('RSA-SHA256', Buffer.from(data), GITHUB_APP_PRIVATE_KEY);
  return data + '.' + sig.toString('base64url');
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'nexus-browser-worker',
    endpoints: ['GET /health', 'POST /api/browse', 'POST /api/read', 'POST /api/moli/fetch', 'POST /api/search', 'POST /api/job', 'GET /api/job/:id', 'GET /api/jobs', 'POST /api/job/:id/resume', 'POST /api/job/:id/cancel', 'POST /api/agent/build', 'POST /api/agent/mini', 'GET /api/opencode/status', 'POST /api/opencode/run', 'POST /api/screenshot', 'POST /api/fill', 'POST /api/live/start', 'GET /api/live', 'GET /api/live/:id', 'GET /api/live/:id/history', 'GET /api/live/:id/frame', 'GET /api/live/:id/snapshot', 'POST /api/live/:id/input', 'POST /api/live/:id/action', 'POST /api/live/:id/upload', 'GET /api/live/:id/downloads', 'GET /api/live/:id/downloads/:downloadId', 'POST /api/live/:id/pause', 'POST /api/live/:id/close', 'POST /api/live/google-cookies', 'GET /api/live/google-cookies', 'DELETE /api/live/google-cookies', 'POST /api/live/site-cookies', 'GET /api/live/site-cookies', 'DELETE /api/live/site-cookies', 'POST /api/live/:id/cookies', 'GET /api/live/:id/cookies', 'GET /api/live/:id/popups', 'GET /api/live/:id/permissions', 'POST /api/live/:id/permissions', 'WS /api/live/:id/stream', 'POST /github/webhook', 'POST /api/github/installation-token', 'GET /api/github/installations', 'POST /api/notify'],
  });
});

app.get('/health', async (req, res) => {
  // Moli status is cached 60 s in lib/moli.js, so this never spawns
  // moli per health-check; a missing binary just reports unavailable.
  const moli = await getMoliStatus().catch(() => ({ available: false, version: null }));
  res.json({
    ok: true,
    status: 'up',
    browser: browser ? 'ready' : 'idle',
    moli: moli.available ? 'available' : 'unavailable',
    moliVersion: moli.version || null,
    queuedTasks: queueLength,
    liveSessions: live.count(),
    uptimeSec: Math.floor(process.uptime()),
  });
});

app.post('/api/browse', requireAuth, async (req, res) => {
  const { url, steps, task, cookies } = req.body || {};
  if (task !== undefined && typeof task !== 'string') {
    return res.status(400).json({ ok: false, error: 'task must be a string' });
  }
  if (typeof task === 'string' && task.length > MAX_TASK_CHARS) {
    return res.status(400).json({ ok: false, error: 'task must be at most 4000 characters' });
  }
  const hasGoto = Array.isArray(steps) && steps.some((s) => s && s.action === 'goto');
  const taskUrl = extractUrlFromTask(task);
  // The app's reachability check posts {"task": "ping"} with no url.
  // Answer it without launching a browser.
  if (typeof task === 'string' && task.trim() === 'ping' && !url && !hasGoto && !taskUrl) {
    return res.json({ ok: true, task: 'ping', result: 'pong', text: 'pong' });
  }
  if (!url && !hasGoto && !taskUrl) {
    return res.status(400).json({ ok: false, error: 'url, a goto step, or a task containing a URL is required' });
  }
  if (steps !== undefined && !Array.isArray(steps)) {
    return res.status(400).json({ ok: false, error: 'steps must be an array' });
  }
  if (cookies !== undefined && !Array.isArray(cookies)) {
    return res.status(400).json({ ok: false, error: 'cookies must be an array' });
  }
  try {
    const result = await runExclusive(() => withTimeout(runBrowse(url, steps, task, cookies), TASK_TIMEOUT_MS));
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.post('/api/read', requireAuth, async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ ok: false, error: 'url is required' });
  }
  try {
    const result = await runExclusive(() => withTimeout((async () => {
      // Read chain, lightest first, all inside the same one-at-a-time
      // queue so Moli and Chromium never run concurrently in 512 MB:
      // Moli (local binary, ~40 MB RSS) -> Jina Reader (plain fetch,
      // no browser, free tier) -> Chromium read. Callers see the same
      // shape plus `provider` ('moli' | 'jina' | 'browser').
      try {
        return await runMoliFetch(url, false);
      } catch (moliErr) {
        console.warn('[read] moli failed (' + (moliErr && moliErr.message ? moliErr.message : moliErr) + '), trying jina');
      }
      try {
        const jina = await fetchRead(url);
        const clipped = truncate(jina.text);
        return {
          ok: true,
          url,
          title: jina.title,
          text: clipped.text,
          truncated: clipped.truncated,
          provider: 'jina',
        };
      } catch (err) {
        console.warn('[read] jina failed (' + (err && err.message ? err.message : err) + '), falling back to browser');
        const browser = await runRead(url);
        return { ...browser, provider: 'browser' };
      }
    })(), TASK_TIMEOUT_MS));
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

// Moli-only fetch: POST /api/moli/fetch {url, fallback?} ->
// {ok, url, title, text, truncated, provider}.
// Moli renders the page and returns Markdown; on any Moli failure it
// falls back to the Chromium read (provider 'chromium-fallback')
// unless the caller passes {fallback: false}, in which case a Moli
// failure answers 502. Same runExclusive() queue as /api/read, so
// Moli and Chromium never run concurrently in 512 MB.
app.post('/api/moli/fetch', requireAuth, async (req, res) => {
  const { url, fallback } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ ok: false, error: 'url is required' });
  }
  if (fallback !== undefined && typeof fallback !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'fallback must be a boolean' });
  }
  try {
    const result = await runExclusive(() => withTimeout(runMoliFetch(url, fallback !== false), TASK_TIMEOUT_MS));
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

// ---------------------------------------------------------------------------
// Web search: Google Custom Search (free 100/day) + DuckDuckGo fallback.
// POST /api/search {q} -> {ok, provider, results, quotaRemaining}.
// lib/search.js tries Google first; on any Google failure, on quota
// exhaustion, or when the CSE keys are unset, it falls back to the
// DuckDuckGo HTML endpoint (plain HTTP, no browser). The CSE key is
// never logged or returned — lib/search.js logs only the provider,
// the HTTP status and the remaining quota. On total failure (both
// providers down) this answers 502 and the app falls back to opening
// the DuckDuckGo search URL in the browser worker (unchanged path).
// ---------------------------------------------------------------------------
app.post('/api/search', requireAuth, async (req, res) => {
  const q = (req.body || {}).q;
  if (typeof q !== 'string' || !q.trim() || q.trim().length > 500) {
    return res.status(400).json({ ok: false, error: INVALID_SEARCH_QUERY_BN_EN });
  }
  try {
    const result = await searchWeb(q.trim());
    res.json({ ok: true, ...result });
  } catch (_) {
    res.status(502).json({ ok: false, error: 'খোঁজা যায়নি — Google ও DuckDuckGo দুটোই সাড়া দেয়নি · Search failed — both Google and DuckDuckGo are unreachable' });
  }
});

// ---------------------------------------------------------------------------
// Job queue + pooled-context endpoints (new; old endpoints above untouched).
// Error responses here are JSON { error: "<BN+EN string>" }.
// ---------------------------------------------------------------------------

function createJob(req, res) {
  const body = req.body || {};
  const { type, url } = body;
  if (!JOB_TYPES.has(type)) {
    return res.status(400).json({ error: INVALID_JOB_TYPE_BN_EN });
  }
  if (!isHttpUrl(url)) {
    return res.status(400).json({ error: INVALID_URL_BN_EN });
  }
  if (type === 'fill' && !Array.isArray(body.fields)) {
    return res.status(400).json({ error: INVALID_FIELDS_BN_EN });
  }
  const jobId = jobs.createJob(type, {
    type,
    url,
    selector: body.selector,
    clip: body.clip,
    fields: body.fields,
    submit: body.submit,
    allowPassword: body.allowPassword,
    checkoutApproved: body.checkoutApproved,
    cookies: body.cookies,
    // Optional FCM device token: when the job finishes or pauses needing
    // the user, the server sends a push to this token (lib/push.js).
    // Stored in params only — never logged, never in publicJob() output.
    fcmToken: typeof body.fcmToken === 'string' ? body.fcmToken : undefined,
  });
  if (!jobId) {
    return res.status(429).json({ error: TOO_MANY_JOBS_BN_EN });
  }
  const job = jobs.getJob(jobId);
  // Fire and forget: the app polls GET /api/job/:id for the result.
  jobs.runJob(job, (j, update) => executeJobTask(j, update)).catch(() => {});
  return res.status(202).json({ jobId });
}

app.post('/api/job', requireAuth, createJob);
app.post('/api/jobs', requireAuth, createJob);

function getJob(req, res) {
  const job = jobs.publicJob(req.params.id);
  if (!job) return res.status(404).json({ error: JOB_NOT_FOUND_BN_EN });
  delete job._runId; // internal run guard — not part of the public view
  delete job._cancelled; // internal cancel flag — not part of the public view
  jobs.markFetched(req.params.id);
  return res.json(job);
}

app.get('/api/job/:id', requireAuth, getJob);
app.get('/api/jobs/:id', requireAuth, getJob);

app.get('/api/jobs', requireAuth, (req, res) => {
  res.json({ ok: true, jobs: jobs.listJobs() });
});

function resumeJob(req, res) {
  const job = jobs.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: JOB_NOT_FOUND_BN_EN });
  const resumed = jobs.resumeJob(req.params.id);
  if (!resumed) return res.status(400).json({ error: JOB_NOT_PAUSED_BN_EN });
  const freshCookies = (req.body || {}).cookies;
  if (Array.isArray(freshCookies)) resumed.params.cookies = freshCookies;
  // A resumed job may carry a fresh FCM token (device token can rotate).
  if (typeof (req.body || {}).fcmToken === 'string') resumed.params.fcmToken = req.body.fcmToken;
  jobs.runJob(resumed, (j, update) => executeJobTask(j, update)).catch(() => {});
  return res.json({ ok: true, status: resumed.status });
}

app.post('/api/job/:id/resume', requireAuth, resumeJob);
app.post('/api/jobs/:id/resume', requireAuth, resumeJob);

// ---------------------------------------------------------------------------
// AI Studio build agent (server-side, lib/aistudio-agent.js).
// POST /api/agent/build creates a long 'aistudio-build' job that drives an
// AI Studio build end-to-end (open page, paste prompt, click Build, wait,
// fix errors, return the result). The agent runs on its OWN dedicated LLM
// keys (BROWSER_AGENT_GEMINI_KEY, BROWSER_AGENT_OPENROUTER_KEY) — never
// the chat agents' keys and never Groq — so one agent's quota running out
// never stops the others. No 503 here when that key is unconfigured: the
// job itself finishes fast with status 'not-configured', so the app (and
// the dry-run check) sees a clear job record instead of a bare error.
// ---------------------------------------------------------------------------
const AGENT_BUILD_DEFAULT_URL = 'https://aistudio.google.com/';
const AGENT_BUILD_MAX_PROMPT_CHARS = 8000;

function createAgentBuild(req, res) {
  const body = req.body || {};
  const { prompt, url, cookies, maxMinutes, fcmToken } = body;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > AGENT_BUILD_MAX_PROMPT_CHARS) {
    return res.status(400).json({ error: INVALID_PROMPT_BN_EN });
  }
  const targetUrl = url === undefined ? AGENT_BUILD_DEFAULT_URL : url;
  if (!isHttpUrl(targetUrl)) {
    return res.status(400).json({ error: INVALID_URL_BN_EN });
  }
  if (cookies !== undefined && !Array.isArray(cookies)) {
    return res.status(400).json({ error: INVALID_COOKIES_BN_EN });
  }
  if (maxMinutes !== undefined && (typeof maxMinutes !== 'number' || Number.isNaN(maxMinutes))) {
    return res.status(400).json({ error: INVALID_MAX_MINUTES_BN_EN });
  }
  if (fcmToken !== undefined && typeof fcmToken !== 'string') {
    return res.status(400).json({ error: INVALID_FCM_TOKEN_BN_EN });
  }
  const minutes = maxMinutes === undefined
    ? 10
    : Math.max(1, Math.min(20, Math.floor(maxMinutes)));
  const jobId = jobs.createJob('aistudio-build', {
    type: 'aistudio-build',
    prompt,
    url: targetUrl,
    cookies,
    maxMinutes: minutes,
    fcmToken: typeof fcmToken === 'string' ? fcmToken : undefined,
    // Per-job timeout: the build window plus 2 minutes of agent overhead.
    timeoutMs: minutes * 60 * 1000 + 120000,
  });
  if (!jobId) {
    return res.status(429).json({ error: TOO_MANY_JOBS_BN_EN });
  }
  const job = jobs.getJob(jobId);
  // Fire and forget: the app polls GET /api/job/:id for the result.
  jobs.runJob(job, (j, update) => runAiStudioBuild(j, update, {
    getPool,
    applyCookies,
    harvestCookies,
    applyStealth,
    takeSmallScreenshot,
    isChallengePage,
  })).catch(() => {});
  return res.status(202).json({ jobId });
}

app.post('/api/agent/build', requireAuth, createAgentBuild);

// ---------------------------------------------------------------------------
// OpenCode (lib/opencode.js) — headless coding agent as a thin client.
//   GET  /api/opencode/status -> {ok, installed, version, pin, running,
//                                 configured, providers:{gemini,groq,
//                                 openrouter}, port, hostname, workDir}
//   POST /api/opencode/run {prompt, model?, title?}
//        -> {ok, sessionId, text, model}
// The inner `opencode serve` (127.0.0.1:4096, Basic auth with the
// worker key) is started lazily on the first run and only when a
// provider key is configured; without the binary it answers 503
// 'not installed', without keys 503 'not configured'. The run goes
// through the same one-at-a-time runExclusive() queue as browsing
// (free-tier RAM) and is capped at OPENCODE_RUN_TIMEOUT_MS.
// `model` is an optional 'provider/model' string, e.g.
// 'google/gemini-2.5-flash'; when omitted and Gemini is configured,
// lib/opencode.js defaults to 'google/gemini-flash-lite-latest'
// (opencode's own Google default is the gemini-3-pro-image IMAGE
// model, which cannot do coding work). NOTE: opencode 1.19.6's
// Google catalog has no plain 'gemini-3.1-flash-lite' text model (it has
// gemini-flash-lite-latest / gemini-3.5-flash-lite), so do NOT send
// the site's default model id here — omit `model` or send one from
// GET /config/providers of a running server. Provider errors surface
// as 502 with the provider's message; keys are never logged or
// returned (status reports booleans only). All runs share one work
// directory and can read/write files inside it — that is the point
// of a coding agent; the directory is OPENCODE_WORK_DIR (default
// <tmpdir>/opencode-work) and is ephemeral on free hosts.
// ---------------------------------------------------------------------------
app.get('/api/opencode/status', requireAuth, async (req, res) => {
  try {
    res.json({ ok: true, ...(await opencodeStatus()) });
  } catch (err) {
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.post('/api/opencode/run', requireAuth, async (req, res) => {
  const body = req.body || {};
  const { prompt, model, title } = body;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > OPENCODE_MAX_PROMPT_CHARS) {
    return res.status(400).json({ ok: false, error: 'prompt is required — non-empty string, max ' + OPENCODE_MAX_PROMPT_CHARS + ' characters' });
  }
  if (model !== undefined && (typeof model !== 'string' || !OPENCODE_MODEL_RE.test(model))) {
    return res.status(400).json({ ok: false, error: "model must be a 'provider/model' string, e.g. 'google/gemini-2.5-flash'" });
  }
  if (title !== undefined && (typeof title !== 'string' || title.length > OPENCODE_MAX_TITLE_CHARS)) {
    return res.status(400).json({ ok: false, error: 'title must be a string, max ' + OPENCODE_MAX_TITLE_CHARS + ' characters' });
  }
  if (!opencodeInstalled()) {
    return res.status(503).json({ ok: false, error: 'opencode is not installed on this worker — opencode-ai@1.19.6 is installed by the Dockerfile; redeploy to install it' });
  }
  if (!opencodeConfigured()) {
    return res.status(503).json({ ok: false, error: 'opencode has no provider key configured — set GEMINI_API_KEYS, GROQ_API_KEYS or OPENROUTER_API_KEYS on the worker (env vars, first key of each list is used)' });
  }
  try {
    const result = await runExclusive(() => withTimeout(
      runOpencodePrompt({ prompt, model, title }),
      OPENCODE_RUN_TIMEOUT_MS,
    ));
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err && err.message && err.message.indexOf('task timed out') === 0) {
      return res.status(504).json({ ok: false, error: 'opencode run timed out after ' + (OPENCODE_RUN_TIMEOUT_MS / 1000) + 's' });
    }
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

// ---------------------------------------------------------------------------
// Mini bash-tool agent (server-side, lib/mini-agent.js) — a port of the
// DESIGN of SWE-agent/mini-swe-agent: one tool (bash), linear history,
// stateless per-action exec, COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT as the
// completion signal, step / wall-time / format-error stop conditions.
// POST /api/agent/mini creates a long 'mini-agent' job, same pattern as
// /api/agent/build above: same dedicated LLM keys, same 202 + poll flow.
// No 503 when the key is unconfigured: the job itself finishes fast
// with status 'not-configured', so the app sees a clear job record.
// ---------------------------------------------------------------------------
const AGENT_MINI_MAX_TASK_CHARS = 8000;

function createAgentMini(req, res) {
  const body = req.body || {};
  const { task, maxMinutes, maxSteps, fcmToken } = body;
  if (typeof task !== 'string' || !task.trim() || task.length > AGENT_MINI_MAX_TASK_CHARS) {
    return res.status(400).json({ error: INVALID_PROMPT_BN_EN });
  }
  if (maxMinutes !== undefined && (typeof maxMinutes !== 'number' || Number.isNaN(maxMinutes))) {
    return res.status(400).json({ error: INVALID_MAX_MINUTES_BN_EN });
  }
  if (maxSteps !== undefined && (typeof maxSteps !== 'number' || Number.isNaN(maxSteps) || maxSteps < 1)) {
    return res.status(400).json({ error: 'maxSteps একটি সংখ্যা হতে হবে (১ বা তার বেশি) · maxSteps must be a number (1 or more)' });
  }
  if (fcmToken !== undefined && typeof fcmToken !== 'string') {
    return res.status(400).json({ error: INVALID_FCM_TOKEN_BN_EN });
  }
  const minutes = maxMinutes === undefined
    ? 10
    : Math.max(1, Math.min(20, Math.floor(maxMinutes)));
  const jobId = jobs.createJob('mini-agent', {
    type: 'mini-agent',
    task,
    maxMinutes: minutes,
    maxSteps: maxSteps === undefined ? 20 : Math.max(1, Math.min(50, Math.floor(maxSteps))),
    fcmToken: typeof fcmToken === 'string' ? fcmToken : undefined,
    // Per-job timeout: the agent window plus 2 minutes of overhead.
    timeoutMs: minutes * 60 * 1000 + 120000,
  });
  if (!jobId) {
    return res.status(429).json({ error: TOO_MANY_JOBS_BN_EN });
  }
  const job = jobs.getJob(jobId);
  // Fire and forget: the app polls GET /api/job/:id for the result.
  jobs.runJob(job, (j, update) => runMiniAgent(j, update)).catch(() => {});
  return res.status(202).json({ jobId });
}

app.post('/api/agent/mini', requireAuth, createAgentMini);

// STOP: cancel a running/queued/paused job. The agent checks
// job._cancelled between steps and stops; runJob() keeps the 'cancelled'
// status instead of marking the job done/failed. No push on cancel.
function cancelJobRoute(req, res) {
  const job = jobs.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: JOB_NOT_FOUND_BN_EN });
  if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
    return res.status(400).json({ error: JOB_ALREADY_TERMINAL_BN_EN });
  }
  jobs.cancelJob(req.params.id);
  return res.json({ ok: true, status: 'cancelled' });
}

app.post('/api/job/:id/cancel', requireAuth, cancelJobRoute);
app.post('/api/jobs/:id/cancel', requireAuth, cancelJobRoute);

// ---------------------------------------------------------------------------
// Push notifications (FCM via Firebase Admin SDK — lib/push.js).
// POST /api/notify { token, title, body, data? } -> { ok: true, messageId }
// Auth: same requireAuth (x-api-key) as every other /api/* endpoint.
// Returns 503 when push is not configured (no FIREBASE_SERVICE_ACCOUNT_JSON),
// 400 on invalid input. The token is never logged in full (masked only).
// ---------------------------------------------------------------------------
const MAX_NOTIFY_TITLE = 200;
const MAX_NOTIFY_BODY = 1000;

app.post('/api/notify', requireAuth, async (req, res) => {
  const body = req.body || {};
  const { token, title, body: text, data } = body;
  if (!token || typeof token !== 'string' || token.length < 10 || token.length > 4096) {
    return res.status(400).json({ ok: false, error: 'token is required (string, 10–4096 chars)' });
  }
  if (!title || typeof title !== 'string' || title.length > MAX_NOTIFY_TITLE) {
    return res.status(400).json({ ok: false, error: 'title is required (string, max ' + MAX_NOTIFY_TITLE + ' chars)' });
  }
  if (!text || typeof text !== 'string' || text.length > MAX_NOTIFY_BODY) {
    return res.status(400).json({ ok: false, error: 'body is required (string, max ' + MAX_NOTIFY_BODY + ' chars)' });
  }
  if (data !== undefined && (typeof data !== 'object' || data === null || Array.isArray(data))) {
    return res.status(400).json({ ok: false, error: 'data must be an object of string values' });
  }
  try {
    const messageId = await sendPush(token, { title, body: text, data });
    return res.json({ ok: true, messageId });
  } catch (err) {
    if (err && err.code === 'PUSH_NOT_CONFIGURED') {
      return res.status(503).json({ ok: false, error: err.message });
    }
    console.warn('[push] /api/notify failed for ' + maskToken(token) + ': ' + (err && err.message ? err.message : err));
    return res.status(502).json({ ok: false, error: 'failed to send push: ' + (err && err.message ? err.message : String(err)) });
  }
});

app.post('/api/screenshot', requireAuth, async (req, res) => {
  const { url, selector, clip, cookies, viewport } = req.body || {};
  if (!isHttpUrl(url)) {
    return res.status(400).json({ error: INVALID_URL_BN_EN });
  }
  try {
    const result = await withTimeout(
      runPooledScreenshot(url, { selector, clip, cookies, viewport }),
      TASK_TIMEOUT_MS,
    );
    res.json(result);
  } catch (err) {
    if (err && err.status === 429) return res.status(429).json({ error: err.message });
    if (err && err.message && err.message.indexOf('task timed out') === 0) {
      return res.status(504).json({ error: SYNC_TIMEOUT_BN_EN });
    }
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

app.post('/api/fill', requireAuth, async (req, res) => {
  const body = req.body || {};
  if (!isHttpUrl(body.url)) {
    return res.status(400).json({ error: INVALID_URL_BN_EN });
  }
  if (!Array.isArray(body.fields)) {
    return res.status(400).json({ error: INVALID_FIELDS_BN_EN });
  }
  try {
    const result = await withTimeout(
      runPooledFill(body.url, {
        fields: body.fields,
        submit: body.submit,
        allowPassword: body.allowPassword,
        checkoutApproved: body.checkoutApproved,
        cookies: body.cookies,
      }),
      TASK_TIMEOUT_MS,
    );
    res.json(result);
  } catch (err) {
    if (err && err.status === 429) return res.status(429).json({ error: err.message });
    if (err && err.message && err.message.indexOf('task timed out') === 0) {
      return res.status(504).json({ error: SYNC_TIMEOUT_BN_EN });
    }
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

// ---------------------------------------------------------------------------
// Live browser sessions — persistent tab for the site's live browser view.
// See lib/liveSessions.js for the session model. Contract:
//   POST /api/live/start {url?, cookies?} -> {ok, sessionId, width, height}
//   GET  /api/live            -> {ok, sessions: [status...]}
//   GET  /api/live/:id        -> session status
//   GET  /api/live/:id/history -> {ok, sessionId, url, canGoBack, canGoForward}
//   GET  /api/live/:id/frame  -> one-shot JPEG (binary, fallback)
//   GET  /api/live/:id/snapshot -> {ok, sessionId, url, title, ariaSnapshot}
//   POST /api/live/:id/input  {type:'mouse'|'key', x, y, button,
//                              clickCount, key, kind, deltaX, deltaY}
//   POST /api/live/:id/action {action:'goto'|'click'|'type'|'press'|
//                              'screenshot'|'evaluate'|'back'|'forward'|
//                              'reload'|'hover'|'viewport'|'pdf'|
//                              'adblock', ...}
//        click/type also accept {ref:'e12'} from an aria snapshot
//        (GET /api/live/:id/snapshot) — x/y and selector still work;
//        a ref that no longer resolves fails with a re-snapshot error.
//   POST /api/live/:id/upload {selector?, fileName, mimeType?, base64}
//        -> sets the file on the page's file input (max 500 KB)
//   GET  /api/live/:id/downloads -> files the tab downloaded
//   GET  /api/live/:id/downloads/:downloadId -> the file bytes
//   POST /api/live/:id/pause  {paused: true|false}
//   POST /api/live/:id/close  -> closes the session
//   POST /api/live/google-cookies {cookies:[...]} or {cookiesText:"..."} -> import Google sign-in cookies (docs/GOOGLE_SIGNIN.md)
//   GET  /api/live/google-cookies -> {ok, stored, domains} (counts only, never values)
//   DELETE /api/live/google-cookies -> clears the server store
//   POST /api/live/site-cookies {cookies:[...]} or {cookiesText:"..."} -> import sign-in cookies for ANY site (docs/SITE_COOKIES.md)
//   GET  /api/live/site-cookies -> {ok, stored, domains} (counts only, never values)
//   DELETE /api/live/site-cookies -> clears the server store
//   POST /api/live/:id/cookies {cookies:[...]} -> inject into a live session
//   GET  /api/live/:id/cookies -> harvest the session's cookies
//   GET  /api/live/:id/popups -> popups this tab adopted ({sessionId, url, title} each)
//   GET  /api/live/:id/permissions -> pending permission requests ({id, type, origin} each)
//   POST /api/live/:id/permissions {requestId, allow} -> answer one request
//        (allow grants the context permission for the request's origin,
//        then lets the stashed call through; deny rejects it — the page
//        never hangs either way; unknown ids 404)
//   WS   /api/live/:id/stream?key=<BROWSER_WORKER_KEY>
//        -> {"type":"hello",...} then {"type":"frame","data":"<base64 jpeg>"}
//        (browsers cannot set a header on a WebSocket handshake, so the
//        same key travels as the `key` query param here — same value,
//        same check, never logged).
// Pause semantics: while paused, /action is rejected (409) so agent
// steps and user input never race; /input is always allowed — that is
// the user's takeover path. The site sets paused on Take over and
// clears it on Give back.
// ---------------------------------------------------------------------------
const LIVE_NOT_FOUND = 'live session not found';

function getLiveSession(req, res) {
  const session = live.get(req.params.id);
  if (!session) {
    res.status(404).json({ ok: false, error: LIVE_NOT_FOUND });
    return null;
  }
  return session;
}

app.post('/api/live/start', requireAuth, async (req, res) => {
  const url = (req.body || {}).url;
  if (url !== undefined && typeof url !== 'string') {
    return res.status(400).json({ ok: false, error: 'url must be a string' });
  }
  const cookies = (req.body || {}).cookies;
  if (cookies !== undefined && !Array.isArray(cookies)) {
    return res.status(400).json({ ok: false, error: 'cookies must be an array' });
  }
  try {
    const session = await live.create(url, { cookies });
    res.json({ ok: true, sessionId: session.id, width: session.width, height: session.height });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

// -- Google sign-in cookies for live sessions ------------------------------
// Google refuses sign-in from the worker's headless Chromium
// ("Couldn't sign you in — This browser or app may not be secure").
// Importing the user's own signed-in Google cookies (exported from
// his own Chrome) is the reliable path: the live session is already
// signed in, so no password is ever typed. See docs/GOOGLE_SIGNIN.md.
// Cookie VALUES are never logged and never returned by the status
// endpoints below — only counts and domain names. Passwords are
// never accepted here.
//   POST   /api/live/google-cookies {cookies:[...]} or {cookiesText:"..."} (Netscape cookies.txt)
//   GET    /api/live/google-cookies -> {ok, stored, domains}
//   DELETE /api/live/google-cookies -> clears the server store
//   POST   /api/live/:id/cookies {cookies:[...]} -> inject into a live session
//   GET    /api/live/:id/cookies -> harvest the session's current cookies
//        (authenticated app channel, same as /api/job responses — the
//        phone refreshes its encrypted stored copy from this).
app.post('/api/live/google-cookies', requireAuth, async (req, res) => {
  const body = req.body || {};
  let cookies;
  if (Array.isArray(body.cookies)) {
    cookies = body.cookies;
  } else if (typeof body.cookiesText === 'string') {
    cookies = googleCookies.parseNetscapeCookies(body.cookiesText);
  } else {
    return res.status(400).json({ ok: false, error: 'cookies (array) or cookiesText (Netscape cookies.txt) is required' });
  }
  const kept = googleCookies.set(cookies);
  res.json({ ok: true, stored: kept.length, domains: googleCookies.domains() });
});

app.get('/api/live/google-cookies', requireAuth, (req, res) => {
  res.json({ ok: true, stored: googleCookies.count(), domains: googleCookies.domains() });
});

app.delete('/api/live/google-cookies', requireAuth, (req, res) => {
  googleCookies.clear();
  res.json({ ok: true, cleared: true, stored: 0 });
});

// -- All-sites sign-in cookies for live sessions (Phase 4) -----------------
// Same flow as the Google store above, without the Google-only filter:
// the user signs in to ANY site in his own Chrome, exports cookies.txt
// and imports it here; the stored cookies are auto-applied to every new
// live session before navigation (alongside the Google cookies), so the
// site opens already signed in. Same security rules: cookie VALUES are
// never logged and never returned by the status endpoints — only counts
// and domain names. Passwords are never accepted here.
//   POST   /api/live/site-cookies {cookies:[...]} or {cookiesText:"..."} (Netscape cookies.txt)
//   GET    /api/live/site-cookies -> {ok, stored, domains}
//   DELETE /api/live/site-cookies -> clears the server store
app.post('/api/live/site-cookies', requireAuth, async (req, res) => {
  const body = req.body || {};
  let cookies;
  if (Array.isArray(body.cookies)) {
    cookies = body.cookies;
  } else if (typeof body.cookiesText === 'string') {
    cookies = googleCookies.parseNetscapeCookies(body.cookiesText);
  } else {
    return res.status(400).json({ ok: false, error: 'cookies (array) or cookiesText (Netscape cookies.txt) is required' });
  }
  const kept = siteCookies.set(cookies);
  res.json({ ok: true, stored: kept.length, domains: siteCookies.domains() });
});

app.get('/api/live/site-cookies', requireAuth, (req, res) => {
  res.json({ ok: true, stored: siteCookies.count(), domains: siteCookies.domains() });
});

app.delete('/api/live/site-cookies', requireAuth, (req, res) => {
  siteCookies.clear();
  res.json({ ok: true, cleared: true, stored: 0 });
});

app.get('/api/live', requireAuth, (req, res) => {
  res.json({ ok: true, sessions: live.list() });
});

app.get('/api/live/:id', requireAuth, (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  res.json(session.status());
});

// Navigation-history state (read-only): where the tab sits in its
// history — canGoBack/canGoForward for the Browser tab's back/forward
// buttons, plus the current URL so the URL bar stays in step with link
// clicks. Not gated by the pause flag: the panel reads it while the
// user drives.
app.get('/api/live/:id/history', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    res.json(await session.history());
  } catch (err) {
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.get('/api/live/:id/frame', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    const buf = await session.frame();
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.get('/api/live/:id/snapshot', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    res.json(await session.snapshot());
  } catch (err) {
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.post('/api/live/:id/input', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    res.json(await session.input(req.body || {}));
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.post('/api/live/:id/action', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    res.json(await session.action(req.body || {}));
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

// Phase 3 — live-tab file upload: the Browser tab's file picker sends
// one file (base64 JSON, max 500 KB — the server's express.json limit
// is 1 MB) and the session sets it on the page's file input. NOT
// pause-gated: the upload comes from the user driving the tab, like
// /input (the agent has no upload tool).
app.post('/api/live/:id/upload', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    res.json(await session.upload(req.body || {}));
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

// Phase 3 — live-tab downloads: files the page downloaded, saved into
// the session's temp dir (deleted when the session closes). The list
// carries metadata only; the bytes route streams one file by its
// server-generated id (never a user path, so it cannot escape the dir).
app.get('/api/live/:id/downloads', requireAuth, (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  res.json(session.downloads());
});

app.get('/api/live/:id/downloads/:downloadId', requireAuth, (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  const file = session.downloadFile(req.params.downloadId);
  if (!file) return res.status(404).json({ ok: false, error: 'download not found' });
  res.set('Content-Type', file.mimeType || 'application/octet-stream');
  res.set('Content-Disposition', 'attachment; filename="' + String(file.fileName).replace(/["\r\n]/g, '') + '"');
  res.set('Content-Length', String(file.size));
  fs.createReadStream(file.path).on('error', () => {
    if (!res.headersSent) res.status(404).json({ ok: false, error: 'download not found' });
    else res.end();
  }).pipe(res);
});

app.post('/api/live/:id/pause', requireAuth, (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  const paused = (req.body || {}).paused;
  if (typeof paused !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'paused (boolean) is required' });
  }
  session.paused = paused;
  session.touch();
  res.json({ ok: true, sessionId: session.id, paused: session.paused });
});

app.post('/api/live/:id/cookies', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  const cookies = (req.body || {}).cookies;
  if (!Array.isArray(cookies)) {
    return res.status(400).json({ ok: false, error: 'cookies must be an array' });
  }
  try {
    const result = await live.addCookies(req.params.id, cookies);
    if (!result) return res.status(404).json({ ok: false, error: LIVE_NOT_FOUND });
    res.json({ ok: true, sessionId: session.id, applied: result.applied, skipped: result.skipped });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.get('/api/live/:id/cookies', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    const cookies = await live.harvestCookies(req.params.id);
    if (!cookies) return res.status(404).json({ ok: false, error: LIVE_NOT_FOUND });
    res.json({ ok: true, sessionId: session.id, cookies });
  } catch (err) {
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

// Phase 5 — popups + permission prompts for live sessions.
//   GET  /api/live/:id/popups -> the popups this tab adopted (each a
//        live session of its own, same context — no pool context spent).
//        Read-only, like history: answers even while paused.
//   GET  /api/live/:id/permissions -> permission requests still waiting
//        on the page ({id, type, origin} each). Read-only, like history.
//   POST /api/live/:id/permissions {requestId, allow} -> the user's
//        answer (never the agent's): allow grants the context permission
//        for the request's origin and lets the stashed call through;
//        deny rejects it with the matching denial error. The page never
//        hangs either way. NOT pause-gated — deciding is the user's own
//        action, like /input and /upload.
app.get('/api/live/:id/popups', requireAuth, (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  res.json(session.popups());
});

app.get('/api/live/:id/permissions', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  try {
    res.json(await session.permissions());
  } catch (err) {
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.post('/api/live/:id/permissions', requireAuth, async (req, res) => {
  const session = getLiveSession(req, res);
  if (!session) return;
  const requestId = (req.body || {}).requestId;
  const allow = (req.body || {}).allow;
  if (typeof requestId !== 'string' || !requestId) {
    return res.status(400).json({ ok: false, error: 'requestId is required' });
  }
  if (typeof allow !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'allow (boolean) is required' });
  }
  try {
    res.json(await session.decidePermission(requestId, allow));
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

app.post('/api/live/:id/close', requireAuth, async (req, res) => {
  const closed = await live.close(req.params.id);
  if (!closed) return res.status(404).json({ ok: false, error: LIVE_NOT_FOUND });
  res.json({ ok: true, sessionId: req.params.id, closed: true });
});

// ---------------------------------------------------------------------------
// GitHub App routes
// ---------------------------------------------------------------------------

// GitHub webhook receiver — NO x-api-key auth here (GitHub cannot send it);
// the HMAC signature IS the auth. Events handled: installation
// (created / deleted / new_permissions_accepted) and
// installation_repositories (added / removed). Anything else (e.g. ping)
// is acknowledged and ignored.
app.post('/github/webhook', (req, res) => {
  if (!GITHUB_WEBHOOK_SECRET) {
    return res.status(503).json({ ok: false, error: 'GitHub webhook not configured: GITHUB_WEBHOOK_SECRET is not set' });
  }
  const event = req.header('x-github-event') || '';
  if (!verifyGitHubSignature(req)) {
    return res.status(401).json({ ok: false, error: 'bad webhook signature' });
  }
  const body = req.body || {};
  const instId = body.installation && body.installation.id != null ? String(body.installation.id) : null;

  if (event === 'installation') {
    const action = body.action || '';
    if (action === 'created' || action === 'new_permissions_accepted') {
      const rec = upsertInstallation(body, 'installation.' + action);
      recordEvent('installation.' + action, instId, rec && rec.account ? { account: rec.account.login, repositories: rec.repositories } : null);
    } else if (action === 'deleted') {
      const rec = installations.get(instId);
      if (rec) {
        rec.status = 'deleted';
        rec.updatedAt = new Date().toISOString();
        rec.lastEvent = 'installation.deleted';
      }
      recordEvent('installation.deleted', instId, rec && rec.account ? { account: rec.account.login } : null);
    } else {
      recordEvent('installation.' + action, instId, null);
    }
    saveInstallations();
    return res.json({ ok: true, event });
  }

  if (event === 'installation_repositories') {
    const rec = installations.get(instId);
    const added = repoNames(body.repositories_added);
    const removed = repoNames(body.repositories_removed);
    if (rec) {
      const set = new Set(rec.repositories);
      added.forEach((r) => set.add(r));
      removed.forEach((r) => set.delete(r));
      rec.repositories = [...set];
      rec.updatedAt = new Date().toISOString();
      rec.lastEvent = 'installation_repositories.' + (body.action || '');
    }
    recordEvent('installation_repositories.' + (body.action || ''), instId, { added, removed });
    saveInstallations();
    return res.json({ ok: true, event });
  }

  return res.json({ ok: true, ignored: true, event });
});

// Mint a short-lived installation access token for the Nexus app.
// Body: { "installationId": 12345678 } — the token is scoped to the repos
// the GitHub App is installed on and expires within ~1 hour (GitHub-set).
// The token is returned to the authenticated app only; it is never logged.
app.post('/api/github/installation-token', requireAuth, async (req, res) => {
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) {
    return res.status(503).json({ ok: false, error: 'GitHub App not configured: set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY' });
  }
  const rawId = (req.body || {}).installationId;
  const installationId = typeof rawId === 'number' ? rawId : parseInt(String(rawId || ''), 10);
  if (!Number.isInteger(installationId) || installationId <= 0) {
    return res.status(400).json({ ok: false, error: 'installationId (a positive integer) is required' });
  }
  let jwt;
  try {
    jwt = buildGitHubAppJwt();
  } catch (_) {
    return res.status(503).json({ ok: false, error: 'could not sign GitHub App JWT — check GITHUB_APP_PRIVATE_KEY' });
  }
  try {
    const ghRes = await fetch('https://api.github.com/app/installations/' + installationId + '/access_tokens', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + jwt,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'nexus-browser-worker',
      },
    });
    const data = await ghRes.json().catch(() => ({}));
    if (!ghRes.ok) {
      return res.status(ghRes.status).json({ ok: false, error: 'GitHub API error: ' + (data.message || ghRes.statusText) });
    }
    res.json({ ok: true, token: data.token, expiresAt: data.expires_at, installationId });
  } catch (err) {
    res.status(502).json({ ok: false, error: 'could not reach api.github.com: ' + err.message });
  }
});

// List recorded installations + recent webhook events (auth: x-api-key).
// An empty list means "no events seen yet" — not "nothing is installed":
// the state file is ephemeral on free hosts without a volume.
app.get('/api/github/installations', requireAuth, (req, res) => {
  res.json({
    ok: true,
    installations: [...installations.values()],
    recentEvents,
    configured: Boolean(GITHUB_APP_ID && GITHUB_APP_PRIVATE_KEY && GITHUB_WEBHOOK_SECRET),
  });
});

// JSON body errors (e.g. malformed JSON) as JSON, not an HTML page.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'invalid JSON body' });
  }
  return next(err);
});

// ---------------------------------------------------------------------------
// Start + graceful shutdown
// ---------------------------------------------------------------------------
const server = app.listen(PORT, () => {
  console.log('nexus-browser-worker listening on port ' + PORT);
  // Agent LLM status only (configured/provider/model/chain booleans) —
  // agentLlmStatus() returns NO key, so this log is safe.
  console.log('[agent] browser agent LLM:', JSON.stringify(agentLlmStatus()));
  // Search status only (configured/quota counts) — searchStatus()
  // returns NO key, so this log is safe.
  console.log('[search] web search:', JSON.stringify(searchStatus()));
  // OpenCode status only (installed/version booleans + provider
  // booleans) — opencodeStatus() returns NO key, so this log is safe.
  opencodeStatus().then((s) => console.log('[opencode]', JSON.stringify(s))).catch(() => {});
  if (!API_KEY) console.warn('WARNING: BROWSER_WORKER_KEY is not set — /api/* will return 503 until it is set.');
});

// ---------------------------------------------------------------------------
// Live screencast WebSocket: GET /api/live/:id/stream?key=<BROWSER_WORKER_KEY>
// Browsers cannot set a header on a WebSocket handshake, so the same
// x-api-key value travels as the `key` query param here (same check,
// never logged). Upgrade requests to any other path are rejected.
// Frames arrive as {"type":"frame","data":"<base64 jpeg>","ts":...}
// after an initial {"type":"hello", sessionId, width, height, paused}.
// A client {"type":"ping"} is answered with {"type":"pong"}.
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true });

function rejectUpgrade(socket, status, message) {
  try {
    socket.write('HTTP/1.1 ' + status + ' ' + message + '\r\nConnection: close\r\n\r\n');
  } catch (_) { /* ignore */ }
  socket.destroy();
}

server.on('upgrade', (req, socket, head) => {
  let sessionId;
  let key;
  try {
    const u = new URL(req.url || '', 'http://localhost');
    const m = u.pathname.match(/^\/api\/live\/([^/]+)\/stream$/);
    if (!m) return rejectUpgrade(socket, 404, 'Not Found');
    sessionId = decodeURIComponent(m[1]);
    key = u.searchParams.get('key') || '';
  } catch (_) {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }
  if (!API_KEY) return rejectUpgrade(socket, 503, 'Service Unavailable');
  // Same key as the x-api-key header, compared timing-safely.
  const a = Buffer.from(key);
  const b = Buffer.from(API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return rejectUpgrade(socket, 401, 'Unauthorized');
  }
  const session = live.get(sessionId);
  if (!session) return rejectUpgrade(socket, 404, 'Not Found');
  wss.handleUpgrade(req, socket, head, (ws) => {
    session.addSubscriber(ws).catch(() => {});
    const detach = () => { session.removeSubscriber(ws).catch(() => {}); };
    ws.on('close', detach);
    ws.on('error', detach);
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data));
        if (msg && msg.type === 'ping' && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch (_) { /* non-JSON frames are ignored */ }
    });
  });
});

async function shutdown(signal) {
  console.log('received ' + signal + ', shutting down…');
  server.close(async () => {
    stopOpencodeServer();
    await closeBrowser();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
