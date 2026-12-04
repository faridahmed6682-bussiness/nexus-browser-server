// Nexus browser-worker server — smoke tests for the NEW job endpoints.
// Node built-ins only (node:http + node:assert). No new npm dependencies.
//
// Assumes the server is ALREADY running (the verifier starts it with
// BROWSER_WORKER_KEY=$TEST_API_KEY). Do NOT spawn the server here.
// Cases 17-18 assume the server was started WITHOUT any
// BROWSER_AGENT_* keys, so the agent job ends 'not-configured' fast
// and never launches a real AI Studio build.
//
//   PORT=3000 TEST_API_KEY=<key> node tests/smoke.mjs
//
// Env:
//   PORT         — server port, default 3000
//   TEST_API_KEY — the key the server was started with (BROWSER_WORKER_KEY)
//
// Exit code: 0 = all cases PASS, non-zero = at least one FAIL.

import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Search (lib/search.js): cases 23-24 and 26-31 are in-process unit
// tests — no network, no CSE quota spent. Case 25 is the live HTTP check.
// Cases 32-43 are in-process unit tests for the free-provider chain
// (Tavily -> Exa -> Firecrawl -> Marginalia -> SearXNG -> Mojeek ->
// Bing RSS -> Brave -> CSE -> DuckDuckGo -> Wikipedia) — stub fetchImpl,
// no network, no keys spent.
// Cases 44-48 are the browser-interaction loop cases. Case 48
// assumes the same no-BROWSER_AGENT_*-keys start as cases 17-18 (the
// loop job ends 'not-configured' fast and no browser is launched).
// Case 47 is an in-process module-load check: it requires the loop
// modules (lib/browser-agent.js + lib/guardrails.js +
// lib/browser-loop.js) and asserts the interfaces the loop engine
// calls — it needs no network and no keys.
// Cases 56-60 are the Moli leg (lib/moli.js): case 56 is in-process
// unit tests with stub binaries (plus a real-binary fetch when the
// MOLI_BIN env var is set for the run); cases 57-60 are live HTTP
// checks of /health's moli field, /api/moli/fetch, and /api/read's
// Moli-first provider. Cases 58-59 adapt to whether the server's
// Moli binary is present (available -> provider moli; absent ->
// the merged chain goes Jina -> Chromium).
// Cases 61-64 are the OpenCode leg (lib/opencode.js): live HTTP
// checks of GET /api/opencode/status and POST /api/opencode/run
// validation. Case 64 assumes the server was started WITHOUT any
// GEMINI_API_KEYS / GROQ_API_KEYS / OPENROUTER_API_KEYS (or their
// singular forms), so the run ends 503 'not installed' (no binary
// in this environment) or 'not configured' (binary present, no
// keys) and never launches a real agent run.
import { createQuotaTracker, parseDuckDuckGoHtml, isDuckDuckGoBlockPage, parseJinaSearchResponse, searchWeb, CSE_DAILY_LIMIT } from '../lib/search.js';
import { fetchRead, parseJinaEnvelope } from '../lib/jina.js';
// Cases 65-67 are the mini bash-tool agent cases (lib/mini-agent.js).
// Case 67 assumes the same no-BROWSER_AGENT_*-keys start as cases
// 17-18 (the mini job ends 'not-configured' fast and no bash runs).
// Cases 70-72 are the browser-parity Phase 3 live input cases
// (hover / upload / downloads) — local pages only, no external network.
// Cases 73-75 are the browser-parity Phase 5 cases (popups adopted as
// live sessions; permission prompts held for an Allow/Deny answer) —
// local pages only, no external network.
// Cases 76-77 are the ref click/type cases (snapshot ref clicks/fills
// by aria-ref; stale/malformed refs fail plainly) — local pages only,
// no external network.

const PORT = parseInt(process.env.PORT || '3000', 10);
const API_KEY = process.env.TEST_API_KEY || '';
const WRONG_KEY = 'wrong-key-for-smoke-test';
const BASE = `http://127.0.0.1:${PORT}`;

if (!API_KEY) {
  console.error('FAIL: TEST_API_KEY is not set — run with TEST_API_KEY=<key> node tests/smoke.mjs');
  process.exit(2);
}

const results = [];

function report(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function request({ method, path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request(
      BASE + path,
      {
        method,
        headers: {
          ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch { /* non-JSON body */ }
          resolve({ status: res.statusCode, body: json, raw });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(65000, () => req.destroy(new Error('request timed out')));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const auth = { 'x-api-key': API_KEY };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll GET /api/job/:id until a terminal status, max maxMs (default 60 s), 2 s interval.
async function waitForTerminal(jobId, maxMs = 60_000) {
  const deadline = Date.now() + maxMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await request({ method: 'GET', path: `/api/job/${jobId}`, headers: auth });
    assert.equal(last.status, 200, `GET /api/job/${jobId} -> ${last.status}: ${last.raw}`);
    assert.equal(last.body.id, jobId);
    const status = last.body.status;
    assert.ok(typeof status === 'string' && status.length > 0, 'job status must be a non-empty string');
    if (status === 'done' || status === 'failed') return last;
    await sleep(2000);
  }
  assert.fail(`job ${jobId} did not reach a terminal status within ${maxMs / 1000}s (last status: ${last?.body?.status ?? 'unknown'})`);
}

async function main() {
  // (1) GET /health -> 200, no auth
  try {
    const r = await request({ method: 'GET', path: '/health' });
    assert.equal(r.status, 200, `GET /health -> ${r.status}: ${r.raw}`);
    report('1. GET /health -> 200 (no auth)', true);
  } catch (err) {
    report('1. GET /health -> 200 (no auth)', false, err.message);
  }

  // (2) POST /api/job without key -> 401
  try {
    const r = await request({
      method: 'POST', path: '/api/job',
      body: { type: 'read', url: 'https://example.com' },
    });
    assert.equal(r.status, 401, `POST /api/job without key -> ${r.status}: ${r.raw}`);
    report('2. POST /api/job without key -> 401', true);
  } catch (err) {
    report('2. POST /api/job without key -> 401', false, err.message);
  }

  // (3) POST /api/job with wrong key -> 401
  try {
    const r = await request({
      method: 'POST', path: '/api/job',
      headers: { 'x-api-key': WRONG_KEY },
      body: { type: 'read', url: 'https://example.com' },
    });
    assert.equal(r.status, 401, `POST /api/job with wrong key -> ${r.status}: ${r.raw}`);
    report('3. POST /api/job with wrong key -> 401', true);
  } catch (err) {
    report('3. POST /api/job with wrong key -> 401', false, err.message);
  }

  // (4) POST /api/job {type:"read", url:"https://example.com"} with key -> 202 {jobId}
  let jobId;
  try {
    const r = await request({
      method: 'POST', path: '/api/job',
      headers: auth,
      body: { type: 'read', url: 'https://example.com' },
    });
    assert.equal(r.status, 202, `POST /api/job -> ${r.status}: ${r.raw}`);
    assert.ok(r.body && typeof r.body.jobId === 'string' && r.body.jobId.length > 0,
      `expected {jobId} in response, got: ${r.raw}`);
    jobId = r.body.jobId;
    report('4. POST /api/job read -> 202 with jobId', true, `jobId=${jobId}`);
  } catch (err) {
    report('4. POST /api/job read -> 202 with jobId', false, err.message);
  }

  // (5) Poll GET /api/job/:id until done/failed (max 60s)
  try {
    const r = await waitForTerminal(jobId);
    const status = r.body.status;
    assert.ok(status === 'done' || status === 'failed', `terminal status must be done/failed, got: ${status}`);
    assert.ok('progress' in r.body, 'job must include progress');
    assert.ok(Array.isArray(r.body.steps), 'job must include steps array');
    if (status === 'failed') {
      report('5. GET /api/job/:id -> terminal status', true, `status=failed (error: ${r.body.error ?? 'n/a'})`);
    } else {
      report('5. GET /api/job/:id -> terminal status', true, `status=done`);
    }
  } catch (err) {
    report('5. GET /api/job/:id -> terminal status', false, err.message);
  }

  // (6) POST /api/screenshot {url:"https://example.com"} -> 200, JPEG, < 150000 bytes
  try {
    const r = await request({
      method: 'POST', path: '/api/screenshot',
      headers: auth,
      body: { url: 'https://example.com' },
    });
    assert.equal(r.status, 200, `POST /api/screenshot -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.jpegBase64 === 'string' && r.body.jpegBase64.startsWith('/9j/'),
      'jpegBase64 must be a JPEG data string starting with "/9j/"');
    assert.ok(typeof r.body.width === 'number' && r.body.width > 0, 'width must be a positive number');
    assert.ok(typeof r.body.height === 'number' && r.body.height > 0, 'height must be a positive number');
    assert.ok(typeof r.body.bytes === 'number' && r.body.bytes > 0, 'bytes must be a positive number');
    assert.ok(r.body.bytes < 150000, `bytes must be < 150000, got ${r.body.bytes}`);
    assert.equal(r.body.width, 800, `default screenshot width must be 800, got ${r.body.width}`);
    assert.equal(r.body.height, 600, `default screenshot height must be 600, got ${r.body.height}`);
    report('6. POST /api/screenshot -> 200, JPEG < 150000 bytes', true, `${r.body.width}x${r.body.height}, ${r.body.bytes} bytes`);
  } catch (err) {
    report('6. POST /api/screenshot -> 200, JPEG < 150000 bytes', false, err.message);
  }

  // (6b) POST /api/screenshot {url:"https://example.com", viewport:{width:360,height:800}}
  // -> 200, JPEG exactly 360x800 (the site's mobile visual-QA check asks for this).
  try {
    const r = await request({
      method: 'POST', path: '/api/screenshot',
      headers: auth,
      body: { url: 'https://example.com', viewport: { width: 360, height: 800 } },
    });
    assert.equal(r.status, 200, `POST /api/screenshot with viewport -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.jpegBase64 === 'string' && r.body.jpegBase64.startsWith('/9j/'),
      'jpegBase64 must be a JPEG data string starting with "/9j/"');
    assert.equal(r.body.width, 360, `viewport screenshot width must be 360, got ${r.body.width}`);
    assert.equal(r.body.height, 800, `viewport screenshot height must be 800, got ${r.body.height}`);
    assert.ok(typeof r.body.bytes === 'number' && r.body.bytes > 0, 'bytes must be a positive number');
    report('6b. POST /api/screenshot viewport 360x800 -> 200, JPEG 360x800', true, `${r.body.width}x${r.body.height}, ${r.body.bytes} bytes`);
  } catch (err) {
    report('6b. POST /api/screenshot viewport 360x800 -> 200, JPEG 360x800', false, err.message);
  }

  // (7) POST /api/fill with a nonexistent field -> 200, filledCount 0, notFound length 1
  try {
    const r = await request({
      method: 'POST', path: '/api/fill',
      headers: auth,
      body: { url: 'https://example.com', fields: [{ name: 'nonexistent', value: 'x' }] },
    });
    assert.equal(r.status, 200, `POST /api/fill -> ${r.status}: ${r.raw}`);
    assert.equal(r.body.filledCount, 0, `filledCount must be 0, got: ${r.raw}`);
    assert.ok(Array.isArray(r.body.notFound) && r.body.notFound.length === 1,
      `notFound must have length 1, got: ${r.raw}`);
    assert.ok(typeof r.body.url === 'string' && r.body.url.length > 0, 'url must be returned');
    report('7. POST /api/fill nonexistent field -> 200, filledCount 0, notFound length 1', true);
  } catch (err) {
    report('7. POST /api/fill nonexistent field -> 200, filledCount 0, notFound length 1', false, err.message);
  }

  // (8) POST /api/screenshot without key -> 401
  try {
    const r = await request({
      method: 'POST', path: '/api/screenshot',
      body: { url: 'https://example.com' },
    });
    assert.equal(r.status, 401, `POST /api/screenshot without key -> ${r.status}: ${r.raw}`);
    report('8. POST /api/screenshot without key -> 401', true);
  } catch (err) {
    report('8. POST /api/screenshot without key -> 401', false, err.message);
  }

  // (9) Regression: {"task":"ping"} to /api/browse -> 200 pong, no browser launch
  try {
    const r = await request({
      method: 'POST', path: '/api/browse',
      headers: auth,
      body: { task: 'ping' },
    });
    assert.equal(r.status, 200, `POST /api/browse ping -> ${r.status}: ${r.raw}`);
    assert.equal(r.body.result, 'pong', `ping result must be 'pong', got: ${r.raw}`);
    assert.equal(r.body.text, 'pong', `ping text must be 'pong', got: ${r.raw}`);
    report('9. POST /api/browse {"task":"ping"} -> 200 pong', true);
  } catch (err) {
    report('9. POST /api/browse {"task":"ping"} -> 200 pong', false, err.message);
  }

  // (10) POST /api/browse with non-array cookies -> 400 'cookies must be an array'
  try {
    const r = await request({
      method: 'POST', path: '/api/browse',
      headers: auth,
      body: { url: 'https://example.com', cookies: 'not-an-array' },
    });
    assert.equal(r.status, 400, `POST /api/browse cookies=string -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.error === 'string' && r.body.error.includes('cookies must be an array'),
      `error must say 'cookies must be an array', got: ${r.raw}`);
    report('10. POST /api/browse cookies non-array -> 400', true);
  } catch (err) {
    report('10. POST /api/browse cookies non-array -> 400', false, err.message);
  }

  // (11) POST /api/browse with a valid cookies array -> 200 + cookies returned.
  // Uses about:blank so no network is needed: this proves applyCookies accepts
  // the app's {name, value, domain} shape (no path — sessions.js defaults it
  // to '/') and the response carries the harvested cookies back.
  try {
    const r = await request({
      method: 'POST', path: '/api/browse',
      headers: auth,
      body: {
        url: 'about:blank',
        cookies: [{ name: 'SID', value: 'smoke-test-value', domain: '.example.com' }],
      },
    });
    assert.equal(r.status, 200, `POST /api/browse cookies=array -> ${r.status}: ${r.raw}`);
    assert.ok(Array.isArray(r.body.cookies), `200 response must carry a cookies array, got: ${r.raw}`);
    assert.ok(r.body.cookies.some((c) => c.name === 'SID'), `harvested cookies must include SID, got: ${r.raw}`);
    report('11. POST /api/browse cookies array -> 200, cookies returned', true, `${r.body.cookies.length} cookies`);
  } catch (err) {
    report('11. POST /api/browse cookies array -> 200, cookies returned', false, err.message);
  }

  // (12) POST /api/agent/build missing prompt -> 400
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/build',
      headers: auth,
      body: {},
    });
    assert.equal(r.status, 400, `POST /api/agent/build no prompt -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.error === 'string' && r.body.error.toLowerCase().includes('prompt'),
      `error must mention prompt, got: ${r.raw}`);
    report('12. POST /api/agent/build missing prompt -> 400', true);
  } catch (err) {
    report('12. POST /api/agent/build missing prompt -> 400', false, err.message);
  }

  // (13) POST /api/agent/build empty prompt -> 400
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/build',
      headers: auth,
      body: { prompt: '   ' },
    });
    assert.equal(r.status, 400, `POST /api/agent/build empty prompt -> ${r.status}: ${r.raw}`);
    report('13. POST /api/agent/build empty prompt -> 400', true);
  } catch (err) {
    report('13. POST /api/agent/build empty prompt -> 400', false, err.message);
  }

  // (14) POST /api/agent/build prompt over 8000 chars -> 400
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/build',
      headers: auth,
      body: { prompt: 'x'.repeat(8001) },
    });
    assert.equal(r.status, 400, `POST /api/agent/build 8001-char prompt -> ${r.status}: ${r.raw}`);
    report('14. POST /api/agent/build prompt > 8000 chars -> 400', true);
  } catch (err) {
    report('14. POST /api/agent/build prompt > 8000 chars -> 400', false, err.message);
  }

  // (15) POST /api/agent/build bad url -> 400
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/build',
      headers: auth,
      body: { prompt: 'build a tiny test app', url: 'not-a-url' },
    });
    assert.equal(r.status, 400, `POST /api/agent/build bad url -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.error === 'string' && r.body.error.includes('Invalid URL'),
      `error must say 'Invalid URL', got: ${r.raw}`);
    report('15. POST /api/agent/build bad url -> 400', true);
  } catch (err) {
    report('15. POST /api/agent/build bad url -> 400', false, err.message);
  }

  // (16) POST /api/agent/build maxMinutes non-number -> 400
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/build',
      headers: auth,
      body: { prompt: 'build a tiny test app', maxMinutes: 'ten' },
    });
    assert.equal(r.status, 400, `POST /api/agent/build maxMinutes=string -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.error === 'string' && r.body.error.includes('maxMinutes must be a number'),
      `error must say 'maxMinutes must be a number', got: ${r.raw}`);
    report('16. POST /api/agent/build maxMinutes non-number -> 400', true);
  } catch (err) {
    report('16. POST /api/agent/build maxMinutes non-number -> 400', false, err.message);
  }

  // (17) POST /api/agent/build maxMinutes out of range is clamped, not rejected.
  // server.js: Math.max(1, Math.min(20, Math.floor(maxMinutes))) — so 0 and
  // 999 must both be accepted with 202. The clamp itself is not visible via
  // the public API (params are stripped from publicJob), so acceptance is
  // the observable behaviour. The first job (maxMinutes 0) is reused for
  // cases 18 and 20.
  let agentJobId = null;
  try {
    for (const mm of [0, 999]) {
      const r = await request({
        method: 'POST', path: '/api/agent/build',
        headers: auth,
        body: { prompt: 'build a tiny test app', maxMinutes: mm },
      });
      assert.equal(r.status, 202, `POST /api/agent/build maxMinutes=${mm} -> ${r.status}: ${r.raw}`);
      assert.ok(r.body && typeof r.body.jobId === 'string' && r.body.jobId.length > 0,
        `expected {jobId} in response, got: ${r.raw}`);
      if (mm === 0) agentJobId = r.body.jobId;
    }
    report('17. POST /api/agent/build maxMinutes 0 and 999 -> 202 (clamped, not rejected)', true, `jobId=${agentJobId}`);
  } catch (err) {
    report('17. POST /api/agent/build maxMinutes 0 and 999 -> 202 (clamped, not rejected)', false, err.message);
  }

  // (18) Agent job with NO agent keys configured -> done, result 'not-configured'.
  // lib/aistudio-agent.js gates on anyLegConfigured() BEFORE launching any
  // browser, so no real AI Studio build is started. Requires the server to
  // have been started without BROWSER_AGENT_* keys (see header comment).
  let agentJobTerminal = false;
  try {
    assert.ok(agentJobId, 'no agent jobId from case 17');
    const r = await waitForTerminal(agentJobId, 30_000);
    assert.equal(r.body.status, 'done', `agent job status must be 'done', got: ${r.raw}`);
    assert.ok(r.body.result && r.body.result.status === 'not-configured',
      `result.status must be 'not-configured', got: ${r.raw}`);
    const errText = (r.body.result && r.body.result.error) || '';
    assert.ok(/not configured/i.test(errText),
      `result.error must mention the agent LLM is not configured, got: ${errText}`);
    assert.ok(errText.includes('BROWSER_AGENT_GEMINI_KEY'),
      `result.error must name BROWSER_AGENT_GEMINI_KEY, got: ${errText}`);
    agentJobTerminal = true;
    report('18. Agent job, no agent keys -> done / not-configured (no browser launched)', true, errText.slice(0, 80));
  } catch (err) {
    report('18. Agent job, no agent keys -> done / not-configured (no browser launched)', false, err.message);
  }

  // (19) POST /api/job/:id/cancel unknown id -> 404
  try {
    const r = await request({
      method: 'POST', path: '/api/job/00000000-0000-0000-0000-000000000000/cancel',
      headers: auth,
      body: {},
    });
    assert.equal(r.status, 404, `POST /api/job/:id/cancel unknown -> ${r.status}: ${r.raw}`);
    report('19. POST /api/job/:id/cancel unknown id -> 404', true);
  } catch (err) {
    report('19. POST /api/job/:id/cancel unknown id -> 404', false, err.message);
  }

  // (20) POST /api/job/:id/cancel of a terminal job -> 400.
  // Reuses the agent job from case 18, which is 'done' (terminal).
  try {
    assert.ok(agentJobId, 'no agent jobId from case 17');
    assert.ok(agentJobTerminal, 'agent job from case 18 did not reach a terminal status');
    const r = await request({
      method: 'POST', path: `/api/job/${agentJobId}/cancel`,
      headers: auth,
      body: {},
    });
    assert.equal(r.status, 400, `POST /api/job/:id/cancel terminal job -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.error === 'string' && r.body.error.includes('already finished'),
      `error must say the job is already finished, got: ${r.raw}`);
    report('20. POST /api/job/:id/cancel terminal job -> 400', true);
  } catch (err) {
    report('20. POST /api/job/:id/cancel terminal job -> 400', false, err.message);
  }

  // (21) POST /api/search without key -> 401
  try {
    const r = await request({
      method: 'POST', path: '/api/search',
      body: { q: 'dhaka weather' },
    });
    assert.equal(r.status, 401, `POST /api/search without key -> ${r.status}: ${r.raw}`);
    report('21. POST /api/search without key -> 401', true);
  } catch (err) {
    report('21. POST /api/search without key -> 401', false, err.message);
  }

  // (22) POST /api/search with a bad q -> 400 (missing, empty, non-string)
  try {
    for (const bad of [{}, { q: '' }, { q: '   ' }, { q: 123 }, { q: 'x'.repeat(501) }]) {
      const r = await request({
        method: 'POST', path: '/api/search',
        headers: auth,
        body: bad,
      });
      assert.equal(r.status, 400, `POST /api/search q=${JSON.stringify(bad).slice(0, 30)} -> ${r.status}: ${r.raw}`);
    }
    report('22. POST /api/search bad q (missing/empty/non-string/too long) -> 400', true);
  } catch (err) {
    report('22. POST /api/search bad q (missing/empty/non-string/too long) -> 400', false, err.message);
  }

  // (23) In-process: parseDuckDuckGoHtml decodes DDG's uddg-wrapped
  // links, strips tags/entities, and zips snippets by position.
  try {
    const canned = `
<div class="result results_links results_links_deep web-result">
<div class="links_main links_deep result__body">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdhaka&amp;rut=abc">Dhaka Weather &amp; Forecast</a></h2>
<a class="result__snippet" href="https://example.com/dhaka">Today in Dhaka: 28C, light rain and humidity.</a>
</div></div>
<div class="result results_links results_links_deep web-result">
<div class="links_main links_deep result__body">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="https://example.org/bangladesh">Bangladesh News</a></h2>
<a class="result__snippet" href="https://example.org/bangladesh">Latest headlines from Bangladesh.</a>
</div></div>`;
    const parsed = parseDuckDuckGoHtml(canned);
    assert.equal(parsed.length, 2, `expected 2 results, got: ${JSON.stringify(parsed)}`);
    assert.equal(parsed[0].url, 'https://example.com/dhaka', `uddg must decode, got: ${parsed[0].url}`);
    assert.equal(parsed[0].title, 'Dhaka Weather & Forecast', `title entities must decode, got: ${parsed[0].title}`);
    assert.equal(parsed[0].snippet, 'Today in Dhaka: 28C, light rain and humidity.');
    assert.equal(parsed[1].url, 'https://example.org/bangladesh');
    assert.equal(parsed[1].snippet, 'Latest headlines from Bangladesh.');
    assert.equal(parseDuckDuckGoHtml('<html><body>no results here</body></html>').length, 0);
    report('23. parseDuckDuckGoHtml decodes uddg links + titles + snippets', true);
  } catch (err) {
    report('23. parseDuckDuckGoHtml decodes uddg links + titles + snippets', false, err.message);
  }

  // (24) In-process: the CSE quota tracker blocks the 101st call and
  // resets at midnight UTC. No real quota is spent (temp state file).
  try {
    assert.equal(CSE_DAILY_LIMIT, 100, `CSE_DAILY_LIMIT must be 100, got: ${CSE_DAILY_LIMIT}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cse-quota-'));
    const stateFile = path.join(dir, 'search-quota.json');
    const tracker = createQuotaTracker(stateFile);
    assert.equal(tracker.remaining(), 100, `fresh tracker must have 100 left, got: ${tracker.remaining()}`);
    assert.equal(tracker.canUse(), true);
    for (let i = 0; i < 100; i += 1) tracker.recordUse();
    assert.equal(tracker.usedToday(), 100);
    assert.equal(tracker.remaining(), 0, `after 100 uses, remaining must be 0, got: ${tracker.remaining()}`);
    assert.equal(tracker.canUse(), false, 'the 101st CSE call must be blocked');
    // A fresh tracker on the same file reads the persisted count back.
    const tracker2 = createQuotaTracker(stateFile);
    assert.equal(tracker2.remaining(), 0, 'persisted state must survive a restart');
    // Yesterday's state resets to a full 100.
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    fs.writeFileSync(stateFile, JSON.stringify({ date: yesterday, used: 100 }));
    const tracker3 = createQuotaTracker(stateFile);
    assert.equal(tracker3.remaining(), 100, `new UTC day must reset to 100, got: ${tracker3.remaining()}`);
    fs.rmSync(dir, { recursive: true, force: true });
    report('24. CSE quota tracker: 100/day, 101st blocked, midnight UTC reset', true);
  } catch (err) {
    report('24. CSE quota tracker: 100/day, 101st blocked, midnight UTC reset', false, err.message);
  }

  // (25) Live HTTP: POST /api/search with CSE unconfigured -> the
  // first working leg of the 11-leg chain answers (in the sandbox
  // that is usually a no-key leg such as Marginalia/Mojeek/Bing, or
  // 502 when the sandbox blocks outbound network entirely). The real
  // full-chain behaviour is verified on Railway/Render after deploy,
  // where outbound network works.
  try {
    const r = await request({
      method: 'POST', path: '/api/search',
      headers: auth,
      body: { q: 'dhaka weather' },
    });
    if (r.status === 200) {
      const knownProviders = ['tavily', 'exa', 'firecrawl', 'marginalia', 'searxng', 'mojeek', 'bing', 'brave', 'google', 'duckduckgo', 'wikipedia'];
      assert.ok(knownProviders.includes(r.body.provider), `provider must be a known chain leg, got: ${r.raw}`);
      assert.ok(Array.isArray(r.body.results), `results must be an array, got: ${r.raw}`);
      if (r.body.provider !== 'google') {
        assert.equal(r.body.quotaRemaining, null, `quotaRemaining must be null for non-Google providers, got: ${r.raw}`);
      }
      report('25. POST /api/search (CSE unconfigured) -> 200, first working chain leg answers', true, `${r.body.provider}: ${r.body.results.length} results`);
    } else {
      assert.equal(r.status, 502, `POST /api/search -> ${r.status}: ${r.raw}`);
      assert.ok(typeof r.body.error === 'string' && /Search failed|খোঁজা যায়নি/.test(r.body.error),
        `502 error must explain the search failure, got: ${r.raw}`);
      report('25. POST /api/search (CSE unconfigured) -> 502, no chain leg reachable from sandbox', true, 'live chain needs Railway/Render');
    }
  } catch (err) {
    report('25. POST /api/search (CSE unconfigured) -> 200 from a chain leg or 502', false, err.message);
  }

  // (26) In-process: the DDG bot-check page is detected, and a 202 on
  // the first DDG attempt is retried once (stub fetch — no network, no
  // quota). The stub routes by host: only the DuckDuckGo host gets the
  // 202-then-200 sequence; the earlier no-key legs (Marginalia, Mojeek,
  // Bing) get empty answers so they fall through without consuming the
  // DDG retry. Counts are per-host, so the DDG leg itself must show
  // exactly 2 calls.
  try {
    const blockPage = '<html><head><title>\n        DuckDuckGo\n    </title></head><body>no results</body></html>';
    const goodPage = '<a rel="nofollow" class="result__a" href="https://example.com/a">Alpha</a><a class="result__snippet" href="https://example.com/a">Alpha snippet.</a><a rel="nofollow" class="result__a" href="https://example.com/b">Beta</a><a class="result__snippet" href="https://example.com/b">Beta snippet.</a>';
    const normalNoResults = '<html><head><title>zxqvjk at DuckDuckGo</title></head><body>no results found</body></html>';
    assert.equal(isDuckDuckGoBlockPage(blockPage), true, 'bare-title page with no links must be a block page');
    assert.equal(isDuckDuckGoBlockPage(normalNoResults), false, 'a genuine no-results page must NOT be a block page');
    assert.equal(isDuckDuckGoBlockPage(goodPage), false, 'a results page must NOT be a block page');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cse-retry-'));
    const tracker = createQuotaTracker(path.join(dir, 'search-quota.json'));
    let ddgCalls = 0;
    const emptyJson = { ok: true, status: 200, json: async () => ({ results: [] }), text: async () => '{"results":[]}' };
    const emptyPage = { ok: true, status: 200, json: async () => ({}), text: async () => '<html></html>' };
    const flakyFetch = async (url) => {
      const u = String(url);
      if (u.includes('html.duckduckgo.com')) {
        ddgCalls += 1;
        if (ddgCalls === 1) return { status: 202, text: async () => blockPage };
        return { status: 200, text: async () => goodPage };
      }
      return u.includes('api2.marginalia-search.com') ? emptyJson : emptyPage;
    };
    const r1 = await searchWeb('test query', { tracker, fetchImpl: flakyFetch });
    assert.equal(ddgCalls, 2, `202 must be retried once by the DDG leg (ddg calls=${ddgCalls})`);
    assert.equal(r1.provider, 'duckduckgo');
    assert.equal(r1.results.length, 2, `expected 2 results after retry, got: ${JSON.stringify(r1.results)}`);
    const alwaysBlocked = async () => ({ status: 202, text: async () => blockPage });
    await assert.rejects(searchWeb('test query', { tracker, fetchImpl: alwaysBlocked }), /blocked|HTTP 202/);
    fs.rmSync(dir, { recursive: true, force: true });
    report('26. DDG bot-check detected; 202 retried once, persistent block throws', true);
  } catch (err) {
    report('26. DDG bot-check detected; 202 retried once, persistent block throws', false, err.message);
  }

  // (27-31) In-process Brave Search cases — stub fetchImpl, no network.
  // Agreed contract with lib/search.js (Worker A): searchWeb(query,
  // { tracker, fetchImpl }) passes fetchImpl to BOTH the Brave leg and
  // the DuckDuckGo leg, so one stub serves both by dispatching on the
  // URL (Brave URLs contain 'api.search.brave.com'). The Brave leg
  // reads BRAVE_SEARCH_API_KEY from process.env at call time; when it
  // is unset Brave is skipped and DuckDuckGo answers. CSE keys are
  // cleared around these cases too, so they stay hermetic whichever
  // order Worker A tries CSE vs Brave in.
  const ddgGoodPage = '<a rel="nofollow" class="result__a" href="https://example.com/a">Alpha</a><a class="result__snippet" href="https://example.com/a">Alpha snippet.</a><a rel="nofollow" class="result__a" href="https://example.com/b">Beta</a><a class="result__snippet" href="https://example.com/b">Beta snippet.</a>';
  // Fetch-like Brave response: Worker A may read .ok/.status and either
  // .json() or .text(), so the stub provides all four.
  const braveResponse = (status, payload) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  });
  const ddgResponse = (html) => ({ ok: true, status: 200, text: async () => html, json: async () => ({}) });
  // Dispatching stub: routes by host. The no-key legs ahead of Brave
  // (Marginalia, Mojeek, Bing) get empty answers so they fall through
  // without being counted as DuckDuckGo calls; only
  // html.duckduckgo.com counts as a DDG call. Every stub response
  // carries both .json() and .text() since legs read either.
  const emptyJsonResponse = { ok: true, status: 200, json: async () => ({ results: [] }), text: async () => '{"results":[]}' };
  const emptyPageResponse = { ok: true, status: 200, json: async () => ({}), text: async () => '<html></html>' };
  const emptyRssResponse = { ok: true, status: 200, json: async () => ({}), text: async () => '<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>' };
  const makeSearchStub = (braveImpl, counts) => async (url) => {
    const u = String(url);
    if (u.includes('api.search.brave.com')) {
      counts.brave += 1;
      return braveImpl(counts.brave);
    }
    if (u.includes('api2.marginalia-search.com')) return emptyJsonResponse;
    if (u.includes('www.mojeek.com')) return emptyPageResponse;
    if (u.includes('www.bing.com')) return emptyRssResponse;
    if (u.includes('en.wikipedia.org')) return { ok: true, status: 200, json: async () => ({ query: { search: [] } }), text: async () => '{}' };
    if (u.includes('html.duckduckgo.com')) {
      counts.ddg += 1;
      return ddgResponse(ddgGoodPage);
    }
    throw new Error('makeSearchStub: unexpected URL ' + u);
  };
  // Apply env overrides (undefined value = delete the var) and return a
  // restore function. Always used with try/finally so no case leaks env
  // into the cases after it.
  const withSearchEnv = (overrides) => {
    const prev = {
      BRAVE_SEARCH_API_KEY: process.env.BRAVE_SEARCH_API_KEY,
      GOOGLE_CSE_API_KEY: process.env.GOOGLE_CSE_API_KEY,
      GOOGLE_CSE_CX: process.env.GOOGLE_CSE_CX,
    };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return () => {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
  };
  const braveTestTracker = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brave-search-'));
    return { dir, tracker: createQuotaTracker(path.join(dir, 'search-quota.json')) };
  };

  // (27) In-process: no BRAVE_SEARCH_API_KEY -> Brave is skipped
  // entirely (never called) and the DuckDuckGo stub answers.
  try {
    const { dir, tracker } = braveTestTracker();
    const restoreEnv = withSearchEnv({
      BRAVE_SEARCH_API_KEY: undefined,
      GOOGLE_CSE_API_KEY: undefined,
      GOOGLE_CSE_CX: undefined,
    });
    try {
      const counts = { brave: 0, ddg: 0 };
      const fetchStub = makeSearchStub(() => braveResponse(200, { web: { results: [] } }), counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.brave, 0, `Brave must not be called without a key (brave calls=${counts.brave})`);
      assert.equal(counts.ddg, 1, `DuckDuckGo must answer once (ddg calls=${counts.ddg})`);
      assert.equal(r.provider, 'duckduckgo');
      assert.equal(r.results.length, 2, `expected 2 DDG results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Alpha');
      assert.equal(r.quotaRemaining, null, `quotaRemaining must be null, got: ${r.quotaRemaining}`);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('27. No BRAVE_SEARCH_API_KEY -> Brave skipped, DuckDuckGo answers', true);
  } catch (err) {
    report('27. No BRAVE_SEARCH_API_KEY -> Brave skipped, DuckDuckGo answers', false, err.message);
  }

  // (28) In-process: BRAVE key set + Brave 200 JSON -> provider brave,
  // description mapped to snippet, quotaRemaining null, DDG never called.
  try {
    const { dir, tracker } = braveTestTracker();
    const restoreEnv = withSearchEnv({
      BRAVE_SEARCH_API_KEY: 'test-brave-key',
      GOOGLE_CSE_API_KEY: undefined,
      GOOGLE_CSE_CX: undefined,
    });
    try {
      const bravePayload = { web: { results: [
        { title: 'Brave Alpha', url: 'https://example.com/brave-a', description: 'Brave alpha snippet.' },
        { title: 'Brave Beta', url: 'https://example.com/brave-b', description: 'Brave beta snippet.' },
      ] } };
      const counts = { brave: 0, ddg: 0 };
      const fetchStub = makeSearchStub(() => braveResponse(200, bravePayload), counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.brave, 1, `Brave must be called once (brave calls=${counts.brave})`);
      assert.equal(counts.ddg, 0, `DuckDuckGo must not be called when Brave succeeds (ddg calls=${counts.ddg})`);
      assert.equal(r.provider, 'brave');
      assert.equal(r.results.length, 2, `expected 2 Brave results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Brave Alpha');
      assert.equal(r.results[0].url, 'https://example.com/brave-a');
      assert.equal(r.results[0].snippet, 'Brave alpha snippet.', 'description must become snippet');
      assert.equal(r.results[1].title, 'Brave Beta');
      assert.equal(r.results[1].snippet, 'Brave beta snippet.');
      assert.equal(r.quotaRemaining, null, `quotaRemaining must be null for Brave, got: ${r.quotaRemaining}`);
      assert.equal(tracker.remaining(), 100, 'Brave must not spend CSE quota');
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('28. BRAVE key + Brave 200 JSON -> provider brave, description -> snippet', true);
  } catch (err) {
    report('28. BRAVE key + Brave 200 JSON -> provider brave, description -> snippet', false, err.message);
  }

  // (29) In-process: Brave 401 -> falls through to the DuckDuckGo stub.
  try {
    const { dir, tracker } = braveTestTracker();
    const restoreEnv = withSearchEnv({
      BRAVE_SEARCH_API_KEY: 'test-brave-key',
      GOOGLE_CSE_API_KEY: undefined,
      GOOGLE_CSE_CX: undefined,
    });
    try {
      const counts = { brave: 0, ddg: 0 };
      const fetchStub = makeSearchStub(() => braveResponse(401, { message: 'Unauthorized' }), counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.ok(counts.brave >= 1, `Brave must be attempted (brave calls=${counts.brave})`);
      assert.equal(counts.ddg, 1, `DuckDuckGo must answer the fallback once (ddg calls=${counts.ddg})`);
      assert.equal(r.provider, 'duckduckgo');
      assert.equal(r.results.length, 2, `expected 2 DDG results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Alpha');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('29. Brave 401 -> falls through to DuckDuckGo', true);
  } catch (err) {
    report('29. Brave 401 -> falls through to DuckDuckGo', false, err.message);
  }

  // (30) In-process: Brave 200 with empty web.results -> falls through
  // to the DuckDuckGo stub (empty is not a successful answer).
  try {
    const { dir, tracker } = braveTestTracker();
    const restoreEnv = withSearchEnv({
      BRAVE_SEARCH_API_KEY: 'test-brave-key',
      GOOGLE_CSE_API_KEY: undefined,
      GOOGLE_CSE_CX: undefined,
    });
    try {
      const counts = { brave: 0, ddg: 0 };
      const fetchStub = makeSearchStub(() => braveResponse(200, { web: { results: [] } }), counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.ok(counts.brave >= 1, `Brave must be attempted (brave calls=${counts.brave})`);
      assert.equal(counts.ddg, 1, `DuckDuckGo must answer the fallback once (ddg calls=${counts.ddg})`);
      assert.equal(r.provider, 'duckduckgo');
      assert.equal(r.results.length, 2, `expected 2 DDG results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('30. Brave 200 with empty results -> falls through to DuckDuckGo', true);
  } catch (err) {
    report('30. Brave 200 with empty results -> falls through to DuckDuckGo', false, err.message);
  }

  // (31) In-process: Brave 500 on the first attempt, 200 on the retry
  // -> provider brave (retry-once, no fall-through to DuckDuckGo).
  try {
    const { dir, tracker } = braveTestTracker();
    const restoreEnv = withSearchEnv({
      BRAVE_SEARCH_API_KEY: 'test-brave-key',
      GOOGLE_CSE_API_KEY: undefined,
      GOOGLE_CSE_CX: undefined,
    });
    try {
      const bravePayload = { web: { results: [
        { title: 'Brave Alpha', url: 'https://example.com/brave-a', description: 'Brave alpha snippet.' },
      ] } };
      const counts = { brave: 0, ddg: 0 };
      const fetchStub = makeSearchStub(
        (call) => (call === 1
          ? braveResponse(500, { message: 'Internal Server Error' })
          : braveResponse(200, bravePayload)),
        counts,
      );
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.brave, 2, `Brave 500 must be retried once (brave calls=${counts.brave})`);
      assert.equal(counts.ddg, 0, `DuckDuckGo must not be called after a successful Brave retry (ddg calls=${counts.ddg})`);
      assert.equal(r.provider, 'brave');
      assert.equal(r.results.length, 1, `expected 1 Brave result after retry, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Brave Alpha');
      assert.equal(r.results[0].url, 'https://example.com/brave-a');
      assert.equal(r.results[0].snippet, 'Brave alpha snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('31. Brave 500 then 200 on retry -> provider brave', true);
  } catch (err) {
    report('31. Brave 500 then 200 on retry -> provider brave', false, err.message);
  }

  // (32-43) In-process free-provider chain cases — stub fetchImpl, no
  // network, no keys spent. Agreed contract with lib/search.js
  // (Worker 2): searchWeb(query, { tracker, fetchImpl }) passes
  // fetchImpl to EVERY leg; each leg throws on HTTP error or empty
  // results and the chain falls through; the first non-empty results
  // win with quotaRemaining null (Google CSE excepted). Chain order:
  // Tavily -> Exa -> Firecrawl -> Jina -> Marginalia -> SearXNG -> Mojeek ->
  // Bing RSS -> Brave -> Google CSE -> DuckDuckGo -> Wikipedia.
  // (The Jina leg is skipped when JINA_API_KEY is unset.)
  // The stub below dispatches on URL host and counts calls per host.
  // ASSUMPTIONS to reconcile with Worker 2's lib (see handoff report):
  // Exa maps `text` -> snippet; SearXNG maps `content` -> snippet;
  // Wikipedia answers the OpenSearch array shape
  // [query, titles[], descriptions[], urls[]]; Mojeek HTML follows
  // the real SearXNG-documented structure (ul.results-standard >
  // li > a.ob[href] + h2 > a[title] + p.s[snippet]); a 5xx leg is
  // retried once (Brave-leg pattern) while 4xx fails fast.
  const jsonResponse = (status, payload) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  });
  const textResponse = (status, text) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => { try { return JSON.parse(text); } catch { return {}; } },
    text: async () => text,
  });
  const zeroCounts = () => ({
    tavily: 0, exa: 0, firecrawl: 0, jina: 0, marginalia: 0, searxng: 0,
    mojeek: 0, bing: 0, brave: 0, cse: 0, ddg: 0, wikipedia: 0,
  });
  // Dispatching stub: routes by URL host (SearXNG host taken from the
  // live process.env.SEARXNG_URL), counts calls per leg, and runs the
  // per-leg impl for that host (default: HTTP 404, so an unexpected
  // leg fails loudly instead of answering). DDG defaults to the canned
  // good page (same as the Brave cases above) when no ddg impl is
  // given. Any URL matching no known host throws — a leg calling
  // somewhere unexpected must fail the case, not silently pass.
  const makeFreeSearchStub = (impls, counts) => async (url) => {
    const u = String(url);
    let searxngHost = '';
    try { searxngHost = new URL(process.env.SEARXNG_URL || '').hostname; } catch { /* SEARXNG_URL unset */ }
    const pick = (key) => {
      counts[key] += 1;
      const impl = impls[key];
      if (typeof impl === 'function') return impl(counts[key]);
      return jsonResponse(404, { error: `no stub for ${key}` });
    };
    if (u.includes('api.tavily.com')) return pick('tavily');
    if (u.includes('api.exa.ai')) return pick('exa');
    if (u.includes('api.firecrawl.dev')) return pick('firecrawl');
    if (u.includes('s.jina.ai')) return pick('jina');
    if (u.includes('api2.marginalia-search.com')) return pick('marginalia');
    if (searxngHost) {
      try { if (new URL(u).hostname === searxngHost) return pick('searxng'); } catch { /* not a URL */ }
    }
    if (u.includes('www.mojeek.com')) return pick('mojeek');
    if (u.includes('www.bing.com')) return pick('bing');
    if (u.includes('api.search.brave.com')) return pick('brave');
    if (u.includes('www.googleapis.com')) return pick('cse');
    if (u.includes('html.duckduckgo.com')) return pick('ddg');
    if (u.includes('en.wikipedia.org')) return pick('wikipedia');
    throw new Error('free-search stub: unexpected fetch URL ' + u);
  };
  // Apply env overrides (undefined value = delete the var) and return
  // a restore function. Covers every key the free chain reads, so
  // cases stay hermetic. Always used with try/finally.
  const withFreeSearchEnv = (overrides) => {
    const keys = ['TAVILY_API_KEY', 'EXA_API_KEY', 'FIRECRAWL_API_KEY', 'SEARXNG_URL', 'BRAVE_SEARCH_API_KEY', 'GOOGLE_CSE_API_KEY', 'GOOGLE_CSE_CX'];
    const prev = {};
    for (const key of keys) prev[key] = process.env[key];
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return () => {
      for (const key of keys) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
    };
  };
  const freeTestTracker = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-search-'));
    return { dir, tracker: createQuotaTracker(path.join(dir, 'search-quota.json')) };
  };
  // Fail if any leg outside `allowed` was called at all.
  const assertOnlyLegsCalled = (counts, allowed) => {
    for (const [key, n] of Object.entries(counts)) {
      if (!allowed.includes(key)) {
        assert.equal(n, 0, `${key} leg must not be called (${key} calls=${n})`);
      }
    }
  };
  const noKeysEnv = {
    TAVILY_API_KEY: undefined, EXA_API_KEY: undefined, FIRECRAWL_API_KEY: undefined,
    SEARXNG_URL: undefined, BRAVE_SEARCH_API_KEY: undefined,
    GOOGLE_CSE_API_KEY: undefined, GOOGLE_CSE_CX: undefined,
  };
  const allKeysEnv = {
    TAVILY_API_KEY: 'test-tavily-key', EXA_API_KEY: 'test-exa-key',
    FIRECRAWL_API_KEY: 'test-firecrawl-key', SEARXNG_URL: 'http://searxng.test:8080',
    BRAVE_SEARCH_API_KEY: 'test-brave-key',
    GOOGLE_CSE_API_KEY: 'test-cse-key', GOOGLE_CSE_CX: 'test-cse-cx',
  };
  // Canned payloads in the real API shapes (see header note above).
  const tavilyPayload = { results: [
    { title: 'Tavily Alpha', url: 'https://example.com/tavily-a', content: 'Tavily alpha snippet.', score: 0.9 },
    { title: 'Tavily Beta', url: 'https://example.com/tavily-b', content: 'Tavily beta snippet.', score: 0.8 },
  ] };
  const exaPayload = { results: [
    { title: 'Exa Alpha', url: 'https://example.com/exa-a', text: 'Exa alpha snippet.' },
    { title: 'Exa Beta', url: 'https://example.com/exa-b', text: 'Exa beta snippet.' },
  ] };
  const firecrawlPayload = { success: true, data: [
    { title: 'Firecrawl Alpha', url: 'https://example.com/firecrawl-a', description: 'Firecrawl alpha snippet.' },
    { title: 'Firecrawl Beta', url: 'https://example.com/firecrawl-b', description: 'Firecrawl beta snippet.' },
  ] };
  const marginaliaPayload = { query: 'test query', license: 'test', results: [
    { title: 'Marginalia Alpha', url: 'https://example.com/marg-a', description: 'Marginalia alpha snippet.' },
    { title: 'Marginalia Beta', url: 'https://example.com/marg-b', description: 'Marginalia beta snippet.' },
  ] };
  const searxngPayload = { query: 'test query', number_of_results: 2, results: [
    { title: 'SearXNG Alpha', url: 'https://example.com/searxng-a', content: 'SearXNG alpha snippet.', engine: 'test' },
    { title: 'SearXNG Beta', url: 'https://example.com/searxng-b', content: 'SearXNG beta snippet.', engine: 'test' },
  ] };
  // Real Mojeek results markup (SearXNG mojeek engine): each result
  // is an <li> under ul.results-standard with an <a class="ob">
  // carrying the URL, an <h2><a> title, and a <p class="s"> snippet.
  const mojeekGoodPage = `<ul class="results-standard">
<li><a class="ob" href="https://example.com/mojeek-a">example.com/mojeek-a</a><h2><a href="https://example.com/mojeek-a">Mojeek Alpha</a></h2><p class="s">Mojeek alpha snippet.</p></li>
<li><a class="ob" href="https://example.com/mojeek-b">example.com/mojeek-b</a><h2><a href="https://example.com/mojeek-b">Mojeek Beta</a></h2><p class="s">Mojeek beta snippet.</p></li>
</ul>`;
  const mojeekEmptyPage = '<html><body><ul class="results-standard"></ul></body></html>';
  const bingRssGood = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>test query - Bing</title>
<item><title>Bing Alpha</title><link>https://example.com/bing-a</link><description>Bing alpha snippet.</description></item>
<item><title>Bing Beta</title><link>https://example.com/bing-b</link><description>Bing beta snippet.</description></item>
</channel></rss>`;
  const bingRssEmpty = '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>test query - Bing</title></channel></rss>';
  // Wikipedia list=search shape: {query:{search:[{title, snippet}]}} —
  // this is what lib/free-providers.js parses (NOT the OpenSearch
  // array shape, which the parser does not accept).
  const wikipediaPayload = { query: { search: [
    { title: 'Wiki Alpha', snippet: 'Wiki alpha snippet.' },
    { title: 'Wiki Beta', snippet: 'Wiki beta snippet.' },
  ] } };
  // DDG default for the free stub (same canned page as cases 27-31).
  const freeDdgImpl = () => ddgResponse(ddgGoodPage);

  // (32) In-process: Tavily 200 -> provider tavily, content mapped
  // to snippet, quotaRemaining null, no other leg called.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv, TAVILY_API_KEY: 'test-tavily-key' });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({ tavily: () => jsonResponse(200, tavilyPayload), ddg: freeDdgImpl }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.tavily, 1, `Tavily must be called once (tavily calls=${counts.tavily})`);
      assertOnlyLegsCalled(counts, ['tavily']);
      assert.equal(r.provider, 'tavily');
      assert.equal(r.results.length, 2, `expected 2 Tavily results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Tavily Alpha');
      assert.equal(r.results[0].url, 'https://example.com/tavily-a');
      assert.equal(r.results[0].snippet, 'Tavily alpha snippet.', 'content must become snippet');
      assert.equal(r.results[1].title, 'Tavily Beta');
      assert.equal(r.results[1].snippet, 'Tavily beta snippet.');
      assert.equal(r.quotaRemaining, null, `quotaRemaining must be null for Tavily, got: ${r.quotaRemaining}`);
      assert.equal(tracker.remaining(), 100, 'Tavily must not spend CSE quota');
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('32. Tavily 200 -> provider tavily, content -> snippet, no other leg called', true);
  } catch (err) {
    report('32. Tavily 200 -> provider tavily, content -> snippet, no other leg called', false, err.message);
  }

  // (33) In-process: Tavily 401 -> falls through to Exa 200 ->
  // provider exa (4xx fails fast, no retry — Brave-leg pattern).
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv, TAVILY_API_KEY: 'test-tavily-key', EXA_API_KEY: 'test-exa-key' });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        tavily: () => jsonResponse(401, { detail: 'Unauthorized' }),
        exa: () => jsonResponse(200, exaPayload),
        ddg: freeDdgImpl,
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.ok(counts.tavily >= 1, `Tavily must be attempted (tavily calls=${counts.tavily})`);
      assert.equal(counts.exa, 1, `Exa must answer once (exa calls=${counts.exa})`);
      assertOnlyLegsCalled(counts, ['tavily', 'exa']);
      assert.equal(r.provider, 'exa');
      assert.equal(r.results.length, 2, `expected 2 Exa results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Exa Alpha');
      assert.equal(r.results[0].url, 'https://example.com/exa-a');
      assert.equal(r.results[0].snippet, 'Exa alpha snippet.', 'text must become snippet');
      assert.equal(r.results[1].title, 'Exa Beta');
      assert.equal(r.results[1].snippet, 'Exa beta snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('33. Tavily 401 -> falls through to Exa 200, provider exa', true);
  } catch (err) {
    report('33. Tavily 401 -> falls through to Exa 200, provider exa', false, err.message);
  }

  // (34) In-process: Exa 500 on the first attempt, 200 on the retry
  // -> provider exa, exactly 2 Exa calls (retry-once on 5xx, same as
  // the Brave leg in case 31). Only the Exa key is set, so Tavily is
  // skipped, not failed.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv, EXA_API_KEY: 'test-exa-key' });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        exa: (call) => (call === 1
          ? jsonResponse(500, { error: 'Internal Server Error' })
          : jsonResponse(200, exaPayload)),
        ddg: freeDdgImpl,
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.exa, 2, `Exa 500 must be retried once (exa calls=${counts.exa})`);
      assertOnlyLegsCalled(counts, ['exa']);
      assert.equal(r.provider, 'exa');
      assert.equal(r.results.length, 2, `expected 2 Exa results after retry, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Exa Alpha');
      assert.equal(r.results[0].url, 'https://example.com/exa-a');
      assert.equal(r.results[0].snippet, 'Exa alpha snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('34. Exa 500 then 200 on retry -> provider exa, exactly 2 Exa calls', true);
  } catch (err) {
    report('34. Exa 500 then 200 on retry -> provider exa, exactly 2 Exa calls', false, err.message);
  }

  // (35) In-process: Firecrawl 200 -> provider firecrawl,
  // description mapped to snippet. Only the Firecrawl key is set.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv, FIRECRAWL_API_KEY: 'test-firecrawl-key' });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({ firecrawl: () => jsonResponse(200, firecrawlPayload), ddg: freeDdgImpl }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.firecrawl, 1, `Firecrawl must be called once (firecrawl calls=${counts.firecrawl})`);
      assertOnlyLegsCalled(counts, ['firecrawl']);
      assert.equal(r.provider, 'firecrawl');
      assert.equal(r.results.length, 2, `expected 2 Firecrawl results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Firecrawl Alpha');
      assert.equal(r.results[0].url, 'https://example.com/firecrawl-a');
      assert.equal(r.results[0].snippet, 'Firecrawl alpha snippet.', 'description must become snippet');
      assert.equal(r.results[1].title, 'Firecrawl Beta');
      assert.equal(r.results[1].snippet, 'Firecrawl beta snippet.');
      assert.equal(r.quotaRemaining, null, `quotaRemaining must be null for Firecrawl, got: ${r.quotaRemaining}`);
      assert.equal(tracker.remaining(), 100, 'Firecrawl must not spend CSE quota');
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('35. Firecrawl 200 -> provider firecrawl, description -> snippet', true);
  } catch (err) {
    report('35. Firecrawl 200 -> provider firecrawl, description -> snippet', false, err.message);
  }

  // (36) In-process: Marginalia 200 with NO keys set at all ->
  // provider marginalia (Marginalia needs no env key — the public
  // key — so it is the first leg attempted when no keyed leg is
  // configured).
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({ marginalia: () => jsonResponse(200, marginaliaPayload), ddg: freeDdgImpl }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.marginalia, 1, `Marginalia must be called once (marginalia calls=${counts.marginalia})`);
      assertOnlyLegsCalled(counts, ['marginalia']);
      assert.equal(r.provider, 'marginalia');
      assert.equal(r.results.length, 2, `expected 2 Marginalia results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Marginalia Alpha');
      assert.equal(r.results[0].url, 'https://example.com/marg-a');
      assert.equal(r.results[0].snippet, 'Marginalia alpha snippet.', 'description must become snippet');
      assert.equal(r.results[1].title, 'Marginalia Beta');
      assert.equal(r.results[1].snippet, 'Marginalia beta snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('36. Marginalia 200 with no keys set -> provider marginalia', true);
  } catch (err) {
    report('36. Marginalia 200 with no keys set -> provider marginalia', false, err.message);
  }

  // (37) In-process: Marginalia 503 -> falls through to SearXNG 200
  // (SEARXNG_URL set) -> provider searxng. Marginalia may retry a
  // 5xx once (Brave-leg pattern), so its call count is >= 1, not
  // pinned to exactly 1.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv, SEARXNG_URL: 'http://searxng.test:8080' });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        marginalia: () => jsonResponse(503, { error: 'Service Unavailable' }),
        searxng: () => jsonResponse(200, searxngPayload),
        ddg: freeDdgImpl,
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.ok(counts.marginalia >= 1, `Marginalia must be attempted (marginalia calls=${counts.marginalia})`);
      assert.equal(counts.searxng, 1, `SearXNG must answer once (searxng calls=${counts.searxng})`);
      assertOnlyLegsCalled(counts, ['marginalia', 'searxng']);
      assert.equal(r.provider, 'searxng');
      assert.equal(r.results.length, 2, `expected 2 SearXNG results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'SearXNG Alpha');
      assert.equal(r.results[0].url, 'https://example.com/searxng-a');
      assert.equal(r.results[0].snippet, 'SearXNG alpha snippet.', 'content must become snippet');
      assert.equal(r.results[1].title, 'SearXNG Beta');
      assert.equal(r.results[1].snippet, 'SearXNG beta snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('37. Marginalia 503 -> falls through to SearXNG 200, provider searxng', true);
  } catch (err) {
    report('37. Marginalia 503 -> falls through to SearXNG 200, provider searxng', false, err.message);
  }

  // (38) In-process: SEARXNG_URL unset -> the SearXNG leg is skipped
  // (0 calls) and Mojeek HTML 200 answers -> provider mojeek.
  // Marginalia returns 200 with empty results[] so the chain reaches
  // Mojeek at all.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        marginalia: () => jsonResponse(200, { query: 'test query', license: 'test', results: [] }),
        mojeek: () => textResponse(200, mojeekGoodPage),
        ddg: freeDdgImpl,
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.marginalia, 1, `Marginalia must be attempted once (marginalia calls=${counts.marginalia})`);
      assert.equal(counts.searxng, 0, `SearXNG must be skipped without SEARXNG_URL (searxng calls=${counts.searxng})`);
      assert.equal(counts.mojeek, 1, `Mojeek must answer once (mojeek calls=${counts.mojeek})`);
      assertOnlyLegsCalled(counts, ['marginalia', 'mojeek']);
      assert.equal(r.provider, 'mojeek');
      assert.equal(r.results.length, 2, `expected 2 Mojeek results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Mojeek Alpha');
      assert.equal(r.results[0].url, 'https://example.com/mojeek-a');
      assert.equal(r.results[0].snippet, 'Mojeek alpha snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('38. SEARXNG_URL unset -> SearXNG skipped (0 calls), Mojeek answers', true);
  } catch (err) {
    report('38. SEARXNG_URL unset -> SearXNG skipped (0 calls), Mojeek answers', false, err.message);
  }

  // (39) In-process: Mojeek HTML 200 -> provider mojeek, titles /
  // URLs / snippets parsed from the HTML (ul.results-standard > li >
  // a.ob + h2 > a + p.s). Marginalia 200 empty so the chain reaches
  // Mojeek; SEARXNG_URL unset so SearXNG is skipped.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        marginalia: () => jsonResponse(200, { query: 'test query', license: 'test', results: [] }),
        mojeek: () => textResponse(200, mojeekGoodPage),
        ddg: freeDdgImpl,
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.mojeek, 1, `Mojeek must be called once (mojeek calls=${counts.mojeek})`);
      assert.equal(counts.searxng, 0, `SearXNG must be skipped without SEARXNG_URL (searxng calls=${counts.searxng})`);
      assertOnlyLegsCalled(counts, ['marginalia', 'mojeek']);
      assert.equal(r.provider, 'mojeek');
      assert.equal(r.results.length, 2, `expected 2 Mojeek results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Mojeek Alpha');
      assert.equal(r.results[0].url, 'https://example.com/mojeek-a');
      assert.equal(r.results[0].snippet, 'Mojeek alpha snippet.');
      assert.equal(r.results[1].title, 'Mojeek Beta');
      assert.equal(r.results[1].url, 'https://example.com/mojeek-b');
      assert.equal(r.results[1].snippet, 'Mojeek beta snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('39. Mojeek HTML 200 -> provider mojeek, titles/URLs/snippets parsed', true);
  } catch (err) {
    report('39. Mojeek HTML 200 -> provider mojeek, titles/URLs/snippets parsed', false, err.message);
  }

  // (40) In-process: Bing RSS 200 -> provider bing, RSS items mapped
  // (title / link / description -> snippet). Marginalia 200 empty
  // and Mojeek 200 with no results, so the chain reaches Bing;
  // SEARXNG_URL unset so SearXNG is skipped.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        marginalia: () => jsonResponse(200, { query: 'test query', license: 'test', results: [] }),
        mojeek: () => textResponse(200, mojeekEmptyPage),
        bing: () => textResponse(200, bingRssGood),
        ddg: freeDdgImpl,
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.marginalia, 1, `Marginalia must be attempted once (marginalia calls=${counts.marginalia})`);
      assert.equal(counts.mojeek, 1, `Mojeek must be attempted once (mojeek calls=${counts.mojeek})`);
      assert.equal(counts.bing, 1, `Bing must answer once (bing calls=${counts.bing})`);
      assert.equal(counts.searxng, 0, `SearXNG must be skipped without SEARXNG_URL (searxng calls=${counts.searxng})`);
      assertOnlyLegsCalled(counts, ['marginalia', 'mojeek', 'bing']);
      assert.equal(r.provider, 'bing');
      assert.equal(r.results.length, 2, `expected 2 Bing results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Bing Alpha');
      assert.equal(r.results[0].url, 'https://example.com/bing-a');
      assert.equal(r.results[0].snippet, 'Bing alpha snippet.', 'description must become snippet');
      assert.equal(r.results[1].title, 'Bing Beta');
      assert.equal(r.results[1].url, 'https://example.com/bing-b');
      assert.equal(r.results[1].snippet, 'Bing beta snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('40. Bing RSS 200 -> provider bing, RSS items mapped', true);
  } catch (err) {
    report('40. Bing RSS 200 -> provider bing, RSS items mapped', false, err.message);
  }

  // (41) In-process: every leg fails or comes back empty and the
  // DuckDuckGo stub throws -> Wikipedia 200 (OpenSearch) answers ->
  // provider wikipedia. CSE keys are left unset so the CSE leg is
  // skipped instead of attempting a live network call with the
  // global fetch (the Brave code's CSE leg does not take fetchImpl);
  // every other leg is stubbed to fail fast (4xx / empty 200s, no
  // 5xx retries) except the DDG stub, which throws outright.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...allKeysEnv, GOOGLE_CSE_API_KEY: undefined, GOOGLE_CSE_CX: undefined });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        tavily: () => jsonResponse(401, { detail: 'Unauthorized' }),
        exa: () => jsonResponse(401, { error: 'Unauthorized' }),
        firecrawl: () => jsonResponse(401, { error: 'Unauthorized' }),
        marginalia: () => jsonResponse(429, { error: 'Too Many Requests' }),
        searxng: () => jsonResponse(404, { error: 'Not Found' }),
        mojeek: () => textResponse(200, mojeekEmptyPage),
        bing: () => textResponse(200, bingRssEmpty),
        brave: () => braveResponse(401, { message: 'Unauthorized' }),
        ddg: () => { throw new Error('DuckDuckGo stub boom'); },
        wikipedia: () => jsonResponse(200, wikipediaPayload),
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.ok(counts.tavily >= 1, `Tavily must be attempted (tavily calls=${counts.tavily})`);
      assert.ok(counts.exa >= 1, `Exa must be attempted (exa calls=${counts.exa})`);
      assert.ok(counts.firecrawl >= 1, `Firecrawl must be attempted (firecrawl calls=${counts.firecrawl})`);
      assert.ok(counts.marginalia >= 1, `Marginalia must be attempted (marginalia calls=${counts.marginalia})`);
      assert.ok(counts.searxng >= 1, `SearXNG must be attempted (searxng calls=${counts.searxng})`);
      assert.ok(counts.mojeek >= 1, `Mojeek must be attempted (mojeek calls=${counts.mojeek})`);
      assert.ok(counts.bing >= 1, `Bing must be attempted (bing calls=${counts.bing})`);
      assert.ok(counts.brave >= 1, `Brave must be attempted (brave calls=${counts.brave})`);
      assert.ok(counts.ddg >= 1, `DuckDuckGo must be attempted (ddg calls=${counts.ddg})`);
      assert.equal(counts.wikipedia, 1, `Wikipedia must answer once (wikipedia calls=${counts.wikipedia})`);
      assertOnlyLegsCalled(counts, ['tavily', 'exa', 'firecrawl', 'marginalia', 'searxng', 'mojeek', 'bing', 'brave', 'ddg', 'wikipedia']);
      assert.equal(r.provider, 'wikipedia');
      assert.equal(r.results.length, 2, `expected 2 Wikipedia results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Wiki Alpha');
      assert.equal(r.results[0].url, 'https://en.wikipedia.org/wiki/Wiki_Alpha');
      assert.equal(r.results[0].snippet, 'Wiki alpha snippet.');
      assert.equal(r.results[1].title, 'Wiki Beta');
      assert.equal(r.results[1].url, 'https://en.wikipedia.org/wiki/Wiki_Beta');
      assert.equal(r.results[1].snippet, 'Wiki beta snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('41. All legs fail/empty, DDG throws -> Wikipedia 200, provider wikipedia', true);
  } catch (err) {
    report('41. All legs fail/empty, DDG throws -> Wikipedia 200, provider wikipedia', false, err.message);
  }

  // (42) In-process: chain order — ALL keys set, Tavily stub 200 ->
  // provider tavily, Exa and Firecrawl never called (0 times), and
  // CSE quota untouched despite CSE being configured.
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...allKeysEnv });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({ tavily: () => jsonResponse(200, tavilyPayload), ddg: freeDdgImpl }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.tavily, 1, `Tavily must be called once (tavily calls=${counts.tavily})`);
      assert.equal(counts.exa, 0, `Exa must not be called when Tavily answers first (exa calls=${counts.exa})`);
      assert.equal(counts.firecrawl, 0, `Firecrawl must not be called when Tavily answers first (firecrawl calls=${counts.firecrawl})`);
      assertOnlyLegsCalled(counts, ['tavily']);
      assert.equal(r.provider, 'tavily');
      assert.equal(r.results.length, 2, `expected 2 Tavily results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'Tavily Alpha');
      assert.equal(r.results[0].snippet, 'Tavily alpha snippet.');
      assert.equal(r.quotaRemaining, null);
      assert.equal(tracker.remaining(), 100, 'CSE quota must be untouched when Tavily answers first');
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('42. All keys set, Tavily 200 -> provider tavily, Exa/Firecrawl 0 calls', true);
  } catch (err) {
    report('42. All keys set, Tavily 200 -> provider tavily, Exa/Firecrawl 0 calls', false, err.message);
  }

  // (43) In-process: empty results fall through — Marginalia 200
  // with empty results[] -> SearXNG 200 -> provider searxng. No API
  // keys; SEARXNG_URL set. A 200 with empty results must not be
  // retried (Marginalia called exactly once).
  try {
    const { dir, tracker } = freeTestTracker();
    const restoreEnv = withFreeSearchEnv({ ...noKeysEnv, SEARXNG_URL: 'http://searxng.test:8080' });
    try {
      const counts = zeroCounts();
      const fetchStub = makeFreeSearchStub({
        marginalia: () => jsonResponse(200, { query: 'test query', license: 'test', results: [] }),
        searxng: () => jsonResponse(200, searxngPayload),
        ddg: freeDdgImpl,
      }, counts);
      const r = await searchWeb('test query', { tracker, fetchImpl: fetchStub });
      assert.equal(counts.marginalia, 1, `Marginalia must be called exactly once (marginalia calls=${counts.marginalia})`);
      assert.equal(counts.searxng, 1, `SearXNG must answer once (searxng calls=${counts.searxng})`);
      assertOnlyLegsCalled(counts, ['marginalia', 'searxng']);
      assert.equal(r.provider, 'searxng');
      assert.equal(r.results.length, 2, `expected 2 SearXNG results, got: ${JSON.stringify(r.results)}`);
      assert.equal(r.results[0].title, 'SearXNG Alpha');
      assert.equal(r.results[0].url, 'https://example.com/searxng-a');
      assert.equal(r.results[0].snippet, 'SearXNG alpha snippet.', 'content must become snippet');
      assert.equal(r.results[1].title, 'SearXNG Beta');
      assert.equal(r.results[1].snippet, 'SearXNG beta snippet.');
      assert.equal(r.quotaRemaining, null);
    } finally {
      restoreEnv();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    report('43. Marginalia 200 empty results -> SearXNG 200, provider searxng', true);
  } catch (err) {
    report('43. Marginalia 200 empty results -> SearXNG 200, provider searxng', false, err.message);
  }

  // (44) POST /api/agent/browse without key -> 401
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/browse',
      body: { task: 'find the cheapest granola bars' },
    });
    assert.equal(r.status, 401, `POST /api/agent/browse without key -> ${r.status}: ${r.raw}`);
    report('44. POST /api/agent/browse without key -> 401', true);
  } catch (err) {
    report('44. POST /api/agent/browse without key -> 401', false, err.message);
  }

  // (45) POST /api/agent/browse bad body -> 400: missing task, empty
  // task, task over 4000 chars, bad url, maxMinutes non-number,
  // cookies non-array.
  try {
    const bad = [
      [{}, 'task'],
      [{ task: '   ' }, 'task'],
      [{ task: 'x'.repeat(4001) }, 'task'],
      [{ task: 'find prices', url: 'not-a-url' }, 'Invalid URL'],
      [{ task: 'find prices', maxMinutes: 'ten' }, 'maxMinutes must be a number'],
      [{ task: 'find prices', cookies: 'not-an-array' }, 'cookies must be an array'],
    ];
    for (const [body, needle] of bad) {
      const r = await request({
        method: 'POST', path: '/api/agent/browse',
        headers: auth,
        body,
      });
      assert.equal(r.status, 400, `POST /api/agent/browse ${JSON.stringify(body).slice(0, 40)} -> ${r.status}: ${r.raw}`);
      assert.ok(typeof r.body.error === 'string' && r.body.error.includes(needle),
        `error must include '${needle}', got: ${r.raw}`);
    }
    report('45. POST /api/agent/browse bad body (missing/empty/long task, bad url, bad maxMinutes, bad cookies) -> 400', true);
  } catch (err) {
    report('45. POST /api/agent/browse bad body (missing/empty/long task, bad url, bad maxMinutes, bad cookies) -> 400', false, err.message);
  }

  // (46) POST /api/agent/browse/:id/confirm on an unknown id -> 404
  // (nothing is paused for that id).
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/browse/00000000-0000-0000-0000-000000000000/confirm',
      headers: auth,
      body: { confirmed: true },
    });
    assert.equal(r.status, 404, `POST /api/agent/browse/:id/confirm unknown -> ${r.status}: ${r.raw}`);
    report('46. POST /api/agent/browse/:id/confirm unknown id -> 404', true);
  } catch (err) {
    report('46. POST /api/agent/browse/:id/confirm unknown id -> 404', false, err.message);
  }

  // (47) In-process: the loop modules load and expose the interfaces
  // the engine calls. No network, no keys, no browser.
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const agent = require('../lib/browser-agent.js');
    const guardrails = require('../lib/guardrails.js');
    const loop = require('../lib/browser-loop.js');
    assert.equal(typeof agent.runBrowserLoop, 'function', 'browser-agent must export runBrowserLoop');
    assert.equal(typeof agent.confirmBrowserLoop, 'function', 'browser-agent must export confirmBrowserLoop');
    assert.equal(typeof agent.getPausedConfirmation, 'function', 'browser-agent must export getPausedConfirmation');
    assert.equal(agent.MAX_LOOP_STEPS, 30, `MAX_LOOP_STEPS must be 30, got: ${agent.MAX_LOOP_STEPS}`);
    assert.equal(agent.confirmBrowserLoop('00000000-0000-0000-0000-000000000000', true), null,
      'confirm on an unknown id must return null');
    assert.equal(agent.getPausedConfirmation('00000000-0000-0000-0000-000000000000'), null,
      'no run is paused for an unknown id');
    for (const fn of ['scanPageText', 'detectCheckout', 'detectBotCheck', 'isAmazonUrl', 'detectOtpRequest']) {
      assert.equal(typeof guardrails[fn], 'function', `guardrails must export ${fn}`);
    }
    for (const fn of ['snapshotTree', 'snapshotDiff', 'groundAction', 'locatorFor', 'duplicateTrialState']) {
      assert.equal(typeof loop[fn], 'function', `browser-loop must export ${fn}`);
    }
    report('47. Loop modules load: browser-agent + guardrails + browser-loop interfaces present', true);
  } catch (err) {
    report('47. Loop modules load: browser-agent + guardrails + browser-loop interfaces present', false, err.message);
  }

  // (48) POST /api/agent/browse with a valid task, NO agent keys ->
  // 202, then done with result 'not-configured' (no browser launched).
  // Requires the server to have been started without BROWSER_AGENT_*
  // keys (see header comment). No url in the body: the loop would
  // start on about:blank and navigate — but the config gate fires
  // first, so nothing is launched.
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/browse',
      headers: auth,
      body: { task: 'find the cheapest granola bars' },
    });
    assert.equal(r.status, 202, `POST /api/agent/browse -> ${r.status}: ${r.raw}`);
    assert.ok(r.body && typeof r.body.jobId === 'string' && r.body.jobId.length > 0,
      `expected {jobId} in response, got: ${r.raw}`);
    const done = await waitForTerminal(r.body.jobId, 30_000);
    assert.equal(done.body.status, 'done', `browse job status must be 'done', got: ${done.raw}`);
    assert.ok(done.body.result && done.body.result.status === 'not-configured',
      `result.status must be 'not-configured', got: ${done.raw}`);
    const errText = (done.body.result && done.body.result.error) || '';
    assert.ok(/not configured/i.test(errText),
      `result.error must mention the agent LLM is not configured, got: ${errText}`);
    assert.ok(errText.includes('BROWSER_AGENT_GEMINI_KEY'),
      `result.error must name BROWSER_AGENT_GEMINI_KEY, got: ${errText}`);
    report('48. Browse job, no agent keys -> done / not-configured (no browser launched)', true, errText.slice(0, 80));
  } catch (err) {
    report('48. Browse job, no agent keys -> done / not-configured (no browser launched)', false, err.message);
  }

  // (49) In-process: parseJinaEnvelope strips the Title/URL Source/
  // Markdown Content envelope and passes plain Markdown through.
  try {
    const env = parseJinaEnvelope('Title: Example Domain\nURL Source: https://example.com\nPublished Time: 2026-01-01\nMarkdown Content:\n# Example Domain\n\nHello.\n');
    assert.equal(env.title, 'Example Domain');
    assert.ok(env.text.startsWith('# Example Domain'));
    const plain = parseJinaEnvelope('# Just Markdown\n\nNo envelope.\n');
    assert.equal(plain.title, '');
    assert.ok(plain.text.startsWith('# Just Markdown'));
    report('49. parseJinaEnvelope strips envelope / passes Markdown through', true);
  } catch (err) {
    report('49. parseJinaEnvelope strips envelope / passes Markdown through', false, err.message);
  }

  // (50) In-process: fetchRead with a stub fetch returns {title, text}.
  try {
    const stub = async () => ({ ok: true, status: 200, text: async () => 'Title: T\nURL Source: https://x.example\nMarkdown Content:\n# Hi\n' });
    const r = await fetchRead('https://example.com', stub);
    assert.equal(r.title, 'T');
    assert.ok(r.text.includes('# Hi'));
    report('50. fetchRead (stub) returns title + Markdown text', true);
  } catch (err) {
    report('50. fetchRead (stub) returns title + Markdown text', false, err.message);
  }

  // (51) In-process: fetchRead throws on 404, on empty body, on a bad URL.
  try {
    const nf = async () => ({ ok: false, status: 404, text: async () => '' });
    await assert.rejects(fetchRead('https://example.com/nope', nf), /HTTP 404/);
    const empty = async () => ({ ok: true, status: 200, text: async () => '   \n' });
    await assert.rejects(fetchRead('https://example.com', empty), /empty/);
    await assert.rejects(fetchRead('not-a-url', nf), /http\(s\)/);
    report('51. fetchRead throws on 404 / empty body / bad URL', true);
  } catch (err) {
    report('51. fetchRead throws on 404 / empty body / bad URL', false, err.message);
  }

  // (52) In-process: parseJinaSearchResponse maps data[] -> results.
  try {
    const parsed = parseJinaSearchResponse({ data: [
      { title: 'A', url: 'https://a.example', description: 'snip A', content: 'long A' },
      { title: 'B', url: 'https://b.example', content: 'content B' },
      { title: 'No URL', description: 'dropped' },
    ] });
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].snippet, 'snip A');
    assert.equal(parsed[1].snippet, 'content B');
    assert.equal(parseJinaSearchResponse({ data: [] }).length, 0);
    report('52. parseJinaSearchResponse maps data[] -> results', true);
  } catch (err) {
    report('52. parseJinaSearchResponse maps data[] -> results', false, err.message);
  }

  // (53) In-process: with JINA_API_KEY set, the chain answers via jina.
  try {
    const prev = process.env.JINA_API_KEY;
    process.env.JINA_API_KEY = 'test-key-jina';
    try {
      const counts = zeroCounts();
      const impls = { jina: () => jsonResponse(200, { data: [{ title: 'J', url: 'https://j.example', description: 'jd' }] }) };
      const r = await searchWeb('test query', { tracker: createQuotaTracker(path.join(os.tmpdir(), 'jina-smoke-quota.json')), fetchImpl: makeFreeSearchStub(impls, counts) });
      assert.equal(r.provider, 'jina');
      assert.equal(r.results.length, 1);
      assert.equal(counts.jina, 1);
    } finally {
      if (prev === undefined) delete process.env.JINA_API_KEY; else process.env.JINA_API_KEY = prev;
    }
    report('53. searchWeb with JINA_API_KEY answers via jina leg', true);
  } catch (err) {
    report('53. searchWeb with JINA_API_KEY answers via jina leg', false, err.message);
  }

  // (54) In-process: without JINA_API_KEY the jina leg is skipped (never called).
  try {
    const prev = process.env.JINA_API_KEY;
    delete process.env.JINA_API_KEY;
    try {
      const counts = zeroCounts();
      const r = await searchWeb('test query', { tracker: createQuotaTracker(path.join(os.tmpdir(), 'jina-smoke-quota2.json')), fetchImpl: makeFreeSearchStub({ ddg: freeDdgImpl }, counts) });
      assert.equal(counts.jina, 0);
      assert.notEqual(r.provider, 'jina');
    } finally {
      if (prev !== undefined) process.env.JINA_API_KEY = prev;
    }
    report('54. searchWeb without JINA_API_KEY skips the jina leg', true);
  } catch (err) {
    report('54. searchWeb without JINA_API_KEY skips the jina leg', false, err.message);
  }

  // (55) Live: POST /api/read https://example.com answers with a provider
  // field and non-empty text (jina when reachable, browser fallback otherwise).
  try {
    const r = await request({ method: 'POST', path: '/api/read', headers: auth, body: { url: 'https://example.com' } });
    assert.equal(r.status, 200, `POST /api/read -> ${r.status}: ${r.raw}`);
    assert.equal(r.body.ok, true);
    assert.ok(r.body.provider === 'moli' || r.body.provider === 'jina' || r.body.provider === 'browser', `provider must be moli|jina|browser, got: ${r.raw}`);
    // Moli returns no title (its Markdown has no extracted title);
    // Jina and the browser read both report 'Example Domain'.
    if (r.body.provider !== 'moli') {
      assert.equal(r.body.title, 'Example Domain', `title must be Example Domain, got: ${r.raw.slice(0, 200)}`);
    }
    assert.ok(typeof r.body.text === 'string' && r.body.text.includes('documentation examples'), `text must mention documentation examples, got: ${r.raw.slice(0, 200)}`);
    report('55. POST /api/read example.com -> provider + Example Domain text', true, `provider=${r.body.provider}`);
  } catch (err) {
    report('55. POST /api/read example.com -> provider + Example Domain text', false, err.message);
  }

  // (56) In-process: lib/moli.js unit tests — stub binaries, no
  // network, no real Moli needed. A stub that prints canned Markdown
  // proves fetchMoli shells out correctly; /bin/false proves a
  // missing/broken binary reports unavailable instead of throwing;
  // non-http(s) URLs are rejected before any spawn.
  try {
    const { fetchMoli, getMoliStatus, parseVersion } = await import('../lib/moli.js');
    assert.equal(parseVersion('moli 1.1.28'), '1.1.28');
    assert.equal(parseVersion('moli 1.1.28\n'), '1.1.28');
    assert.equal(parseVersion('garbage output'), null);
    assert.equal(parseVersion(''), null);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moli-unit-'));
    try {
      const okStub = path.join(dir, 'moli-ok');
      fs.writeFileSync(okStub, '#!/bin/sh\nprintf "# Hello\\n\\nStub page.\\n"\n');
      fs.chmodSync(okStub, 0o755);
      const failStub = path.join(dir, 'moli-fail');
      fs.writeFileSync(failStub, '#!/bin/sh\necho "boom" >&2\nexit 1\n');
      fs.chmodSync(failStub, 0o755);
      const st = await getMoliStatus({ bin: okStub });
      assert.equal(st.available, false, 'a stub printing no version must be unavailable');
      const stFalse = await getMoliStatus({ bin: '/bin/false' });
      assert.equal(stFalse.available, false, '/bin/false must be unavailable');
      assert.equal(stFalse.version, null);
      const stMissing = await getMoliStatus({ bin: '/nonexistent/moli' });
      assert.equal(stMissing.available, false, 'a missing binary must be unavailable');
      const r = await fetchMoli('https://example.com', { bin: okStub, timeoutMs: 5000 });
      assert.ok(r.markdown.includes('Stub page.'), `stub markdown must come back, got: ${JSON.stringify(r)}`);
      await assert.rejects(fetchMoli('https://example.com', { bin: failStub, timeoutMs: 5000 }), /moli: fetch failed/);
      await assert.rejects(fetchMoli('https://example.com', { bin: '/nonexistent/moli', timeoutMs: 5000 }), /binary not found/);
      await assert.rejects(fetchMoli('ftp://example.com/file', { bin: okStub }), /only http\(s\) URLs/);
      await assert.rejects(fetchMoli('not a url', { bin: okStub }), /invalid URL/);
      // Real binary, when MOLI_BIN is set for this run: version must
      // parse and a live example.com fetch must return real Markdown.
      // Skipped (pass) when MOLI_BIN is unset — the live HTTP cases
      // below cover the deployed binary instead.
      if (process.env.MOLI_BIN) {
        const real = await getMoliStatus({ bin: process.env.MOLI_BIN });
        assert.equal(real.available, true, `MOLI_BIN must report available, got: ${JSON.stringify(real)}`);
        assert.match(real.version, /^\d+\.\d+\.\d+$/, `version must parse, got: ${real.version}`);
        const live = await fetchMoli('https://example.com', { bin: process.env.MOLI_BIN, timeoutMs: 30000 });
        assert.ok(live.markdown.includes('This domain is for use in documentation examples'),
          `real Moli fetch must return example.com Markdown, got: ${live.markdown.slice(0, 120)}`);
        report('56. lib/moli.js unit tests (stubs + real binary via MOLI_BIN)', true, `real version=${real.version}`);
      } else {
        report('56. lib/moli.js unit tests (stubs only; MOLI_BIN unset, real-binary part skipped)', true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (err) {
    report('56. lib/moli.js unit tests (stubs + real binary via MOLI_BIN)', false, err.message);
  }

  // (57) Live HTTP: GET /health reports the Moli leg as
  // 'available' | 'unavailable' (never missing, never another value).
  let moliAvailable = false;
  try {
    const r = await request({ method: 'GET', path: '/health' });
    assert.equal(r.status, 200, `GET /health -> ${r.status}: ${r.raw}`);
    assert.ok(r.body.moli === 'available' || r.body.moli === 'unavailable',
      `health.moli must be 'available'|'unavailable', got: ${r.raw}`);
    assert.ok(r.body.moliVersion === null || typeof r.body.moliVersion === 'string',
      `health.moliVersion must be a string or null, got: ${r.raw}`);
    moliAvailable = r.body.moli === 'available';
    report('57. GET /health reports moli available|unavailable', true, `moli=${r.body.moli}, version=${r.body.moliVersion}`);
  } catch (err) {
    report('57. GET /health reports moli available|unavailable', false, err.message);
  }

  // (58) Live HTTP: POST /api/moli/fetch {url, fallback:false} is
  // Moli-only — 200 + provider 'moli' when the binary is present,
  // 502 mentioning moli when it is not (no silent Chromium fallback
  // when the caller explicitly opted out).
  try {
    const r = await request({
      method: 'POST', path: '/api/moli/fetch',
      headers: auth,
      body: { url: 'https://example.com', fallback: false },
    });
    if (moliAvailable) {
      assert.equal(r.status, 200, `POST /api/moli/fetch -> ${r.status}: ${r.raw}`);
      assert.equal(r.body.provider, 'moli', `provider must be 'moli', got: ${r.raw}`);
      assert.ok(typeof r.body.text === 'string' && r.body.text.includes('This domain is for use in documentation examples'),
        `text must be example.com Markdown, got: ${(r.body.text || '').slice(0, 120)}`);
      report('58. POST /api/moli/fetch {fallback:false} -> 200, provider moli', true);
    } else {
      assert.equal(r.status, 502, `POST /api/moli/fetch without Moli -> ${r.status}: ${r.raw}`);
      assert.ok(typeof r.body.error === 'string' && r.body.error.includes('moli'),
        `502 error must mention moli, got: ${r.raw}`);
      report('58. POST /api/moli/fetch {fallback:false}, no Moli -> 502 mentioning moli', true, 'binary absent in this run');
    }
  } catch (err) {
    report('58. POST /api/moli/fetch {fallback:false} -> 200 provider moli, or 502 when absent', false, err.message);
  }

  // (59) Live HTTP: POST /api/read tries Moli first — provider
  // 'moli' when the binary is present; when it is absent the
  // merged chain goes Jina -> Chromium ('jina' | 'browser').
  try {
    const r = await request({
      method: 'POST', path: '/api/read',
      headers: auth,
      body: { url: 'https://example.com' },
    });
    assert.equal(r.status, 200, `POST /api/read -> ${r.status}: ${r.raw}`);
    if (moliAvailable) {
      assert.equal(r.body.provider, 'moli', `provider must be 'moli', got: ${r.raw}`);
      assert.ok(typeof r.body.text === 'string' && r.body.text.includes('This domain is for use in documentation examples'),
        `text must be example.com Markdown, got: ${(r.body.text || '').slice(0, 120)}`);
      report('59. POST /api/read -> 200, provider moli (Moli first leg)', true);
    } else {
      assert.ok(r.body.provider === 'jina' || r.body.provider === 'browser' || r.body.provider === 'chromium-fallback', `provider must be jina|browser|chromium-fallback, got: ${r.raw}`);
      assert.ok(typeof r.body.text === 'string' && r.body.text.length > 0, 'fallback must return text');
      report('59. POST /api/read -> 200, provider jina|browser (no Moli)', true, 'binary absent in this run');
    }
  } catch (err) {
    report('59. POST /api/read -> 200, provider moli, jina, browser or chromium-fallback', false, err.message);
  }

  // (60) POST /api/moli/fetch validation: no key -> 401, missing
  // url -> 400, non-boolean fallback -> 400.
  try {
    const noKey = await request({
      method: 'POST', path: '/api/moli/fetch',
      body: { url: 'https://example.com' },
    });
    assert.equal(noKey.status, 401, `POST /api/moli/fetch without key -> ${noKey.status}: ${noKey.raw}`);
    const noUrl = await request({
      method: 'POST', path: '/api/moli/fetch',
      headers: auth,
      body: {},
    });
    assert.equal(noUrl.status, 400, `POST /api/moli/fetch no url -> ${noUrl.status}: ${noUrl.raw}`);
    assert.ok(typeof noUrl.body.error === 'string' && noUrl.body.error.includes('url is required'),
      `error must say 'url is required', got: ${noUrl.raw}`);
    const badFallback = await request({
      method: 'POST', path: '/api/moli/fetch',
      headers: auth,
      body: { url: 'https://example.com', fallback: 'yes' },
    });
    assert.equal(badFallback.status, 400, `POST /api/moli/fetch fallback=string -> ${badFallback.status}: ${badFallback.raw}`);
    assert.ok(typeof badFallback.body.error === 'string' && badFallback.body.error.includes('fallback must be a boolean'),
      `error must say 'fallback must be a boolean', got: ${badFallback.raw}`);
    report('60. POST /api/moli/fetch validation -> 401 / 400 / 400', true);
  } catch (err) {
    report('60. POST /api/moli/fetch validation -> 401 / 400 / 400', false, err.message);  }

  // (61) OpenCode status: no key -> 401; with key -> 200 with the
  // status shape (installed/version/providers booleans, never keys).
  // Adapts to whether the binary is installed in this environment.
  try {
    const noKey = await request({
      method: 'GET', path: '/api/opencode/status',
    });
    assert.equal(noKey.status, 401, `GET /api/opencode/status without key -> ${noKey.status}: ${noKey.raw}`);
    const r = await request({
      method: 'GET', path: '/api/opencode/status',
      headers: auth,
    });
    assert.equal(r.status, 200, `GET /api/opencode/status -> ${r.status}: ${r.raw}`);
    assert.equal(r.body.ok, true, `status ok must be true, got: ${r.raw}`);
    assert.equal(typeof r.body.installed, 'boolean', `installed must be a boolean, got: ${r.raw}`);
    assert.ok(r.body.version === null || typeof r.body.version === 'string',
      `version must be a string or null, got: ${r.raw}`);
    if (r.body.installed) {
      assert.equal(r.body.version, '1.19.6', `installed version must be the 1.19.6 pin, got: ${r.raw}`);
    }
    assert.equal(r.body.pin, '1.19.6', `pin must be 1.19.6, got: ${r.raw}`);
    assert.equal(typeof r.body.configured, 'boolean', `configured must be a boolean, got: ${r.raw}`);
    assert.ok(r.body.providers && typeof r.body.providers === 'object', `providers must be an object, got: ${r.raw}`);
    for (const p of ['gemini', 'groq', 'openrouter']) {
      assert.equal(typeof r.body.providers[p], 'boolean', `providers.${p} must be a boolean, got: ${r.raw}`);
    }
    assert.equal(r.body.port, 4096, `port must be 4096, got: ${r.raw}`);
    assert.equal(r.body.hostname, '127.0.0.1', `hostname must be 127.0.0.1 (never 0.0.0.0), got: ${r.raw}`);
    report('61. GET /api/opencode/status -> 401 without key, 200 status shape with key', true, `installed=${r.body.installed}, version=${r.body.version}`);
  } catch (err) {
    report('61. GET /api/opencode/status -> 401 without key, 200 status shape with key', false, err.message);
  }

  // (62) POST /api/opencode/run without key -> 401.
  try {
    const r = await request({
      method: 'POST', path: '/api/opencode/run',
      body: { prompt: 'Say hello.' },
    });
    assert.equal(r.status, 401, `POST /api/opencode/run without key -> ${r.status}: ${r.raw}`);
    report('62. POST /api/opencode/run without key -> 401', true);
  } catch (err) {
    report('62. POST /api/opencode/run without key -> 401', false, err.message);
  }

  // (63) POST /api/opencode/run validation: missing/empty/over-long
  // prompt -> 400, malformed model -> 400, over-long title -> 400.
  try {
    const bad = [
      [{}, 'prompt'],
      [{ prompt: '   ' }, 'prompt'],
      [{ prompt: 'x'.repeat(8001) }, 'prompt'],
      [{ prompt: 'Say hello.', model: 'no-slash-here' }, 'model'],
      [{ prompt: 'Say hello.', model: 'google/' }, 'model'],
      [{ prompt: 'Say hello.', title: 't'.repeat(201) }, 'title'],
    ];
    for (const [body, word] of bad) {
      const r = await request({
        method: 'POST', path: '/api/opencode/run',
        headers: auth,
        body,
      });
      assert.equal(r.status, 400, `POST /api/opencode/run ${JSON.stringify(body).slice(0, 40)} -> ${r.status}: ${r.raw}`);
      assert.ok(typeof r.body.error === 'string' && r.body.error.includes(word),
        `error must mention '${word}', got: ${r.raw}`);
    }
    report('63. POST /api/opencode/run validation -> 400 (prompt/model/title)', true);
  } catch (err) {
    report('63. POST /api/opencode/run validation -> 400 (prompt/model/title)', false, err.message);
  }

  // (64) POST /api/opencode/run with a valid prompt but NO provider
  // keys configured (see header) -> 503 'not installed' (binary
  // absent here) or 'not configured' (binary present, no keys).
  // Either way no agent run is launched and no key is spent.
  try {
    const r = await request({
      method: 'POST', path: '/api/opencode/run',
      headers: auth,
      body: { prompt: 'Say hello.' },
    });
    assert.equal(r.status, 503, `POST /api/opencode/run no keys -> ${r.status}: ${r.raw}`);
    assert.ok(typeof r.body.error === 'string' && /not installed|not configured/.test(r.body.error),
      `error must say 'not installed' or 'not configured', got: ${r.raw}`);
    report('64. POST /api/opencode/run, no provider keys -> 503 not installed / not configured', true, r.body.error.slice(0, 80));
  } catch (err) {
    report('64. POST /api/opencode/run, no provider keys -> 503 not installed / not configured', false, err.message);
  }

  // (65) POST /api/agent/mini without key -> 401
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/mini',
      body: { task: 'write hello.txt' },
    });
    assert.equal(r.status, 401, `POST /api/agent/mini without key -> ${r.status}: ${r.raw}`);
    report('65. Mini job without key -> 401', true);
  } catch (err) {
    report('65. Mini job without key -> 401', false, err.message);
  }

  // (66) POST /api/agent/mini with an empty task -> 400
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/mini',
      headers: auth,
      body: { task: '   ' },
    });
    assert.equal(r.status, 400, `POST /api/agent/mini empty task -> ${r.status}: ${r.raw}`);
    report('66. Mini job, empty task -> 400', true);
  } catch (err) {
    report('66. Mini job, empty task -> 400', false, err.message);
  }

  // (67) POST /api/agent/mini with a valid task, NO agent keys ->
  // 202, then done with result 'not-configured' (no model call, no
  // bash executed). Requires the server to have been started without
  // BROWSER_AGENT_* keys (see header comment).
  try {
    const r = await request({
      method: 'POST', path: '/api/agent/mini',
      headers: auth,
      body: { task: 'write hello.txt with the text hi' },
    });
    assert.equal(r.status, 202, `POST /api/agent/mini -> ${r.status}: ${r.raw}`);
    assert.ok(r.body && typeof r.body.jobId === 'string' && r.body.jobId.length > 0,
      `expected {jobId} in response, got: ${r.raw}`);
    const done = await waitForTerminal(r.body.jobId, 30_000);
    assert.equal(done.body.status, 'done', `mini job status must be 'done', got: ${done.raw}`);
    assert.ok(done.body.result && done.body.result.status === 'not-configured',
      `result.status must be 'not-configured', got: ${done.raw}`);
    const errText = (done.body.result && done.body.result.error) || '';
    assert.ok(/not configured/i.test(errText),
      `result.error must mention the agent LLM is not configured, got: ${errText}`);
    assert.ok(errText.includes('BROWSER_AGENT_GEMINI_KEY'),
      `result.error must name BROWSER_AGENT_GEMINI_KEY, got: ${errText}`);
    report('67. Mini job, no agent keys -> done / not-configured (no bash executed)', true, errText.slice(0, 80));
  } catch (err) {
    report('67. Mini job, no agent keys -> done / not-configured (no bash executed)', false, err.message);  }

  // (68-69) Live navigation: back / forward / reload / history.
  // Local two-page server only — no external network (example.com is
  // unreachable from the sandbox). Proves the Phase 2 worker verbs and
  // the read-only history route, including the pause gate (agent
  // actions 409 while paused, history still answers).
  try {
    const pages = http.createServer((req, res) => {
      if (req.url === '/b') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>Page B</title><h1>Page B</h1><a href="/a">to A</a>');
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>Page A</title><h1>Page A</h1><a href="/b">to B</a>');
      }
    });
    await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const localPort = pages.address().port;
    const pageA = `http://127.0.0.1:${localPort}/a`;
    const pageB = `http://127.0.0.1:${localPort}/b`;
    try {
      const started = await request({ method: 'POST', path: '/api/live/start', headers: auth, body: { url: pageA } });
      assert.equal(started.status, 200, `POST /api/live/start -> ${started.status}: ${started.raw}`);
      const sessionId = started.body && started.body.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, `expected {sessionId}, got: ${started.raw}`);
      const act = (action, extra = {}) => request({ method: 'POST', path: `/api/live/${sessionId}/action`, headers: auth, body: { action, ...extra } });
      const hist = () => request({ method: 'GET', path: `/api/live/${sessionId}/history`, headers: auth });

      // Fresh tab: no history either way.
      let h = await hist();
      assert.equal(h.status, 200, `GET history (fresh) -> ${h.status}: ${h.raw}`);
      assert.equal(h.body.canGoBack, false, 'fresh tab must not go back');
      assert.equal(h.body.canGoForward, false, 'fresh tab must not go forward');

      // Second page: back opens, forward stays shut.
      const toB = await act('goto', { url: pageB });
      assert.equal(toB.status, 200, `goto B -> ${toB.status}: ${toB.raw}`);
      h = await hist();
      assert.equal(h.body.canGoBack, true, 'after goto B, back must be available');
      assert.equal(h.body.canGoForward, false, 'after goto B, forward must stay shut');
      assert.ok(typeof h.body.url === 'string' && h.body.url.includes('/b'), `history url must be page B, got: ${h.body.url}`);

      // Back: lands on A, forward opens, navigated:true.
      const back = await act('back');
      assert.equal(back.status, 200, `back -> ${back.status}: ${back.raw}`);
      assert.equal(back.body.navigated, true, 'back must navigate when history exists');
      assert.ok(typeof back.body.url === 'string' && back.body.url.includes('/a'), `back must land on page A, got: ${back.body.url}`);
      assert.equal(back.body.canGoBack, false, 'on page A, back must be shut');
      assert.equal(back.body.canGoForward, true, 'on page A, forward must be open');

      // Back again at the start: a normal no-op, not an error.
      const backAgain = await act('back');
      assert.equal(backAgain.status, 200, `back at start -> ${backAgain.status}: ${backAgain.raw}`);
      assert.equal(backAgain.body.navigated, false, 'back at the start must report navigated:false');
      assert.ok(typeof backAgain.body.url === 'string' && backAgain.body.url.includes('/a'), 'back at the start must stay on page A');

      // Forward: back to B. Reload: same page, navigated:true.
      const fwd = await act('forward');
      assert.equal(fwd.status, 200, `forward -> ${fwd.status}: ${fwd.raw}`);
      assert.equal(fwd.body.navigated, true, 'forward must navigate when history exists');
      assert.ok(typeof fwd.body.url === 'string' && fwd.body.url.includes('/b'), `forward must land on page B, got: ${fwd.body.url}`);
      const rel = await act('reload');
      assert.equal(rel.status, 200, `reload -> ${rel.status}: ${rel.raw}`);
      assert.equal(rel.body.navigated, true, 'reload must report navigated:true');
      assert.ok(typeof rel.body.url === 'string' && rel.body.url.includes('/b'), `reload must stay on page B, got: ${rel.body.url}`);
      report('68. Live navigation: goto/back/forward/reload + history state', true);
    } finally {
      await new Promise((resolve) => pages.close(resolve));
    }
  } catch (err) {
    report('68. Live navigation: goto/back/forward/reload + history state', false, err.message);
  }

  try {
    const pages = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Pause Page</title><h1>Pause</h1>');
    });
    await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const localPort = pages.address().port;
    const pageUrl = `http://127.0.0.1:${localPort}/`;
    try {
      const started = await request({ method: 'POST', path: '/api/live/start', headers: auth, body: { url: pageUrl } });
      assert.equal(started.status, 200, `POST /api/live/start -> ${started.status}: ${started.raw}`);
      const sessionId = started.body && started.body.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, `expected {sessionId}, got: ${started.raw}`);
      // Pause the session (user Take over): agent actions must 409,
      // but the read-only history route must still answer — the panel
      // reads it while the user drives.
      const paused = await request({ method: 'POST', path: `/api/live/${sessionId}/pause`, headers: auth, body: { paused: true } });
      assert.equal(paused.status, 200, `pause -> ${paused.status}: ${paused.raw}`);
      const backPaused = await request({ method: 'POST', path: `/api/live/${sessionId}/action`, headers: auth, body: { action: 'back' } });
      assert.equal(backPaused.status, 409, `back while paused must 409, got ${backPaused.status}: ${backPaused.raw}`);
      const hPaused = await request({ method: 'GET', path: `/api/live/${sessionId}/history`, headers: auth });
      assert.equal(hPaused.status, 200, `history while paused -> ${hPaused.status}: ${hPaused.raw}`);
      assert.equal(hPaused.body.canGoBack, false, 'single-page session must not go back even while paused');
      const resumed = await request({ method: 'POST', path: `/api/live/${sessionId}/pause`, headers: auth, body: { paused: false } });
      assert.equal(resumed.status, 200, `resume -> ${resumed.status}: ${resumed.raw}`);
      // Close: the session is gone — history must 404 (session-gone
      // signal the site maps to its Restore affordance).
      const closed = await request({ method: 'POST', path: `/api/live/${sessionId}/close`, headers: auth, body: {} });
      assert.equal(closed.status, 200, `close -> ${closed.status}: ${closed.raw}`);
      const hGone = await request({ method: 'GET', path: `/api/live/${sessionId}/history`, headers: auth });
      assert.equal(hGone.status, 404, `history after close must 404, got ${hGone.status}: ${hGone.raw}`);
      assert.ok(typeof hGone.body.error === 'string' && /live session not found/.test(hGone.body.error),
        `history 404 must name the missing session, got: ${hGone.raw}`);
      report('69. Live history: 409-gated actions, history readable while paused, 404 after close', true);
    } finally {
      await new Promise((resolve) => pages.close(resolve));
    }
  } catch (err) {
    report('69. Live history: 409-gated actions, history readable while paused, 404 after close', false, err.message);
  }

  // (70-72) Phase 3 input parity: hover, file upload, live-tab downloads.
  // Local pages only — no external network. One shared session; each
  // case reports on its own so a hover failure does not hide the
  // upload/download verdicts.
  {
    const pages = http.createServer((req, res) => {
      if (req.url === '/file.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="notes.txt"' });
        res.end('download-content-123');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>Input Page</title>
        <div id="hover-target" style="width:200px;height:100px;background:#ccc">hover me</div>
        <div id="hover-state">not hovered</div>
        <input type="file" id="f"><div id="name">none</div>
        <a href="/file.txt" download>download notes</a>
        <script>
          document.getElementById('hover-target').addEventListener('mouseover', () => { document.getElementById('hover-state').textContent = 'hovered'; });
          document.getElementById('f').addEventListener('change', (e) => { document.getElementById('name').textContent = e.target.files[0] ? e.target.files[0].name : 'none'; });
        </script>`);
    });
    await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const localPort = pages.address().port;
    const pageUrl = `http://127.0.0.1:${localPort}/`;
    let sessionId = '';
    try {
      const started = await request({ method: 'POST', path: '/api/live/start', headers: auth, body: { url: pageUrl } });
      assert.equal(started.status, 200, `POST /api/live/start -> ${started.status}: ${started.raw}`);
      sessionId = started.body && started.body.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, `expected {sessionId}, got: ${started.raw}`);
    } catch (err) {
      report('70. Live hover: x/y + selector move the pointer (mouseover fires), no target errors', false, `session start failed: ${err.message}`);
      report('71. Live upload: file lands on the input (change sees its name); oversize/missing fail plainly', false, `session start failed: ${err.message}`);
      report('72. Live downloads: link click saves the file, list + bytes serve it, close drops it', false, `session start failed: ${err.message}`);
    }
    if (sessionId) {
      const act = (action, extra = {}) => request({ method: 'POST', path: `/api/live/${sessionId}/action`, headers: auth, body: { action, ...extra } });
      const evalJs = async (expression) => {
        const r = await act('evaluate', { expression });
        assert.equal(r.status, 200, `evaluate -> ${r.status}: ${r.raw}`);
        return r.body.result;
      };

      // 70. Hover by x/y moves the pointer without clicking: the
      // mouseover listener fires. Selector hover answers ok too, and
      // a hover with neither x/y nor selector is a plain error.
      try {
        const hovered = await act('hover', { x: 50, y: 30 });
        assert.equal(hovered.status, 200, `hover x/y -> ${hovered.status}: ${hovered.raw}`);
        assert.equal(await evalJs(`document.getElementById('hover-state').textContent`), 'hovered',
          'hover must fire the mouseover listener');
        const hoverSel = await act('hover', { selector: '#hover-target' });
        assert.equal(hoverSel.status, 200, `hover selector -> ${hoverSel.status}: ${hoverSel.raw}`);
        const hoverBad = await act('hover', {});
        assert.equal(hoverBad.status, 500, `hover with no target must fail, got ${hoverBad.status}: ${hoverBad.raw}`);
        assert.ok(typeof hoverBad.body.error === 'string' && /hover needs/.test(hoverBad.body.error),
          `hover error must name the missing target, got: ${hoverBad.raw}`);
        report('70. Live hover: x/y + selector move the pointer (mouseover fires), no target errors', true);
      } catch (err) {
        report('70. Live hover: x/y + selector move the pointer (mouseover fires), no target errors', false, err.message);
      }

      // 71. Upload: the file lands on the page's file input (no
      // selector — the first visible input wins) and the change event
      // sees its name. Oversize and missing-data uploads fail plainly.
      try {
        const up = await request({
          method: 'POST', path: `/api/live/${sessionId}/upload`, headers: auth,
          body: { fileName: 'hello.txt', mimeType: 'text/plain', base64: Buffer.from('hello upload').toString('base64') },
        });
        assert.equal(up.status, 200, `upload -> ${up.status}: ${up.raw}`);
        assert.equal(up.body.fileName, 'hello.txt', `upload must echo the file name, got: ${up.raw}`);
        assert.equal(await evalJs(`document.getElementById('name').textContent`), 'hello.txt',
          'the file input must hold the uploaded file');
        const big = await request({
          method: 'POST', path: `/api/live/${sessionId}/upload`, headers: auth,
          body: { fileName: 'big.bin', base64: Buffer.alloc(600 * 1024, 1).toString('base64') },
        });
        assert.equal(big.status, 500, `600 KB upload must fail, got ${big.status}: ${big.raw}`);
        assert.ok(typeof big.body.error === 'string' && /500 KB/.test(big.body.error),
          `oversize error must name the 500 KB cap, got: ${big.raw}`);
        const empty = await request({
          method: 'POST', path: `/api/live/${sessionId}/upload`, headers: auth,
          body: { fileName: 'x.txt' },
        });
        assert.equal(empty.status, 500, `upload without data must fail, got ${empty.status}: ${empty.raw}`);
        report('71. Live upload: file lands on the input (change sees its name); oversize/missing fail plainly', true);
      } catch (err) {
        report('71. Live upload: file lands on the input (change sees its name); oversize/missing fail plainly', false, err.message);
      }

      // 72. Downloads: clicking the download link saves the file into
      // the session; the list names it and the bytes route serves its
      // exact contents. Unknown ids 404; closing the session drops it.
      try {
        const clicked = await act('click', { selector: 'a' });
        assert.equal(clicked.status, 200, `click download link -> ${clicked.status}: ${clicked.raw}`);
        let listed = null;
        const dlDeadline = Date.now() + 10000;
        while (Date.now() < dlDeadline) {
          const l = await request({ method: 'GET', path: `/api/live/${sessionId}/downloads`, headers: auth });
          assert.equal(l.status, 200, `GET downloads -> ${l.status}: ${l.raw}`);
          if (Array.isArray(l.body.downloads) && l.body.downloads.length > 0) { listed = l.body.downloads; break; }
          await sleep(500);
        }
        assert.ok(listed && listed.length === 1, `one download must be listed, got: ${JSON.stringify(listed)}`);
        assert.equal(listed[0].fileName, 'notes.txt', `download file name must be notes.txt, got: ${JSON.stringify(listed[0])}`);
        assert.equal(listed[0].size, 20, `download size must be 20 bytes, got: ${String(listed[0].size)}`);
        const bytes = await request({ method: 'GET', path: `/api/live/${sessionId}/downloads/${listed[0].id}`, headers: auth });
        assert.equal(bytes.status, 200, `GET download bytes -> ${bytes.status}`);
        assert.equal(bytes.raw, 'download-content-123', `download bytes must match the file, got: ${JSON.stringify(bytes.raw)}`);
        const missing = await request({ method: 'GET', path: `/api/live/${sessionId}/downloads/no-such-id`, headers: auth });
        assert.equal(missing.status, 404, `unknown download id must 404, got ${missing.status}: ${missing.raw}`);
        const closed = await request({ method: 'POST', path: `/api/live/${sessionId}/close`, headers: auth, body: {} });
        assert.equal(closed.status, 200, `close -> ${closed.status}: ${closed.raw}`);
        const gone = await request({ method: 'GET', path: `/api/live/${sessionId}/downloads`, headers: auth });
        assert.equal(gone.status, 404, `downloads after close must 404, got ${gone.status}: ${gone.raw}`);
        report('72. Live downloads: link click saves the file, list + bytes serve it, close drops it', true);
      } catch (err) {
        report('72. Live downloads: link click saves the file, list + bytes serve it, close drops it', false, err.message);
      }
    }
    await new Promise((resolve) => pages.close(resolve));
  }

  // (73-75) Phase 5 long tasks: popups + permission prompts.
  // Local pages only — no external network.
  // 73. Popup: a target=_blank link is adopted as its own live session
  // (same context — no pool context spent); the click's action result
  // reports it, GET /popups lists it, the popup session answers
  // evaluate/history itself, and closing the opener closes the popup.
  {
    const pages = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (req.url === '/popup') {
        res.end('<!doctype html><title>Popup Page</title><h1>Popup</h1>');
        return;
      }
      res.end('<!doctype html><title>Opener Page</title><h1>Opener</h1><a href="/popup" target="_blank" id="open">open popup</a>');
    });
    await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const localPort = pages.address().port;
    const pageUrl = `http://127.0.0.1:${localPort}/`;
    try {
      const started = await request({ method: 'POST', path: '/api/live/start', headers: auth, body: { url: pageUrl } });
      assert.equal(started.status, 200, `POST /api/live/start -> ${started.status}: ${started.raw}`);
      const sessionId = started.body && started.body.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, `expected {sessionId}, got: ${started.raw}`);
      const act = (action, extra = {}) => request({ method: 'POST', path: `/api/live/${sessionId}/action`, headers: auth, body: { action, ...extra } });
      // Fresh tab: no popups yet.
      const none = await request({ method: 'GET', path: `/api/live/${sessionId}/popups`, headers: auth });
      assert.equal(none.status, 200, `GET popups (fresh) -> ${none.status}: ${none.raw}`);
      assert.deepEqual(none.body.popups, [], 'fresh tab must have no popups');
      // Click the target=_blank link: the action result reports the popup.
      const clicked = await act('click', { selector: '#open' });
      assert.equal(clicked.status, 200, `click popup link -> ${clicked.status}: ${clicked.raw}`);
      assert.ok(Array.isArray(clicked.body.popupsOpened) && clicked.body.popupsOpened.length === 1,
        `click must report one opened popup, got: ${clicked.raw}`);
      const popupId = clicked.body.popupsOpened[0].sessionId;
      assert.ok(typeof popupId === 'string' && popupId.length > 0, 'popup must have a session id');
      assert.ok(typeof clicked.body.popupsOpened[0].url === 'string' && clicked.body.popupsOpened[0].url.includes('/popup'),
        `popup url must be the popup page, got: ${JSON.stringify(clicked.body.popupsOpened[0])}`);
      // GET /popups lists it; the popup session is a real session.
      let listed = null;
      const popDeadline = Date.now() + 10000;
      while (Date.now() < popDeadline) {
        const l = await request({ method: 'GET', path: `/api/live/${sessionId}/popups`, headers: auth });
        assert.equal(l.status, 200, `GET popups -> ${l.status}: ${l.raw}`);
        if (Array.isArray(l.body.popups) && l.body.popups.length > 0) { listed = l.body.popups; break; }
        await sleep(500);
      }
      assert.ok(listed && listed.length === 1 && listed[0].sessionId === popupId,
        `one popup must be listed with the reported id, got: ${JSON.stringify(listed)}`);
      const popEval = await request({ method: 'POST', path: `/api/live/${popupId}/action`, headers: auth, body: { action: 'evaluate', expression: 'document.title' } });
      assert.equal(popEval.status, 200, `popup evaluate -> ${popEval.status}: ${popEval.raw}`);
      assert.equal(popEval.body.result, 'Popup Page', `popup page must be the popup, got: ${popEval.raw}`);
      // Closing the opener closes the popup too (shared context).
      const closed = await request({ method: 'POST', path: `/api/live/${sessionId}/close`, headers: auth, body: {} });
      assert.equal(closed.status, 200, `close opener -> ${closed.status}: ${closed.raw}`);
      const popGone = await request({ method: 'GET', path: `/api/live/${popupId}/history`, headers: auth });
      assert.equal(popGone.status, 404, `popup history after opener close must 404, got ${popGone.status}: ${popGone.raw}`);
      report('73. Live popups: target=_blank adopted as its own session, listed + drivable, dies with its opener', true);
    } catch (err) {
      report('73. Live popups: target=_blank adopted as its own session, listed + drivable, dies with its opener', false, err.message);
    } finally {
      await new Promise((resolve) => pages.close(resolve));
    }
  }

  // 74. Permission prompts: the in-page hook holds the page's
  // geolocation / notification calls until the user answers. Deny
  // rejects with the matching denial error; allow grants the context
  // permission and lets the real call through (Notification resolves
  // 'granted'). Unknown request ids 404; bad bodies 400.
  {
    const pages = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>Perm Page</title><h1>Perm</h1>
        <button id="geo">ask location</button>
        <button id="note">ask notifications</button>
        <div id="geo-state">none</div><div id="note-state">none</div>
        <script>
          document.getElementById('geo').addEventListener('click', () => {
            navigator.geolocation.getCurrentPosition(
              () => { document.getElementById('geo-state').textContent = 'ok'; },
              (e) => { document.getElementById('geo-state').textContent = 'denied:' + e.code; },
              { timeout: 5000 });
          });
          document.getElementById('note').addEventListener('click', () => {
            Notification.requestPermission().then((r) => { document.getElementById('note-state').textContent = r; });
          });
        </script>`);
    });
    await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const localPort = pages.address().port;
    const pageUrl = `http://127.0.0.1:${localPort}/`;
    try {
      const started = await request({ method: 'POST', path: '/api/live/start', headers: auth, body: { url: pageUrl } });
      assert.equal(started.status, 200, `POST /api/live/start -> ${started.status}: ${started.raw}`);
      const sessionId = started.body && started.body.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, `expected {sessionId}, got: ${started.raw}`);
      const act = (action, extra = {}) => request({ method: 'POST', path: `/api/live/${sessionId}/action`, headers: auth, body: { action, ...extra } });
      const perms = () => request({ method: 'GET', path: `/api/live/${sessionId}/permissions`, headers: auth });
      const decide = (requestId, allow) => request({ method: 'POST', path: `/api/live/${sessionId}/permissions`, headers: auth, body: { requestId, allow } });
      const evalJs = async (expression) => {
        const r = await act('evaluate', { expression });
        assert.equal(r.status, 200, `evaluate -> ${r.status}: ${r.raw}`);
        return r.body.result;
      };
      // Fresh tab: no pending permissions.
      const none = await perms();
      assert.equal(none.status, 200, `GET permissions (fresh) -> ${none.status}: ${none.raw}`);
      assert.deepEqual(none.body.permissions, [], 'fresh tab must have no pending permissions');
      // Ask for location: the request waits (page state stays 'none'
      // — the hook holds the call, nothing auto-denies silently).
      const geoClick = await act('click', { selector: '#geo' });
      assert.equal(geoClick.status, 200, `click geo -> ${geoClick.status}: ${geoClick.raw}`);
      let waiting = null;
      const geoDeadline = Date.now() + 10000;
      while (Date.now() < geoDeadline) {
        const p = await perms();
        assert.equal(p.status, 200, `GET permissions -> ${p.status}: ${p.raw}`);
        if (Array.isArray(p.body.permissions) && p.body.permissions.length > 0) { waiting = p.body.permissions; break; }
        await sleep(500);
      }
      assert.ok(waiting && waiting.length === 1 && waiting[0].type === 'geolocation',
        `one geolocation request must wait, got: ${JSON.stringify(waiting)}`);
      assert.equal(await evalJs(`document.getElementById('geo-state').textContent`), 'none',
        'the page must still be waiting (no silent auto-deny)');
      // The click's own action result also surfaces the wait.
      assert.ok(Array.isArray(geoClick.body.pendingPermissions) && geoClick.body.pendingPermissions.length === 1
        && geoClick.body.pendingPermissions[0].type === 'geolocation',
        `click result must carry the waiting geolocation request, got: ${geoClick.raw}`);
      // Deny: the page's error callback fires with code 1.
      const denied = await decide(waiting[0].id, false);
      assert.equal(denied.status, 200, `decide deny -> ${denied.status}: ${denied.raw}`);
      assert.equal(denied.body.allowed, false, 'deny must echo allowed:false');
      assert.equal(await evalJs(`document.getElementById('geo-state').textContent`), 'denied:1',
        'deny must fire the page error callback with code 1');
      const drained = await perms();
      assert.deepEqual(drained.body.permissions, [], 'answered requests must leave the pending list');
      // Notifications, allow path: the real call runs and resolves 'granted'.
      const noteClick = await act('click', { selector: '#note' });
      assert.equal(noteClick.status, 200, `click note -> ${noteClick.status}: ${noteClick.raw}`);
      let noteWaiting = null;
      const noteDeadline = Date.now() + 10000;
      while (Date.now() < noteDeadline) {
        const p = await perms();
        if (Array.isArray(p.body.permissions) && p.body.permissions.length > 0) { noteWaiting = p.body.permissions; break; }
        await sleep(500);
      }
      assert.ok(noteWaiting && noteWaiting.length === 1 && noteWaiting[0].type === 'notifications',
        `one notifications request must wait, got: ${JSON.stringify(noteWaiting)}`);
      const allowed = await decide(noteWaiting[0].id, true);
      assert.equal(allowed.status, 200, `decide allow -> ${allowed.status}: ${allowed.raw}`);
      assert.equal(allowed.body.allowed, true, 'allow must echo allowed:true');
      assert.equal(await evalJs(`document.getElementById('note-state').textContent`), 'granted',
        'allow must let the real requestPermission through (granted)');
      // Unknown id 404s; bad bodies 400.
      const unknown = await decide('perm-no-such', true);
      assert.equal(unknown.status, 404, `unknown request id must 404, got ${unknown.status}: ${unknown.raw}`);
      const badAllow = await request({ method: 'POST', path: `/api/live/${sessionId}/permissions`, headers: auth, body: { requestId: 'perm-1' } });
      assert.equal(badAllow.status, 400, `missing allow must 400, got ${badAllow.status}: ${badAllow.raw}`);
      const badId = await request({ method: 'POST', path: `/api/live/${sessionId}/permissions`, headers: auth, body: { allow: true } });
      assert.equal(badId.status, 400, `missing requestId must 400, got ${badId.status}: ${badId.raw}`);
      const closed = await request({ method: 'POST', path: `/api/live/${sessionId}/close`, headers: auth, body: {} });
      assert.equal(closed.status, 200, `close -> ${closed.status}: ${closed.raw}`);
      report('74. Live permissions: geolocation + notifications wait for an answer; deny rejects, allow grants; unknown ids 404', true);
    } catch (err) {
      report('74. Live permissions: geolocation + notifications wait for an answer; deny rejects, allow grants; unknown ids 404', false, err.message);
    } finally {
      await new Promise((resolve) => pages.close(resolve));
    }
  }

  // 75. Popups + permissions stay readable while paused (read-only,
  // like history) and 404 once the session is gone; agent actions
  // still 409 while paused.
  {
    const pages = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Pause Page 2</title><h1>Pause 2</h1>');
    });
    await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const localPort = pages.address().port;
    const pageUrl = `http://127.0.0.1:${localPort}/`;
    try {
      const started = await request({ method: 'POST', path: '/api/live/start', headers: auth, body: { url: pageUrl } });
      assert.equal(started.status, 200, `POST /api/live/start -> ${started.status}: ${started.raw}`);
      const sessionId = started.body && started.body.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, `expected {sessionId}, got: ${started.raw}`);
      const paused = await request({ method: 'POST', path: `/api/live/${sessionId}/pause`, headers: auth, body: { paused: true } });
      assert.equal(paused.status, 200, `pause -> ${paused.status}: ${paused.raw}`);
      const popPaused = await request({ method: 'GET', path: `/api/live/${sessionId}/popups`, headers: auth });
      assert.equal(popPaused.status, 200, `GET popups while paused -> ${popPaused.status}: ${popPaused.raw}`);
      assert.deepEqual(popPaused.body.popups, [], 'paused tab must list no popups');
      const permPaused = await request({ method: 'GET', path: `/api/live/${sessionId}/permissions`, headers: auth });
      assert.equal(permPaused.status, 200, `GET permissions while paused -> ${permPaused.status}: ${permPaused.raw}`);
      assert.deepEqual(permPaused.body.permissions, [], 'paused tab must list no pending permissions');
      const actPaused = await request({ method: 'POST', path: `/api/live/${sessionId}/action`, headers: auth, body: { action: 'reload' } });
      assert.equal(actPaused.status, 409, `action while paused must 409, got ${actPaused.status}: ${actPaused.raw}`);
      const resumed = await request({ method: 'POST', path: `/api/live/${sessionId}/pause`, headers: auth, body: { paused: false } });
      assert.equal(resumed.status, 200, `resume -> ${resumed.status}: ${resumed.raw}`);
      const closed = await request({ method: 'POST', path: `/api/live/${sessionId}/close`, headers: auth, body: {} });
      assert.equal(closed.status, 200, `close -> ${closed.status}: ${closed.raw}`);
      const popGone = await request({ method: 'GET', path: `/api/live/${sessionId}/popups`, headers: auth });
      assert.equal(popGone.status, 404, `popups after close must 404, got ${popGone.status}: ${popGone.raw}`);
      const permGone = await request({ method: 'GET', path: `/api/live/${sessionId}/permissions`, headers: auth });
      assert.equal(permGone.status, 404, `permissions after close must 404, got ${permGone.status}: ${permGone.raw}`);
      report('75. Live popups/permissions: readable while paused (actions still 409), 404 after close', true);
    } catch (err) {
      report('75. Live popups/permissions: readable while paused (actions still 409), 404 after close', false, err.message);
    } finally {
      await new Promise((resolve) => pages.close(resolve));
    }
  }

  // (76-77) Ref click/type: the site snapshots the page, then clicks
  // and fills by the aria-snapshot ref (eN) instead of guessing x/y.
  // Local page only — no external network.
  {
    const pages = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>Ref Page</title>
        <button id="btn">Press me</button>
        <div id="state">not pressed</div>
        <input id="name" type="text" aria-label="Your name">
        <script>
          document.getElementById('btn').addEventListener('click', () => { document.getElementById('state').textContent = 'pressed'; });
        </script>`);
    });
    await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
    const localPort = pages.address().port;
    const pageUrl = `http://127.0.0.1:${localPort}/`;
    let sessionId = '';
    try {
      const started = await request({ method: 'POST', path: '/api/live/start', headers: auth, body: { url: pageUrl } });
      assert.equal(started.status, 200, `POST /api/live/start -> ${started.status}: ${started.raw}`);
      sessionId = started.body && started.body.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, `expected {sessionId}, got: ${started.raw}`);
    } catch (err) {
      report('76. Live ref click: snapshot ref clicks the button; stale/malformed refs fail plainly, selector click still works', false, `session start failed: ${err.message}`);
      report('77. Live ref type: snapshot ref fills the textbox; stale/malformed refs fail plainly', false, `session start failed: ${err.message}`);
    }
    if (sessionId) {
      const act = (action, extra = {}) => request({ method: 'POST', path: `/api/live/${sessionId}/action`, headers: auth, body: { action, ...extra } });
      const evalJs = async (expression) => {
        const r = await act('evaluate', { expression });
        assert.equal(r.status, 200, `evaluate -> ${r.status}: ${r.raw}`);
        return r.body.result;
      };
      const snapshotRefs = async () => {
        const r = await request({ method: 'GET', path: `/api/live/${sessionId}/snapshot`, headers: auth });
        assert.equal(r.status, 200, `GET snapshot -> ${r.status}: ${r.raw}`);
        assert.ok(typeof r.body.ariaSnapshot === 'string' && r.body.ariaSnapshot.length > 0, 'snapshot must carry an ariaSnapshot string');
        return r.body.ariaSnapshot;
      };
      const refOf = (snap, pattern) => {
        const m = snap.match(pattern);
        assert.ok(m, `snapshot must contain a ref matching ${pattern}: ${snap}`);
        return m[1];
      };

      // 76. Click by ref: the snapshot's button ref clicks it (the
      // listener fires). A removed element's ref fails with the
      // re-snapshot message; a malformed ref fails with the shape
      // message; a selector click still works unchanged.
      try {
        const snap = await snapshotRefs();
        const btnRef = refOf(snap, /button "Press me" \[ref=(e\d+)\]/);
        const clicked = await act('click', { ref: btnRef });
        assert.equal(clicked.status, 200, `click ref -> ${clicked.status}: ${clicked.raw}`);
        assert.equal(clicked.body.ok, true);
        assert.equal(await evalJs(`document.getElementById('state').textContent`), 'pressed',
          'click by ref must fire the button listener');
        // Legacy shape still works after a ref click.
        const clickedSel = await act('click', { selector: '#btn' });
        assert.equal(clickedSel.status, 200, `click selector -> ${clickedSel.status}: ${clickedSel.raw}`);
        // Stale ref: remove the button, the same ref must fail with
        // the re-snapshot message — never click something else.
        await evalJs(`document.getElementById('btn').remove(); 'removed'`);
        const stale = await act('click', { ref: btnRef });
        assert.equal(stale.status, 500, `stale ref click must fail, got ${stale.status}: ${stale.raw}`);
        assert.ok(typeof stale.body.error === 'string' && stale.body.error.includes('no longer resolves'),
          `stale-ref error must say the ref no longer resolves, got: ${stale.raw}`);
        assert.ok(stale.body.error.includes('re-snapshot'),
          `stale-ref error must tell the site to re-snapshot, got: ${stale.raw}`);
        // Malformed refs fail with the shape message, never a click.
        for (const bad of ['xyz', 'e', 'e12x', 12, '']) {
          const badClick = await act('click', { ref: bad });
          assert.equal(badClick.status, 500, `click ref=${JSON.stringify(bad)} must fail, got ${badClick.status}: ${badClick.raw}`);
          assert.ok(typeof badClick.body.error === 'string' && /ref must look like e/.test(badClick.body.error),
            `bad-ref error must name the e12 shape, got: ${badClick.raw}`);
        }
        // Unknown but well-shaped ref: same re-snapshot failure.
        const ghost = await act('click', { ref: 'e9999' });
        assert.equal(ghost.status, 500, `click ref=e9999 must fail, got ${ghost.status}: ${ghost.raw}`);
        assert.ok(typeof ghost.body.error === 'string' && ghost.body.error.includes('no longer resolves'),
          `unknown-ref error must say the ref no longer resolves, got: ${ghost.raw}`);
        report('76. Live ref click: snapshot ref clicks the button; stale/malformed refs fail plainly, selector click still works', true);
      } catch (err) {
        report('76. Live ref click: snapshot ref clicks the button; stale/malformed refs fail plainly, selector click still works', false, err.message);
      }

      // 77. Type by ref: the snapshot's textbox ref fills it. Stale
      // and malformed refs fail the same way as click.
      try {
        const snap = await snapshotRefs();
        const inputRef = refOf(snap, /textbox "Your name" \[ref=(e\d+)\]/);
        const typed = await act('type', { ref: inputRef, text: 'ref typed' });
        assert.equal(typed.status, 200, `type ref -> ${typed.status}: ${typed.raw}`);
        assert.equal(typed.body.ok, true);
        assert.equal(await evalJs(`document.getElementById('name').value`), 'ref typed',
          'type by ref must fill the textbox');
        const badType = await act('type', { ref: 'nope', text: 'x' });
        assert.equal(badType.status, 500, `type bad ref must fail, got ${badType.status}: ${badType.raw}`);
        assert.ok(typeof badType.body.error === 'string' && /ref must look like e/.test(badType.body.error),
          `bad-ref type error must name the e12 shape, got: ${badType.raw}`);
        await evalJs(`document.getElementById('name').remove(); 'removed'`);
        const staleType = await act('type', { ref: inputRef, text: 'x' });
        assert.equal(staleType.status, 500, `stale ref type must fail, got ${staleType.status}: ${staleType.raw}`);
        assert.ok(typeof staleType.body.error === 'string' && staleType.body.error.includes('no longer resolves'),
          `stale-ref type error must say the ref no longer resolves, got: ${staleType.raw}`);
        report('77. Live ref type: snapshot ref fills the textbox; stale/malformed refs fail plainly', true);
      } catch (err) {
        report('77. Live ref type: snapshot ref fills the textbox; stale/malformed refs fail plainly', false, err.message);
      }

      const closed = await request({ method: 'POST', path: `/api/live/${sessionId}/close`, headers: auth, body: {} });
      assert.equal(closed.status, 200, `close -> ${closed.status}: ${closed.raw}`);
    }
    await new Promise((resolve) => pages.close(resolve));
  }
}

try {
  await main();
} catch (err) {
  const failedCase = results.length + 1;
  report(`case ${failedCase}`, false, err.message);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} cases passed`);
process.exit(failed === 0 ? 0 : 1);
