'use strict';
/**
 * lib/adblock.js — Phase 6: lightweight ad/tracker request blocking
 * for live browser sessions.
 *
 * No blocklist download, no paid service, no card: a small curated
 * host list, matched in-process by lib/liveSessions.js's 'adblock'
 * action. The toggle is per session, default OFF — nothing is
 * blocked until the user (or the agent, on request) turns it on, and
 * turning it off lifts the block and reloads the page.
 *
 * Matching is deliberately conservative: a request is blocked only
 * when its HOST is a known ad/tracker host (or a subdomain of one),
 * or its path carries Google's ad-script marker (`pagead`). A
 * first-party `/ads/...` path is NOT blocked — a site's own images
 * under /ads/ keep loading. First-party analytics the site serves
 * itself is untouched; only the third-party hosts below are cut.
 *
 * Node built-ins only. No credentials, cookies or page content are
 * ever logged here.
 */

const AD_BLOCK_HOST_SNIPPETS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'adservice.google.com',
  'amazon-adsystem.com',
  'ads.yahoo.com',
  'advertising.com',
  'adnxs.com',
  'adsrvr.org',
  'taboola.com',
  'outbrain.com',
  'criteo.com',
  'moatads.com',
  'scorecardresearch.com',
  'google-analytics.com',
  'googletagmanager.com',
  'hotjar.com',
  'mixpanel.com',
];

/** Distinctive ad-script path marker (Google's ad loader). */
const AD_BLOCK_PATH_SNIPPETS = ['pagead'];

/**
 * True when this request URL is an ad/tracker request: a known
 * ad/tracker host (or subdomain), or an ad-script path. Non-HTTP(S)
 * URLs and unparseable input are never blocked.
 */
function isAdTrackerUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  for (const snippet of AD_BLOCK_HOST_SNIPPETS) {
    if (host === snippet || host.endsWith('.' + snippet)) return true;
  }
  const path = parsed.pathname.toLowerCase();
  for (const snippet of AD_BLOCK_PATH_SNIPPETS) {
    if (path.includes(snippet)) return true;
  }
  return false;
}

module.exports = { AD_BLOCK_HOST_SNIPPETS, AD_BLOCK_PATH_SNIPPETS, isAdTrackerUrl };
