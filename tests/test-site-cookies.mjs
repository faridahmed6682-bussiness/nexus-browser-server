// tests/test-site-cookies.mjs — Phase 4 all-sites cookie import:
// lib/siteCookies.js keeps sign-in cookies for ANY domain (the Google
// store keeps Google domains only). Node built-ins only
// (node:test + node:assert). No browser, no network, no server:
//
//   node --test tests/test-site-cookies.mjs
//
// Exit code: 0 = all cases PASS, non-zero = at least one FAIL.
//
// The store lives at data/live-site-cookies.json in this checkout. The
// tests snapshot that file (if any) before touching it and restore it
// afterwards, so a real stored copy is never clobbered by a test run.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const siteCookies = require('../lib/siteCookies.js');
const googleCookies = require('../lib/googleCookies.js');

// Snapshot the real store file (if one exists in this checkout) and
// restore it when the process exits — tests must never eat the user's
// stored cookies.
const storePath = siteCookies.STORE_PATH;
let snapshot = null;
let snapshotExisted = false;
try {
  snapshot = fs.readFileSync(storePath);
  snapshotExisted = true;
} catch (_) { /* no store file yet */ }
process.on('exit', () => {
  try {
    if (snapshotExisted) fs.writeFileSync(storePath, snapshot);
    else fs.unlinkSync(storePath);
  } catch (_) { /* best-effort restore */ }
});

test('filter keeps non-Google domains (all-sites, unlike the Google store)', () => {
  const { kept, dropped } = siteCookies.filterSiteCookies([
    { name: 'c_user', value: '123', domain: '.facebook.com', path: '/' },
    { name: 'session', value: 'abc', domain: 'shop.example', path: '/' },
    { name: 'SID', value: 'x', domain: '.google.com', path: '/' },
  ]);
  assert.equal(kept.length, 3, 'all three domains must be kept');
  assert.equal(dropped, 0);
  assert.deepEqual(kept.map((c) => c.domain).sort(), ['.facebook.com', '.google.com', 'shop.example']);
});

test('filter drops invalid cookies and dedupes by name+domain+path (later wins)', () => {
  const { kept, dropped } = siteCookies.filterSiteCookies([
    { name: 'a', value: 'old', domain: 'example.com', path: '/' },
    { name: '', value: 'x', domain: 'example.com', path: '/' },
    { name: 'b', value: '', domain: 'example.com', path: '/' },
    { name: 'c', value: 'x', domain: '', path: '/' },
    { name: 'a', value: 'new', domain: 'example.com', path: '/' },
    { name: 'a', value: 'other-path', domain: 'example.com', path: '/app' },
  ]);
  assert.equal(dropped, 3, 'three invalid entries must be dropped');
  assert.equal(kept.length, 2, 'two distinct name+domain+path keys must remain');
  assert.equal(kept.find((c) => c.path === '/').value, 'new', 'the later duplicate must win');
  assert.equal(kept.find((c) => c.path === '/app').value, 'other-path');
});

test('filter keeps cookie flags (secure/httpOnly/sameSite/expires)', () => {
  const { kept } = siteCookies.filterSiteCookies([
    { name: 's', value: 'v', domain: 'example.com', path: '/', expires: 1893456000, secure: true, httpOnly: true, sameSite: 'Lax' },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].expires, 1893456000);
  assert.equal(kept[0].secure, true);
  assert.equal(kept[0].httpOnly, true);
  assert.equal(kept[0].sameSite, 'Lax');
});

test('set/getAll/domains/count/clear round-trip (non-Google domain survives)', () => {
  siteCookies.clear();
  assert.equal(siteCookies.count(), 0);
  const kept = siteCookies.set([
    { name: 'c_user', value: '123', domain: '.facebook.com', path: '/' },
    { name: 'xs', value: 'abc', domain: '.facebook.com', path: '/' },
    { name: 'sess', value: 'z', domain: 'shop.example', path: '/' },
  ]);
  assert.equal(kept.length, 3);
  assert.equal(siteCookies.count(), 3);
  assert.deepEqual(siteCookies.domains(), ['.facebook.com', 'shop.example']);
  const all = siteCookies.getAll();
  assert.equal(all.length, 3);
  assert.ok(all.every((c) => typeof c.value === 'string' && c.value.length > 0), 'values are stored');
  // getAll returns copies — mutating them must not corrupt the cache.
  all[0].value = 'tampered';
  assert.notEqual(siteCookies.getAll()[0].value, 'tampered');
  // The store file is written mode 0600.
  const mode = fs.statSync(storePath).mode & 0o777;
  assert.equal(mode, 0o600, `store file must be 0600, got ${mode.toString(8)}`);
  // A second set() replaces, not merges.
  siteCookies.set([{ name: 'only', value: '1', domain: 'example.com', path: '/' }]);
  assert.equal(siteCookies.count(), 1);
  assert.deepEqual(siteCookies.domains(), ['example.com']);
  assert.equal(siteCookies.clear(), true);
  assert.equal(siteCookies.count(), 0);
});

test('Netscape cookies.txt parses to importable cookies (shared parser)', () => {
  const text = [
    '# Netscape HTTP Cookie File',
    '.facebook.com\tTRUE\t/\tTRUE\t1893456000\tc_user\t123',
    '#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t1893456000\txs\tabc',
    'shop.example\tFALSE\t/\tFALSE\t0\tsess\tz',
    'not-a-cookie-line',
    '',
  ].join('\n');
  const parsed = googleCookies.parseNetscapeCookies(text);
  assert.equal(parsed.length, 3, 'three cookie lines must parse');
  assert.equal(parsed[1].httpOnly, true, '#HttpOnly_ lines must be flagged');
  const kept = siteCookies.set(parsed);
  assert.equal(kept.length, 3, 'all three parsed cookies must be kept (any domain)');
  assert.deepEqual(siteCookies.domains(), ['.facebook.com', 'shop.example']);
  siteCookies.clear();
});

test('load() re-reads a corrupt/missing store as empty (never throws)', () => {
  siteCookies.clear();
  fs.writeFileSync(storePath, 'not json {');
  // Force a reload: clear the in-memory cache via a fresh require.
  delete require.cache[require.resolve('../lib/siteCookies.js')];
  const fresh = require('../lib/siteCookies.js');
  assert.equal(fresh.count(), 0, 'a corrupt store must load as empty');
  assert.deepEqual(fresh.domains(), []);
  fresh.clear();
});
