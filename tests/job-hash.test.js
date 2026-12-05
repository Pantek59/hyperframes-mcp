import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { JobQueue } from "../src/jobs.js";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

test("hashOutputs records size + sha256 per output file, including nested folders", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "hf-jobhash-"));
  const jobsDir = path.join(workspace, "jobs");
  const outputDir = path.join(workspace, "p", "snapshots");
  await mkdir(outputDir, { recursive: true });
  await mkdir(path.join(outputDir, "sub"), { recursive: true });

  const pngA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const pngB = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  await writeFile(path.join(outputDir, "a.png"), pngA);
  await writeFile(path.join(outputDir, "sub", "b.png"), pngB);

  const queue = new JobQueue({
    node: process.execPath,
    cli: "unused.mjs",
    workspace,
    jobsDir,
    defaultTimeoutMs: 5000,
    concurrency: 1,
  });
  await queue.ready;
  queue.registerRunner("hasher", async () => ({}));
  const rec = queue.enqueue({
    kind: "hasher",
    project: "p",
    outputDir,
    hashOutputs: true,
  });
  const done = await queue.waitFor(rec.id, 10000);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.outputs, ["a.png", "sub/b.png"]);
  assert.deepEqual(
    done.outputMeta,
    [
      {
        file: "a.png",
        path: "/files/p/snapshots/a.png",
        size: pngA.length,
        sha256: sha(pngA),
      },
      {
        file: "sub/b.png",
        path: "/files/p/snapshots/sub/b.png",
        size: pngB.length,
        sha256: sha(pngB),
      },
    ]
  );
});

test("default jobs do not hash outputs", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "hf-jobhash-"));
  const outputDir = path.join(workspace, "p", "renders");
  await mkdir(outputDir, { recursive: true });
  await writeFile(path.join(outputDir, "x.mp4"), Buffer.alloc(4, 7));

  const queue = new JobQueue({
    node: process.execPath,
    cli: "unused.mjs",
    workspace,
    jobsDir: path.join(workspace, "jobs"),
    defaultTimeoutMs: 5000,
    concurrency: 1,
  });
  await queue.ready;
  queue.registerRunner("plain", async () => ({}));
  const rec = queue.enqueue({ kind: "plain", project: "p", outputDir });
  const done = await queue.waitFor(rec.id, 10000);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.outputMeta, []);
});
