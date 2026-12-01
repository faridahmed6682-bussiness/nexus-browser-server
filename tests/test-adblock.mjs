// tests/test-adblock.mjs — Phase 6 ad/tracker request matcher:
// lib/adblock.js isAdTrackerUrl. Node built-ins only
// (node:test + node:assert). No browser, no network, no server:
//
//   node --test tests/test-adblock.mjs
//
// Exit code: 0 = all cases PASS, non-zero = at least one FAIL.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AD_BLOCK_HOST_SNIPPETS, isAdTrackerUrl } = require('../lib/adblock.js');

test('the host list is non-empty and has no duplicates', () => {
  assert.ok(AD_BLOCK_HOST_SNIPPETS.length >= 10, 'the list must cover the common ad/tracker hosts');
  assert.deepEqual([...new Set(AD_BLOCK_HOST_SNIPPETS)], AD_BLOCK_HOST_SNIPPETS);
});

test('blocks known ad/tracker hosts and their subdomains', () => {
  for (const url of [
    'https://doubleclick.net/ad',
    'https://www.doubleclick.net/ad',
    'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
    'https://googleadservices.com/pagead/conversion.js',
    'https://adservice.google.com/adsid/integrator.js',
    'https://amazon-adsystem.com/aax2/apstag.js',
    'https://ads.yahoo.com/ad.js',
    'https://ib.adnxs.com/ttj',
    'https://cdn.taboola.com/libtrc.js',
    'https://widgets.outbrain.com/outbrain.js',
    'https://google-analytics.com/g/collect?v=2',
    'https://www.googletagmanager.com/gtm.js?id=GTM-XXXX',
  ]) {
    assert.equal(isAdTrackerUrl(url), true, `${url} must be blocked`);
  }
});

test('lets ordinary first- and third-party requests through', () => {
  for (const url of [
    'https://example.com/article',
    'https://example.com/ads/banner.png',
    'https://cdn.example.com/app.js',
    'https://fonts.googleapis.com/css2?family=Inter',
    'https://en.wikipedia.org/wiki/Ad_blocking',
    'https://shop.example/checkout',
  ]) {
    assert.equal(isAdTrackerUrl(url), false, `${url} must NOT be blocked`);
  }
});

test('a first-party /ads/ path is not blocked (host-based only)', () => {
  // A site's own images under /ads/ keep loading — only known
  // third-party ad hosts (and the pagead script path) are cut.
  assert.equal(isAdTrackerUrl('https://news.example/ads/hero.jpg'), false);
  assert.equal(isAdTrackerUrl('https://news.example/advert/index.html'), false);
});

test('non-HTTP(S) and unparseable input is never blocked', () => {
  for (const url of ['', 'not a url', 'data:text/html,hi', 'chrome://settings', 'blob:https://example.com/1234', 'ftp://example.com/file']) {
    assert.equal(isAdTrackerUrl(url), false, `${String(url)} must NOT be blocked`);
  }
  assert.equal(isAdTrackerUrl(null), false);
  assert.equal(isAdTrackerUrl(undefined), false);
});
