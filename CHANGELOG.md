# Changelog

## 0.4.0 (2026-12-05)

Additive release on top of the 0.3.x QC channel: passthrough spike, objective
geometry audits, source reads with fingerprints, and snapshot hash metadata.
No existing tool's output shape changes (snapshot `files[]` gain `output_meta`
only when `include_sha256=true`).

### Added

- **`ping_frame` tool (F0, spike).** Returns a tiny deterministic PNG
  (64×64 checkerboard, `#ff7a59`/`#14181f`) as a standard MCP image block +
  a provenance text line (byte size, fixed `sha256`). One call answers whether
  the MCP client/host renders image content blocks into the model context —
  if it strips them, server-side frame delivery is pointless until the host
  is fixed, before investing more server-side work.
- **`audit_composition` tool (F2).** Wraps the upstream CLI `hyperframes
  check` (pinned v0.10.10) with `--json`: lint + runtime + layout (overlap /
  edge-clipping with px rects) + motion blur + WCAG AA contrast, sampled
  across one browser session. Inputs: `at` (exact capture-time timestamps),
  `samples`, `at_transitions`, `max_issues`, `tolerance`, `strict`,
  `snapshots` (persist contrast PNGs under `snapshots/`), `timeout_ms`
  (`HF_CHECK_TIMEOUT_MS`, default 600 000). The CLI exit code encodes
  findings; the JSON envelope (`ok` / per-section findings) is the source of
  truth and is returned as-is. Objective geometry beats model eyeballs; the
  image channel stays for aesthetics only.
- **`read_project_file` tool.** Read-only sibling of `write_project_file`:
  project-confined text/base64 reads returning
  `{ project, path, size, sha256, encoding, content }` so agents can hash
  sources (and small binaries) without a `/files/` round trip. Cap
  `HF_READ_MAX_BYTES` (default 4 MB); symlink-safe via realpath containment.
- **`snapshot_frames` `include_sha256` (F6c).** When set, the job record
  carries `output_meta[]` — per output file `{ file, path, size, sha256 }`
  (streamed hash, ≤ 40 files, ≤ 64 MB each, best-effort) — so the
  determinism-fingerprint protocol no longer requires downloading each PNG
  and hashing client-side. `get_job` / `wait_job` / `/jobs/<id>` expose the
  same field.
- **`read_frame` gains `format: "png"` (lossless measurement reads).**
  Besides the default JPEG, `read_frame` can now return a lossless PNG:
  alpha is preserved (no flattening, unlike JPEG), compression level is
  fixed for stable re-encodes, and same-format PNG sources pass through
  byte-identical when already ≤ `max_width` and ≤ 1 MB (JPEG keeps its
  250 KB pass-through cap). The provenance line and `structuredContent`
  (new `format` field) report which encoding was served: `… → 1024×576 PNG · …`.
  Rationale: JPEG ringing blurs bar edges and hairlines; the geometric QC
  questions (bar tops vs gridlines, overlap edges) need lossless pixels, and
  PNG also serves alpha-preserving overlay inspection that JPEG cannot.
  Cache keys now include the format (`.png` entries alongside `.jpg`,
  LRU-pruned together); `quality` is accepted but is a no-op for PNG.

### Fixed (platform)

- `jobFiles()` emitted workspace-relative paths with `path.sep` — on Windows
  the `p\snapshots` shape never matched the public-URL regexes and the
  snapshot-URL tests (114–116) failed. Paths are now posix-styled on every
  platform, matching the `/files/` route and the tests.
- `tests/whisperx.test.js` hung forever on unprivileged Windows: the fake
  whisperx executable is a shebang script, which `spawn` cannot exec there
  (ENOENT), so the cancel-timeout test's busy-wait looped forever while the
  success-path tests failed. The subprocess-launching tests are now
  POSIX-only (`skip` on win32 by design, 7 tests), keep running on all
  platforms the spawn-free failure-path tests, and the busy-wait gained a
  15 s deadline instead of spinning forever. The 4 remaining Windows
  failures are `EPERM` on symlink creation (privilege, not code) and were
  already failing on a clean `main` checkout.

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
