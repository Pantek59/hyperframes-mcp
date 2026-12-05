/**
 * read-frame.js — read an image file produced by this server (a project's
 * snapshots/, renders/ or assets/ subtree) and return it as an MCP image
 * content block, downscaled for token-efficient visual inspection.
 *
 * Security model (defence in depth, see src/files.js for the /files/ route):
 * - `project` must match an existing <workspace>/<project> directory with an
 *   index.html (same existence test as the other project tools) and stay
 *   inside the workspace after realpath — the name pattern alone allows "..".
 * - `path` is validated BEFORE any filesystem access: no empty/absolute/
 *   backslash/NUL/"."/".." segments, ≤ 512 chars, first segment allowlisted
 *   (snapshots | renders | assets).
 * - The resolved file is realpathed and re-checked against the project root
 *   and the allowlist, so symlinks that escape the project are refused (403)
 *   even when the symlink target exists.
 * - Content type is decided by magic bytes, never by the extension alone;
 *   GIF/BMP/TIFF/audio and any extension/magic mismatch are rejected.
 * - Source files are capped at 32 MB; output is a single image block, JPEG
 *   (default, alpha flattened onto white) or PNG (`format: "png"` — lossless
 *   for pixel-accurate measurement reads; alpha preserved; pass-through when
 *   the source is already ≤ max_width and ≤ 1 MB).
 *
 * Domain errors are reported as messages (the tool handler turns them into an
 * `isError` result) — they never include absolute paths or stack traces.
 *
 * Env:
 *   READ_FRAME_CACHE  false/0/no/off disables the on-disk cache (default on).
 *                     Cache lives under <project>/.hyperframes/read-frame-cache/
 *                     and is pruned to 200 MB across all projects on write.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";

export const ALLOWED_ROOTS = ["snapshots", "renders", "assets"];
export const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
export const MAX_PATH_LENGTH = 512;
export const PASS_THROUGH_MAX_BYTES = 250 * 1024; // original JPEG bytes may pass through untouched
export const PNG_PASS_THROUGH_MAX_BYTES = 1024 * 1024; // original PNG bytes pass through (lossless reads)
export const CACHE_DIRNAME = "read-frame-cache";
export const CACHE_LIMIT_BYTES = 200 * 1024 * 1024;
export const CACHE_JPEG_EXT = ".jpg";
export const CACHE_PNG_EXT = ".png";
export const READ_FRAME_FORMATS = new Set(["jpeg", "png"]);

const PROJECT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const EXT_KIND = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp" };

export class ReadFrameError extends Error {}

const err = (message) => new ReadFrameError(message);

function invalidProject() {
  return err('read_frame: invalid argument project');
}

function invalidPath() {
  return err("read_frame: invalid argument path");
}

function unknownProject(project) {
  return err(`read_frame: unknown project "${project}"`);
}

function notAllowed() {
  return err("read_frame: path not allowed (snapshots/, renders/, assets/ only)");
}

function notFound(rel) {
  return err(`read_frame: file not found: ${rel}`);
}

function unsupportedType(ext) {
  return err(`read_frame: unsupported image type: ${ext}`);
}

function decodeFailed(cause) {
  return err(`read_frame: image decode failed: ${String(cause?.message || cause)}`);
}

function invalidFormat(format) {
  return err(
    `read_frame: invalid argument format: ${String(format)} (supported: jpeg, png — png for lossless measurement reads)`
  );
}

// ── Path validation (before touching the filesystem) ────────────────────────
export function assertProjectName(project) {
  if (typeof project !== "string" || !PROJECT_PATTERN.test(project)) throw invalidProject();
}

export function validateRelPath(rel) {
  if (
    typeof rel !== "string" ||
    rel.length < 3 ||
    rel.length > MAX_PATH_LENGTH ||
    rel.includes("\0") ||
    rel.includes("\\") ||
    path.isAbsolute(rel) ||
    path.win32.isAbsolute(rel)
  ) {
    throw invalidPath();
  }
  const parts = rel.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw invalidPath();
  return rel;
}

/** Resolve a project directory: inside the workspace after realpath, containing index.html. */
export async function resolveProjectDir(workspace, project) {
  const wsReal = await fs.realpath(workspace).catch(() => null);
  if (!wsReal) throw unknownProject(project);
  const candidate = path.resolve(wsReal, project);
  if (candidate !== wsReal && !candidate.startsWith(wsReal + path.sep)) throw unknownProject(project);
  const real = await fs.realpath(candidate).catch(() => null);
  if (!real || (real !== wsReal && !real.startsWith(wsReal + path.sep))) throw unknownProject(project);
  const st = await fs.stat(real).catch(() => null);
  if (!st || !st.isDirectory()) throw unknownProject(project);
  const hasIndex = await fs
    .access(path.join(real, "index.html"))
    .then(() => true)
    .catch(() => false);
  if (!hasIndex) throw unknownProject(project);
  return real;
}

/** Paranoid re-check on the realpath: inside the project, under an allowlisted root. */
export async function assertAllowedRoot(realPath, projectReal) {
  const relFromProject = path.relative(projectReal, realPath);
  if (
    !relFromProject ||
    relFromProject.startsWith("..") ||
    path.isAbsolute(relFromProject)
  ) {
    throw notAllowed();
  }
  const firstSegment = relFromProject.split(path.sep)[0];
  if (!ALLOWED_ROOTS.includes(firstSegment)) throw notAllowed();
  return firstSegment;
}

// ── Magic-byte sniffing ───────────────────────────────────────────────────
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function detectKind(header) {
  if (header.length >= 8 && Buffer.compare(header.subarray(0, 8), PNG_MAGIC) === 0) return "png";
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "jpeg";
  if (header.length >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

/** Sniff magic bytes and require them to match the extension; null → mismatch. */
export async function sniffImageKind(realPath, extname) {
  const expected = EXT_KIND[extname.toLowerCase()];
  if (!expected) throw unsupportedType(extname || "(none)");
  // Missing files were already reported by realpath/stat above; an open
  // failure here (e.g. EACCES mid-flight) surfaces via the caller's generic
  // error handling so no absolute path ever leaks into a message.
  const handle = await fs.open(realPath, "r");
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const sniffed = detectKind(buffer.subarray(0, bytesRead));
    if (!sniffed || sniffed !== expected) throw unsupportedType(extname);
    return sniffed;
  } finally {
    await handle.close().catch(() => {});
  }
}

// ── Cache (best-effort, .hyperframes/read-frame-cache/<sha1><.jpg|.png>) ─────
export function readFrameCacheEnabled() {
  const v = process.env.READ_FRAME_CACHE;
  if (v === undefined || String(v).trim() === "") return true;
  return !/^(false|0|no|off)$/i.test(String(v).trim());
}

function cacheDir(projectReal) {
  return path.join(projectReal, ".hyperframes", CACHE_DIRNAME);
}

function cacheFilePath(projectReal, key, ext = CACHE_JPEG_EXT) {
  return path.join(cacheDir(projectReal), `${key}${ext}`);
}

export function cacheKeyText({ project, realPath, mtimeMs, maxWidth, quality, format = "jpeg" }) {
  return `${project}|${realPath}|${mtimeMs}|${maxWidth}|${quality}|${format}`;
}

function cacheKey(cacheInput) {
  return createHash("sha1").update(cacheKeyText(cacheInput)).digest("hex");
}

export async function cacheGet(projectReal, key, ext = CACHE_JPEG_EXT) {
  const fp = cacheFilePath(projectReal, key, ext);
  try {
    const st = await fs.lstat(fp);
    if (!st.isFile()) return null; // never read a replaced/symlinked cache entry
    return await fs.readFile(fp);
  } catch {
    return null;
  }
}

export async function cachePut(projectReal, key, buffer, { workspace, ext = CACHE_JPEG_EXT } = {}) {
  const fp = cacheFilePath(projectReal, key, ext);
  const tmp = `${fp}.${createHash("sha1").update(`${Date.now()}-${buffer.length}`).digest("hex").slice(0, 8)}.tmp`;
  try {
    await fs.mkdir(cacheDir(projectReal), { recursive: true });
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, fp);
  } catch {
    await fs.unlink(tmp).catch(() => {});
    return; // cache is best-effort; a failed write must never fail the read
  }
  await pruneCache(workspace || path.dirname(projectReal), fp).catch(() => {});
}

const CACHE_EXTS = [CACHE_JPEG_EXT, CACHE_PNG_EXT];

/** LRU prune to CACHE_LIMIT_BYTES across every project's cache dir. Keeps the newest entry. */
export async function pruneCache(workspace, keepPath) {
  const ws = workspace;
  const entries = [];
  let dirents = [];
  try {
    dirents = await fs.readdir(ws, { withFileTypes: true });
  } catch {
    return;
  }
  for (const de of dirents) {
    if (!de.isDirectory()) continue;
    const dir = path.join(ws, de.name, ".hyperframes", CACHE_DIRNAME);
    let files = [];
    try {
      files = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile()) continue;
      // skip temp files — they die on rename anyway
      if (!CACHE_EXTS.some((ext) => f.name.endsWith(ext))) continue;
      const fp = path.join(dir, f.name);
      const st = await fs.lstat(fp).catch(() => null);
      if (!st) continue;
      entries.push({ fp, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total <= CACHE_LIMIT_BYTES) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first
  for (const e of entries) {
    if (total <= CACHE_LIMIT_BYTES) break;
    if (keepPath && e.fp === keepPath) continue; // never prune the entry we just wrote
    if (await fs.unlink(e.fp).then(() => true).catch(() => false)) total -= e.size;
  }
}

// ── Result builders ───────────────────────────────────────────────────────
const FORMAT_LABEL = { jpeg: "JPEG", png: "PNG" };
const FORMAT_MIME = { jpeg: "image/jpeg", png: "image/png" };

function imageResult(outBuf, meta) {
  return {
    content: [
      { type: "image", mimeType: FORMAT_MIME[meta.format], data: outBuf.toString("base64") },
      {
        type: "text",
        // One compact provenance line. structuredContent is advisory and some
        // multimodal clients drop it entirely (observed in production), so the
        // facts ride along as a single lean text block after the image block.
        text: `read_frame: ${meta.file} · ${meta.sourceWidth}×${meta.sourceHeight} → ${meta.encodedWidth}×${meta.encodedHeight} ${FORMAT_LABEL[meta.format]} · ${meta.encodedBytes} B · cacheHit=${meta.cacheHit}`,
      },
    ],
    structuredContent: meta,
    isError: false,
  };
}

// ── Main entry ─────────────────────────────────────────────────────────────
export async function readFrame({
  workspace,
  project,
  relPath,
  maxWidth,
  quality,
  format = "jpeg",
  cache = readFrameCacheEnabled(),
}) {
  const width = maxWidth ?? 1024;
  const q = quality ?? 80;
  if (!READ_FRAME_FORMATS.has(format)) throw invalidFormat(format);
  assertProjectName(project);
  validateRelPath(relPath);

  const firstSegment = relPath.split("/")[0];
  if (!ALLOWED_ROOTS.includes(firstSegment)) throw notAllowed();

  const projectReal = await resolveProjectDir(workspace, project);

  const abs = path.resolve(projectReal, relPath);
  let real;
  try {
    real = await fs.realpath(abs); // ENOENT for missing files; follows symlinks
  } catch {
    throw notFound(relPath);
  }
  await assertAllowedRoot(real, projectReal);

  const st = await fs.stat(real).catch(() => {
    throw notFound(relPath);
  });
  if (!st.isFile()) throw notFound(relPath);
  if (st.size > MAX_SOURCE_BYTES) {
    throw err(`read_frame: file too large (${st.size} bytes, limit ${MAX_SOURCE_BYTES})`);
  }

  const extname = path.extname(real);
  const kind = await sniffImageKind(real, extname);

  const cacheExt = format === "png" ? CACHE_PNG_EXT : CACHE_JPEG_EXT;
  const cacheInput = { project, realPath: real, mtimeMs: st.mtimeMs, maxWidth: width, quality: q, format };
  const key = cacheKey(cacheInput);
  if (cache) {
    const cached = await cacheGet(projectReal, key, cacheExt);
    if (cached) {
      try {
        const cachedMeta = await sharp(cached).metadata();
        if (cachedMeta.width && cachedMeta.height) {
          return imageResult(cached, {
            file: relPath,
            project,
            format,
            sourceWidth: cachedMeta.width,
            sourceHeight: cachedMeta.height,
            sourceBytes: st.size,
            encodedWidth: cachedMeta.width,
            encodedHeight: cachedMeta.height,
            encodedBytes: cached.length,
            cacheHit: true,
          });
        }
      } catch {
        // corrupt cache entry — treat as a miss and re-encode below
      }
    }
  }

  const inBuf = await fs.readFile(real);
  let meta;
  try {
    meta = await sharp(inBuf).metadata();
  } catch (e) {
    throw decodeFailed(e);
  }
  if (!meta.width || !meta.height) throw decodeFailed(new Error("no image dimensions"));

  // Same-format bytes within the width/size caps pass through untouched:
  // lossless reads (no recompression roundtrip, no generation of artifacts).
  const passthroughLimit = format === "png" ? PNG_PASS_THROUGH_MAX_BYTES : PASS_THROUGH_MAX_BYTES;
  let outBuf;
  if (kind === format && meta.width <= width && st.size <= passthroughLimit) {
    // Small-enough same-format source: return the original bytes unchanged.
    outBuf = inBuf;
  } else {
    try {
      const encoder =
        format === "png"
          ? // PNG for lossless measurement reads: no alpha flattening (PNG
            // carries alpha natively), fixed compression level for stable
            // byte-for-byte re-encodes.
            (pipe) => pipe.png({ compressionLevel: 9 })
          : // JPEG strips alpha (flatten onto white) and any EXIF/metadata.
            (pipe) => pipe.flatten({ background: "#ffffff" }).jpeg({ quality: q, mozjpeg: true });
      outBuf = await encoder(
        sharp(inBuf).resize({
          width: meta.width > width ? width : meta.width,
          withoutEnlargement: true,
        })
      ).toBuffer();
    } catch (e) {
      throw decodeFailed(e);
    }
  }

  const outMeta = await sharp(outBuf)
    .metadata()
    .catch(() => ({ width: Math.min(width, meta.width), height: Math.round((Math.min(width, meta.width) * meta.height) / meta.width) }));

  if (cache) await cachePut(projectReal, key, outBuf, { workspace, ext: cacheExt });

  return imageResult(outBuf, {
    file: relPath,
    project,
    format,
    sourceWidth: meta.width,
    sourceHeight: meta.height,
    sourceBytes: st.size,
    encodedWidth: outMeta.width,
    encodedHeight: outMeta.height,
    encodedBytes: outBuf.length,
    cacheHit: false,
  });
}
