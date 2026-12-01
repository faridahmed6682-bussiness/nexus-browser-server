// tests/test-browser-polish.mjs — Phase 6 live-session verbs:
// 'viewport' / 'pdf' / 'adblock' in lib/liveSessions.js.
// Node built-ins only (node:test + node:assert). No real browser, no
// network, no server: the LiveSession is built over a fake page that
// records what the verbs asked it to do:
//
//   node --test tests/test-browser-polish.mjs
//
// Exit code: 0 = all cases PASS, non-zero = at least one FAIL.
//
// NOTE: this file was prepared while the worker checkout was blocked
// by an execution-risk flag — the liveSessions.js verbs it tests are
// in PHASE6-WORKER-DIFF.md (same directory) and must be applied
// before this test can pass. See that file for the exact edits.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LiveSession } = require('../lib/liveSessions.js');

/** A fake Playwright page: records the calls the verbs make. */
function fakePage() {
  const calls = {
    setViewportSize: [],
    pdf: [],
    route: [],
    unroute: [],
    reload: 0,
    evaluate: 0,
  };
  const page = {
    calls,
    on() { /* the session subscribes to 'download' — no-op here */ },
    url: () => 'https://a.example/page',
    title: async () => 'Test',
    evaluate: async () => {
      calls.evaluate += 1;
      return []; // no pending permission requests
    },
    setViewportSize: async (size) => {
      calls.setViewportSize.push(size);
    },
    pdf: async () => {
      calls.pdf.push(true);
      return Buffer.from('%PDF-1.4 fake');
    },
    route: async (pattern, handler) => {
      calls.route.push({ pattern, handler });
    },
    unroute: async (pattern, handler) => {
      calls.unroute.push({ pattern, handler });
    },
    reload: async () => {
      calls.reload += 1;
    },
    waitForLoadState: async () => {},
  };
  return page;
}

function newSession() {
  const page = fakePage();
  const session = new LiveSession('s1', {}, page, 'https://a.example/page');
  return { session, page };
}

/** Drive a fake route through the registered ad-block handler and
 * report whether it was aborted or continued. */
async function driveRoute(handler, url) {
  let aborted = false;
  let continued = false;
  const route = {
    request: () => ({ url: () => url }),
    abort: async () => { aborted = true; },
    continue: async () => { continued = true; },
  };
  handler(route);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  return { aborted, continued };
}

test("'viewport' resizes the page and reports the new size", async () => {
  const { session, page } = newSession();
  const result = await session.action({ action: 'viewport', width: 360, height: 800 });
  assert.equal(result.width, 360);
  assert.equal(result.height, 800);
  assert.equal(result.url, 'https://a.example/page');
  assert.deepEqual(page.calls.setViewportSize, [{ width: 360, height: 800 }]);
});

test("'viewport' rejects out-of-range sizes", async () => {
  const { session } = newSession();
  await assert.rejects(
    session.action({ action: 'viewport', width: 100, height: 800 }),
    /Viewport must be/,
  );
  await assert.rejects(
    session.action({ action: 'viewport', width: 360, height: 5000 }),
    /Viewport must be/,
  );
});

test("'pdf' returns base64 PDF bytes for the page", async () => {
  const { session, page } = newSession();
  const result = await session.action({ action: 'pdf' });
  assert.equal(page.calls.pdf.length, 1);
  const text = Buffer.from(result.pdfBase64, 'base64').toString();
  assert.ok(text.startsWith('%PDF-1.4'), `the PDF bytes must start with %PDF, got: ${text.slice(0, 20)}`);
  assert.equal(result.bytes, Buffer.from('%PDF-1.4 fake').length);
});

test("'adblock' on registers a route that aborts ad hosts and continues the rest", async () => {
  const { session, page } = newSession();
  const result = await session.action({ action: 'adblock', enabled: true });
  assert.equal(result.adblockEnabled, true);
  assert.equal(page.calls.route.length, 1);
  assert.equal(page.calls.route[0].pattern, '**/*');
  // Enabling reloads the page so the block takes effect at once.
  assert.equal(page.calls.reload, 1);
  const handler = page.calls.route[0].handler;
  const ad = await driveRoute(handler, 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js');
  assert.deepEqual(ad, { aborted: true, continued: false });
  const clean = await driveRoute(handler, 'https://example.com/app.js');
  assert.deepEqual(clean, { aborted: false, continued: true });
});

test("'adblock' off unroutes the same handler and reloads again", async () => {
  const { session, page } = newSession();
  await session.action({ action: 'adblock', enabled: true });
  const handler = page.calls.route[0].handler;
  const result = await session.action({ action: 'adblock', enabled: false });
  assert.equal(result.adblockEnabled, false);
  assert.equal(page.calls.unroute.length, 1);
  assert.equal(page.calls.unroute[0].pattern, '**/*');
  assert.equal(page.calls.unroute[0].handler, handler, 'off must unroute exactly the handler on registered');
  assert.equal(page.calls.reload, 2);
});

test("'adblock' on twice registers the route only once", async () => {
  const { session, page } = newSession();
  await session.action({ action: 'adblock', enabled: true });
  await session.action({ action: 'adblock', enabled: true });
  assert.equal(page.calls.route.length, 1, 'a second enable must not stack another route');
});

test('the new verbs are pause-gated like every other action', async () => {
  const { session } = newSession();
  session.paused = true;
  for (const body of [
    { action: 'viewport', width: 360, height: 800 },
    { action: 'pdf' },
    { action: 'adblock', enabled: true },
  ]) {
    await assert.rejects(
      session.action(body),
      (err) => err.status === 409 && /paused/.test(err.message),
      `${String(body.action)} must be rejected 409 while paused`,
    );
  }
});
