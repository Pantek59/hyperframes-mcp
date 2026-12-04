/**
 * share.js — publish an existing project file (asset, snapshot or render) to
 * the project's renders/ folder with an unguessable name so it can be served
 * by the public files host.
 *
 * The public /files/ route is token-free for the public files host's router
 * (renders/ per default deployment; the proxy injects the bearer token and
 * path obscurity is the protection). share_asset is the agent-facing bridge:
 * it resolves <project>/assets/… (default), <project>/snapshots/… or
 * <project>/renders/… sources, copies them into renders/<32 hex>-<readable
 * name><ext> and, when PUBLIC_BASE_URL is set, returns the full public
 * download URL — the same shape job results use (see public-url.js).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveProjectFileInput, publishNoReplace, cleanupPublishedFile } from "./asset-ops.js";
import { sanitizeBaseName } from "./render-output.js";
import { publicBaseUrl } from "./public-url.js";

/** Shareable source roots: explicit first segments win; anything else is assets/. */
export const SHAREABLE_ROOTS = ["assets", "snapshots", "renders"];

export function sourceRootForFilename(filename) {
  const first = typeof filename === "string" ? filename.split("/")[0] : "";
  return SHAREABLE_ROOTS.includes(first) ? first : "assets";
}

function percentEncodePath(p) {
  return p.split(path.sep).map(encodeURIComponent).join("/");
}

export async function shareAssetToRenders({
  workspace,
  projectDir,
  filename,
  name,
  publicBaseUrl: explicitBase,
} = {}) {
  const root = sourceRootForFilename(filename);
  const input = await resolveProjectFileInput({ workspace, projectDir, filename, root });

  let rendersReal = await fs
    .realpath(path.join(input.projectReal, "renders"))
    .catch(() => null);
  if (!rendersReal || !rendersReal.startsWith(input.projectReal + path.sep)) {
    // Fresh projects have no renders/ yet — create it rather than fail.
    await fs.mkdir(path.join(input.projectReal, "renders"), { recursive: true });
    rendersReal = await fs.realpath(path.join(input.projectReal, "renders"));
  }
  if (!rendersReal.startsWith(input.projectReal + path.sep)) {
    throw new Error("Project renders directory is missing or unsafe");
  }

  const token = randomBytes(16).toString("hex");
  const base =
    sanitizeBaseName(name || path.basename(filename)) || "asset";
  const ext = path.extname(input.path).toLowerCase();
  const outputName = `${token}-${base}${ext}`;
  const outputPath = path.join(rendersReal, outputName);

  const tempPath = path.join(rendersReal, `.${token}.${randomUUID()}.tmp`);
  await fs.copyFile(input.path, tempPath);
  const identity = await fs.lstat(tempPath);
  let published = false;
  try {
    await publishNoReplace(tempPath, outputPath, rendersReal, identity);
    published = true;
  } finally {
    if (!published) await cleanupPublishedFile(tempPath, rendersReal, identity).catch(() => {});
  }

  const wsRel = path.relative(workspace, outputPath);
  const internalPath = `/files/${percentEncodePath(wsRel)}`;
  const urlBase = String(explicitBase ?? publicBaseUrl() ?? "").trim().replace(/\/+$/, "");
  return {
    path: internalPath,
    url: urlBase ? `${urlBase}${internalPath}` : null,
    size: identity.size,
  };
}
