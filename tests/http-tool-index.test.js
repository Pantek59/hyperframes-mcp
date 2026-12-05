import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// §1.1 — registered description, verbatim (acceptance criterion).
const READ_FRAME_DESCRIPTION =
  'Read an image file produced by this server (under the project\'s snapshots/, renders/ or assets/ directory, e.g. "snapshots/frame-1-at-12.0s.png") and return it as an MCP image content block, downscaled for token-efficient visual inspection. Read-only. Use after snapshot_frames to let the model visually verify render output.';

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function makeWav() {
  const wav = Buffer.alloc(46);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt16LE(1, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(2, 40);
  wav.writeInt16LE(100, 44);
  return wav;
}

test("HTTP tool index advertises TTS API", { timeout: 15000 }, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "hf-http-index-"));
  const port = await unusedPort();
  const projectAssets = path.join(workspace, "project", "assets", "narration");
  await mkdir(projectAssets, { recursive: true });
  await writeFile(path.join(projectAssets, "script.txt"), "Read this aloud.");
  const serviceRequests = [];
  const service = createHttpServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/audio/voices") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ voices: ["default"], uploaded_voices: [], cache_stats: {} }));
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    serviceRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    response.writeHead(200, { "content-type": "audio/wav" });
    response.end(makeWav());
  });
  await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
  const ttsUrl = `http://127.0.0.1:${service.address().port}`;
  t.after(() => new Promise((resolve) => service.close(() => resolve())));
  const child = spawn(process.execPath, ["src/index.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      MCP_TRANSPORT: "http",
      PORT: String(port),
      HF_WORKSPACE: workspace,
      HF_JOBS_DIR: path.join(workspace, "jobs"),
      MCP_AUTH_TOKEN: "http-index-test-token",
      TTS_API_BASE_URL: ttsUrl,
      TTS_API_MODEL: "mcp-test-model",
      TTS_API_VOICE: "mcp-test-voice",
      TTS_API_API_KEY: "",
      TTS_API_TIMEOUT_MS: "5000",
      HF_WAIT_MAX_MS: "5000",
      PUBLIC_BASE_URL: "https://files.example.net",
    },
    stdio: "ignore",
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGTERM");
      let timeout;
      const stopped = await Promise.race([
        exit.then(() => true),
        new Promise((resolve) => { timeout = setTimeout(() => resolve(false), 1000); }),
      ]);
      clearTimeout(timeout);
      if (!stopped) {
        child.kill("SIGKILL");
        await exit;
      }
    }
    await rm(workspace, { recursive: true, force: true });
  });

  const url = `http://127.0.0.1:${port}`;
  let response;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error(`MCP server exited before listening (code ${child.exitCode})`);
    try {
      response = await fetch(`${url}/`, {
        headers: { authorization: "Bearer http-index-test-token" },
        signal: AbortSignal.timeout(250),
      });
      break;
    } catch {
      await delay(50);
    }
  }
  assert.ok(response, "HTTP MCP server should start");
  assert.equal(response.status, 200);
  const index = await response.json();
  assert.ok(index.tools.includes("tts_generate"));
  assert.ok(index.tools.includes("fish_audio_tts"));
  assert.ok(index.tools.includes("comfyui_status"));
  assert.ok(index.tools.includes("HiggsAudio_TTS"));
  assert.ok(index.tools.includes("whisperx_transcribe"));
  assert.ok(index.tools.includes("read_frame"));
  assert.ok(index.tools.includes("audit_composition"));
  assert.ok(index.tools.includes("ping_frame"));
  assert.ok(index.tools.includes("read_project_file"));

  const mcp = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      authorization: "Bearer http-index-test-token",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(mcp.status, 200);
  const toolResponse = await mcp.json();
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "tts_generate"));
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "fish_audio_tts"));
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "comfyui_status"));
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "HiggsAudio_TTS"));
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "whisperx_transcribe"));
  const readFrameTool = toolResponse.result.tools.find((tool) => tool.name === "read_frame");
  assert.ok(readFrameTool, "read_frame is advertised over MCP");
  assert.equal(readFrameTool.description, READ_FRAME_DESCRIPTION);
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "audit_composition"));
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "ping_frame"));
  assert.ok(toolResponse.result.tools.some((tool) => tool.name === "read_project_file"));
  const fishTool = toolResponse.result.tools.find((tool) => tool.name === "fish_audio_tts");
  assert.ok(fishTool?.inputSchema?.properties?.voice, "fish_audio_tts advertises the global-voice param");

  const callTool = async (name, args) => {
    const result = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer http-index-test-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name, arguments: args ?? {} },
      }),
    });
    assert.equal(result.status, 200);
    return result.json();
  };

  const synchronous = await callTool("tts_generate", {
    project: "project",
    filename: "narration/script.txt",
    wait: true,
    timeout_ms: 5000,
  });
  const synchronousDetail = JSON.parse(synchronous.result.content[0].text);
  assert.equal(synchronousDetail.status, "succeeded");
  assert.match(synchronousDetail.artifacts[0], /^assets\/narration\/script\..+\.wav$/);

  const queued = await callTool("tts_generate", { project: "project", filename: "narration/script.txt" });
  const queuedSummary = JSON.parse(queued.result.content[0].text);
  assert.ok(["queued", "running"].includes(queuedSummary.status));
  let queuedDetail;
  for (let attempt = 0; attempt < 80; attempt++) {
    const status = await fetch(`${url}/jobs/${queuedSummary.job_id}`, {
      headers: { authorization: "Bearer http-index-test-token" },
    });
    queuedDetail = await status.json();
    if (queuedDetail.status === "succeeded" || queuedDetail.status === "failed") break;
    await delay(25);
  }
  assert.equal(queuedDetail.status, "succeeded");
  assert.match(queuedDetail.artifacts[0], /^assets\/narration\/script\..+\.wav$/);
  assert.equal(serviceRequests.length, 2);
  assert.deepEqual(serviceRequests[0], {
    model: "mcp-test-model",
    input: "Read this aloud.",
    voice: "mcp-test-voice",
    response_format: "wav",
  });

  // HiggsAudio_TTS: happy path against the live stub
  const higgsUp = await callTool("HiggsAudio_TTS");
  const higgsUpDetail = JSON.parse(higgsUp.result.content[0].text);
  assert.equal(higgsUpDetail.reachable, true);
  assert.equal(higgsUpDetail.http_status, 200);
  assert.equal(higgsUpDetail.base_url, ttsUrl);
  assert.equal(higgsUpDetail.model, "mcp-test-model");
  assert.equal(higgsUpDetail.voice, "mcp-test-voice");
  assert.equal(higgsUpDetail.configured, true);
  assert.ok(higgsUpDetail.latency_ms >= 0);
  assert.ok(higgsUpDetail.local_queue);

  // HiggsAudio_TTS: probes the TTS-API from inside the server → dead origin
  // becomes a diagnosable reachable:false with the OS cause code
  await new Promise((resolve) => service.close(() => resolve()));
  const higgsDown = await callTool("HiggsAudio_TTS");
  const higgsDownDetail = JSON.parse(higgsDown.result.content[0].text);
  assert.equal(higgsDownDetail.reachable, false);
  assert.equal(higgsDownDetail.configured, true);
  assert.equal(higgsDownDetail.base_url, ttsUrl);
  assert.match(higgsDownDetail.error, /ECONNREFUSED/);
  assert.ok(higgsDownDetail.local_queue);

  // ── read_project_file: text + sha256, project-confined ───────────────
  await writeFile(
    path.join(workspace, "project", "index.html"),
    "<html><body>QC fixture</body></html>"
  );
  const readFile = await callTool("read_project_file", { project: "project", path: "index.html" });
  const readDetail = JSON.parse(readFile.result.content[0].text);
  assert.equal(readDetail.encoding, "utf8");
  assert.equal(readDetail.size, readDetail.content.length);
  assert.equal(readDetail.content, "<html><body>QC fixture</body></html>");
  const crypto = await import("node:crypto");
  assert.equal(
    readDetail.sha256,
    crypto.createHash("sha256").update(readDetail.content, "utf8").digest("hex")
  );
  const readEscape = await callTool("read_project_file", { project: "project", path: "../jobs/x" });
  assert.equal(readEscape.result.isError, true);
  assert.match(readEscape.result.content[0].text, /ruta fuera del proyecto/);

  // ── ping_frame: the host passthrough spike — real MCP image block, stable ──
  const ping = await callTool("ping_frame");
  const pingBlocks = ping.result?.content ?? [];
  const pingBlock = pingBlocks.find((c) => c.type === "image");
  assert.ok(pingBlock, "ping_frame must return an image content block");
  assert.equal(pingBlock.mimeType, "image/png");
  const pattern = Buffer.from(pingBlock.data, "base64");
  assert.deepEqual(pattern.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const pingProvenance = pingBlocks.find((c) => c.type === "text");
  assert.match(pingProvenance.text, /sha256 [0-9a-f]{64}/);
  const ping2 = await callTool("ping_frame");
  const png2 = ping2.result.content.find((c) => c.type === "image");
  assert.ok(png2.data === pingBlock.data, "ping_frame pattern is byte-identical across calls");

  // ── read_frame: an image next to the narration turns into an image block ──
  // read_frame requires the project marker (index.html), like every project tool.
  await writeFile(path.join(workspace, "project", "index.html"), "<html></html>");
  await writeFile(
    path.join(workspace, "project", "assets", "logo.png"),
    await sharp({ create: { width: 320, height: 200, channels: 3, background: "rgb(10,10,200)" } })
      .png()
      .toBuffer()
  );
  const frame = await callTool("read_frame", { project: "project", path: "assets/logo.png" });
  assert.equal(frame.result.isError, false, "read_frame happy path must not be an error");
  assert.equal(frame.result.content.length, 2, "one image block + one provenance text line");
  const block = frame.result.content[0];
  assert.equal(block.type, "image");
  assert.equal(block.mimeType, "image/jpeg");
  const jpeg = Buffer.from(block.data, "base64");
  const jpgMeta = await sharp(jpeg).metadata();
  assert.equal(jpgMeta.format, "jpeg");
  assert.equal(jpgMeta.width, 320);
  const provenance = frame.result.content[1];
  assert.equal(provenance.type, "text");
  assert.match(provenance.text, /^read_frame: assets\/logo\.png · 320×200 → 320×200 JPEG · \d+ B · cacheHit=false$/);
  const sc = frame.result.structuredContent;
  assert.ok(sc, "structuredContent is present on success");
  assert.equal(sc.project, "project");
  assert.equal(sc.file, "assets/logo.png");
  assert.equal(sc.sourceWidth, 320);
  assert.equal(sc.encodedWidth, 320);
  assert.equal(sc.cacheHit, false);

  // read_frame format=png: lossless pass-through of the PNG source — no
  // recompression, alpha-capable, the measurement-grade channel.
  const pngRead = await callTool("read_frame", { project: "project", path: "assets/logo.png", format: "png" });
  assert.equal(pngRead.result.isError, false);
  const pngBlock = pngRead.result.content[0];
  assert.equal(pngBlock.type, "image");
  assert.equal(pngBlock.mimeType, "image/png");
  const pngMeta = await sharp(Buffer.from(pngBlock.data, "base64")).metadata();
  assert.equal(pngMeta.format, "png");
  assert.equal(pngMeta.width, 320);
  assert.match(
    pngRead.result.content[1].text,
    /^read_frame: assets\/logo\.png · 320×200 → 320×200 PNG · \d+ B · cacheHit=false$/
  );
  assert.equal(pngRead.result.structuredContent.format, "png");

  // read_frame domain error: traversal attempt → isError text, exact prefix,
  // no stack traces, no absolute paths
  const escape = await callTool("read_frame", { project: "project", path: "../escape.png" });
  assert.equal(escape.result.isError, true);
  assert.match(escape.result.content[0].text, /^read_frame: invalid argument path/);
  assert.ok(!escape.result.content[0].text.includes(workspace), "workspace path must not leak");

  // ── share_asset: token-free URL + size in the response ─────────────
  const shared = await callTool("share_asset", { project: "project", filename: "narration/script.txt" });
  const sharedDetail = JSON.parse(shared.result.content[0].text);
  assert.ok("size" in sharedDetail, "share_asset response includes the byte size");
  assert.equal(sharedDetail.size, "Read this aloud.".length);
  assert.match(sharedDetail.url, /^https:\/\/files\.example\.net\/files\/project\/renders\/[0-9a-f]{32}-script\.txt$/);
});
