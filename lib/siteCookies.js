'use strict';
/**
 * lib/siteCookies.js — server-side store for the user's own signed-in
 * session cookies for ANY site (Phase 4 all-sites cookie import), used
 * ONLY by live browser sessions so a site opens already signed in
 * without typing a password into the worker browser.
 *
 * This mirrors lib/googleCookies.js exactly except for one thing: there
 * is NO domain filter. The Google store keeps only Google sign-in
 * domains; this store keeps every valid cookie the user exports, for
 * any domain (e.g. facebook.com, x.com, a shop's login). Import is the
 * same flow the user already knows: sign in to the site in his OWN
 * Chrome, export cookies.txt ("Get cookies.txt LOCALLY"), import it
 * here. The stored cookies are auto-applied to every new live session
 * before navigation, alongside the Google cookies.
 *
 * SECURITY RULES (read before touching this file — same as
 * lib/googleCookies.js):
 * - Cookie VALUES are never logged, never returned by any status
 *   endpoint, and never committed to the repo. Only counts and
 *   domain names leave this module.
 * - Storage is the worker disk only: data/live-site-cookies.json,
 *   mode 0600, inside the data/ directory (gitignored). The disk is
 *   ephemeral on Railway/Render redeploys — the phone (which stores
 *   the same cookies encrypted) is the source of truth and re-imports
 *   after a redeploy.
 * - Passwords are never accepted, stored, or needed here — cookies
 *   only. If the cookies expire, the user re-exports them; the worker
 *   never asks for a password.
 *
 * Only Node built-ins are used.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'live-site-cookies.json');
const FILE_MODE = 0o600;

function normaliseDomain(domain) {
  return String(domain).toLowerCase();
}

function isValidCookie(c) {
  return !!c && typeof c === 'object'
    && typeof c.name === 'string' && c.name.length > 0
    && typeof c.value === 'string' && c.value.length > 0
    && typeof c.domain === 'string' && c.domain.length > 0;
}

// Keep every valid cookie, deduped by name+domain+path (later entries
// win). Returns { kept, dropped }. Unlike filterGoogleCookies there is
// deliberately no domain allow-list: any site's sign-in cookies may be
// stored here.
function filterSiteCookies(cookies) {
  const kept = [];
  const seen = new Map();
  let dropped = 0;
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!isValidCookie(c)) { dropped += 1; continue; }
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

// -- In-memory cache + disk store ------------------------------------------
let cache = null; // null = not loaded yet

function load() {
  if (cache !== null) return cache;
  cache = [];
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      cache = filterSiteCookies(parsed).kept;
    }
  } catch (_) { /* missing/corrupt file = empty store */ }
  return cache;
}

function save(cookies) {
  cache = filterSiteCookies(cookies).kept;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(STORE_PATH, JSON.stringify(cache), { mode: FILE_MODE });
    try { fs.chmodSync(STORE_PATH, FILE_MODE); } catch (_) { /* ignore */ }
  } catch (err) {
    console.warn('[site-cookies] persist failed: ' + err.message);
  }
  return cache;
}

/** Replace the stored cookies (any domain). Returns the kept list. */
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
  filterSiteCookies,
  load,
  set,
  getAll,
  domains,
  count,
  clear,
  STORE_PATH,
};
