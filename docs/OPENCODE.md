# OpenCode on the Nexus browser worker

OpenCode (anomalyco/opencode, MIT, ~190–210k stars) is a headless
coding agent. On this worker it runs as `opencode serve` and the
site/app is a **thin client**: it calls the worker's own
authenticated endpoints and never talks to OpenCode directly.

- Binary: `opencode-ai@1.19.6` from npm, installed by the Dockerfile
  (as root, before `USER pwuser`; see the delimited
  `OpenCode (opencode-ai)` block). `npm install -g opencode-ai`
  is the documented install route alongside
  `curl -fsSL https://opencode.ai/install | bash`; npm is used here
  because it needs no extra download step in the image. NOTE:
  `opencode-ai` on npm ships OpenCode **1** only (v1.x); OpenCode 2
  ships as `@opencode/cli` — the 1.19.6 pin is deliberate.
- Runtime: Node 20, Playwright image (`mcr.microsoft.com/playwright:
  v1.49.1-jammy`). No new npm dependencies were added for this
  (lib/opencode.js uses Node built-ins + global fetch only).
- Code: `lib/opencode.js` (server lifecycle + provider keys),
  routes in `server.js` (`GET /api/opencode/status`,
  `POST /api/opencode/run`), smoke cases 61–64 in `tests/smoke.mjs`.

## Security — CVE-2026-22812 (read this first)

CVE-2026-22812 (GHSA-vxw4-wv6m-9hhh; NVD records CVSS 8.8):
before v1.0.216 OpenCode auto-started an **unauthenticated HTTP
server bound to 0.0.0.0 with permissive CORS**, exposing
`POST /session/{id}/shell` — any website could execute arbitrary
shell commands with the user's privileges. A sibling XSS issue
(CVE-2026-22813) was fixed in the same release. Later hardening:
the server was disabled by default in v1.1.10; the GHSA-632h-h47v-
g4x4 upgrade-path RCE was fixed in 1.18.22; a further RCE reported
by Pillar Security was patched in 1.18.33 (no CVE was issued for it).

The pinned version here, **1.19.6** (npm `latest` at install time,
verified 2026-12-01 with `opencode --version`), is past all of
those. The deployment posture never relaxes, whatever the version:

1. `opencode serve` binds **127.0.0.1:4096 only** — never 0.0.0.0.
   `--mdns` is never passed (it rebinds to 0.0.0.0) and `--cors`
   is never passed (default: no extra origins).
2. `OPENCODE_SERVER_PASSWORD` is set to the `BROWSER_WORKER_KEY`
   value, so the inner server also requires HTTP Basic auth
   (username `opencode`). Even another local process cannot drive
   it without the worker key.
3. The outer routes sit behind the worker's `requireAuth`
   (`x-api-key: <BROWSER_WORKER_KEY>`), exactly like every other
   `/api/*` endpoint. The inner server has no public route at all.
4. The server is started **lazily** on the first run, not at boot.

What must NEVER happen: exposing port 4096 (no `EXPOSE 4096`, no
port mapping, no `--hostname 0.0.0.0`, no `--mdns`, no `--cors`),
running `opencode web` on the worker, or starting the server
without `OPENCODE_SERVER_PASSWORD`. If any of those is ever needed
for a real use case, it needs a separate security review first.

## Provider keys — what the user must set

Free APIs only (Gemini + Groq + OpenRouter), no card, no paid API.
Keys are entered by the user as **env vars on the worker service**
(Railway / Render Variables) — never in chat, never in code, never
in logs. The worker reads them at run time:

| Env var (worker service) | Provider | Notes |
|---|---|---|
| `GEMINI_API_KEYS` | Google Gemini | Comma-separated list; **first key is used**. Singular `GEMINI_API_KEY` or `GOOGLE_API_KEY` also work. Google AI Studio key (free, no card). |
| `GROQ_API_KEYS` | Groq | Comma-separated list; first key is used. Singular `GROQ_API_KEY` also works. |
| `OPENROUTER_API_KEYS` | OpenRouter | Comma-separated list; first key is used. Singular `OPENROUTER_API_KEY` also works. |

The worker passes the resolved Gemini key to the opencode child
as **all three** of `GEMINI_API_KEY`, `GOOGLE_API_KEY` and
`GOOGLE_GENERATIVE_AI_API_KEY` (same value). The provider catalog
lists all three, but the AI SDK call path only reads
`GOOGLE_GENERATIVE_AI_API_KEY` — verified 2026-12-01: with only
`GEMINI_API_KEY` set, a run failed with ProviderAuthError "Google
Generative AI API key is missing", even though the key was set.

Any one key is enough — a run works with only Gemini set.
With **no** key configured, `POST /api/opencode/run` answers
503 `opencode has no provider key configured …` and the inner
server is never started. Note: the **site** already has
`GEMINI_API_KEYS` / `GROQ_API_KEYS` / `OPENROUTER_API_KEYS` as env
vars on its own Render/Railway service — those do **not** carry
over to this worker service; the same lists must be added to the
**worker** service too (same values, same names).

**No Google sign-in / OAuth is ever performed.** Gemini works with
a Google AI Studio API key (`GEMINI_API_KEY`), which OpenCode
reads from the environment — verified against the 1.19.6 provider
catalog (`/config/providers`: google env
`GOOGLE_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` /
`GEMINI_API_KEY`). If a future OpenCode version ever required OAuth
for Gemini, the run must fail with a clear 503 instead of doing
the login — the worker never logs in as the user.

## Thin-client contract (site / app)

Base URL = the worker URL (same as for `/api/browse`), header
`x-api-key: <BROWSER_WORKER_KEY>` on every call.

### `GET /api/opencode/status`

```json
{
  "ok": true,
  "installed": true,
  "version": "1.19.6",
  "pin": "1.19.6",
  "running": false,
  "configured": true,
  "providers": { "gemini": true, "groq": false, "openrouter": true },
  "port": 4096,
  "hostname": "127.0.0.1",
  "workDir": "/tmp/opencode-work"
}
```

`providers` are booleans only — no key is ever returned or logged.
`installed: false` means the image was built before this landed
(redeploy). `configured: false` means no provider key is set on
the worker (see above). `running` tells whether the inner server
has been started yet (it starts lazily on the first run).

### `POST /api/opencode/run`

Request (only `prompt` is required):

```json
{
  "prompt": "Add a README section documenting the /api/search endpoint",
  "model": "google/gemini-2.5-flash",
  "title": "readme-search-docs"
}
```

| Field | Type | Notes |
|---|---|---|
| `prompt` | string, 1–8000 chars | **Required.** The coding instruction. |
| `model` | string, optional | `'provider/model'`, e.g. `google/gemini-2.5-flash`, `groq/llama-3.3-70b-versatile`, `openrouter/google/gemini-2.5-flash`. When omitted, opencode auto-picks from the configured providers. |
| `title` | string, optional, max 200 | Session label (default `worker-run`). |

Response:

```json
{
  "ok": true,
  "sessionId": "ses_xxxxxxxxxxxxxxxxxxxx",
  "text": "Done — added a section …",
  "model": "google/gemini-flash-lite-latest"
}
```

`text` is the agent's assembled reply text. `model` echoes the
request's model, or the worker's default (below) when it was
omitted, or `null` when neither applies.

### Which model runs when `model` is omitted

**Do not leave the model to opencode's auto-pick for Gemini.**
Opencode 1.19.6's Google default (top-level `default` in
`/config/providers`) is `gemini-3-pro-image` — "Nano Banana Pro",
an **image** model with `toolcall: false` that cannot do coding
work. Verified live: a no-model run auto-selected it and produced
no usable turn. So the worker defaults to
`google/gemini-flash-lite-latest` ("Gemini Flash-Lite Latest",
verified in the catalog with `toolcall: true`, text in/out)
whenever Gemini is configured and the caller omits `model`. When
Gemini is not configured, the model is omitted and opencode
auto-picks from the remaining configured providers (their
defaults were not verified — send an explicit model when using
Groq/OpenRouter-only setups).

Errors:

| Status | Meaning |
|---|---|
| 401 | Missing/wrong `x-api-key` (same as every `/api/*` route). |
| 400 | Bad body: missing/empty/over-long `prompt`, malformed `model` (must be `provider/model`), over-long `title`. |
| 429 | Too many queued tasks (the worker runs one task at a time). |
| 503 | `opencode is not installed …` (old image — redeploy) or `opencode has no provider key configured …` (set the env keys above). |
| 502 | The inner server or the provider failed (e.g. bad key, rate limit) — the provider's message is returned, never the key. |
| 504 | Run exceeded `OPENCODE_RUN_TIMEOUT_MS` (default 120 s). |

Kotlin / OkHttp sketch (same `workerUrl` / `workerKey` the app
already stores for `/api/browse`):

```kotlin
suspend fun opencodeRun(prompt: String, model: String? = null): String =
    withContext(Dispatchers.IO) {
        val body = JSONObject().put("prompt", prompt)
        if (model != null) body.put("model", model)
        val req = Request.Builder()
            .url("$workerUrl/api/opencode/run")
            .header("x-api-key", workerKey)
            .post(body.toString().toRequestBody("application/json".toMediaType()))
            .build()
        okHttp.newCall(req).execute().use { res ->
            val json = JSONObject(res.body?.string() ?: "")
            if (!json.optBoolean("ok")) throw Exception(json.optString("error"))
            json.optString("text")
        }
    }
```

### Model names — read this before hardcoding one

The site's default model id (`gemini-3.1-flash-lite`) is **not**
a model id in OpenCode 1.19.6's Google catalog: the catalog
(verified live from a running 1.19.6 server's
`/config/providers`) lists `gemini-flash-lite-latest`,
`gemini-3.5-flash-lite`, `gemini-2.5-flash-lite`,
`gemini-3.1-flash-lite-image` (image model), and others — but no
plain `gemini-3.1-flash-lite` text model. So:

- **Omit `model`** and the worker uses
  `google/gemini-flash-lite-latest` when Gemini is configured
  (recommended — see "Which model runs" above), or
- send an explicit `provider/model` id taken from a running
  server's `/config/providers` catalog, e.g.
  `google/gemini-3.5-flash-lite`.

Do not copy the site's model registry ids into OpenCode calls
without checking them against that catalog first. Groq and
OpenRouter provider ids appear in the catalog only when their
keys are set (the catalog is env-driven), so check
`GET /api/opencode/status` first: `providers.groq: true` means
Groq models are available.

## Behaviour and honest limits

- **One run at a time.** Runs share the worker's `runExclusive()`
  queue with browsing (free-tier RAM). A run holds the queue for
  its whole duration (up to 120 s by default); other tasks wait
  or get 429.
- **Shared work directory.** All runs share `OPENCODE_WORK_DIR`
  (default `<os tmpdir>/opencode-work`; on Render/Railway free
  hosts the filesystem is ephemeral — files written by a run do
  not survive a restart/redeploy). The agent can read and write
  files inside that directory — that is the point of a coding
  agent. There is no per-run directory parameter (the serve API
  gives every session the server's cwd).
- **First run is slow.** Starting `opencode serve` takes ~15 s
  (Bun binary) plus provider time; later runs reuse the server.
  The worker waits up to 45 s for the server to become healthy.
- **RAM on Render Free (512 MB) is tight.** Chromium + the
  opencode server together may approach the limit; if the host
  OOM-kills the worker, OpenCode runs are the first thing to
  suspect. Railway (more headroom) is the safer host for runs.
- **No streaming.** `POST /session/:id/message` waits for the
  turn to finish and returns the assembled text; live deltas
  would need the separate SSE stream (`GET /event`), which the
  worker does not proxy yet. If the site later needs streaming,
  add a `prompt_async` + SSE route — do not expose port 4096.
- **No session resume yet.** Each run creates a fresh session;
  `sessionId` is returned so a future route can add
  continue/fork support.
- **Auto-update:** the worker never runs `opencode upgrade`;
  the version only changes when the Dockerfile pin changes and
  the image is rebuilt.

## Verification (2026-12-01, this sandbox)

- `npm view opencode-ai version` → `1.19.6` (`latest` dist-tag).
- `npm install -g opencode-ai@1.19.6` works (an earlier failure
  in this sandbox was the 512 MB `/tmp` tmpfs being 100% full,
  not the package — with `TMPDIR` under the workspace it
  installed cleanly).
- Binary verified: `opencode --version` → `1.19.6`;
  `opencode serve --help` confirms `--port` / `--hostname`
  (default `127.0.0.1`) and warns `--mdns` rebinds to `0.0.0.0`.
- Live probe of the worker routes (dummy `GEMINI_API_KEY`, no real
  key spent): `GET /api/opencode/status` → `installed: true,
  version: "1.19.6", configured: true, providers.gemini: true`;
  `POST /api/opencode/run` starts the inner server lazily, creates
  a session and sends the message (23 s end-to-end including the
  ~15 s server start). The first probe **caught two real bugs**:
  (a) with only `GEMINI_API_KEY` set, the turn failed with
  ProviderAuthError "Google Generative AI API key is missing"
  (the SDK reads `GOOGLE_GENERATIVE_AI_API_KEY`) — fixed by
  setting all three Google vars; (b) the failed turn came back
  as HTTP 200 with empty text because the code ignored
  `reply.info.error` — fixed to throw a 502 with the provider's
  message. A re-probe after the fixes is still owed (see below).
- `node --check` passes on `server.js` and `lib/opencode.js`;
  smoke cases 61–64 cover the new routes (see `tests/smoke.mjs`
  header — case 64 assumes the test server was started without
  provider keys, like cases 17–18 assume no agent keys).
- Full smoke suite in this sandbox: 59/64. The 5 failures are
  pre-existing/environmental, none from this change: cases 44/45/48
  test `POST /api/agent/browse`, an endpoint that does not exist
  in `server.js` on main (0 occurrences; 18 in the test file) —
  main-branch inconsistency, untouched by this diff; cases 6/7
  fail with `net::ERR_TUNNEL_CONNECTION_FAILED` (the sandbox
  proxy blocks Chromium's network to example.com). Cases 61–64
  pass in every run.
- **Not verified here (no Docker in this sandbox):** the Docker
  image build. The Dockerfile change is verified by inspection
  only — the `opencode --version` step in the build itself is the
  gate, and the first deploy must be checked with
  `GET /api/opencode/status` (`installed: true`,
  `version: "1.19.6"`).
- **Re-probe after the two fixes (done, same sandbox):** the
  dummy-key run now answers HTTP 502
  `{"ok":false,"error":"API key not valid. Please pass a valid API
  key."}` — the key now reaches Google (rejected as invalid, not
  "missing") and the failed turn surfaces as a 502 instead of an
  empty 200. The full path is verified: worker auth → lazy
  `opencode serve` start (~15 s) → session create → message send
  with the `google/gemini-flash-lite-latest` default → provider
  error surfaced. A REAL key was never spent in this sandbox; the
  first real run must happen on the deployed worker after the user
  sets the keys.
