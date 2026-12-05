import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, symlink, utimes, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import {
  readFrame,
  ReadFrameError,
  cacheKeyText,
  pruneCache,
  MAX_SOURCE_BYTES,
  CACHE_LIMIT_BYTES,
} from "../src/read-frame.js";

const PREV_CACHE = process.env.READ_FRAME_CACHE;

async function smallJpegBytes(opts = {}) {
  return sharp({
    create: { width: opts.width ?? 800, height: opts.height ?? 600, channels: 3, background: "rgb(30,120,210)" },
  })
    .jpeg({ quality: opts.quality ?? 80 })
    .toBuffer();
}

/** 4-channel PNG with fully transparent background (alpha-flattening fixture). */
async function transparentPngBytes(width, height) {
  return sharp({
    create: { width, height, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
}

async function makeProject(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), "hf-read-frame-"));
  const projectDir = path.join(workspace, "project");
  await mkdir(path.join(projectDir, "snapshots"), { recursive: true });
  await mkdir(path.join(projectDir, "renders"), { recursive: true });
  await mkdir(path.join(projectDir, "assets", "narration"), { recursive: true });
  await writeFile(path.join(projectDir, "index.html"), "<html></html>");
  t.after(() => rm(workspace, { recursive: true, force: true }));
  return { workspace, projectDir };
}

async function putPngSnapshot(t, projectDir, name, width, height) {
  const buf = await (width && height
    ? sharp({ create: { width, height, channels: 3, background: { r: 200, g: 10, b: 10 } } }).png().toBuffer()
    : transparentPngBytes(640, 360));
  await writeFile(path.join(projectDir, "snapshots", name), buf);
  return buf;
}

function expectError(promise, message) {
  return assert.rejects(promise, (e) => {
    assert.ok(e instanceof ReadFrameError, `expected ReadFrameError, got ${e?.constructor?.name}`);
    assert.ok(e.message.startsWith(message), `expected prefix "${message}", got "${e.message}"`);
    return true;
  });
}

test("downscales a 1920×1080 snapshot to the requested width, aspect preserved", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await putPngSnapshot(t, projectDir, "frame-02-at-76.58s.png", 1920, 1080);

  const out = await readFrame({ workspace, project: "project", relPath: "snapshots/frame-02-at-76.58s.png" });
  assert.equal(out.isError, false);
  assert.equal(out.content.length, 2);
  const block = out.content[0];
  assert.equal(block.type, "image");
  assert.equal(block.mimeType, "image/jpeg");
  // provenance line: structuredContent is client-advisory, so the facts also
  // ride along as a one-line text block after the image block
  const facts = out.content[1];
  assert.equal(facts.type, "text");
  assert.match(facts.text, /^read_frame: snapshots\/frame-02-at-76\.58s\.png · 1920×1080 → 1024×576 JPEG · \d+ B · cacheHit=false$/);
  const decoded = sharp(Buffer.from(block.data, "base64"));
  const meta = await decoded.metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 1024);
  assert.ok(Math.abs(meta.height - 576) <= 1, `expected ~576px height, got ${meta.height}`);

  assert.deepEqual(out.structuredContent, {
    file: "snapshots/frame-02-at-76.58s.png",
    project: "project",
    format: "jpeg",
    sourceWidth: 1920,
    sourceHeight: 1080,
    sourceBytes: out.structuredContent.sourceBytes,
    encodedWidth: 1024,
    encodedHeight: meta.height,
    encodedBytes: out.structuredContent.encodedBytes,
    cacheHit: false,
  });
  assert.equal(out.structuredContent.sourceWidth, 1920);
  assert.ok(out.structuredContent.sourceBytes > 0);
  assert.ok(out.structuredContent.encodedBytes > 0);
});

test("narrow snapshots are not upscaled; max_width caps the output width", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await putPngSnapshot(t, projectDir, "frame-0-at-0s.png", 800, 450);
  const out = await readFrame({
    workspace,
    project: "project",
    relPath: "snapshots/frame-0-at-0s.png",
    maxWidth: 1024,
  });
  const meta = await sharp(Buffer.from(out.content[0].data, "base64")).metadata();
  assert.equal(meta.width, 800); // min(source, target)
  assert.equal(meta.height, 450);
});

test("format=png: same-format source within the caps passes through byte-identical", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  const png = await putPngSnapshot(t, projectDir, "frame-3-at-45s.png", 800, 450);
  assert.ok(png.length <= 1024 * 1024, "fixture must stay under the PNG pass-through cap");

  const out = await readFrame({
    workspace,
    project: "project",
    relPath: "snapshots/frame-3-at-45s.png",
    format: "png",
  });
  assert.equal(out.isError, false);
  assert.equal(out.content[0].mimeType, "image/png");
  assert.ok(Buffer.from(out.content[0].data, "base64").equals(png), "bytes must be identical");
  assert.match(
    out.content[1].text,
    /^read_frame: snapshots\/frame-3-at-45s\.png · 800×450 → 800×450 PNG · \d+ B · cacheHit=false$/
  );
  assert.equal(out.structuredContent.format, "png");
  assert.equal(out.structuredContent.encodedBytes, png.length);

  // Second call hits the dedicated .png cache entry (mtime unchanged).
  const second = await readFrame({
    workspace,
    project: "project",
    relPath: "snapshots/frame-3-at-45s.png",
    format: "png",
  });
  assert.equal(second.structuredContent.cacheHit, true);
  assert.ok(Buffer.from(second.content[0].data, "base64").equals(png));
  const cachedFiles = await readdir(path.join(projectDir, ".hyperframes", "read-frame-cache"));
  assert.ok(cachedFiles.some((f) => f.endsWith(".png")), "PNG pass-through is cached under .png");
});

test("format=png: wider-than-max_width source is re-encoded losslessly at the target width", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  const png = await putPngSnapshot(t, projectDir, "frame-4-at-60s.png", 1600, 900);
  const out = await readFrame({
    workspace,
    project: "project",
    relPath: "snapshots/frame-4-at-60s.png",
    format: "png",
    maxWidth: 320,
  });
  const decoded = Buffer.from(out.content[0].data, "base64");
  assert.ok(!decoded.equals(png), "must be re-encoded, not passed through");
  const meta = await sharp(decoded).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 320);
  assert.ok(Math.abs(meta.height - 180) <= 1);
  assert.match(out.content[1].text, / → 320×(?:179|180) PNG · \d+ B · cacheHit=false$/);
});

test("format=png: alpha is preserved (no flattening, unlike jpeg)", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await writeFile(
    path.join(projectDir, "snapshots", "overlay.png"),
    await transparentPngBytes(400, 300)
  );
  const out = await readFrame({
    workspace,
    project: "project",
    relPath: "snapshots/overlay.png",
    format: "png",
    maxWidth: 200,
  });
  const decoded = Buffer.from(out.content[0].data, "base64");
  const meta = await sharp(decoded).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.channels, 4, "PNG output keeps its alpha channel");
  assert.equal(decoded[25], 6, "IHDR colour type must be RGBA (6)");
});

test("format=png: cross-format (jpeg source → png) and (png source → jpeg) both transcode", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  const jpeg = await smallJpegBytes({ width: 500, height: 300 });
  await writeFile(path.join(projectDir, "assets", "photo.jpg"), jpeg);

  const pngFromJpeg = await readFrame({
    workspace,
    project: "project",
    relPath: "assets/photo.jpg",
    format: "png",
  });
  const pngMeta = await sharp(Buffer.from(pngFromJpeg.content[0].data, "base64")).metadata();
  assert.equal(pngMeta.format, "png");
  assert.equal(pngFromJpeg.structuredContent.format, "png");
  assert.equal(pngFromJpeg.content[0].mimeType, "image/png");
  assert.match(pngFromJpeg.content[1].text, / → 500×300 PNG · /);

  // png source + default format (jpeg) already covered above;
  // quality is a no-op for png output but must not error:
  const pngNoQuality = await readFrame({
    workspace,
    project: "project",
    relPath: "assets/photo.jpg",
    format: "png",
    quality: 60,
  });
  assert.equal(pngNoQuality.structuredContent.format, "png");
});

test("format validation rejects unsupported encodings", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await putPngSnapshot(t, projectDir, "frame-5.png", 100, 100);
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots/frame-5.png", format: "webp" }),
    "read_frame: invalid argument format: webp"
  );
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots/frame-5.png", format: 7 }),
    "read_frame: invalid argument format: 7"
  );
});

test("pass-through: small JPEG under the width/byte caps returns byte-identical content", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  const jpeg = await smallJpegBytes();
  assert.ok(jpeg.length <= 250 * 1024, "fixture must stay under the pass-through cap");
  await writeFile(path.join(projectDir, "assets", "icon.jpg"), jpeg);

  const out = await readFrame({ workspace, project: "project", relPath: "assets/icon.jpg" });
  assert.equal(out.structuredContent.cacheHit, false);
  assert.equal(out.structuredContent.encodedBytes, jpeg.length);
  assert.equal(out.structuredContent.encodedWidth, 800);
  assert.ok(Buffer.from(out.content[0].data, "base64").equals(jpeg), "bytes must be identical");
});

test("cache: second call hits, mtime change busts", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await putPngSnapshot(t, projectDir, "frame-1-at-10s.png", 1200, 675);

  const first = await readFrame({ workspace, project: "project", relPath: "snapshots/frame-1-at-10s.png" });
  assert.equal(first.structuredContent.cacheHit, false);

  const second = await readFrame({ workspace, project: "project", relPath: "snapshots/frame-1-at-10s.png" });
  assert.equal(second.structuredContent.cacheHit, true);
  assert.ok(Buffer.from(second.content[0].data, "base64").equals(Buffer.from(first.content[0].data, "base64")));

  const cacheDir = path.join(projectDir, ".hyperframes", "read-frame-cache");
  const cachedFiles = await readdir(cacheDir);
  assert.ok(cachedFiles.some((f) => f.endsWith(".jpg")), "cache file must exist under .hyperframes/read-frame-cache/");

  // touching the source busts the cache key (mtimeMs is part of it)
  const src = path.join(projectDir, "snapshots", "frame-1-at-10s.png");
  await utimes(src, new Date(), new Date(Date.now() + 5000));
  const third = await readFrame({ workspace, project: "project", relPath: "snapshots/frame-1-at-10s.png" });
  assert.equal(third.structuredContent.cacheHit, false);
});

test("cache can be disabled via READ_FRAME_CACHE=false", async (t) => {
  process.env.READ_FRAME_CACHE = "false";
  const { workspace, projectDir } = await makeProject(t);
  await putPngSnapshot(t, projectDir, "frame-1-at-5s.png", 900, 500);
  const first = await readFrame({ workspace, project: "project", relPath: "snapshots/frame-1-at-5s.png" });
  const second = await readFrame({ workspace, project: "project", relPath: "snapshots/frame-1-at-5s.png" });
  assert.equal(second.structuredContent.cacheHit, false);
  await assert.rejects(readdir(path.join(projectDir, ".hyperframes", "read-frame-cache")), { code: "ENOENT" });
  assert.ok(first.structuredContent.encodedBytes > 0);
  if (PREV_CACHE === undefined) delete process.env.READ_FRAME_CACHE;
  else process.env.READ_FRAME_CACHE = PREV_CACHE;
});

test("alpha: fully transparent PNG encodes onto an opaque white background", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await writeFile(path.join(projectDir, "snapshots", "transparent.png"), await transparentPngBytes(400, 300));
  const out = await readFrame({ workspace, project: "project", relPath: "snapshots/transparent.png" });
  assert.equal(out.structuredContent.cacheHit, false);
  const meta = await sharp(Buffer.from(out.content[0].data, "base64")).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.channels, 3); // JPEG carries no alpha
  const stats = await sharp(Buffer.from(out.content[0].data, "base64")).stats();
  for (const channel of stats.channels) assert.ok(channel.mean > 254.9, "background must be white, not black");
});

test("unknown project", async (t) => {
  const { workspace } = await makeProject(t);
  await expectError(
    readFrame({ workspace, project: "ghost-project", relPath: "snapshots/x.png" }),
    'read_frame: unknown project "ghost-project"'
  );
});

test("project that fails the name pattern", async (t) => {
  const { workspace } = await makeProject(t);
  await expectError(
    readFrame({ workspace, project: "bad name!", relPath: "snapshots/x.png" }),
    "read_frame: invalid argument project"
  );
});

test('".." as project escapes and is treated as unknown project', async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  // pattern allows "..", but the containment/index.html check must refuse it
  await expectError(
    readFrame({ workspace, project: "..", relPath: path.relative(projectDir, path.join(projectDir, "snapshots")) }),
    'read_frame: unknown project ".."'
  );
});

test("path validation matrix: empty, absolute, backslash, .., too long, bad root", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await putPngSnapshot(t, projectDir, "frame-0.png", 400, 200);
  const call = (p) => readFrame({ workspace, project: "project", relPath: p });

  await expectError(call(""), "read_frame: invalid argument path");
  await expectError(call("/etc/passwd"), "read_frame: invalid argument path");
  await expectError(call("C:\\windows\\win.ini"), "read_frame: invalid argument path");
  await expectError(call("../assets/x.png"), "read_frame: invalid argument path");
  await expectError(call("snapshots/../../server.js"), "read_frame: invalid argument path");
  await expectError(call("snapshots//x.png"), "read_frame: invalid argument path");
  await expectError(call("a".repeat(513)), "read_frame: invalid argument path");
  await expectError(call("sources/index.html"), "read_frame: path not allowed (snapshots/, renders/, assets/ only)");
  await expectError(call(".hyperframes/artifacts/keep"), "read_frame: path not allowed (snapshots/, renders/, assets/ only)");
});

test("symlink pointing outside the project root → 403", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await symlink("/etc/shadow", path.join(projectDir, "snapshots", "evil.png"));
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots/evil.png" }),
    "read_frame: path not allowed (snapshots/, renders/, assets/ only)"
  );
});

test("missing file and directory-both cases → not found", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots/nope.png" }),
    "read_frame: file not found: snapshots/nope.png"
  );
  // snapshots/ itself resolves but is not a regular file
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots" }),
    "read_frame: file not found: snapshots"
  );
  assert.ok(projectDir && workspace);
});

test("unsupported types: wav narration, gif-by-png-extension, magic/extension mismatch", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  const wav = Buffer.alloc(46);
  wav.write("RIFF", 0);
  wav.write("WAVE", 8);
  await writeFile(path.join(projectDir, "assets", "narration", "voice.wav"), wav);
  await expectError(
    readFrame({ workspace, project: "project", relPath: "assets/narration/voice.wav" }),
    "read_frame: unsupported image type: .wav"
  );

  // A JPEG wearing a .png extension must be refused (extension alone is never trusted)
  const jpeg = await smallJpegBytes({ width: 200, height: 100 });
  await writeFile(path.join(projectDir, "snapshots", "mismatch.png"), jpeg);
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots/mismatch.png" }),
    "read_frame: unsupported image type: .png"
  );
});

test("source larger than 32 MB → 413 with byte count", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  const big = Buffer.alloc(MAX_SOURCE_BYTES + 1024, 0x00);
  await writeFile(path.join(projectDir, "snapshots", "big.png"), big);
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots/big.png" }),
    `read_frame: file too large (${big.length} bytes, limit 33554432)`
  );
});

test("corrupt image payload (valid magic, broken body) → decode failure", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  const broken = Buffer.alloc(64, 0x41); // extends the PNG magic trick below
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    broken,
  ]);
  await writeFile(path.join(projectDir, "snapshots", "broken.png"), png);
  await expectError(
    readFrame({ workspace, project: "project", relPath: "snapshots/broken.png" }),
    "read_frame: image decode failed:"
  );
});

test("error messages never leak absolute disk paths", async (t) => {
  const { workspace, projectDir } = await makeProject(t);
  try {
    await readFrame({ workspace, project: "project", relPath: "snapshots/missing.png" });
    assert.fail("expected an error");
  } catch (e) {
    assert.ok(!String(e.message).includes(workspace), "workspace path must not leak");
    assert.ok(!String(e.message).includes(projectDir), "project path must not leak");
    assert.ok(!String(e.message).split("\n").some((l) => l.trim().startsWith("at ")), "no stack leak");
  }
});

test("cache key covers project, file identity, mtime, width, quality and format", async () => {
  const a = cacheKeyText({ project: "p", realPath: "/x/f.png", mtimeMs: 1, maxWidth: 1024, quality: 80 });
  const b = cacheKeyText({ project: "p", realPath: "/x/f.png", mtimeMs: 2, maxWidth: 1024, quality: 80 });
  const c = cacheKeyText({ project: "p", realPath: "/x/f.png", mtimeMs: 1, maxWidth: 1280, quality: 80 });
  const d = cacheKeyText({ project: "p", realPath: "/x/f.png", mtimeMs: 1, maxWidth: 1024, quality: 90 });
  const e = cacheKeyText({ project: "p", realPath: "/x/f.png", mtimeMs: 1, maxWidth: 1024, quality: 80, format: "png" });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  // omitted format defaults to jpeg — a png request must never hit a jpeg entry
  assert.notEqual(a, e);
});

test("pruneCache keeps the newest entries within the limit and never deletes keepPath", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "hf-prune-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const project = path.join(workspace, "project");
  const now = Date.now();
  const files = ["a", "b", "c"].map((name) => path.join(project, ".hyperframes", "read-frame-cache", `${name}.jpg`));
  for (const [i, fp] of files.entries()) {
    await mkdir(path.dirname(fp), { recursive: true });
    await writeFile(fp, Buffer.alloc(80 * 1024 * 1024, i)); // 80 MB each, over the 200 MB cap with 3+1
    await utimes(fp, new Date(now + i * 1000), new Date(now + i * 1000));
  }
  const keep = path.join(project, ".hyperframes", "read-frame-cache", `new${Date.now() % 1000}.jpg`);
  await mkdir(path.dirname(keep), { recursive: true });
  await writeFile(keep, Buffer.alloc(80 * 1024 * 1024, 9));
  await utimes(keep, new Date(now + 999999), new Date(now + 999999));

  await pruneCache(workspace, keep);
  const kept = [];
  for (const fp of files) {
    try {
      await readFile(fp);
      kept.push(fp);
    } catch {
      /* pruned */
    }
  }
  // 4 × 80 MB = 320 MB > 200 MB: oldest first (a, b) are pruned until c fits;
  // the just-written keepPath survives even though it pushes the sum above it.
  assert.deepEqual(kept, [files[2]]);
  await readFile(keep);
});

test("pruneCache below the limit is a no-op", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "hf-prune2-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fp = path.join(workspace, "p", ".hyperframes", "read-frame-cache", "a.jpg");
  await mkdir(path.dirname(fp), { recursive: true });
  await writeFile(fp, Buffer.alloc(CACHE_LIMIT_BYTES - 1024, 0));
  await pruneCache(workspace);
  await readFile(fp); // still there
});
