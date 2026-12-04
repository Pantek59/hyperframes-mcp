#!/usr/bin/env node
/**
 * Minimal HyperFrames CLI stub for tests: handles "snapshot" by writing a few
 * valid images into the -o directory, so the job queue's output listing and
 * URL attachment can be exercised without the real CLI.
 * argv: <subcommand> <projectDir> … [-o <outputDir>]
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const args = process.argv.slice(2);
const sub = args[0];

if (sub === "snapshot") {
  const oi = args.indexOf("-o");
  const outDir = oi >= 0 ? path.resolve(args[oi + 1]) : path.resolve(args[1]);
  await mkdir(outDir, { recursive: true });
  const png = await sharp({
    create: { width: 64, height: 36, channels: 3, background: "rgb(20,20,20)" },
  })
    .png()
    .toBuffer();
  const jpg = await sharp({
    create: { width: 128, height: 72, channels: 3, background: "rgb(200,200,200)" },
  })
    .jpeg({ quality: 70 })
    .toBuffer();
  await writeFile(path.join(outDir, "frame-00-at-0s.png"), png);
  await writeFile(path.join(outDir, "frame-01-at-9.5s.png"), png);
  await writeFile(path.join(outDir, "contact-sheet.jpg"), jpg);
  process.exit(0);
}

// unknown subcommand: fail loudly so wiring mistakes surface in tests
console.error(`stub CLI: unhandled subcommand ${sub}`);
process.exit(3);
