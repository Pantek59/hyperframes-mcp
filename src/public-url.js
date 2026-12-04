/**
 * public-url.js — public download URLs for rendered and (opt-in) snapshot
 * artifacts.
 *
 * When PUBLIC_BASE_URL is set (e.g. "https://files.example.net" — the only
 * host the reverse proxy exposes), job results attach a `url` field to every
 * file entry under a project's renders/, and — unless SNAPSHOT_PUBLIC_URLS is
 * disabled — also under <project>/snapshots/. Sources and assets are never
 * public and never get a `url`. Without PUBLIC_BASE_URL the entries are
 * unchanged.
 *
 * NOTE: the URLs point at /files/… on the public files host, and the default
 * deployment's proxy router serves only renders/**. Serving snapshots
 * token-free requires widening that router (see docs/traefik.md). Snapshot
 * filenames are timestamped and therefore GUESSABLE — the unguessable-path
 * protection of renders/ does not apply; anyone with the URL reads the file.
 * Keep SNAPSHOT_PUBLIC_URLS=false to never emit them.
 *
 * Entries built by jobFiles() look like "/files/<project>/renders/<file>" —
 * the /files/ route is rooted at the HF_WORKSPACE, hence the full relative path.
 * Every path segment is percent-encoded; a single decodeURIComponent on the
 * /files/ route round-trips non-ASCII names correctly (only one decode happens
 * per request, so literal '%' in a name cannot introduce directory separators).
 */
export function publicBaseUrl() {
  return String(process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
}

/** SNAPSHOT_PUBLIC_URLS: enabled unless set to false/0/no/off. Default: true. */
export function snapshotPublicUrlsEnabled() {
  const v = process.env.SNAPSHOT_PUBLIC_URLS;
  if (v === undefined || String(v).trim() === "") return true;
  return !/^(false|0|no|off)$/i.test(String(v).trim());
}

const RENDERS_RE = /^[^/]+\/renders\/(.+)$/;
const RENDERS_OR_SNAPSHOTS_RE = /^[^/]+\/(?:renders|snapshots)\/(.+)$/;

/** Map jobFiles() entries: renders/ (+ snapshots/, opt-in) files become { path, url }; others unchanged. */
export function withPublicUrls(entries, { snapshotUrls = snapshotPublicUrlsEnabled() } = {}) {
  const base = publicBaseUrl();
  if (!Array.isArray(entries) || !base) return entries;
  const projectDirsRe = snapshotUrls ? RENDERS_OR_SNAPSHOTS_RE : RENDERS_RE;
  return entries.map((entry) => {
    if (typeof entry !== "string" || !entry.startsWith("/files/")) return entry;
    const wsRel = entry.slice("/files/".length);
    const match = projectDirsRe.test(wsRel);
    if (!match) return entry;
    const encoded = wsRel.split("/").map(encodeURIComponent).join("/");
    return { path: entry, url: `${base}/files/${encoded}` };
  });
}
