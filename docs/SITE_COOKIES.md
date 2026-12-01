# All-sites cookie import (Phase 4)

The live browser can open a site already signed in — not just Google.
The user signs in to the site in his OWN Chrome, exports `cookies.txt`
with the free "Get cookies.txt LOCALLY" extension, and imports it in
the Browser tab's cookie section ("any site" row). The worker stores
the cookies server-side and applies them to every new live session
before navigation, alongside the Google cookies.

## Endpoints (all need the worker key)

- `POST /api/live/site-cookies` — `{cookies: [...]}` (Playwright shape)
  or `{cookiesText: "..."}` (Netscape cookies.txt). Replaces the store.
  Returns `{ok, stored, domains}` — counts and domain names only.
- `GET /api/live/site-cookies` — `{ok, stored, domains}`.
- `DELETE /api/live/site-cookies` — clears the store.

## Rules (same as the Google store, `docs/GOOGLE_SIGNIN.md`)

- **No domain filter.** Any site's cookies may be stored here — that is
  the whole point. The Google store (`/api/live/google-cookies`) still
  keeps Google domains only.
- **Cookie values are never logged and never returned by status
  endpoints.** Only counts and domain names leave the worker.
- **Passwords are never accepted, stored, or needed.** Cookies only. If
  they expire, the user re-exports them.
- **Storage is the worker disk only:** `data/live-site-cookies.json`,
  mode 0600, inside the gitignored `data/` directory. The disk is
  ephemeral on Railway/Render redeploys — the phone (which stores the
  same cookies encrypted) is the source of truth and re-imports after
  a redeploy.

## Difference from per-session cookies

- `POST/GET /api/live/:id/cookies` inject into / harvest from ONE live
  session that already exists (used by challenge-resume: the solved
  session's cookies go back into the paused job).
- `/api/live/site-cookies` is the durable store: imported once, applied
  to EVERY new live session automatically.
