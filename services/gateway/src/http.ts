// What every listener shares: the fixed refusal a caller reads (spec §10 catalogue), the management bearer check by digest, the
// bounded body read that an abort ends even while the caller is silent, and the JSON answer.
import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";

/** Every code the gateway refuses with (S §10 local refusal catalogue). */
export const REFUSAL_CODES = [
  "invalid_request", "invalid_id", "invalid_utf8", "mcp_invalid_request", "invalid_output_cap", "payload_too_large", "encoded_request",
  "unauthorized", "run_unknown", "expired", "proxy_auth_required",
  "origin_forbidden", "run_killed", "policy_denied", "unsupported-field", "unsupported-beta", "provider-tool", "remote-input", "stored-state",
  "tool_denied", "tool_denied_flagged", "tool_denied_tainted", "guard_response_blocked",
  "not_found", "mcp_method_not_found", "method_not_allowed", "upload_timeout", "run_conflict", "check_busy", "budget_exhausted", "capacity_exceeded",
  "upstream_error", "encoded_response", "secret_in_response", "upstream_response_too_large", "upstream_timeout",
  "records_unavailable", "taint_not_durable", "state_unavailable", "credential_needs_owner", "guard_unavailable", "jwks_unavailable",
  // Addendum §3: a suspended issuer, an unanswered suspension snapshot, a stale resume generation.
  "issuer_suspended", "suspend_unavailable", "generation_conflict",
  // Addendum §4 Git: a push outside the run's own branch (or with a refused capability), a Git LFS path.
  "git_ref_denied", "lfs_unsupported",
] as const;

/** A refusal the gateway writes itself: `{ "error": { "code", "message" } }` and `x-blacksand-refusal: <code>`. */
export class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  /** The refused JSON path or header the caller sent, for the caller only (never recorded): e.g. `.messages[1].role`. */
  readonly field: string | null;
  constructor(status: number, code: string, message: string, field: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

/**
 * Which of `digests` (hex SHA-256 of a provisioned bearer) the `Authorization: Bearer` value hashes to, compared as fixed-length
 * digests in constant time; null for none. Only one Authorization header is accepted.
 */
export function bearerDigestMatch(request: http.IncomingMessage, digests: readonly string[]): number | null {
  const values = request.headersDistinct.authorization;
  if (!values || values.length !== 1) return null;
  const match = /^Bearer ([\x21-\x7e]{32,1024})$/.exec(values[0]!);
  if (!match) return null;
  const presented = createHash("sha256").update(match[1]!, "utf8").digest();
  let found: number | null = null;
  // Every digest is compared, so the time taken does not say which one matched.
  digests.forEach((hex, i) => {
    if (timingSafeEqual(presented, Buffer.from(hex, "hex")) && found === null) found = i;
  });
  return found;
}

/**
 * Read a request body of at most `maxBytes` within `timeoutMs`. An abort of `signal` or the timeout destroys the request at once,
 * even when the caller has gone silent mid-body, and listeners are removed before this returns.
 */
export function readBody(request: http.IncomingMessage, maxBytes: number, timeoutMs: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (error: Refusal | null, body?: Buffer, destroy = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      request.off("data", onData).off("end", onEnd).off("error", onError).off("aborted", onError);
      if (!error) return resolve(body!);
      // A cut run destroys the request at once, even mid-body. A size or time refusal discards the rest of the body instead,
      // so the refusal itself still reaches the caller; the server's request timeout bounds a caller that keeps sending.
      if (destroy) request.destroy();
      else request.resume();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > maxBytes) return finish(new Refusal(413, "payload_too_large", `The request body is larger than ${maxBytes} bytes.`));
      chunks.push(chunk);
    };
    const onEnd = (): void => (signal.aborted ? finish(new Refusal(503, "state_unavailable", "The request was cut.")) : finish(null, Buffer.concat(chunks)));
    const onError = (): void => finish(new Refusal(400, "invalid_request", "The request body was cut off."), undefined, true);
    const onAbort = (): void => finish(signal.reason instanceof Refusal ? signal.reason : new Refusal(403, "run_killed", "The run's work was cut."), undefined, true);
    const timer = setTimeout(() => finish(new Refusal(408, "upload_timeout", "The request body did not arrive in time.")), timeoutMs);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    request.on("data", onData).on("end", onEnd).on("error", onError).on("aborted", onError);
  });
}

export function sendJson(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (response.headersSent || response.destroyed) return;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  // Headers are set on the response (not passed to writeHead) so a finish handler can read them, e.g. the refusal code.
  for (const [name, value] of Object.entries({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": String(Buffer.byteLength(text)), ...headers })) response.setHeader(name, value);
  response.writeHead(status);
  response.end(text);
}

export function sendRefusal(response: http.ServerResponse, refusal: Refusal): void {
  // A refusal ends the connection: nothing the caller sends after it is read.
  sendJson(response, refusal.status, { error: { code: refusal.code, message: refusal.message, ...(refusal.field ? { field: refusal.field } : {}) } }, { "x-blacksand-refusal": refusal.code, connection: "close" });
}
