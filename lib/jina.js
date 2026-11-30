'use strict';
/**
 * Jina Reader — browser-free page fetch for POST /api/read.
 *
 * GET https://r.jina.ai/<url> returns the page as clean Markdown.
 * No key is needed: the free tier is 20 requests/min and 1M
 * characters/month, counted per IP. An optional JINA_API_KEY (same
 * env var as the s.jina.ai search leg in lib/search.js) raises the
 * limit to 500 req/min when set; it travels as an Authorization
 * header, never in the URL, and is never logged.
 *
 * Contract with server.js: fetchRead(url) resolves to
 *   { title: string, text: string }   (Markdown body, envelope stripped)
 * and THROWS on any failure — non-2xx, network error, timeout, or an
 * empty response. The caller (/api/read) treats a throw as "fall back
 * to the browser runRead path", so this module must never return a
 * half-answer: an empty body is an error, not a result.
 *
 * Test override only (smoke tests): JINA_READER_BASE_URL replaces
 * https://r.jina.ai/ — point it at an unreachable host to force the
 * browser fallback. Leave unset in production.
 *
 * Safety: logs carry only the provider + HTTP status, never the URL
 * and never the body. No new npm dependencies: Node 20 built-ins +
 * global fetch only.
 */

const JINA_READER_BASE_URL = process.env.JINA_READER_BASE_URL || 'https://r.jina.ai/';
const JINA_TIMEOUT_MS = 15000;
const JINA_USER_AGENT = 'Nexus-Browser-Worker/1.0 (+https://github.com/faridahmed6682-bussiness/nexus-browser-server)';

/**
 * Strip Jina's plain-text envelope, when present:
 *
 *   Title: Example Domain
 *   URL Source: https://example.com
 *   Published Time: ...
 *   Markdown Content:
 *   # Example Domain
 *   ...
 *
 * With X-Return-Format: markdown the body usually arrives without
 * the envelope — then the text passes through untouched and the
 * title is ''. Exported for the smoke tests.
 */
function parseJinaEnvelope(text) {
  const raw = typeof text === 'string' ? text : '';
  const titleMatch = raw.match(/^Title:\s*(.*)$/m);
  const title = titleMatch ? titleMatch[1].trim() : '';
  const marker = '\nMarkdown Content:';
  const idx = raw.indexOf(marker);
  if (idx !== -1) {
    return { title, text: raw.slice(idx + marker.length).replace(/^\r?\n/, '') };
  }
  if (/^Title:/.test(raw)) {
    // Header-only envelope, no content marker: drop the leading
    // Title: / URL Source: / Published Time: / Warning: lines.
    const lines = raw.split('\n');
    let i = 0;
    while (i < lines.length && /^(Title|URL Source|Published Time|Warning):/.test(lines[i].trim())) i += 1;
    while (i < lines.length && lines[i].trim() === '') i += 1;
    return { title, text: lines.slice(i).join('\n') };
  }
  return { title: '', text: raw };
}

/**
 * Fetch one URL through Jina Reader and return its Markdown.
 * @param {string} url — the target page (must be http(s)).
 * @param {function} [fetchImpl] — test override for fetch.
 * @returns {Promise<{title: string, text: string}>}
 * @throws on non-2xx, network error, timeout, or empty response.
 */
async function fetchRead(url, fetchImpl) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error('Jina Reader needs an http(s) URL');
  }
  const doFetch = fetchImpl || fetch;
  // Jina expects the target URL prepended RAW after r.jina.ai/ —
  // do NOT encodeURIComponent it (that breaks the reader).
  const target = JINA_READER_BASE_URL.replace(/\/$/, '') + '/' + url;
  const headers = {
    Accept: 'text/markdown',
    'X-Return-Format': 'markdown',
    'User-Agent': JINA_USER_AGENT,
  };
  if (process.env.JINA_API_KEY) {
    // Optional: higher rate limit only. Never logged, never in the URL.
    headers.Authorization = 'Bearer ' + process.env.JINA_API_KEY;
  }
  // Retry ONCE after 2 s on 5xx or a network error (same pattern as
  // the Brave/DDG legs in lib/search.js); 4xx (bad URL, 429 rate
  // limit, 402 quota) fails fast — retrying those helps nothing.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let res;
    try {
      res = await doFetch(target, {
        signal: AbortSignal.timeout(JINA_TIMEOUT_MS),
        headers,
      });
    } catch (err) {
      if (attempt === 1) {
        console.warn('[read] jina request failed (' + (err && err.message ? err.message : err) + '), retrying once');
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw err;
    }
    // Log only provider + status, never the URL or the body.
    console.log('[read] jina HTTP ' + res.status);
    if (!res.ok) {
      if (res.status >= 500 && attempt === 1) {
        console.warn('[read] jina HTTP ' + res.status + ', retrying once');
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw new Error('Jina Reader HTTP ' + res.status);
    }
    const parsed = parseJinaEnvelope(await res.text());
    if (!parsed.text || !parsed.text.trim()) {
      throw new Error('Jina Reader returned an empty response');
    }
    return { title: parsed.title, text: parsed.text };
  }
  throw new Error('Jina Reader request failed');
}

module.exports = {
  fetchRead,
  parseJinaEnvelope,
};
