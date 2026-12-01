/**
 * fetch-utils.js — small shared helpers for the outbound upstream calls
 * (TTS-API, voices registry, ComfyUI).
 *
 * Node's fetch wraps every connection-level failure in an opaque
 * "TypeError: fetch failed"; the real cause (ECONNREFUSED, ENOTFOUND,
 * EHOSTUNREACH, …) hides in `error.cause`. These helpers surface that
 * cause along with the configured origin so misconfiguration (wrong
 * host/port) is diagnosable from the error message alone.
 *
 * Safety: connection-level messages carry the configured origin and the OS
 * error code only — never credentials or bearer tokens. Non-OK HTTP responses
 * additionally carry a BOUNDED excerpt of the upstream body (see
 * `readErrorDetail`): the historical policy of discarding bodies entirely made
 * deterministic upstream 400s undiagnosable — their actual rejection reason
 * (e.g. a FastAPI `{"detail": …}`) lives in the body. The excerpt is capped
 * and meant to stay one diagnostic phrase, not a mirror of the response.
 */

/** Node loses the real cause of network failures; surface the OS error code. */
export function describeFetchError(error) {
  const message = String(error?.message || error || "request failed");
  const code = error?.cause?.code || error?.code;
  return code ? `${message} (${code})` : message;
}

/**
 * Validate a configured base URL and return it as a URL object.
 * Rejected: unset, unparsable, non-HTTP(S), credentials, query/hash,
 * non-root path.
 */
export function validateHttpOrigin(baseUrl, what, envVar) {
  if (!baseUrl) throw new Error(`${what} is not configured: set ${envVar}`);
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error(`${envVar} must be a valid HTTP(S) base URL`);
  }
  if (!new Set(["http:", "https:"]).has(base.protocol) || base.username || base.password ||
      base.search || base.hash || (base.pathname !== "/" && base.pathname !== "")) {
    throw new Error(`${envVar} must be an HTTP(S) origin without credentials or a path`);
  }
  return base;
}

/**
 * Run an upstream request and turn network-level failures into a diagnosable
 * error: `<what> (<origin>) request failed: fetch failed (ECONNREFUSED)`.
 * A plain job-cancellation abort (AbortError) is rethrown unwrapped so the
 * job queue can classify it; timeouts surface with the TimeoutError detail.
 */
export async function upstreamFetch(fetchImpl, url, init, what) {
  if (typeof fetchImpl !== "function") throw new Error("This Node.js runtime does not provide fetch");
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    if (init?.signal?.aborted && error.name === "AbortError") throw error;
    throw new Error(`${what} (${url.origin}) request failed: ${describeFetchError(error)}`);
  }
}

// ── Bounded upstream error-body surfacing ────────────────────────────────────

/** Give up on bodies larger than this (before `maxBytes` truncation). */
const MAX_ERROR_BODY_READ_BYTES = 64 * 1024;

const JSON_MEDIA = "application/json";

/**
 * Bounded excerpt of an upstream error body, or NULL when none is worth
 * carrying. Only JSON and text/* bodies are surfaced (FastAPI-style reason
 * phrases); HTML (proxy error pages), binary and empty bodies return null,
 * which keeps proxy noise out of agent-facing errors.
 */
export async function readErrorDetail(response, maxBytes = 512) {
  const media = String(response.headers.get("content-type") || "")
    .split(";", 1)[0].trim().toLowerCase();
  const readable = media === JSON_MEDIA || (media.startsWith("text/") && media !== "text/html");
  if (!readable) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const contentLength = Number(response.headers.get("content-length"));
  // A MISSING header (chunked/streamed bodies) reads as NaN here and must not
  // be rejected — only a present, oversized length is a bail-out.
  if (Number.isFinite(contentLength) && contentLength > MAX_ERROR_BODY_READ_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ERROR_BODY_READ_BYTES) return null;
      chunks.push(Buffer.from(value));
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return null;
  const text = Buffer.concat(chunks, size).toString("utf8").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > maxBytes ? `${text.slice(0, maxBytes - 1)}…` : text;
}

/**
 * Standard non-OK message for an upstream call: the same
 * `<what> (<origin>) returned HTTP <status>` base every caller had, plus the
 * bounded body excerpt when the upstream answered with a readable reason.
 */
export async function upstreamStatusError(what, endpoint, response, maxBytes) {
  const base = `${what} (${endpoint.origin}) returned HTTP ${response.status}`;
  const detail = await readErrorDetail(response, maxBytes);
  return detail ? `${base}: ${detail}` : base;
}
