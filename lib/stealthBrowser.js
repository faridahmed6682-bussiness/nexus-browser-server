'use strict';
/**
 * Stealth-patched Chromium (playwright-extra + stealth plugin).
 *
 * This module is the worker's ONLY source of a `chromium` object:
 * server.js launches the shared browser from here, so every context
 * the worker creates (one-off, pooled, live sessions) runs under the
 * stealth plugin. No other file launches Chromium.
 *
 * Free only: playwright-extra + puppeteer-extra-plugin-stealth are
 * MIT-licensed, no paid API, no key, no account.
 *
 * Defence in depth: the plugin covers the engine-level evasions
 * (navigator.webdriver, plugins, languages, chrome.runtime, webgl
 * vendor, ...). The hand-rolled init script in lib/stealth.js
 * (applyStealth, still applied on every page) stays as a second
 * layer, and the context UA / locale / timezone still come from
 * lib/stealth.js — see below.
 *
 * user-agent-override is DISABLED on purpose: the worker builds its
 * own desktop UA from the REAL launched Chromium version
 * (browser.version() -> buildDesktopUserAgent in lib/stealth.js) at
 * context creation, so the UA can never disagree with the engine.
 * The plugin's user-agent-override evasion would rewrite the UA to
 * its own hardcoded Chrome version and fight that — a UA/engine
 * version mismatch is itself a bot signal.
 */
const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');

const stealth = StealthPlugin();
// See header: the worker owns the UA (real Chromium version).
stealth.enabledEvasions.delete('user-agent-override');

chromium.use(stealth);

module.exports = { chromium };
