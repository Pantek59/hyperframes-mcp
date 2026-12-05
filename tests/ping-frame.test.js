import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encodePng, pngDimensions, pingPatternPng, sha256 } from "../src/ping-frame.js";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

test("ping pattern is a deterministic 64x64 PNG with matching hashes", () => {
  const a = pingPatternPng();
  const b = pingPatternPng();
  assert.ok(a.equals(b));
  assert.deepEqual(pngDimensions(a), { width: 64, height: 64 });
  // Two independent hash paths must agree — the agent verifies this value.
  assert.equal(sha256(a), sha(a));
});

test("ping pattern re-encode is byte-stable", () => {
  // Determinism contract: re-encoding identical pixel output must not change
  // sha256 (no timestamps, fixed deflate level).
  const pixel = (x, y) => [(x * y) & 0xff, 17, 255 - x];
  assert.equal(
    sha256(encodePng({ width: 4, height: 4, pixel })),
    sha256(encodePng({ width: 4, height: 4, pixel }))
  );
});

test("encodePng round-trips through pngDimensions", () => {
  const png = encodePng({ width: 16, height: 8, pixel: (x, y) => [x * 8, y * 8, 128] });
  assert.deepEqual(pngDimensions(png), { width: 16, height: 8 });
  assert.equal(pngDimensions(Buffer.from("definitely not a png")), null);
});

test("encodePng rejects out-of-range dimensions", () => {
  assert.throws(() => encodePng({ width: 0, height: 8, pixel: () => [0, 0, 0] }), /out of range/);
  assert.throws(() => encodePng({ width: 16384, height: 8, pixel: () => [0, 0, 0] }), /out of range/);
});
