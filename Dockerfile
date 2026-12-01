# Nexus Browser Worker — Playwright + Chromium on Node 20.
# Uses the official Playwright image so Chromium and its system
# dependencies are already installed (no `playwright install` step).
FROM mcr.microsoft.com/playwright:v1.59.1-jammy

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY lib/ ./lib/

# Moli — lightweight Rust headless browser (lexmount/moli, Apache-2.0)
# as a cheap first leg for /api/read (lib/moli.js). Pinned version +
# SHA-256 so the build is reproducible; the SHA was verified against
# the GitHub release API for v1.1.28 (2026-11-26) before this landed.
# Installed at BUILD time, as root, before USER pwuser: a download at
# server start is NOT feasible (44 MB per restart, Render Free
# sleep/wake, ephemeral disk, unpinned installer). The tarball
# extracts to moli-v<version>-x86_64-unknown-linux-gnu/moli; only the
# binary is kept (~115 MB unpacked — the cost of the light engine leg).
# The trailing `moli --version` proves the binary executes in this
# image (catches missing shared libs / glibc mismatch at build time).
ARG MOLI_VERSION=1.1.28
ARG MOLI_SHA256=a0d985a1066ec2fd4c456344b867675d9ed68acdf8ccab4001e0a4e9faf672c1
RUN curl -fsSL -o /tmp/moli.tar.gz \
      "https://github.com/lexmount/moli/releases/download/v${MOLI_VERSION}/moli-x86_64-unknown-linux-gnu.tar.gz" \
    && echo "${MOLI_SHA256}  /tmp/moli.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/moli.tar.gz -C /tmp \
    && install -m 0755 "/tmp/moli-v${MOLI_VERSION}-x86_64-unknown-linux-gnu/moli" /usr/local/bin/moli \
    && rm -rf /tmp/moli.tar.gz "/tmp/moli-v${MOLI_VERSION}-x86_64-unknown-linux-gnu" \
    && moli --version

# --- OpenCode (opencode-ai) — BEGIN ---
# OpenCode 1.19.6 (anomalyco/opencode, MIT; npm package `opencode-ai`)
# — headless coding agent fronted by server.js (`opencode serve` on
# 127.0.0.1:4096, worker-token gated; see lib/opencode.js and
# docs/OPENCODE.md). Thin client: the site/app calls the worker's
# POST /api/opencode/run, never OpenCode directly.
# CVE-2026-22812 (GHSA-vxw4-wv6m-9hhh, unauthenticated local HTTP
# server -> RCE, fixed in 1.0.216; server off by default since
# 1.1.10; GHSA-632h-h47v-g4x4 fixed in 1.18.22; Sep 2026 Pillar RCE
# patched in 1.18.33): the pin below is past ALL of them. NEVER bind
# the server to 0.0.0.0 and NEVER pass --mdns/--cors (lib/opencode.js
# starts it loopback-only with OPENCODE_SERVER_PASSWORD set).
# Installed as root, before USER pwuser. The symlink guarantees the
# binary is on PATH for pwuser whatever npm's global bin dir is in
# this image; the trailing `opencode --version` proves the binary
# executes here (catches a bad install at build time, not on the
# phone). NOTE: `opencode-ai` on npm ships OpenCode 1 only (v1.x);
# OpenCode 2 ships as @opencode/cli — the 1.19.6 pin is deliberate.
RUN npm install -g opencode-ai@1.19.6 \
    && ln -sf "$(command -v opencode)" /usr/local/bin/opencode \
    && opencode --version
# --- OpenCode (opencode-ai) — END ---

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

# Run as the image's non-root user; /app must belong to it.
RUN chown -R pwuser:pwuser /app
USER pwuser

CMD ["node", "server.js"]
