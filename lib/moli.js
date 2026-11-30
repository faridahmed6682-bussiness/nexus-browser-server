'use strict';
/**
 * Moli — lightweight Rust headless browser as a cheap first leg for reads.
 *
 * Moli (lexmount/moli, Apache-2.0) renders a page with its own engine
 * (V8 + html5ever + Stylo — NOT Chromium) and dumps it as Markdown:
 *   moli fetch --dump markdown --wait done <url>
 * A fetch peaks at ~40 MB RSS, versus a full Chromium launch, so on the
 * 512 MB free tier it is the right first try for /api/read. It does NOT
 * replace Chromium: no live sessions, no logins/cookies, no screenshots
 * with layout, and no Cloudflare-bypass claim — any Moli failure falls
 * back to the Chromium read (see server.js runMoliFetch).
 *
 * The binary is baked into the Docker image at build time (Dockerfile:
 * pinned v1.1.28 tarball + SHA-256 check, /usr/local/bin/moli). It is
 * NEVER downloaded at server start — 44 MB per restart on ephemeral
 * free-tier disk would be wasteful and unpinned. If the binary is
 * absent (e.g. a local dev run without the Docker build), every call
 * here fails soft and the server behaves exactly as before Moli.
 *
 * Env:
 *   MOLI_BIN               — path to the moli binary (default: 'moli' on PATH)
 *   MOLI_FETCH_TIMEOUT_MS  — per-fetch readiness deadline (default 25000;
 *                            moli's own default; server.js caps it below
 *                            TASK_TIMEOUT_MS)
 *
 * No shell is ever used: the binary is spawned with execFile + an argv
 * array, so a hostile URL cannot inject commands. Only http(s) URLs
 * are accepted.
 */

const { execFile } = require('child_process');

const DEFAULT_BIN = 'moli';
const DEFAULT_FETCH_TIMEOUT_MS = 25000;
const VERSION_CHECK_TIMEOUT_MS = 10000;
// Markdown for a very long page can exceed execFile's default 1 MB
// buffer; 4 MB is plenty (server.js truncates to MAX_TEXT_CHARS anyway).
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// A fetch error's stderr tail, for logs only — never returned verbatim
// to callers that might echo it (it can contain the requested URL).
const MAX_ERROR_TAIL_CHARS = 200;

function moliBin(options) {
  if (options && typeof options.bin === 'string' && options.bin) return options.bin;
  return process.env.MOLI_BIN || DEFAULT_BIN;
}

function fetchTimeoutMs(options) {
  if (options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    return Math.floor(options.timeoutMs);
  }
  const env = parseInt(process.env.MOLI_FETCH_TIMEOUT_MS || '', 10);
  if (Number.isFinite(env) && env > 0) return env;
  return DEFAULT_FETCH_TIMEOUT_MS;
}

function parseVersion(stdout) {
  const m = /moli (\d+\.\d+\.\d+)/i.exec(String(stdout || ''));
  return m ? m[1] : null;
}

// Availability, cached 60 s per binary path so /health never spawns
// moli on every call (Render health-checks hit it often). A failed
// check caches too — a missing binary stays 'unavailable' without
// respawning every request.
const statusCache = new Map(); // bin -> { available, version, checkedAt }
const statusInFlight = new Map(); // bin -> Promise

function checkMoliOnce(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], {
      timeout: VERSION_CHECK_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }, (err, stdout) => {
      if (err) return resolve({ available: false, version: null });
      const version = parseVersion(stdout);
      resolve({ available: version !== null, version });
    });
  });
}

async function getMoliStatus(options) {
  const bin = moliBin(options);
  const cached = statusCache.get(bin);
  if (cached && Date.now() - cached.checkedAt < 60000) return cached;
  let pending = statusInFlight.get(bin);
  if (!pending) {
    pending = checkMoliOnce(bin).then((status) => {
      const stamped = { ...status, checkedAt: Date.now() };
      statusCache.set(bin, stamped);
      statusInFlight.delete(bin);
      return stamped;
    });
    statusInFlight.set(bin, pending);
  }
  return pending;
}

function errorTail(stderr) {
  const text = String(stderr || '').trim();
  if (!text) return '';
  return text.slice(-MAX_ERROR_TAIL_CHARS);
}

/**
 * Fetch a page with Moli and return its Markdown.
 * Resolves { markdown } or rejects with an Error whose message is
 * safe to log (no credentials; the URL is not echoed).
 */
function fetchMoli(url, options) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch (_) {
      reject(new Error('moli: invalid URL'));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('moli: only http(s) URLs are supported'));
      return;
    }
    const bin = moliBin(options);
    const timeoutMs = fetchTimeoutMs(options);
    execFile(bin, [
      'fetch',
      '--dump', 'markdown',
      '--wait', 'done',
      '--timeout-ms', String(timeoutMs),
      parsed.href,
    ], {
      // execFile's own timeout kills the child if it outlives the
      // readiness deadline (moli usually exits first on its own).
      timeout: timeoutMs + 5000,
      maxBuffer: MAX_OUTPUT_BYTES,
      killSignal: 'SIGKILL',
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) {
        if (err.killed) {
          reject(new Error('moli: fetch timed out after ' + timeoutMs + 'ms'));
        } else if (err.code === 'ENOENT') {
          reject(new Error('moli: binary not found (' + bin + ')'));
        } else {
          const tail = errorTail(stderr);
          reject(new Error('moli: fetch failed (exit ' + (err.code ?? '?') + ')' + (tail ? ': ' + tail : '')));
        }
        return;
      }
      const markdown = String(stdout || '');
      if (!markdown.trim()) {
        reject(new Error('moli: empty output'));
        return;
      }
      resolve({ markdown });
    });
  });
}

module.exports = { fetchMoli, getMoliStatus, parseVersion };
