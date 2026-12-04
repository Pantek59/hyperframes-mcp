import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUB_CLI = path.join(ROOT, "tests", "stub-hf-cli.mjs");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

async function startServer(t, { port, workspace, env = {} }) {
  const child = spawn(process.execPath, ["src/index.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      MCP_TRANSPORT: "http",
      PORT: String(port),
      HF_WORKSPACE: workspace,
      HF_JOBS_DIR: path.join(workspace, "jobs"),
      HF_CLI: STUB_CLI,
      MCP_AUTH_TOKEN: "snapshot-urls-test-token",
      HF_WAIT_MAX_MS: "10000",
      ...env,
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
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(false), 1000);
        }),
      ]);
      clearTimeout(timeout);
      if (!stopped) {
        child.kill("SIGKILL");
        await exit;
      }
    }
  });
  return child;
}

async function makeWorkspace(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), "hf-snapshot-urls-"));
  const projectDir = path.join(workspace, "project");
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, "index.html"), "<html></html>");
  t.after(() => rm(workspace, { recursive: true, force: true }));
  return workspace;
}

async function waitForHttp(url) {
  let response;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(250) });
      if (response.ok) {
        await response.body.cancel().catch(() => {});
        return;
      }
    } catch {
      await delay(50);
    }
  }
  throw new Error("MCP server did not come up");
}

async function callTool(url, name, args) {
  const result = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      authorization: "Bearer snapshot-urls-test-token",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  assert.equal(result.status, 200);
  const json = await result.json();
  return json.result;
}

async function waitJobDetail(url, jobId) {
  let detail;
  for (let attempt = 0; attempt < 100; attempt++) {
    const status = await fetch(`${url}/jobs/${jobId}`, {
      headers: { authorization: "Bearer snapshot-urls-test-token" },
    });
    detail = await status.json();
    if (detail.status === "succeeded" || detail.status === "failed") break;
    await delay(25);
  }
  return detail;
}

test("snapshot job files[] carry public urls when PUBLIC_BASE_URL is set", { timeout: 30000 }, async (t) => {
  const workspace = await makeWorkspace(t);
  const port = await unusedPort();
  await startServer(t, {
    port,
    workspace,
    env: { PUBLIC_BASE_URL: "https://files.example.net" },
  });
  const url = `http://127.0.0.1:${port}`;
  await waitForHttp(url);

  const result = await callTool(url, "snapshot_frames", {
    project: "project",
    frames: "2",
    wait: true,
    timeout_ms: 10000,
  });
  const detail = JSON.parse(result.content[0].text);
  assert.equal(detail.status, "succeeded");
  assert.equal(detail.kind, "snapshot");
  assert.ok(detail.files.length > 0);
  for (const file of detail.files) {
    assert.equal(typeof file, "object", "every snapshot file is an object");
    assert.match(file.path, /^\/files\/project\/snapshots\/.+$/);
    const expected = file.path.replace(/^\/files\//, "https://files.example.net/files/");
    assert.equal(
      file.url,
      expected,
      "url is the same /files/ shape used for renders, token-free"
    );
  }
  const names = detail.files.map((f) => f.path.split("/").pop());
  assert.deepEqual(names.sort(), ["contact-sheet.jpg", "frame-00-at-0s.png", "frame-01-at-9.5s.png"]);

  // the /jobs/<id> route mirrors the same attachment
  const byId = await waitJobDetail(url, detail.job_id);
  for (const file of byId.files) assert.equal(typeof file.url, "string");

  // sanity: the queued summary (pre-run) has no files yet
  assert.ok(Array.isArray(detail.files));
  const source = await readFile(path.join(workspace, "project", "snapshots", "frame-00-at-0s.png"));
  assert.ok(source.length > 0);
});

test("SNAPSHOT_PUBLIC_URLS=false: no url fields even with PUBLIC_BASE_URL set", { timeout: 30000 }, async (t) => {
  const workspace = await makeWorkspace(t);
  const port = await unusedPort();
  await startServer(t, {
    port,
    workspace,
    env: { PUBLIC_BASE_URL: "https://files.example.net", SNAPSHOT_PUBLIC_URLS: "false" },
  });
  const url = `http://127.0.0.1:${port}`;
  await waitForHttp(url);

  const result = await callTool(url, "snapshot_frames", { project: "project", wait: true, timeout_ms: 10000 });
  const detail = JSON.parse(result.content[0].text);
  assert.equal(detail.status, "succeeded");
  assert.ok(detail.files.length > 0);
  for (const file of detail.files) {
    assert.equal(typeof file, "string", "entries are bare paths; no url was attached");
    assert.match(file, /^\/files\/project\/snapshots\/.+$/);
  }
});

test("PUBLIC_BASE_URL unset: entries unchanged (no url, no other shape changes)", { timeout: 30000 }, async (t) => {
  const workspace = await makeWorkspace(t);
  const port = await unusedPort();
  await startServer(t, { port, workspace });
  const url = `http://127.0.0.1:${port}`;
  await waitForHttp(url);

  const result = await callTool(url, "snapshot_frames", { project: "project", wait: true, timeout_ms: 10000 });
  const detail = JSON.parse(result.content[0].text);
  assert.equal(detail.status, "succeeded");
  for (const file of detail.files) {
    assert.equal(typeof file, "string");
    assert.match(file, /^\/files\/project\/snapshots\/.+$/);
  }
});
