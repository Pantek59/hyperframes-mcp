/**
 * ping-frame.js — the host passthrough spike.
 *
 * ping_frame returns a tiny, deterministic PNG as a standard MCP image block.
 * One call proves whether the MCP client/host renders image content blocks
 * into the model context: if it strips them, server-side frame delivery
 * (read_frame) delivers nothing regardless of how correct the server is.
 *
 * Deterministic by construction: fixed deflate level, no timestamps — the
 * encoded sha256 is a fixpoint, and any change to the encoder is a change to
 * what the agent sees.
 */
import { createHash } from "node:crypto";
import zlib from "node:zlib";

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, crc]);
}

/**
 * Encode an RGB PNG (8-bit, no interlace) calling pixel(x, y) → [r, g, b].
 * Deterministic by construction.
 */
export function encodePng({ width, height, pixel }) {
  if (!Number.isInteger(width) || width <= 0 || height <= 0 || width > 8192 || height > 8192) {
    throw new Error("PNG dimensions out of range (1..8192)");
  }
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw[row + 1 + x * 3] = r & 0xff;
      raw[row + 2 + x * 3] = g & 0xff;
      raw[row + 3 + x * 3] = b & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** Parse width/height from a PNG's IHDR (null for non-PNG data). */
export function pngDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig) || buf.readUInt32BE(8) !== 13) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * The ping_frame pattern: 64×64 checkerboard (#ff7a59 / #14181f, 8px squares).
 * Same accent palette as the QC chip in the snapshot QA flows.
 */
export function pingPatternPng() {
  return encodePng({
    width: 64,
    height: 64,
    pixel: (x, y) => {
      const parity = (Math.floor(x / 8) + Math.floor(y / 8)) % 2;
      return parity ? [0x14, 0x18, 0x1f] : [0xff, 0x7a, 0x59];
    },
  });
}
