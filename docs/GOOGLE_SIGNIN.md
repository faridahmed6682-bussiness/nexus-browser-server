# Google sign-in in the live browser

## The problem

When the live browser opens Google AI Studio and you try to sign in,
Google answers:

> **Couldn't sign you in — This browser or app may not be secure.**
> Try using a different browser.

Google detects the worker's browser as automated: it is headless
Chromium driven over CDP, running on a Railway/Render datacenter IP,
with a fresh profile that has no history and no cookies. The
"Take over" button does **not** fix it — the same browser is being
driven, only by your hand instead of the agent's.

## What the worker does about it (stealth)

The worker already hides the obvious automation signals, and this
fix closes the remaining fingerprint gaps found by probing:

- `--disable-blink-features=AutomationControlled` on launch, so
  `navigator.webdriver` is `false` at the engine level (the init
  script in `lib/stealth.js` also hides it — defence in depth).
- The desktop user agent is built from the **real** Chromium version
  (`browser.version()` at launch, e.g. Chrome/131) — the old
  hard-coded Chrome/120 next to a Chromium 131 engine was itself a
  detectable mismatch.
- `navigator.platform` is `Win32`, matching the Windows user agent
  (headless Chromium on this host reports `Linux x86_64`).
- `navigator.plugins` (3 entries), `navigator.languages`
  (`en-US`, `en`), and `window.chrome` are supplied by the init
  script on every navigation.

**Honest limit:** stealth improves the odds but cannot guarantee a
pass. Google's decision is partly server-side (datacenter IP, fresh
profile) and no fingerprint tweak can change that. If sign-in still
fails after the stealth fix, use the cookie import below — it is the
reliable path.

## The reliable path: import your signed-in Google cookies

Instead of signing in inside the worker browser, you sign in once in
your **own Chrome** (on your phone or computer) and export the
session cookies. The worker loads them into the live session, so
Google sees you as already signed in. **No password is ever typed,
sent, or stored anywhere.**

### Step 1 — export the cookies (your Chrome)

1. In Chrome on your computer, sign in to Google / AI Studio
   (aistudio.google.com) as normal.
2. Install the free extension **"Get cookies.txt LOCALLY"**
   (Chrome Web Store) — it exports cookies to a file on your device,
   nothing is uploaded anywhere.
3. While on `google.com` (or `aistudio.google.com`), open the
   extension, choose **Export**, and save/copy the `cookies.txt`
   contents. The file is Netscape format — plain text lines, one
   cookie per line.
4. Send the file contents to the Nexus app/site through its Google
   sign-in import screen (the app forwards it to the worker; it is
   never pasted into chat).

### Step 2 — what the worker does with them

- `POST /api/live/google-cookies` with `{ "cookiesText": "<the file contents>" }`
  (or `{ "cookies": [{ "name", "value", "domain", "path", "expires" }] }`).
  Only Google sign-in domains are kept (`google.com`,
  `.google.com`, `aistudio.google.com`, `.aistudio.google.com`);
  everything else is dropped.
- The cookies are stored server-side only, in
  `data/live-google-cookies.json` (mode `0600`, gitignored), and
  applied to every new live session **before** navigation — so the
  session opens Google already signed in.
- `GET /api/live/google-cookies` reports only `{ stored, domains }`
  (counts, never values). `DELETE /api/live/google-cookies` clears
  the store.
- `POST /api/live/:id/cookies` injects cookies into a running live
  session; `GET /api/live/:id/cookies` harvests the session's current
  cookies so the phone can refresh its encrypted stored copy.
- `POST /api/live/start` also accepts an optional `cookies` array
  for one-off imports (same shape as `/api/job`).

### Limits you should know

- The worker disk is **ephemeral on redeploys** (Railway/Render
  free tier): a redeploy wipes `data/`, and the cookies must be
  re-imported. Your phone keeps the encrypted copy as the source of
  truth and re-sends it.
- Cookies expire. When Google asks you to sign in again, re-export
  from your Chrome and re-import — the worker never asks for your
  password and cannot refresh them itself.
- Cookie values are never logged, never returned by status
  endpoints, and never committed to the repo.

## If Google still blocks you

The agent says so plainly and hands the browser to you with
Take over — it never fakes a sign-in and never retries in a loop.
If you are already signed in via imported cookies and Google still
shows a challenge, complete the challenge yourself in the live
browser (Take over); the session stays signed in afterwards.
