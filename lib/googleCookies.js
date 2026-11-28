'use strict';
/**
 * lib/googleCookies.js — server-side store for the user's own signed-in
 * Google session cookies, used ONLY by live browser sessions so Google
 * sign-in works without typing a password into the worker browser.
 *
 * WHY THIS EXISTS: Google refuses sign-in from the worker's headless
 * Chromium ("Couldn't sign you in — This browser or app may not be
 * secure"): headless + CDP-driven + a datacenter IP + a fresh profile
 * with no history. No fingerprint tweak can guarantee a pass, because
 * the IP/profile signals are server-side. A real signed-in session
 * (cookies exported from the user's own Chrome) bypasses the check
 * entirely: the live session is already signed in.
 *
 * SECURITY RULES (read before touching this file):
 * - Cookie VALUES are never logged, never returned by any status
 *   endpoint, and never committed to the repo. Only counts and
 *   domain names leave this module.
 * - Storage is the worker disk only: data/live-google-cookies.json,
 *   mode 0600, inside the data/ directory (gitignored). The disk is
 *   ephemeral on Railway/Render redeploys — the phone (which stores
 *   the same cookies encrypted) is the source of truth and re-imports
 *   after a redeploy.
 * - Only Google sign-in domains are kept: google.com, .google.com,
 *   aistudio.google.com, .aistudio.google.com. Everything else is
 *   dropped on import.
 * - Passwords are never accepted, stored, or needed here — cookies
 *   only. If the cookies expire, the user re-exports them; the worker
 *   never asks for a password.
 *
 * Only Node built-ins are used.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'live-google-cookies.json');
const FILE_MODE = 0o600;

// Domains whose cookies may be stored. A cookie's domain must be
// exactly one of these or a subdomain of google.com / aistudio.google.com.
function isGoogleDomain(domain) {
  if (typeof domain !== 'string') return false;
  const d = domain.toLowerCase().replace(/^\./, '');
  return d === 'google.com' || d === 'aistudio.google.com'
    || d.endsWith('.google.com') || d.endsWith('.aistudio.google.com');
}

function normaliseDomain(domain) {
  return String(domain).toLowerCase();
}

function isValidCookie(c) {
  return !!c && typeof c === 'object'
    && typeof c.name === 'string' && c.name.length > 0
    && typeof c.value === 'string' && c.value.length > 0
    && typeof c.domain === 'string' && c.domain.length > 0;
}

// Keep only Google sign-in cookies, deduped by name+domain+path
// (later entries win). Returns { kept, dropped }.
function filterGoogleCookies(cookies) {
  const kept = [];
  const seen = new Map();
  let dropped = 0;
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!isValidCookie(c) || !isGoogleDomain(c.domain)) { dropped += 1; continue; }
    const entry = {
      name: c.name,
      value: c.value,
      domain: normaliseDomain(c.domain),
      path: typeof c.path === 'string' && c.path.length > 0 ? c.path : '/',
    };
    if (typeof c.expires === 'number') entry.expires = c.expires;
    if (c.secure === true) entry.secure = true;
    if (c.httpOnly === true) entry.httpOnly = true;
    if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') {
      entry.sameSite = c.sameSite;
    }
    const key = entry.name + '\n' + entry.domain + '\n' + entry.path;
    if (seen.has(key)) {
      kept[seen.get(key)] = entry;
    } else {
      seen.set(key, kept.length);
      kept.push(entry);
    }
  }
  return { kept, dropped };
}

/**
 * Parse a Netscape-format cookies.txt file (the format the Chrome
 * extension "Get cookies.txt LOCALLY" exports) into cookie objects.
 * Lines: domain<TAB>flag<TAB>path<TAB>secure<TAB>expires<TAB>name<TAB>value.
 * Comment lines (#...) are skipped; "#HttpOnly_" domain prefixes are
 * stripped and remembered as httpOnly. Malformed lines are skipped.
 * @param {string} text
 * @returns {Array<{name:string,value:string,domain:string,path:string,expires:number,secure:boolean,httpOnly:boolean}>}
 */
function parseNetscapeCookies(text) {
  const out = [];
  if (typeof text !== 'string') return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;
    let httpOnly = false;
    let body = line;
    if (body.startsWith('#HttpOnly_')) {
      httpOnly = true;
      body = body.slice('#HttpOnly_'.length);
    }
    if (body.startsWith('#')) continue;
    const parts = body.split('\t');
    if (parts.length < 7) continue;
    const [domain, , cookiePath, secure, expires, name, ...valueParts] = parts;
    const value = valueParts.join('\t');
    if (!domain || !name) continue;
    const exp = parseInt(expires, 10);
    out.push({
      name,
      value,
      domain,
      path: cookiePath || '/',
      expires: Number.isFinite(exp) ? exp : 0,
      secure: String(secure).toUpperCase() === 'TRUE',
      httpOnly,
    });
  }
  return out;
}

// -- In-memory cache + disk store ------------------------------------------
let cache = null; // null = not loaded yet

function load() {
  if (cache !== null) return cache;
  cache = [];
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      cache = filterGoogleCookies(parsed).kept;
    }
  } catch (_) { /* missing/corrupt file = empty store */ }
  return cache;
}

function save(cookies) {
  cache = filterGoogleCookies(cookies).kept;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(STORE_PATH, JSON.stringify(cache), { mode: FILE_MODE });
    try { fs.chmodSync(STORE_PATH, FILE_MODE); } catch (_) { /* ignore */ }
  } catch (err) {
    console.warn('[google-cookies] persist failed: ' + err.message);
  }
  return cache;
}

/** Replace the stored cookies (Google domains only). Returns the kept list. */
function set(cookies) {
  return save(cookies);
}

/** Current stored cookies (copies — callers must not mutate the cache). */
function getAll() {
  return load().map((c) => ({ ...c }));
}

/** Distinct domains currently stored (no values). */
function domains() {
  return [...new Set(load().map((c) => c.domain))].sort();
}

function count() {
  return load().length;
}

/** Clear memory + disk. Returns true when a file was removed. */
function clear() {
  cache = [];
  try {
    fs.unlinkSync(STORE_PATH);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  isGoogleDomain,
  filterGoogleCookies,
  parseNetscapeCookies,
  load,
  set,
  getAll,
  domains,
  count,
  clear,
  STORE_PATH,
};
