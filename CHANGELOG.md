# Changelog

## 0.3.1 (2026-12-04)

### Changed

- `read_frame` success results now append a **one-line provenance text block**
  after the image block — e.g.
  `read_frame: snapshots/frame-02-at-76.58s.png · 1920×1080 → 1024×576 JPEG · 97242 B · cacheHit=false`.
  Rationale: the original spec mandated a single image block with no trailing
  text (`structuredContent` was meant to carry the facts), but production
  clients (LibreChat harness) drop `structuredContent`, leaving the model
  without dimensions/cache provenance. One compact line (~25 tokens) restores
  it without bloating context. The image block itself is unchanged, remains
  first, and `structuredContent` is still emitted for clients that keep it.

## 0.3.0 (2026-12-04)

Additive release: multimodal in-context image inspection plus token-free
snapshot URLs. No existing tool's behavior or output shape changes.

### Added

- **`read_frame` tool (F1).** Reads one image under a project's `snapshots/`,
  `renders/` or `assets/` (e.g. a `snapshot_frames` `files[].path` entry) and
  returns it as a single MCP image content block — a downscaled JPEG
  (`max_width` 128–1920, default 1024; `quality` 40–95, default 80; alpha
  flattened onto white; EXIF stripped; no upscaling). Small JPEGs (≤ 250 KB at
  or under `max_width`) pass through byte-identical to avoid recompression.
  `structuredContent` reports `file`, `project`, source/encoded dimensions and
  byte sizes, and `cacheHit`. Read-only.
  - Security: project confined to the workspace (pattern
    `[A-Za-z0-9._-]{1,64}` + realpath containment + `index.html` existence),
    path validated before any filesystem access (no absolute/backslash/NUL/
    `.`/`..` segments, first segment allowlisted to `snapshots|renders|
    assets`), realpath re-check against the project root (escaping symlinks →
    `path not allowed`), magic-byte sniffing per extension (PNG/JPEG/WebP
    only), 32 MB source cap.
  - Errors are domain `isError` text results with stable prefixes
    (`read_frame: unknown project "…"`, `… invalid argument path`, `… path not
    allowed (snapshots/, renders/, assets/ only)`, `… file not found: …`,
    `… unsupported image type: …`, `… file too large (… bytes, limit
    33554432)`, `… image decode failed: …`) — never absolute paths, never
    stack traces. Requests log as `read_frame project=… path=… ok|error`.
  - Encode cache under `<project>/.hyperframes/read-frame-cache/`
    (sha1 of project|realpath|mtime|width|quality), LRU-pruned to 200 MB
    server-wide on write; disable with `READ_FRAME_CACHE=false`.
  - Implemented on the native `sharp` dependency (^0.33, prebuilt binaries).
    If native deps must be avoided, a pure-JS `jimp` fallback would be
    ~10× slower — flagged here in advance per policy.
- **Snapshot public URLs (F2).** `snapshot_frames` / `get_job` / `wait_job`
  / `GET /jobs/<id>` job results attach the same token-free `url` to
  `files[]` entries under `<project>/snapshots/` (contact sheets included)
  when `PUBLIC_BASE_URL` is set. Kill switch: `SNAPSHOT_PUBLIC_URLS=false`
  (or `0/no/off`) suppresses the fields even with `PUBLIC_BASE_URL` set.
  Missing `PUBLIC_BASE_URL` keeps today's bare-path entries (no errors, no
  warnings). Privacy: snapshot filenames are timestamped and therefore
  guessable — the unguessable-path protection of renders does not apply;
  URLs reach clients once the reverse proxy serves `snapshots/**` beside
  `renders/**` (opt-in router regex `/files/[^/]+/(?:renders|snapshots)/.+`,
  see `docs/traefik.md`). Keep `SNAPSHOT_PUBLIC_URLS=false` to never emit them.
- `share_asset` (F2 part A) now accepts `snapshots/…` and `renders/…` sources
  alongside `assets/…` (same copy-into-renders pipeline, unguessable name,
  traversal protections preserved; `assets/…` behavior and error strings
  unchanged and backward compatible).

### Changed

- Server now reports its version from `package.json` over MCP `initialize`
  (previously a hardcoded `0.1.0`; note upstream HyperFrames CLI stays pinned
  at v0.10.10 — that is the CLI's version, not this server's).
- `share_asset` responses include the shared file's byte `size`.
- Env additions: `SNAPSHOT_PUBLIC_URLS` (default on), `READ_FRAME_CACHE`
  (default on).
