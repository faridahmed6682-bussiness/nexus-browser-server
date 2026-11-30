'use strict';
/**
 * OpenCode front-end for the Nexus browser worker (lib/opencode.js).
 *
 * OpenCode (anomalyco/opencode, MIT; npm package `opencode-ai`) is a
 * headless coding agent. The worker fronts its HTTP server
 * (`opencode serve`) behind the worker's own server-token auth
 * (x-api-key) — the site/app is a thin client and never talks to
 * OpenCode directly. See docs/OPENCODE.md for the full contract.
 *
 * SECURITY — CVE-2026-22812 (GHSA-vxw4-wv6m-9hhh): before v1.0.216
 * OpenCode auto-started an UNAUTHENTICATED HTTP server bound to
 * 0.0.0.0 with permissive CORS, and any website could run arbitrary
 * shell commands via POST /session/{id}/shell. The fix (per-session
 * auth token) landed in 1.0.216; the server was disabled by default
 * in 1.1.10; the GHSA-632h-h47v-g4x4 upgrade-path RCE was fixed in
 * 1.18.22; the Sep 2026 Pillar RCE was patched in 1.18.33. This
 * worker pins opencode-ai@1.19.6 in the Dockerfile — past all of
 * them — and NEVER relaxes the posture below:
 *   - `opencode serve` binds 127.0.0.1 ONLY (never 0.0.0.0).
 *   - NEVER --mdns (it rebinds to 0.0.0.0) and NEVER --cors.
 *   - OPENCODE_SERVER_PASSWORD is set (== BROWSER_WORKER_KEY), so
 *     the inner server also requires HTTP Basic auth (user
 *     `opencode`) — even a local process cannot drive it without
 *     the worker key.
 *   - The outer routes below all sit behind requireAuth (x-api-key).
 * The inner server is therefore reachable only from this process,
 * only with the worker key, and only through an authenticated route.
 *
 * Providers (free only — Gemini + Groq + OpenRouter): keys come from
 * env ONLY, first key of each comma-separated list (the same shape
 * the site's router uses: GEMINI_API_KEYS / GROQ_API_KEYS /
 * OPENROUTER_API_KEYS, with the singular GEMINI_API_KEY /
 * GOOGLE_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY as fallback).
 * Keys are passed to the opencode child process via its env and are
 * NEVER logged, NEVER returned by any endpoint, and NEVER written
 * to disk. Gemini works with a Google AI Studio API key — NO OAuth
 * and NO Google sign-in is ever performed on the user's behalf.
 * If no provider key is configured, /api/opencode/run answers 503
 * and the server is never started.
 *
 * Lifetime: the opencode server is started LAZILY on the first run
 * (not at boot — it costs RAM next to Chromium on a 512 MB free
 * host) and kept as a singleton child process until shutdown.
 * All runs share one work directory (OPENCODE_WORK_DIR, default
 * <os tmpdir>/opencode-work); the serve API gives sessions the
 * server's cwd, so there is no per-run directory parameter.
 * Runs are one-at-a-time via the worker's runExclusive() queue and
 * capped by OPENCODE_RUN_TIMEOUT_MS (default 120 s).
 *
 * No new npm dependencies: Node 20 built-ins + global fetch only.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OPENCODE_VERSION_PIN = '1.19.6';
const OPENCODE_PORT = 4096;
const OPENCODE_HOST = '127.0.0.1';
const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
const OPENCODE_RUN_TIMEOUT_MS = parseInt(process.env.OPENCODE_RUN_TIMEOUT_MS || '120000', 10);
const OPENCODE_START_TIMEOUT_MS = 45000;
const OPENCODE_MODEL_RE = /^[^/\s]+\/[^/\s]+$/;

function workDir() {
  return process.env.OPENCODE_WORK_DIR || path.join(os.tmpdir(), 'opencode-work');
}

// First non-empty entry of a comma-separated env list (the site's
// GEMINI_API_KEYS style), or '' when unset/empty.
function firstKeyFromList(value) {
  if (typeof value !== 'string' || !value) return '';
  const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts[0] : '';
}

// Provider keys from env only. Returns key VALUES for the child
// process env — callers must never log or return this object.
function opencodeProviderKeys() {
  return {
    gemini: firstKeyFromList(process.env.GEMINI_API_KEYS)
      || (process.env.GEMINI_API_KEY || '').trim()
      || (process.env.GOOGLE_API_KEY || '').trim(),
    groq: firstKeyFromList(process.env.GROQ_API_KEYS)
      || (process.env.GROQ_API_KEY || '').trim(),
    openrouter: firstKeyFromList(process.env.OPENROUTER_API_KEYS)
      || (process.env.OPENROUTER_API_KEY || '').trim(),
  };
}

// Booleans only — safe to log and to return from /api/opencode/status.
function opencodeProviderStatus() {
  const keys = opencodeProviderKeys();
  return {
    gemini: Boolean(keys.gemini),
    groq: Boolean(keys.groq),
    openrouter: Boolean(keys.openrouter),
  };
}

function opencodeConfigured() {
  const keys = opencodeProviderKeys();
  return Boolean(keys.gemini || keys.groq || keys.openrouter);
}

let cachedVersion = null;
let cachedVersionChecked = false;

// `opencode --version` -> '1.19.6', or null when the binary is absent.
// Cached: the binary cannot appear/disappear while the worker runs.
function getOpencodeVersion() {
  if (cachedVersionChecked) return cachedVersion;
  cachedVersionChecked = true;
  try {
    const r = spawnSync(OPENCODE_BIN, ['--version'], { encoding: 'utf8', timeout: 15000 });
    if (r && r.status === 0 && typeof r.stdout === 'string') {
      const m = r.stdout.trim().match(/(\d+\.\d+\.\d+)/);
      cachedVersion = m ? m[1] : null;
    }
  } catch (_) {
    cachedVersion = null;
  }
  return cachedVersion;
}

function opencodeInstalled() {
  return getOpencodeVersion() !== null;
}

// ---------------------------------------------------------------------------
// Inner server lifecycle (singleton child process)
// ---------------------------------------------------------------------------
let child = null;
let starting = null;
let lastStderr = '';

function workerKey() {
  return (process.env.BROWSER_WORKER_KEY || '').trim();
}

function basicAuthHeader() {
  const key = workerKey();
  if (!key) return {};
  return { Authorization: 'Basic ' + Buffer.from('opencode:' + key).toString('base64') };
}

async function probeHealth() {
  try {
    const res = await fetch('http://' + OPENCODE_HOST + ':' + OPENCODE_PORT + '/global/health', {
      headers: basicAuthHeader(),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch (_) {
    return false;
  }
}

function buildChildEnv() {
  const env = { ...process.env };
  const keys = opencodeProviderKeys();
  // Set only non-empty keys: an empty string would clobber a real
  // key already present in process.env.
  if (keys.gemini) {
    // All three Google vars: the provider catalog lists
    // GOOGLE_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / GEMINI_API_KEY,
    // but the AI SDK call path only reads
    // GOOGLE_GENERATIVE_AI_API_KEY — verified 2026-12-01: with only
    // GEMINI_API_KEY set, a run failed with ProviderAuthError
    // "Google Generative AI API key is missing". Same value in all
    // three covers whichever layer reads it.
    env.GEMINI_API_KEY = keys.gemini;
    env.GOOGLE_API_KEY = keys.gemini;
    env.GOOGLE_GENERATIVE_AI_API_KEY = keys.gemini;
  }
  if (keys.groq) env.GROQ_API_KEY = keys.groq;
  if (keys.openrouter) env.OPENROUTER_API_KEY = keys.openrouter;
  // Inner Basic-auth password == worker key (see header). When the
  // worker key is unset, requireAuth already 503s every route, and
  // the loopback-only server is still unreachable from the network.
  if (workerKey()) env.OPENCODE_SERVER_PASSWORD = workerKey();
  return env;
}

async function startServer() {
  const dir = workDir();
  fs.mkdirSync(dir, { recursive: true });
  lastStderr = '';
  const proc = spawn(
    OPENCODE_BIN,
    ['serve', '--port', String(OPENCODE_PORT), '--hostname', OPENCODE_HOST, '--log-level', 'ERROR'],
    { cwd: dir, env: buildChildEnv(), stdio: ['ignore', 'ignore', 'pipe'] },
  );
  child = proc;
  if (proc.stderr) {
    proc.stderr.on('data', (chunk) => {
      lastStderr = (lastStderr + String(chunk)).slice(-2048);
    });
  }
  const exited = new Promise((resolve) => {
    proc.once('exit', (code, signal) => {
      if (child === proc) child = null;
      resolve({ code, signal });
    });
  });
  const deadline = Date.now() + OPENCODE_START_TIMEOUT_MS;
  let exitInfo = null;
  exited.then((info) => { exitInfo = info; });
  while (Date.now() < deadline) {
    if (exitInfo) {
      const tail = lastStderr.trim().replace(/\s+/g, ' ').slice(0, 300);
      throw new Error('opencode server exited during startup (code ' + exitInfo.code + ')'
        + (tail ? ': ' + tail : ''));
    }
    if (await probeHealth()) return proc;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('opencode server did not become healthy within ' + (OPENCODE_START_TIMEOUT_MS / 1000) + 's');
}

async function ensureOpencodeServer() {
  if (child) {
    if (await probeHealth()) return child;
    // A stale child that no longer answers: drop it and start fresh.
    try { child.kill('SIGTERM'); } catch (_) { /* already gone */ }
    child = null;
  }
  if (!starting) {
    starting = startServer().finally(() => { starting = null; });
  }
  return starting;
}

function serverRunning() {
  return child !== null;
}

function stopOpencodeServer() {
  const proc = child;
  child = null;
  if (proc) {
    try { proc.kill('SIGTERM'); } catch (_) { /* already gone */ }
  }
}

// ---------------------------------------------------------------------------
// Inner HTTP API (loopback only, Basic auth — see header)
// ---------------------------------------------------------------------------
function opencodeErrorMessage(data, fallback) {
  if (data && typeof data === 'object') {
    if (data.data && typeof data.data.message === 'string' && data.data.message) return data.data.message;
    if (typeof data.error === 'string' && data.error) return data.error;
    if (typeof data.message === 'string' && data.message) return data.message;
    if (typeof data.name === 'string' && data.name) return data.name + ' (opencode error)';
  }
  return fallback;
}

async function opencodeFetch(apiPath, { method = 'GET', body = null } = {}) {
  await ensureOpencodeServer();
  const res = await fetch('http://' + OPENCODE_HOST + ':' + OPENCODE_PORT + apiPath, {
    method,
    headers: { ...basicAuthHeader(), ...(body !== null ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== null ? JSON.stringify(body) : null,
    signal: AbortSignal.timeout(OPENCODE_RUN_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(opencodeErrorMessage(data, 'opencode HTTP ' + res.status + ' on ' + apiPath));
    err.status = 502;
    throw err;
  }
  if (data && typeof data === 'object' && typeof data.name === 'string' && data.data) {
    // Structured opencode error envelope ({name, data:{message}}).
    const err = new Error(opencodeErrorMessage(data, 'opencode error on ' + apiPath));
    err.status = 502;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Public surface (used by server.js)
// ---------------------------------------------------------------------------
async function opencodeStatus() {
  const providers = opencodeProviderStatus();
  return {
    installed: opencodeInstalled(),
    version: getOpencodeVersion(),
    pin: OPENCODE_VERSION_PIN,
    running: serverRunning(),
    configured: opencodeConfigured(),
    providers,
    port: OPENCODE_PORT,
    hostname: OPENCODE_HOST,
    workDir: workDir(),
  };
}

// One synchronous coding run: create a session, send the prompt, wait
// for the turn to finish, return the assembled text. `model` is an
// optional 'provider/model' string (e.g. 'google/gemini-2.5-flash').
// When it is omitted AND Gemini is configured, the worker defaults
// to 'google/gemini-flash-lite-latest' — opencode's own Google
// default is 'gemini-3-pro-image' ("Nano Banana Pro", an IMAGE model
// with toolcall:false), which cannot do coding work, so auto-pick
// must never be left in charge for Gemini. When Gemini is not
// configured, the model is omitted and opencode auto-picks from the
// configured providers. A failed turn (reply.info.error, e.g. a
// ProviderAuthError from a bad key) is thrown as a 502 with the
// provider's message — never returned as a silent empty 200.
async function runOpencodePrompt({ prompt, model, title }) {
  const session = await opencodeFetch('/session', {
    method: 'POST',
    body: { title: title || 'worker-run' },
  });
  const sessionId = session && session.id;
  if (!sessionId) throw new Error('opencode did not return a session id');
  const body = { parts: [{ type: 'text', text: prompt }] };
  let effectiveModel = model || null;
  if (model) {
    const [providerID, modelID] = model.split('/');
    body.model = { providerID, modelID };
  } else if (opencodeProviderKeys().gemini) {
    effectiveModel = 'google/gemini-flash-lite-latest';
    body.model = { providerID: 'google', modelID: 'gemini-flash-lite-latest' };
  }
  let reply;
  try {
    reply = await opencodeFetch('/session/' + encodeURIComponent(sessionId) + '/message', {
      method: 'POST',
      body,
    });
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      const timeoutErr = new Error('opencode run timed out after ' + (OPENCODE_RUN_TIMEOUT_MS / 1000) + 's');
      timeoutErr.status = 504;
      throw timeoutErr;
    }
    throw err;
  }
  if (reply && reply.info && reply.info.error) {
    const err = new Error(opencodeErrorMessage(reply.info.error, 'opencode run failed'));
    err.status = 502;
    throw err;
  }
  const parts = reply && Array.isArray(reply.parts) ? reply.parts : [];
  const text = parts
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return { sessionId, text, model: effectiveModel };
}

module.exports = {
  OPENCODE_PORT,
  OPENCODE_RUN_TIMEOUT_MS,
  OPENCODE_MODEL_RE,
  getOpencodeVersion,
  opencodeConfigured,
  opencodeInstalled,
  opencodeProviderStatus,
  opencodeStatus,
  runOpencodePrompt,
  stopOpencodeServer,
};
