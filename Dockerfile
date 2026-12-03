# hyperframes-mcp — self-hosted MCP server wrapping the HyperFrames CLI
# (render / snapshot / lint / compositions / init) for agents.
#
# Runs on OUR infra: agents connect to our endpoint, not HeyGen's connector.
# Image carries the full hyperframes checkout + built packages + the CLI, plus
# chrome-headless-shell + ffmpeg so rendering happens in-process.
FROM node:22-bookworm-slim

# Pinned HyperFrames commit, cloned from the public upstream repo at build
# time. HF_REPO/HF_REF are build args so deployments can vendor another
# source; keep HF_REF pinned so toolchain changes never break builds silently.
ARG HF_REPO=https://github.com/heygen-com/hyperframes.git
ARG HF_REF=v0.10.10

# ── System deps: ffmpeg + headless-Chrome libs + fonts + python ───────
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip git ffmpeg python3.11 python3.11-venv \
      libgbm1 libnss3 libatk-bridge2.0-0 libdrm2 libxcomposite1 libxdamage1 \
      libxrandr2 libcups2 libasound2 libpangocairo-1.0-0 libxshmfence1 libgtk-3-0 \
      fonts-liberation fonts-noto-color-emoji fonts-noto-cjk fonts-noto-core \
      fonts-noto-extra fonts-noto-ui-core fonts-freefont-ttf fonts-dejavu-core fontconfig \
    && rm -rf /var/lib/apt/lists/* && fc-cache -fv

# WhisperX 3.8.6 supports Python 3.10–3.13; keep this CPU image on Python 3.11
# and install matching CPU-only PyTorch wheels before resolving WhisperX.
ARG WHISPERX_VERSION=3.8.6
ARG PYTORCH_VERSION=2.8.0
ARG TORCHVISION_VERSION=0.23.0
RUN python3.11 -m venv /opt/whisperx-venv \
    && /opt/whisperx-venv/bin/pip install --no-cache-dir \
      --index-url https://download.pytorch.org/whl/cpu \
      --extra-index-url https://pypi.org/simple \
      "torch==${PYTORCH_VERSION}+cpu" \
      "torchaudio==${PYTORCH_VERSION}+cpu" \
      "torchvision==${TORCHVISION_VERSION}+cpu" \
    && /opt/whisperx-venv/bin/pip install --no-cache-dir "whisperx==${WHISPERX_VERSION}" \
    && /opt/whisperx-venv/bin/whisperx --help >/dev/null

ENV PATH="/opt/whisperx-venv/bin:$PATH" \
    WHISPERX_EXECUTABLE=/opt/whisperx-venv/bin/whisperx \
    WHISPERX_MODEL_CACHE_DIR=/data/whisperx-cache

# ── chrome-headless-shell (deterministic capture) ────────────────
# Pinned to upstream's managed build (packages/engine chromeHostCeiling):
# 158.0.8127.88, unchanged from v0.10.4 through v0.10.10.
# HYPERFRAMES_CHROME_PATH is no longer read by the
# CLI — the override now is HYPERFRAMES_BROWSER_PATH (PRODUCER_HEADLESS_SHELL_PATH
# still works as a legacy alias, kept set for any older-image code paths).
RUN npx --yes @puppeteer/browsers install chrome-headless-shell@158.0.8127.88 \
      --path /opt/puppeteer \
    && CHS="$(find /opt/puppeteer/chrome-headless-shell -name chrome-headless-shell -type f | head -n1)" \
    && mkdir -p /opt/chrome \
    && ln -s "$CHS" /opt/chrome/chrome-headless-shell \
    && /opt/chrome/chrome-headless-shell --version

ENV HYPERFRAMES_BROWSER_PATH=/opt/chrome/chrome-headless-shell \
    PRODUCER_HEADLESS_SHELL_PATH=/opt/chrome/chrome-headless-shell \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    CONTAINER=true

# ── bun ──────────────────────────────────────────────────────────────
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v1.3.9"
ENV PATH="/root/.bun/bin:$PATH"

WORKDIR /app

# ── Clone upstream at the pinned ref ─────────────────────────────────
RUN git clone "${HF_REPO}" /app/hf \
    && git -C /app/hf checkout "${HF_REF}"

WORKDIR /app/hf
RUN bun install --frozen-lockfile

# ── Build the workspace packages: the CLI + everything it pulls in ─────
# Order mirrors the root build script's dependency chain. `share` is new since
# 0.9.x and `inspector` dist is required by the CLI's build:copy. The old
# `packages/producer → generate-font-data.ts` step is gone — fonts are
# produced by the CLI's `build:fonts` now.
RUN bun run --cwd packages/parsers build \
    && bun run --cwd packages/lint build \
    && bun run --cwd packages/studio-server build \
    && bun run --cwd packages/share build \
    && bun run --cwd packages/core build \
    && bun run --cwd packages/core build:hyperframes-runtime:modular \
    && bun run --cwd packages/sdk build \
    && bun run --cwd packages/sdk-playground build \
    && bun run --cwd packages/engine build \
    && bun run --cwd packages/producer build \
    && bun run --cwd packages/studio build \
    && bun run --cwd packages/inspector build \
    && bun run --cwd packages/cli build

# ── Sample projects seeded into the workspace on first boot ──────────────
RUN mkdir -p /opt/hf-samples \
    && cp -r registry/examples/kinetic-type /opt/hf-samples/ \
    && cp -r registry/examples/product-promo /opt/hf-samples/ \
    && cp -r registry/examples/swiss-grid /opt/hf-samples/

# ── Our MCP server ───────────────────────────────────────────────────────
WORKDIR /app/mcp
COPY package.json ./
RUN bun install
COPY src ./src
COPY entrypoint.sh /usr/local/bin/entrypoint
# Tolerate CRLF checkouts (Windows): the shebang must not carry a \r.
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint
RUN chmod +x /usr/local/bin/entrypoint && mkdir -p /data/jobs /data/projects

# TorchCodec loads the Python shared library alongside the bundled FFmpeg 5 libs.
RUN apt-get update && apt-get install -y --no-install-recommends libpython3.11 \
    && rm -rf /var/lib/apt/lists/*

# `init` must not try to install AI coding skills (a git clone of the upstream
# repo) inside this image — the MCP scaffolds projects itself.
ENV HF_ROOT=/app/hf \
    HF_WORKSPACE=/data/projects \
    HF_JOBS_DIR=/data/jobs \
    HYPERFRAMES_SKIP_SKILLS=1 \
    MCP_TRANSPORT=http \
    PORT=8080

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=10 \
    CMD curl -fsS http://localhost:8080/health >/dev/null || exit 1

ENTRYPOINT ["entrypoint"]
