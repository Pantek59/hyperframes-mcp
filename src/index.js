#!/usr/bin/env node
/**
 * hyperframes-mcp — self-hosted MCP server that exposes the HyperFrames CLI
 * (render / snapshot / lint / compositions / init) as agent tools.
 *
 * Our own server (not HeyGen's hosted connector, not the browser WebMCP
 * surface): it runs on OUR infra and our agents connect to OUR endpoint.
 *
 * Transports:
 *   - stdio  (MCP_TRANSPORT=stdio)  → for local agents (Claude Code, Cursor…)
 *   - http   (MCP_TRANSPORT=http)   → hosted, multi-agent (Dokploy + Traefik)
 *
 * Env:
 *   HF_ROOT       upstream checkout (default /app/hf)
 *   HF_CLI        CLI entry (default $HF_ROOT/packages/cli/bin/hyperframes.mjs)
 *   HF_WORKSPACE  where projects live (default /data/projects)
 *   MCP_TRANSPORT stdio | http (default stdio)
 *   PORT          HTTP port (default 8080)
 *   MCP_AUTH_TOKEN  if set, HTTP requires "Authorization: Bearer <token>"
 *   HF_RANDOMIZE_OUTPUT  false restores legacy `-o` handling (default: on,
 *                 renders get unguessable randomised paths under renders/)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import path from "node:path";
import { JobQueue } from "./jobs.js";
import { renderOutputArgument } from "./render-output.js";
import { withPublicUrls } from "./public-url.js";
import { listAssets, addFileLinks, ASSETS_MAX_DEPTH, ASSETS_MAX_ENTRIES } from "./assets.js";
import { handleFiles, parsePublicPrefixes } from "./files.js";
import { isAuthorized, authEnabled } from "./auth.js";
import { readFrame, ReadFrameError } from "./read-frame.js";
import { pingPatternPng, sha256 } from "./ping-frame.js";
import { createTtsApiRunner, getTtsApiConfig } from "./tts-api.js";
import { createWhisperXRunner } from "./whisperx.js";
import {
  createTtsUploadVoiceRunner,
  listVoices,
  deleteVoice,
  reRegisterVoice,
  ttsApiUrl,
} from "./tts-voices.js";
import { shareAssetToRenders } from "./share.js";
import { createFishAudioRunner } from "./fish-audio.js";
import { createComfyClient, getComfyConfig } from "./comfyui.js";
import { describeFetchError } from "./fetch-utils.js";

const HF_ROOT = process.env.HF_ROOT || "/app/hf";
const HF_CLI =
  process.env.HF_CLI || path.join(HF_ROOT, "packages/cli/bin/hyperframes.mjs");
const WORKSPACE = path.resolve(process.env.HF_WORKSPACE || "/data/projects");
const VOICES_DIR = path.resolve(process.env.HF_VOICES_DIR || "/data/voices");
const TRANSPORT = (process.env.MCP_TRANSPORT || "stdio").toLowerCase();
const PORT = parseInt(process.env.PORT || "8080", 10);
const NODE = process.execPath;

const RENDER_TIMEOUT_MS = parseInt(process.env.HF_RENDER_TIMEOUT_MS || "1800000", 10);
const TTS_API_TIMEOUT_MS = parseInt(process.env.TTS_API_TIMEOUT_MS || "300000", 10);
const FISH_AUDIO_TIMEOUT_MS = parseInt(process.env.FISH_AUDIO_TIMEOUT_MS || "900000", 10);
const WHISPERX_TIMEOUT_MS = parseInt(process.env.WHISPERX_TIMEOUT_MS || "1800000", 10);
const WAIT_MAX_MS = parseInt(process.env.HF_WAIT_MAX_MS || "600000", 10);
// Optional /files/ restriction to <project>/<prefix>/… (default off).
const FILES_PUBLIC_PREFIXES = parsePublicPrefixes(process.env.HF_FILES_PUBLIC_PREFIX_ONLY);
// read_project_file content cap (bytes) and audit_composition CLI timeout.
const READ_MAX_BYTES = parseInt(process.env.HF_READ_MAX_BYTES || "4194304", 10); // 4 MB
const CHECK_TIMEOUT_MS = parseInt(process.env.HF_CHECK_TIMEOUT_MS || "600000", 10);

// Server version comes from package.json (previously hardcoded "0.1.0").
const { version: SERVER_VERSION, name: SERVER_NAME } = createRequire(import.meta.url)(
  "../package.json"
);

// Single shared job queue for the whole process: renders are CPU-bound, so we
// enqueue and return a job_id instead of holding the HTTP request open.
const queue = new JobQueue({
  node: NODE,
  cli: HF_CLI,
  workspace: WORKSPACE,
  defaultTimeoutMs: RENDER_TIMEOUT_MS,
});
queue.registerRunner(
  "tts_generate",
  createTtsApiRunner({
    reRegister: (name, signal) => reRegisterVoice({ voicesDir: VOICES_DIR }, name, signal),
  })
);
queue.registerRunner("fish_audio_tts", createFishAudioRunner({ voicesDir: VOICES_DIR }));
queue.registerRunner("whisperx_transcribe", createWhisperXRunner());
queue.registerRunner("tts_upload_voice", createTtsUploadVoiceRunner({ voicesDir: VOICES_DIR }));

// ── CLI runner ───────────────────────────────────────────────────────────
function runHF(args, timeoutMs = 600000) {
  return new Promise((resolve) => {
    execFile(
      NODE,
      [HF_CLI, ...args],
      {
        cwd: WORKSPACE,
        timeout: timeoutMs,
        maxBuffer: 128 * 1024 * 1024,
        env: { ...process.env, HF_WORKSPACE: WORKSPACE },
      },
      (err, stdout, stderr) => {
        const timedOut = !!(err && (err.killed || err.signal === "SIGTERM"));
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: stdout || "",
          stderr: stderr || "",
          timedOut,
          error: err,
        });
      }
    );
  });
}

const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });

function combined(r) {
  const out = `${r.stdout}\n${r.stderr}`.trim();
  if (r.timedOut) return `⏱ timeout tras ${RENDER_TIMEOUT_MS / 1000}s\n\n${out}`;
  return out || "(sin salida)";
}

/** Resolve a project name/path and confine it to the workspace. */
async function resolveProject(nameOrPath) {
  const raw = nameOrPath ? String(nameOrPath) : "";
  const p = raw
    ? path.isAbsolute(raw)
      ? raw
      : path.join(WORKSPACE, raw)
    : WORKSPACE;
  const rp = path.resolve(p);
  if (rp !== WORKSPACE && !rp.startsWith(WORKSPACE + path.sep)) {
    throw new Error(`Proyecto fuera del workspace permitido: ${rp}`);
  }
  await fs.access(rp);
  return rp;
}

const rel = (abs) => path.relative(WORKSPACE, abs) || ".";

// ── Job helpers ──────────────────────────────────────────────────────────
function jobFiles(job) {
  if (!job.outputDir || !job.outputs || job.outputs.length === 0) return [];
  // Posix-style relative paths — withPublicUrls()' regexes (and the /files/
  // route) are separator-sensitive (`p\nsnapshots` would never match), and the
  // tests assert forward-slash shapes on every platform.
  const relDir = path.relative(WORKSPACE, job.outputDir).split(path.sep).join("/");
  return job.outputs.map((f) => `/files/${relDir}/${f}`);
}

function jobSummary(job, message) {
  return JSON.stringify(
    {
      job_id: job.id,
      kind: job.kind,
      status: job.status,
      project: job.project,
      created_at: job.createdAt,
      message: message || undefined,
    },
    null,
    2
  );
}

function jobDetail(job) {
  const out = {
    job_id: job.id,
    kind: job.kind,
    status: job.status,
    project: job.project,
    created_at: job.createdAt,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    exit_code: job.exitCode,
    error: job.error,
    artifacts: job.artifacts || [],
    warnings: job.warnings || [],
    // renders/ entries carry a public download `url` when PUBLIC_BASE_URL is set
    files: withPublicUrls(jobFiles(job)),
    // hashOutputs jobs (snapshot_frames include_sha256=true): size + sha256 per file
    output_meta: job.outputMeta?.length ? job.outputMeta : undefined,
  };
  const tail = (job.tail || []).slice(-40).join("\n");
  return `${JSON.stringify(out, null, 2)}${
    tail ? `\n\n--- log (últimas líneas) ---\n${tail}` : ""
  }`;
}

// ── MCP server (one instance per session / per HTTP request) ─────────────
function buildServer() {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "list_projects",
    { description: "Lista los proyectos HyperFrames del workspace (cada uno con su index.html)." },
    async () => {
      const entries = await fs.readdir(WORKSPACE, { withFileTypes: true });
      const projects = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const hasIndex = await fs
          .access(path.join(WORKSPACE, e.name, "index.html"))
          .then(() => true)
          .catch(() => false);
        if (hasIndex) projects.push(e.name);
      }
      return ok(JSON.stringify(projects.sort(), null, 2));
    }
  );

  server.registerTool(
    "list_compositions",
    {
      description: "Lista las composiciones de un proyecto (archivos .html). Salida JSON.",
      inputSchema: { project: z.string().describe("Nombre del proyecto dentro del workspace") },
    },
    async ({ project }) => {
      const dir = await resolveProject(project);
      const r = await runHF(["compositions", dir, "--json"], 120000);
      return r.code === 0 ? ok(combined(r)) : fail(combined(r));
    }
  );

  server.registerTool(
    "list_assets",
    {
      description:
        "Lista (SOLO LECTURA) los archivos que los usuarios subieron en <project>/assets/ " +
        "(imágenes, audio, video, fonts). Devuelve JSON: { files, truncated } con la ruta relativa " +
        'al proyecto tal cual se usa en las composiciones — p. ej. src="assets/logo.png" —, el tamaño ' +
        "en bytes, fecha de modificación y tipo (image/audio/video/font/other). Cada entrada lleva " +
        "`link` = ruta interna /files/<project>/assets/… (requiere Authorization Bearer). Para enlaces " +
        "públicos clicables usa share_asset. Añade assets a una composición con esa ruta. Lista " +
        `recursiva hasta ${ASSETS_MAX_DEPTH} niveles de carpetas y máximo ${ASSETS_MAX_ENTRIES} archivos. ` +
        "Sin assets/ no es error: devuelve lista vacía.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        subdir: z
          .string()
          .optional()
          .describe("Subcarpeta dentro de assets/ (ej. 'logos'); no admite rutas fuera de assets/"),
      },
    },
    async ({ project, subdir }) => {
      const dir = await resolveProject(project);
      let out;
      try {
        out = await listAssets(dir, subdir);
      } catch (e) {
        return fail(String(e.message || e));
      }
      const files = addFileLinks(out.files, rel(dir));
      return ok(
        JSON.stringify({ project: rel(dir), subdir: subdir || undefined, files, truncated: out.truncated }, null, 2)
      );
    }
  );

  server.registerTool(
    "lint_project",
    {
      description:
        "Corre el linter de HyperFrames sobre un proyecto (accesibilidad, layout, motion). Salida JSON.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        verbose: z.boolean().optional().describe("Incluir hallazgos de nivel info"),
      },
    },
    async ({ project, verbose }) => {
      const dir = await resolveProject(project);
      const args = ["lint", dir, "--json"];
      if (verbose) args.push("--verbose");
      const r = await runHF(args, 180000);
      return ok(combined(r));
    }
  );

  server.registerTool(
    "audit_composition",
    {
      description:
        "Verificación de calidad objetiva (CLI `hyperframes check`): linter + ejecución runtime + layout " +
        "(solapamientos y edge-clipping con rects en px) + motion blur + contraste WCAG AA, muestreadas en " +
        "una o varias sesiones de browser dentro de una pasada. Devuelve el envelope JSON del CLI: ok, " +
        "findings por sección (lint/runtime/layout/motion/contrast) y timestamps de muestra — determinista, " +
        "sin riesgo de fabricación. PRIMERA pasada de QA tras editar (geometría exacta); snapshot_frames + " +
        "read_frame quedan para estética pura. Exit code del CLI refleja hallazgos; el `ok` del JSON manda." +
        " (upstream CLI v0.10.10).",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        at: z
          .string()
          .optional()
          .describe("Timestamps en segundos, ej '3.0,10.5' (def: 9 muestras equiespaciadas)"),
        samples: z.number().int().optional().describe("Nº de muestras equiespaciadas (def 9)"),
        at_transitions: z
          .boolean()
          .optional()
          .describe("También muestrear en cada límite de tween (coge solapes transitorios en seams)"),
        max_issues: z.number().int().optional().describe("Máx de issues devueltos (def 80)"),
        tolerance: z.number().optional().describe("Overflow en px tolerado antes de reportar (def 2)"),
        strict: z.boolean().optional().describe("Salir con error también por warnings"),
        snapshots: z
          .boolean()
          .optional()
          .describe("Guardar los PNG del pase de contraste bajo snapshots/ (luego legibles con read_frame)"),
        timeout_ms: z.number().optional().describe("Timeout en ms (def HF_CHECK_TIMEOUT_MS=600000)"),
      },
    },
    async ({ project, at, samples, at_transitions, max_issues, tolerance, strict, snapshots, timeout_ms }) => {
      const dir = await resolveProject(project);
      const args = ["check", dir, "--json"];
      if (at) args.push("--at", at);
      if (samples) args.push("--samples", String(samples));
      if (at_transitions) args.push("--at-transitions");
      if (max_issues) args.push("--max-issues", String(max_issues));
      if (tolerance != null) args.push("--tolerance", String(tolerance));
      if (strict) args.push("--strict");
      if (snapshots) args.push("--snapshots");
      const r = await runHF(args, timeout_ms || CHECK_TIMEOUT_MS);
      // Exit code != 0 encodes failures; the JSON envelope (ok/findings) is
      // the source of truth, so like lint_project return output as-is.
      return ok(combined(r));
    }
  );

  server.registerTool(
    "render_video",
    {
      description:
        "Renderiza un proyecto/composición a MP4 (u otro formato: webm, mov, gif, png-sequence). " +
        "Por defecto ENCOLA el trabajo y devuelve un job_id — el render es pesado y no debe " +
        "bloquear la request; sigue el avance con get_job / wait_job. Usa wait=true para clips cortos. " +
        'Cuando el job queda "succeeded", los archivos de renders/ llevan un campo `url` público; ' +
        "dásela al usuario como enlace markdown.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        composition: z
          .string()
          .optional()
          .describe("Archivo de composición (ej. compositions/intro.html). Omitir = index.html"),
        output: z
          .string()
          .optional()
          .describe(
            "Nombre legible para el archivo (p.ej. 'intro'); la ruta final SIEMPRE queda " +
              "bajo renders/ del proyecto con un prefijo aleatorio no adivinable (HF_RANDOMIZE_OUTPUT=true)"
          ),
        fps: z.string().optional().describe("FPS (24,30,60… o racional 30000/1001)"),
        quality: z
          .string()
          .optional()
          .describe("draft | looks (def) | delivery | standard | high"),
        format: z.string().optional().describe("mp4 (def) | webm | mov | gif | png-sequence"),
        wait: z
          .boolean()
          .optional()
          .describe("true = bloquear hasta terminar (máx HF_WAIT_MAX_MS). Def false = encolar."),
        timeout_ms: z.number().optional().describe("Timeout del render en ms (def 1800000)"),
      },
    },
    async ({ project, composition, output, fps, quality, format, wait, timeout_ms }) => {
      const dir = await resolveProject(project);
      const args = ["render", dir];
      if (composition) args.push("-c", composition);
      const outArg = renderOutputArgument({ output, format });
      if (outArg) args.push("-o", outArg);
      if (fps) args.push("-f", fps);
      if (quality) args.push("-q", quality);
      if (format) args.push("--format", format);
      const job = queue.enqueue({
        kind: "render",
        project: rel(dir),
        argv: args,
        cwd: dir,
        timeoutMs: timeout_ms || RENDER_TIMEOUT_MS,
        outputDir: path.join(dir, "renders"),
      });
      if (!wait) return ok(jobSummary(job, "Encolado. Consulta con get_job / wait_job."));
      const done = await queue.waitFor(job.id, Math.min(timeout_ms || WAIT_MAX_MS, WAIT_MAX_MS));
      return done && done.status === "succeeded" ? ok(jobDetail(done)) : fail(jobDetail(done || job));
    }
  );

  server.registerTool(
    "snapshot_frames",
    {
      description:
        "Captura frames PNG de una composición para control visual de calidad. " +
        "Por defecto ENCOLA y devuelve un job_id (get_job / wait_job). include_sha256=true añade " +
        "output_meta[] (size + sha256 por PNG) al resultado del job: fingerprints de determinismo " +
        "sin descargar nada.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        frames: z.string().optional().describe("Nº de frames equiespaciados (def 5)"),
        at: z.string().optional().describe("Timestamps en segundos, ej '3.0,10.5,18.0'"),
        include_sha256: z
          .boolean()
          .optional()
          .describe("Añadir size + sha256 por PNG al job (def false)"),
        wait: z.boolean().optional().describe("true = bloquear hasta terminar. Def false = encolar."),
        timeout_ms: z.number().optional().describe("Timeout en ms (def 900000)"),
      },
    },
    async ({ project, frames, at, include_sha256, wait, timeout_ms }) => {
      const dir = await resolveProject(project);
      const args = ["snapshot", dir];
      if (frames) args.push("--frames", frames);
      if (at) args.push("--at", at);
      // Since upstream 0.10.4 the default snapshot location moved to a unique
      // directory under <project>/.hyperframes/artifacts/snapshots — pass the
      // historic <project>/snapshots/ explicitly (also what job listing scans).
      args.push("-o", path.join(dir, "snapshots"));
      const job = queue.enqueue({
        kind: "snapshot",
        project: rel(dir),
        argv: args,
        cwd: dir,
        timeoutMs: timeout_ms || 900000,
        outputDir: path.join(dir, "snapshots"),
        hashOutputs: include_sha256 === true,
      });
      if (!wait) return ok(jobSummary(job, "Encolado. Consulta con get_job / wait_job."));
      const done = await queue.waitFor(job.id, Math.min(timeout_ms || WAIT_MAX_MS, WAIT_MAX_MS));
      return done && done.status === "succeeded" ? ok(jobDetail(done)) : fail(jobDetail(done || job));
    }
  );

  server.registerTool(
    "read_frame",
    {
      description:
        'Read an image file produced by this server (under the project\'s snapshots/, renders/ or assets/ directory, e.g. "snapshots/frame-1-at-12.0s.png") and return it as an MCP image content block, downscaled for token-efficient visual inspection. Read-only. Use after snapshot_frames to let the model visually verify render output.',
      inputSchema: {
        project: z
          .string()
          .regex(/^[A-Za-z0-9._-]{1,64}$/)
          .describe("Project name under the workspace"),
        path: z
          .string()
          .min(3)
          .max(512)
          .describe(
            "Project-relative image path, e.g. 'snapshots/frame-2-at-76.58s.png' or 'renders/intro.png'. Directories snapshots/, renders/, assets/ only."
          ),
        max_width: z
          .number()
          .int()
          .min(128)
          .max(1920)
          .optional()
          .describe("Downscale target width in pixels; aspect ratio preserved. Def 1024."),
        quality: z
          .number()
          .int()
          .min(40)
          .max(95)
          .optional()
          .describe("JPEG quality for the re-encoded output. Def 80."),
        format: z
          .enum(["jpeg", "png"])
          .optional()
          .describe(
            "Output encoding: jpeg (default, smallest) or png — lossless with alpha preserved, ideal for pixel-accurate measurements (bar tops vs gridlines, overlap edges)"
          ),
      },
    },
    async ({ project, path: relPath, max_width, quality, format }) => {
      try {
        const result = await readFrame({
          workspace: WORKSPACE,
          project,
          relPath,
          maxWidth: max_width,
          quality,
          format,
        });
        console.error(`read_frame project=${project} path=${relPath} ok`);
        return result;
      } catch (e) {
        // ReadFrameError messages are domain-safe (project-relative, no
        // stack). Anything else is collapsed to a safe label: fs errors carry
        // absolute paths in their message, so only the OS code is echoed.
        const message =
          e instanceof ReadFrameError
            ? e.message
            : `read_frame: image decode failed: ${e?.code ?? e?.message ?? e}`;
        console.error(`read_frame project=${project} path=${relPath} error: ${message}`);
        return fail(message);
      }
    }
  );

  server.registerTool(
    "ping_frame",
    {
      description:
        "Diagnóstico: devuelve un PNG determinista de 64×64 (tablero #ff7a59/#14181f, sha256 fijo en los " +
        "metadatos) como bloque MCP de imagen estándar, seguido de un text block con los metadatos. " +
        "SPIKE: si tu host MUESTRA la imagen, el passthrough de bloques MCP image funciona y read_frame " +
        "sirá píxeles reales; si no la muestra, la entrega visual depende del host. Una llamada, cero riesgo.",
      inputSchema: {},
    },
    async () => {
      const png = pingPatternPng();
      return {
        content: [
          {
            type: "image",
            mimeType: "image/png",
            data: png.toString("base64"),
          },
          {
            type: "text",
            text: `ping_frame: 64×64 PNG · ${png.length} B · sha256 ${sha256(png)} · si no ves la imagen arriba, tu host no pasa bloques MCP image al modelo`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "tts_generate",
    {
      description:
        "Lee un archivo UTF-8 de assets/ y genera un WAV mediante el endpoint TTS-API configurado (/v1/audio/speech). " +
        "Opcionalmente usa una `voice` específica para esta llamada — p. ej. una voz clonada registrada con " +
        "tts_upload_voice (confirma los nombres con list_voices). El trabajo se encola en la cola compartida; " +
        "consulta get_job / wait_job para obtener la ruta del resultado.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        filename: z.string().describe("Archivo de texto relativo a assets/, por ejemplo narration/script.txt"),
        voice: z
          .string()
          .max(200)
          .optional()
          .describe("Voz para esta llamada (ej. nombre de una voz clonada). Def: TTS_API_VOICE del servidor."),
        wait: z.boolean().optional().describe("true = esperar el resultado. Def false = encolar."),
        timeout_ms: z.number().int().positive().max(3600000).optional().describe("Timeout del job en ms."),
      },
    },
    async ({ project, filename, voice, wait, timeout_ms }) => {
      const dir = await resolveProject(project);
      const job = queue.enqueue({
        kind: "tts_generate",
        project: rel(dir),
        params: { filename, voice: voice || undefined },
        timeoutMs: timeout_ms ?? TTS_API_TIMEOUT_MS,
      });
      if (!wait) return ok(jobSummary(job, "Encolado. Consulta con get_job / wait_job."));
      const done = await queue.waitFor(job.id, Math.min(timeout_ms || WAIT_MAX_MS, WAIT_MAX_MS));
      return done && done.status === "succeeded" ? ok(jobDetail(done)) : fail(jobDetail(done || job));
    }
  );

  server.registerTool(
    "tts_upload_voice",
    {
      description:
        "Clona una voz desde una muestra de audio y la registra UNA SOLA VEZ en el registro global (HF_VOICES_DIR, " +
        "independiente de proyectos), sirviendo a AMBOS backends TTS: Higgs/TTS-API (tts_generate usa la voz por " +
        "nombre; también se registra upstream en /v1/audio/voices con re-registro automático tras evicciones) y " +
        "Fish Audio S2 vía ComfyUI (fish_audio_tts con voice=<name>; clona por job desde la muestra + transcript). " +
        "Por eso ref_text (transcript exacto) es OBLIGATORIO. Fuente de la muestra: un archivo de assets/ de un " +
        "project, O un archivo soltado directamente en la carpeta del almacén (voices/ raíz o voices/inbox/) sin " +
        "project. Ética y legalidad: SOLO muestras cuya voz está autorizada a clonar (es la tuya o tienes permiso " +
        "explícito); el endpoint exige una declaración de consent. Encola el trabajo; confirma con list_voices.",
      inputSchema: {
        project: z
          .string()
          .optional()
          .describe("Nombre del proyecto que contiene la muestra en assets/ (omitir si la muestra ya está en la carpeta del almacén de voces)"),
        filename: z
          .string()
          .describe("Muestra de audio relativa a assets/ del proyecto, o relativa a la carpeta del almacén de voces (ej. 'pantek.mp3' o 'inbox/pantek.mp3'); mp3/wav/ogg/flac/…"),
        name: z
          .string()
          .regex(/^[A-Za-z0-9._-]{1,64}$/)
          .describe("Nombre de la voz en el registro (1–64 caracteres, [A-Za-z0-9._-]); usable luego como `voice` en tts_generate y fish_audio_tts"),
        consent: z
          .string()
          .min(1)
          .max(500)
          .describe(
            'Declaración de consentimiento exigida por la API de clonación, p. ej. ' +
            '"I confirm I am the speaker in this sample or have their explicit permission to clone this voice."'
          ),
        ref_text: z
          .string()
          .min(1)
          .max(10000)
          .describe("Transcript exacto de lo que se dice en la muestra (obligatorio: Fish Audio S2 clona con él)"),
        language: z
          .string()
          .regex(/^[A-Za-z]{2,3}$/)
          .optional()
          .describe('Código de idioma de la voz (ej. "de", "en") — lo usa fish_audio_tts como def; el TTS-API/Higgs no lo necesita'),
        speaker_description: z
          .string()
          .optional()
          .describe("Descripción libre de la voz/locutor (p. ej. 'hombre adulto, tono calmado')"),
        wait: z.boolean().optional().describe("true = esperar el resultado. Def false = encolar."),
        timeout_ms: z.number().int().positive().max(3600000).optional().describe("Timeout del job en ms."),
      },
    },
    async ({ project, filename, name, consent, ref_text, language, speaker_description, wait, timeout_ms }) => {
      const dir = project ? await resolveProject(project) : undefined;
      const job = queue.enqueue({
        kind: "tts_upload_voice",
        project: dir ? rel(dir) : null,
        params: { filename, name, consent, refText: ref_text, language, speakerDescription: speaker_description },
        timeoutMs: timeout_ms ?? TTS_API_TIMEOUT_MS,
      });
      if (!wait) return ok(jobSummary(job, `Encolado. Consulta con get_job / wait_job o confirma con list_voices (${name}).`));
      const done = await queue.waitFor(job.id, Math.min(timeout_ms || WAIT_MAX_MS, WAIT_MAX_MS));
      return done && done.status === "succeeded" ? ok(jobDetail(done)) : fail(jobDetail(done || job));
    }
  );

  server.registerTool(
    "list_voices",
    {
      description:
        "Lista las voces disponibles en el TTS-API (/v1/audio/voices) más las voces clonadas en el almacén " +
        "global del servidor (independiente de proyectos, sirve a AMBOS backends). Cada clon lleva " +
        "`availableUpstream` (evicted = falso; se re-registra automáticamente en tts_generate) y `fishReady` " +
        "(tiene transcript → usable con fish_audio_tts) — úsala para elegir el parámetro `voice`. " +
        "Fallará mientras el backend Higgs (TTS-API) esté caído — compruébalo con HiggsAudio_TTS; " +
        "tts_upload_voice tampoco registra voces nuevas mientras esté caído, y fish_audio_tts sigue usable.",
      inputSchema: {},
    },
    async () => {
      try {
        const registry = await listVoices({ voicesDir: VOICES_DIR });
        return ok(JSON.stringify(registry, null, 2));
      } catch (e) {
        return fail(String(e.message || e));
      }
    }
  );

  server.registerTool(
    "tts_delete_voice",
    {
      description:
        "Elimina una voz clonada permanentemente: DELETE upstream en /v1/audio/voices/{name} y limpieza del " +
        "almacén local (muestra + registro). Irreversible. 'default' (la voz integrada) no se puede borrar.",
      inputSchema: {
        name: z
          .string()
          .regex(/^[A-Za-z0-9._-]{1,64}$/)
          .describe("Nombre exacto de la voz clonada (ver list_voices)"),
      },
    },
    async ({ name }) => {
      try {
        const result = await deleteVoice({ voicesDir: VOICES_DIR }, name);
        return ok(JSON.stringify(result, null, 2));
      } catch (e) {
        return fail(String(e.message || e));
      }
    }
  );

  server.registerTool(
    "share_asset",
    {
      description:
        "Publica un archivo del proyecto en la carpeta renders/ del proyecto con un nombre no adivinable y " +
        "devuelve una URL pública de descarga (token-free, cuando PUBLIC_BASE_URL está configurado). " +
        "Acepta fuentes de assets/, snapshots/ o renders/ del proyecto (p. ej. snapshots/frame-2-at-76.58s.png); " +
        "el archivo copiado queda protegido solo por el tramo aleatorio de su nombre. " +
        "úsala cuando el usuario necesita un enlace descargable de un asset (sin auth).",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        filename: z
          .string()
          .describe("Archivo relativo al proyecto: assets/ (def), snapshots/ o renders/, p. ej. narration/voice.wav o snapshots/frame-2.png"),
        name: z
          .string()
          .optional()
          .describe("Nombre legible para el archivo compartido (se sanitiza; def: el nombre original)"),
      },
    },
    async ({ project, filename, name }) => {
      const dir = await resolveProject(project);
      try {
        const shared = await shareAssetToRenders({
          workspace: WORKSPACE,
          projectDir: dir,
          filename,
          name,
        });
        return ok(
          JSON.stringify(
            {
              project: rel(dir),
              file: shared.path,
              size: shared.size,
              url: shared.url,
              note: shared.url
                ? "URL pública; pásala al usuario como enlace markdown."
                : "PUBLIC_BASE_URL no está configurado: la ruta /files/ requiere Authorization Bearer.",
            },
            null,
            2
          )
        );
      } catch (e) {
        return fail(String(e.message || e));
      }
    }
  );

  server.registerTool(
    "fish_audio_tts",
    {
      description:
        "Lee un archivo de texto de assets/ y genera audio FLAC mediante un workflow ComfyUI de voice cloning (Fish Audio S2). " +
        "Voz por REFERENCIA: pasa voice=<nombre> de una voz registrada globalmente (el registro GLOBAL HF_VOICES_DIR, " +
        "compartido con Higgs/TTS-API, aporta muestra + transcript — ver list_voices; se clona por job desde el almacén). " +
        "O modo ad-hoc: reference_filename (audio de referencia relativo a assets/) + reference_text (transcript exacto). " +
        "El trabajo se encola en la cola compartida; consulta get_job / wait_job para obtener la ruta del resultado.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        filename: z.string().describe("Archivo de texto relativo a assets/, por ejemplo narration/script.txt"),
        voice: z
          .string()
          .regex(/^[A-Za-z0-9._-]{1,64}$/)
          .optional()
          .describe(
            "Nombre de una voz clonada registrada globalmente (tts_upload_voice / list_voices): usa su muestra + transcript del almacén sin necesitar assets en el proyecto. Tiene prioridad sobre la pareja reference_*."
          ),
        reference_filename: z.string().optional().describe(
          "Modo ad-hoc (si omites voice): audio de referencia relativo a assets/, por ejemplo voice/speaker.m4a (se usa para clonar su voz)."
        ),
        reference_text: z.string().min(1).optional().describe(
          "Modo ad-hoc (si omites voice): transcript exacto de lo que se dice en el audio de referencia."
        ),
        language: z.string().regex(/^[a-z]{2,3}$/i).optional().describe(
          "Código de idioma del texto, por ejemplo de o en. Def: language de la voz registrada > FISH_AUDIO_LANGUAGE."
        ),
        wait: z.boolean().optional().describe("true = esperar el resultado. Def false = encolar."),
        timeout_ms: z.number().int().positive().max(3600000).optional().describe("Timeout del job en ms."),
      },
    },
    async ({ project, filename, voice, reference_filename, reference_text, language, wait, timeout_ms }) => {
      const dir = await resolveProject(project);
      const job = queue.enqueue({
        kind: "fish_audio_tts",
        project: rel(dir),
        params: {
          filename,
          voice: voice || undefined,
          reference_filename,
          reference_text,
          language: language ? language.toLowerCase() : undefined,
        },
        timeoutMs: timeout_ms ?? FISH_AUDIO_TIMEOUT_MS,
      });
      if (!wait) return ok(jobSummary(job, "Encolado. Consulta con get_job / wait_job."));
      const done = await queue.waitFor(job.id, Math.min(timeout_ms || WAIT_MAX_MS, WAIT_MAX_MS));
      return done && done.status === "succeeded" ? ok(jobDetail(done)) : fail(jobDetail(done || job));
    }
  );

  server.registerTool(
    "HiggsAudio_TTS",
    {
      description:
        "Comprueba si el backend Higgs/TTS-API (el motor por detrás de tts_generate y del registro de voces) " +
        "está accesible: GET /v1/audio/voices con 5 s de timeout. Devuelve reachable, base_url, latencia, " +
        "modelo/voz configurados y la cola local de jobs. Útil antes de encolar tts_generate. " +
        "Si reachable=false, tts_generate y tts_upload_voice fallarán, pero fish_audio_tts (ComfyUI, " +
        "véase comfyui_status) sigue disponible.",
      inputSchema: {},
    },
    async () => {
      const config = getTtsApiConfig(process.env);
      const localQueue = queue.stats();
      const summary = {
        reachable: false,
        configured: Boolean(config.baseUrl),
        base_url: null,
        model: config.model || null,
        voice: config.voice || null,
        local_queue: localQueue,
      };
      try {
        const endpoint = ttsApiUrl(config.baseUrl, "/v1/audio/voices");
        summary.base_url = endpoint.origin;
        const started = performance.now();
        const response = await fetch(endpoint, {
          headers: {
            accept: "application/json",
            ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          },
          signal: AbortSignal.timeout(5000),
          redirect: "error",
        });
        summary.latency_ms = Math.round(performance.now() - started);
        summary.reachable = response.ok;
        summary.http_status = response.status;
        if (!response.ok) await response.body?.cancel().catch(() => {});
      } catch (error) {
        summary.error = describeFetchError(error);
        if (!summary.base_url) summary.base_url = config.baseUrl || null;
      }
      return ok(JSON.stringify(summary, null, 2));
    }
  );

  server.registerTool(
    "comfyui_status",
    {
      description:
        "Comprueba si el servidor ComfyUI (backend del TTS de Fish Audio) está accesible y disponible: " +
        "devuelve reachable, versión, GPU, carga de la cola de ComfyUI y la cola local de jobs. Útil antes de encolar fish_audio_tts.",
      inputSchema: {},
    },
    async () => {
      const config = getComfyConfig(process.env);
      const client = createComfyClient({ baseUrl: config.baseUrl, apiKey: config.apiKey });
      const localQueue = queue.stats();
      try {
        const stats = await client.systemStats(AbortSignal.timeout(5000));
        const device = Array.isArray(stats?.devices) ? stats.devices[0] : null;
        let comfyQueue = { running: 0, pending: 0 };
        try {
          comfyQueue = await client.queueState(AbortSignal.timeout(5000));
        } catch {
          // The queue endpoint is informational; reachability already shown.
        }
        return ok(
          JSON.stringify(
            {
              reachable: true,
              base_url: config.baseUrl,
              comfyui_version: stats?.system?.comfyui_version ?? null,
              os: stats?.system?.os ?? null,
              device: device
                ? {
                    name: device.name ?? null,
                    type: device.type ?? null,
                    vram_total: device.vram_total ?? null,
                    vram_free: device.vram_free ?? null,
                  }
                : null,
              comfyui_queue: comfyQueue,
              local_queue: localQueue,
            },
            null,
            2
          )
        );
      } catch (error) {
        return ok(
          JSON.stringify(
            {
              reachable: false,
              configured: Boolean(config.baseUrl),
              base_url: config.baseUrl || null,
              error: describeFetchError(error),
              local_queue: localQueue,
            },
            null,
            2
          )
        );
      }
    }
  );

  server.registerTool(
    "whisperx_transcribe",
    {
      description:
        "Transcribe un archivo de audio de assets/ con WhisperX local en CPU y guarda un JSON con timestamps. " +
        "El trabajo se encola en la cola compartida; consulta get_job / wait_job para obtener la ruta del resultado.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        filename: z.string().describe("Archivo de audio relativo a assets/, por ejemplo narration/voice.wav"),
        wait: z.boolean().optional().describe("true = esperar el resultado. Def false = encolar."),
        timeout_ms: z.number().int().positive().max(7200000).optional().describe("Timeout del job en ms."),
        language: z.string().regex(/^[a-z]{2,3}$/i).optional().describe("Código de idioma WhisperX (omitir para detección automática)."),
      },
    },
    async ({ project, filename, wait, timeout_ms, language }) => {
      const dir = await resolveProject(project);
      const job = queue.enqueue({
        kind: "whisperx_transcribe",
        project: rel(dir),
        params: { filename, language },
        timeoutMs: timeout_ms ?? WHISPERX_TIMEOUT_MS,
      });
      if (!wait) return ok(jobSummary(job, "Encolado. Consulta con get_job / wait_job."));
      const done = await queue.waitFor(job.id, Math.min(timeout_ms ?? WAIT_MAX_MS, WAIT_MAX_MS));
      return done && done.status === "succeeded" ? ok(jobDetail(done)) : fail(jobDetail(done || job));
    }
  );

  server.registerTool(
    "create_project",
    {
      description:
        "Crea un proyecto HyperFrames nuevo a partir de un ejemplo. Devuelve el nombre del proyecto.",
      inputSchema: {
        name: z.string().describe("Nombre del proyecto nuevo"),
        example: z
          .string()
          .optional()
          .describe("Ejemplo base (blank, warm-grain, swiss-grid, kinetic-type, product-promo…)"),
      },
    },
    async ({ name, example }) => {
      const args = ["init", name];
      if (example) args.push("-e", example);
      const r = await runHF(args, 300000);
      return r.code === 0 ? ok(combined(r)) : fail(combined(r));
    }
  );

  server.registerTool(
    "get_job",
    {
      description:
        "Estado, log y salidas de un job (render, snapshot o audio) por su job_id. " +
        'Si terminó con éxito, los archivos de renders/ incluyen una `url` pública de descarga ' +
        "(si PUBLIC_BASE_URL está configurado); pásala al usuario tal cual, como enlace markdown.",
      inputSchema: { job_id: z.string().describe("ID devuelto por render_video / snapshot_frames") },
    },
    async ({ job_id }) => {
      const job = queue.get(job_id);
      if (!job) return fail(`job no encontrado: ${job_id}`);
      return ok(jobDetail(job));
    }
  );

  server.registerTool(
    "list_jobs",
    {
      description: "Lista los jobs recientes (más nuevos primero) y el estado de la cola.",
      inputSchema: { limit: z.number().optional().describe("Máximo de jobs (def 20)"),
      },
    },
    async ({ limit }) => {
      const jobs = queue.list(limit || 20).map((j) => ({
        job_id: j.id,
        kind: j.kind,
        status: j.status,
        project: j.project,
        created_at: j.createdAt,
        finished_at: j.finishedAt,
      }));
      return ok(JSON.stringify({ queue: queue.stats(), jobs }, null, 2));
    }
  );

  server.registerTool(
    "write_project_file",
    {
      description:
        "Escribe (o crea) un archivo dentro de un proyecto del workspace: HTML, CSS, SVG, JSON… " +
        "Crea los directorios necesarios. Para binarios (PNG/JPG/MP4) usa encoding=base64. " +
        "Permite crear un proyecto nuevo desde cero escribiendo su index.html.",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto (se crea si no existe)"),
        path: z
          .string()
          .describe("Ruta relativa dentro del proyecto, ej 'index.html' o 'assets/z.png'"),
        content: z.string().describe("Contenido (texto UTF-8, o base64 si encoding=base64)"),
        encoding: z.enum(["utf8", "base64"]).optional().describe("Def utf8"),
      },
    },
    async ({ project, path: relPath, content, encoding }) => {
      const dir = path.resolve(WORKSPACE, String(project));
      if (dir !== WORKSPACE && !dir.startsWith(WORKSPACE + path.sep)) {
        return fail(`proyecto fuera del workspace: ${project}`);
      }
      const target = path.resolve(dir, String(relPath));
      if (target !== dir && !target.startsWith(dir + path.sep)) {
        return fail(`ruta fuera del proyecto: ${relPath}`);
      }
      const data =
        encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, data);
        return ok(`escrito ${rel(target)} (${data.length} bytes)`);
      } catch (e) {
        return fail(`no se pudo escribir ${relPath}: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "read_project_file",
    {
      description:
        "Lee un archivo dentro de un proyecto del workspace (solo lectura; par de write_project_file): " +
        "texto UTF-8 o base64 para binarios. Devuelve JSON { project, path, size, sha256, encoding, content } — " +
        "el sha256 permite fingerprints de determinismo de fuentes/snapshots pequeños sin descargar nada vía " +
        "/files/. Límite HF_READ_MAX_BYTES (def 4194304).",
      inputSchema: {
        project: z.string().describe("Nombre del proyecto"),
        path: z.string().describe("Ruta relativa dentro del proyecto, ej 'index.html' o 'snapshots/frame.png'"),
        encoding: z.enum(["utf8", "base64"]).optional().describe("Def utf8"),
      },
    },
    async ({ project, path: relPath, encoding }) => {
      const dir = path.resolve(WORKSPACE, String(project));
      if (dir !== WORKSPACE && !dir.startsWith(WORKSPACE + path.sep)) {
        return fail(`proyecto fuera del workspace: ${project}`);
      }
      const dirReal = await fs.realpath(dir).catch(() => null);
      if (!dirReal) return fail(`proyecto no encontrado: ${project}`);
      const target = path.resolve(dirReal, String(relPath));
      if (target !== dirReal && !target.startsWith(dirReal + path.sep)) {
        return fail(`ruta fuera del proyecto: ${relPath}`);
      }
      try {
        const targetReal = await fs.realpath(target);
        const stat = await fs.stat(targetReal);
        if (!stat.isFile()) return fail("no es un archivo regular");
        if (stat.size > READ_MAX_BYTES) {
          return fail(
            `archivo de ${stat.size} bytes supera el límite de lectura (${READ_MAX_BYTES}); ` +
              "para binarios usa /files/ con Bearer o read_frame (imágenes de proyecto)"
          );
        }
        const bytes = await fs.readFile(targetReal);
        return ok(
          JSON.stringify(
            {
              project: rel(dir),
              path: relPath,
              size: bytes.length,
              sha256: sha256(bytes),
              encoding: encoding === "base64" ? "base64" : "utf8",
              content: encoding === "base64" ? bytes.toString("base64") : bytes.toString("utf8"),
            },
            null,
            2
          )
        );
      } catch (e) {
        return fail(`no se pudo leer ${relPath}: ${e.code === "ENOENT" ? "no existe" : e.message}`);
      }
    }
  );

  server.registerTool(
    "wait_job",
    {
      description: "Bloquea hasta que el job termine (o se agote el timeout). Útil para agentes sin polling.",
      inputSchema: {
        job_id: z.string(),
        timeout_ms: z.number().optional().describe("Máxima espera en ms (def 600000)"),
      },
    },
    async ({ job_id, timeout_ms }) => {
      const cap = Math.min(timeout_ms || WAIT_MAX_MS, WAIT_MAX_MS);
      const job = await queue.waitFor(job_id, cap);
      if (!job) return fail(`job no encontrado: ${job_id}`);
      return job.status === "succeeded" ? ok(jobDetail(job)) : fail(jobDetail(job));
    }
  );

  server.registerTool(
    "cancel_job",
    {
      description: "Cancela un job en cola o en ejecución.",
      inputSchema: { job_id: z.string() },
    },
    async ({ job_id }) => {
      const r = queue.cancel(job_id);
      return r.ok ? ok(JSON.stringify(r)) : fail(JSON.stringify(r));
    }
  );

  return server;
}

// ── HTTP transport (hosted) ──────────────────────────────────────────────────
function readBody(req, limit = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Mcp-Session-Id, Accept, Last-Event-ID"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}

async function startHttp() {
  const srv = createServer(async (req, res) => {
    cors(res);
    const url = new URL(req.url, "http://localhost");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }

    // /health is public so orchestrators can probe liveness.
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ status: "ok", auth: authEnabled, queue: queue.stats() }));
    }

    // Auth (constant-time bearer) guards everything else.
    if (!isAuthorized(req.headers)) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end('{"jsonrpc":"2.0","error":{"code":-32001,"message":"unauthorized"}}');
    }

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify(
          {
            name: "hyperframes-mcp",
            mcp_endpoint: "/mcp",
            files: "/files/<path-relative-to-workspace>",
            tools: [
              "list_projects",
              "list_compositions",
              "list_assets",
              "lint_project",
              "audit_composition",
              "render_video",
              "snapshot_frames",
              "read_frame",
              "ping_frame",
              "tts_generate",
              "tts_upload_voice",
              "list_voices",
              "tts_delete_voice",
              "share_asset",
              "fish_audio_tts",
              "HiggsAudio_TTS",
              "comfyui_status",
              "whisperx_transcribe",
              "create_project",
              "write_project_file",
              "read_project_file",
              "get_job",
              "list_jobs",
              "wait_job",
              "cancel_job",
            ],
            jobs: "/jobs",
          },
          null,
          2
        )
      );
    }

    // Serve workspace files (renders, snapshots, sources) with traversal,
    // symlink, content-type and range-request protections — see src/files.js.
    if (
      await handleFiles(req, res, { workspace: WORKSPACE, prefixes: FILES_PUBLIC_PREFIXES })
    ) {
      return;
    }

    // Job observability (human / dashboard / CI friendly).
    if (req.method === "GET" && url.pathname === "/jobs") {
      const jobs = queue.list(100).map((j) => ({
        job_id: j.id,
        kind: j.kind,
        status: j.status,
        project: j.project,
        created_at: j.createdAt,
        finished_at: j.finishedAt,
        exit_code: j.exitCode,
      }));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ queue: queue.stats(), jobs }, null, 2));
    }
    if (req.method === "GET" && /^\/jobs\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.slice("/jobs/".length);
      const job = queue.get(id);
      res.writeHead(job ? 200 : 404, { "content-type": "application/json" });
      return res.end(
        JSON.stringify(
          job ? { ...job, files: withPublicUrls(jobFiles(job)) } : { error: "not found", job_id: id },
          null,
          2
        )
      );
    }
    if (req.method === "POST" && /^\/jobs\/[^/]+\/cancel$/.test(url.pathname)) {
      const id = url.pathname.slice("/jobs/".length, -"/cancel".length);
      const r = queue.cancel(id);
      res.writeHead(r.ok ? 200 : 409, { "content-type": "application/json" });
      return res.end(JSON.stringify(r));
    }

    if (url.pathname === "/mcp") {
      let parsed;
      try {
        const raw = await readBody(req);
        parsed = raw ? JSON.parse(raw) : undefined;
      } catch (e) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(
          '{"jsonrpc":"2.0","error":{"code":-32700,"message":"parse error"}}'
        );
      }
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
        enableJsonResponse: true,
      });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  srv.listen(PORT, "0.0.0.0", () => {
    console.error(`[hyperframes-mcp] HTTP listening on 0.0.0.0:${PORT} (mcp: /mcp)`);
  });
}

// ── Boot ─────────────────────────────────────────────────────────────────
async function main() {
  if (TRANSPORT === "http") {
    await startHttp();
  } else {
    const server = buildServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("[hyperframes-mcp] stdio transport ready");
  }
}

main().catch((err) => {
  console.error("[hyperframes-mcp] fatal:", err);
  process.exit(1);
});
