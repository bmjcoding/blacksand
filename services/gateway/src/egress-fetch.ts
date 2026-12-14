// web_fetch's egress side (addendum v2 §4 web_fetch, egress bullet; fixture `webFetch`): egress binds `fetch` for the gateway only
// and makes one verified HTTPS GET per request. The gateway side (`fetchViaEgress`) is the client the gateway's MCP path calls.
//
// Server (`EgressFetch.handle`, one request per Unix connection, the connection closes after the answer):
// - Only `POST /v1/fetch` (other methods 405 `method_not_allowed`, other paths 404 `not_found`), no Origin (403
//   `origin_forbidden`), a bounded strict JSON body of exactly `{v:1,generation,id,iss,run,deadline,url}`; deadline is the run's
//   integer epoch seconds.
// - Rechecks, independent of the CONNECT lists: a live suspension snapshot (503 `suspend_unavailable`) whose generation equals the
//   request's (503 `suspend_unavailable` otherwise); the egress log healthy (503 `records_unavailable`); a known issuer (403
//   `policy_denied`) that is not suspended (403 `issuer_suspended`); the deadline not passed (401 `expired`); in-flight, per-run and
//   per-issuer per-minute caps (429 `capacity_exceeded`); the URL (names.ts `parseFetchUrl`, 400 `invalid_request`), not an
//   excluded host (403 `policy_denied`), and every resolved address eligible under the §1 public, protected and on-link rules
//   (403 `policy_denied`).
// - Syncs a fetch accept (id only) before the dial, then one GET: Host generated from the URL, `accept-encoding: identity`, no
//   body, no other header, cookie or credential; TLS verified against the URL's name (Node's bundled roots plus the host's system
//   store, or a test's CA); no redirect,
//   retry or second lookup; the address rechecked before the dial and watched while the read lasts.
// - Accepts only a 200 with identity encoding, `text/plain` or `text/html` (charset utf-8 if named), at most `responseBytes` of
//   valid UTF-8; otherwise 502 `upstream_error`, `encoded_response` or `upstream_response_too_large`; out of time 504
//   `upstream_timeout`. Upstream headers and errors are discarded. Answers 200 `{id,text}` and syncs an end with id, bytes, ms and
//   result only (no URL: the gateway keeps the private URL record).
// - Cancelled by the gateway's disconnect, the issuer's suspension (`cancelIssuer`, 403 `issuer_suspended`), the channel closing
//   (`cutAll`) or lost eligibility.
// Where protection ends: a URL can still carry data out within the byte and rate limits, and the text is untrusted: the gateway
// labels, guards and taints it.
import http from "node:http";
import { ID_PATTERN } from "./ed25519-jwt.ts";
import type { EgressLog } from "./egress-log.ts";
import { excluded, type EgressPolicy, type WebFetchConfig } from "./egress-policy.ts";
import { Refusal, readBody, sendJson, sendRefusal } from "./http.ts";
import { parseStrictJson } from "./json.ts";
import { parseFetchUrl } from "./names.ts";
import { type AddressRules, EligibilityWatch, type Resolve, checkedRequest, publicRoots, resolveChecked } from "./transport.ts";

export interface FetchRequest {
  v: 1;
  generation: number;
  id: string;
  iss: string;
  run: string;
  deadline: number;
  url: string;
}

export interface FetchContext {
  policy: EgressPolicy;
  config: WebFetchConfig;
  log: EgressLog;
  resolve: Resolve;
  rules: AddressRules;
  watch: EligibilityWatch;
  /** The live snapshot: null while the channel is closed. */
  snapshot(): { generation: number; suspended: ReadonlySet<string> } | null;
  now: () => number;
  /** Tests only: the CA the stub's certificate chains to. The service trusts Node's bundled roots plus the system store. */
  ca?: Buffer;
  /** Tests only: the host's system store (default `tls.getCACertificates("system")`). */
  systemRoots?: () => readonly string[];
  /** Tests only: the port the stand-in listens on (the URL keeps 443 for Host). */
  port?: number;
}

const TEXT = /^(text\/plain|text\/html)\s*(?:;\s*charset=("?)utf-8\2\s*)?$/i;
const MINUTE = 60_000;

export class EgressFetch {
  readonly #c: FetchContext;
  readonly #inflight = new Set<{ iss: string; abort: (r: Refusal) => void }>();
  /** Accept times in the last minute by `run:<id>` and `iss:<id>`; keys idle for a minute are swept (round 1 A12). */
  readonly #recent = new Map<string, number[]>();
  #sweptAt = Number.NEGATIVE_INFINITY;

  constructor(context: FetchContext) {
    this.#c = context;
  }

  get inflight(): number {
    return this.#inflight.size;
  }

  /** Cancel every fetch of `iss` (suspension). */
  cancelIssuer(iss: string): void {
    for (const f of [...this.#inflight]) if (f.iss === iss) f.abort(new Refusal(403, "issuer_suspended", "The issuer is suspended."));
  }

  /** Cancel every fetch (channel closed, sink failed, shutdown). */
  cutAll(refusal: Refusal): void {
    for (const f of [...this.#inflight]) f.abort(refusal);
  }

  /** How many rate keys are held: bounded by the last minute's callers, never by the installation's history. */
  get trackedKeys(): number {
    return this.#recent.size;
  }

  #rate(key: string, max: number, now: number): boolean {
    // At most once a minute, drop every key with no accept in the last minute (finished runs never come back to prune their own).
    if (now - this.#sweptAt >= MINUTE) {
      this.#sweptAt = now;
      for (const [k, times] of this.#recent) if (!times.some((t) => t > now - MINUTE)) this.#recent.delete(k);
    }
    const times = (this.#recent.get(key) ?? []).filter((t) => t > now - MINUTE);
    this.#recent.set(key, times);
    return times.length < max;
  }

  async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    response.shouldKeepAlive = false;
    const controller = new AbortController();
    const onGone = (): void => controller.abort(new Refusal(499, "cancel", "The gateway went away."));
    response.once("close", () => {
      if (!response.writableFinished) onGone();
    });
    let entry: { iss: string; abort: (r: Refusal) => void } | null = null;
    try {
      const fetched = await this.#serve(request, controller, (iss) => {
        entry = { iss, abort: (r) => controller.abort(r) };
        this.#inflight.add(entry);
      });
      sendJson(response, 200, fetched, { connection: "close" });
    } catch (error) {
      const refusal = controller.signal.reason instanceof Refusal ? controller.signal.reason : error instanceof Refusal ? error : new Refusal(502, "upstream_error", "The page could not be fetched.");
      if (refusal.status !== 499) sendRefusal(response, refusal);
      else response.destroy();
    } finally {
      if (entry) this.#inflight.delete(entry);
    }
  }

  async #serve(request: http.IncomingMessage, controller: AbortController, admit: (iss: string) => void): Promise<{ id: string; text: string }> {
    const c = this.#c;
    if (request.method !== "POST") throw new Refusal(405, "method_not_allowed", "The fetch channel takes POST /v1/fetch only.");
    if (request.url !== "/v1/fetch") throw new Refusal(404, "not_found", "The fetch channel takes POST /v1/fetch only.");
    if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call egress.");
    const snapshot = c.snapshot();
    if (!snapshot) throw new Refusal(503, "suspend_unavailable", "Egress has no live suspension snapshot.");
    if (!c.log.healthy) throw new Refusal(503, "records_unavailable", "Egress cannot record.");
    const body = await readBody(request, c.config.urlBytes + 1024, c.config.totalMs, controller.signal);
    const r = parseRequest(body);
    if (r.generation !== snapshot.generation) throw new Refusal(503, "suspend_unavailable", "The request's generation is not egress's.");
    if (!c.policy.suspend!.paths.has(r.iss)) throw new Refusal(403, "policy_denied", "Unknown issuer.");
    if (snapshot.suspended.has(r.iss)) throw new Refusal(403, "issuer_suspended", "The issuer is suspended.");
    const now = c.now();
    if (r.deadline * 1000 <= now) throw new Refusal(401, "expired", "The run's deadline has passed.");
    if (this.#inflight.size >= c.config.inflight) throw new Refusal(429, "capacity_exceeded", "Too many fetches in flight.");
    if (!this.#rate(`run:${r.run}`, c.config.perRunPerMinute, now) || !this.#rate(`iss:${r.iss}`, c.config.perIssuerPerMinute, now)) throw new Refusal(429, "capacity_exceeded", "Too many fetches this minute.");
    const url = parseFetchUrl(r.url, c.config.urlBytes);
    if (!url) throw new Refusal(400, "invalid_request", "The URL is not a canonical HTTPS URL.");
    if (excluded(c.policy, url.hostname)) throw new Refusal(403, "policy_denied", "That host is excluded.");
    this.#recent.get(`run:${r.run}`)!.push(now);
    this.#recent.get(`iss:${r.iss}`)!.push(now);
    admit(r.iss);
    const deadline = Math.min(r.deadline * 1000, now + c.config.totalMs);
    const timer = setTimeout(() => controller.abort(new Refusal(504, "upstream_timeout", "The page did not arrive in time.")), Math.max(1, deadline - now));
    let ticket;
    try {
      ticket = c.log.accept({ fetch: r.id });
    } catch {
      clearTimeout(timer);
      throw new Refusal(503, "records_unavailable", "Egress cannot record.");
    }
    const started = c.now();
    let bytes = 0;
    let result = "error";
    try {
      let addresses: string[];
      try {
        addresses = await resolveChecked(url.hostname, c.rules, c.resolve, controller.signal);
      } catch {
        controller.signal.throwIfAborted();
        throw new Refusal(403, "policy_denied", "The host did not resolve to an allowed address.");
      }
      const address = addresses[0]!;
      const unwatch = c.watch.watch(address, c.rules, () => controller.abort(new Refusal(403, "policy_denied", "The address stopped being eligible.")));
      try {
        const text = await get(url, address, c, controller.signal, (n) => (bytes = n));
        result = "ok";
        return { id: r.id, text };
      } finally {
        unwatch();
      }
    } catch (error) {
      const refusal = controller.signal.reason instanceof Refusal ? controller.signal.reason : error;
      result = refusal instanceof Refusal ? refusal.code : "error";
      throw refusal;
    } finally {
      clearTimeout(timer);
      try {
        c.log.end(ticket, { fetch: r.id, bytes, ms: c.now() - started, result });
      } catch {
        // The sink's failure closes traffic through its onFail; this answer still goes out.
      }
    }
  }
}

function parseRequest(body: Buffer): FetchRequest {
  let value: unknown;
  try {
    value = parseStrictJson(body, { maxBytes: body.length, maxDepth: 1 });
  } catch {
    throw new Refusal(400, "invalid_request", "The body is not strict JSON.");
  }
  const r = value as Record<string, unknown>;
  const ok = r !== null && typeof r === "object" && !Array.isArray(r) && Object.keys(r).sort().join(",") === "deadline,generation,id,iss,run,url,v"
    && r.v === 1 && Number.isSafeInteger(r.generation) && (r.generation as number) >= 0
    && typeof r.id === "string" && ID_PATTERN.test(r.id) && typeof r.iss === "string" && ID_PATTERN.test(r.iss)
    && typeof r.run === "string" && ID_PATTERN.test(r.run) && Number.isSafeInteger(r.deadline) && (r.deadline as number) > 0 && typeof r.url === "string";
  if (!ok) throw new Refusal(400, "invalid_request", "The body is not {v:1,generation,id,iss,run,deadline,url}.");
  return r as unknown as FetchRequest;
}

/** One GET to `address` for `url`, read within the caps. */
function get(url: URL, address: string, c: FetchContext, signal: AbortSignal, counted: (n: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const target = new URL(url);
    if (c.port) target.port = String(c.port);
    const request = checkedRequest(target, { method: "GET", headers: { host: url.host, "accept-encoding": "identity" }, address, rules: c.rules, timeoutMs: c.policy.limits.connectMs, ca: c.ca ?? publicRoots(c.systemRoots) });
    const fail = (refusal: Refusal): void => {
      signal.removeEventListener("abort", onAbort);
      request.destroy();
      reject(refusal);
    };
    const onAbort = (): void => fail(signal.reason instanceof Refusal ? signal.reason : new Refusal(499, "cancel", "cut"));
    signal.addEventListener("abort", onAbort, { once: true });
    request.on("timeout", () => fail(new Refusal(504, "upstream_timeout", "The page did not connect in time.")));
    request.on("error", () => fail(new Refusal(502, "upstream_error", "The page could not be fetched.")));
    request.on("response", (response) => {
      const encoding = response.headers["content-encoding"];
      const length = response.headers["content-length"];
      if (response.statusCode !== 200) return fail(new Refusal(502, "upstream_error", "The page did not answer 200."));
      if (encoding !== undefined && encoding.toLowerCase() !== "identity") return fail(new Refusal(502, "encoded_response", "The page is encoded."));
      if (!TEXT.test(response.headers["content-type"] ?? "")) return fail(new Refusal(502, "upstream_error", "The page is not UTF-8 text/plain or text/html."));
      if (length !== undefined && Number(length) > c.config.responseBytes) return fail(new Refusal(502, "upstream_response_too_large", "The page is too large."));
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        counted(total);
        if (total > c.config.responseBytes) return fail(new Refusal(502, "upstream_response_too_large", "The page is too large."));
        chunks.push(chunk);
      });
      response.on("error", () => fail(new Refusal(502, "upstream_error", "The page was cut off.")));
      response.on("end", () => {
        signal.removeEventListener("abort", onAbort);
        if (!response.complete) return reject(new Refusal(502, "upstream_error", "The page was cut off."));
        try {
          resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          reject(new Refusal(502, "upstream_error", "The page is not valid UTF-8."));
        }
      });
    });
    request.end();
  });
}

// ---- gateway side ----

/**
 * The gateway's call to egress's fetch channel: one POST per connection to `socket`, bounded by `timeoutMs` and `signal`. Resolves
 * `{id,text}` (the id checked); an egress refusal comes back as a Refusal with egress's status and code; an unreachable channel or
 * a malformed answer is 502 `upstream_error`, running out of time 504 `upstream_timeout`.
 */
export function fetchViaEgress(o: { socket: string; request: Omit<FetchRequest, "v">; timeoutMs: number; signal: AbortSignal; maxResponseBytes: number }): Promise<{ id: string; text: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ v: 1, ...o.request });
    let settled = false;
    const finish = (error: Refusal | null, value?: { id: string; text: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal.removeEventListener("abort", onAbort);
      request.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const request = http.request({ socketPath: o.socket, method: "POST", path: "/v1/fetch", agent: false, headers: { host: "egress", "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
    const onAbort = (): void => finish(o.signal.reason instanceof Refusal ? o.signal.reason : new Refusal(499, "cancel", "cut"));
    const timer = setTimeout(() => finish(new Refusal(504, "upstream_timeout", "The fetch did not finish in time.")), o.timeoutMs);
    if (o.signal.aborted) return onAbort();
    o.signal.addEventListener("abort", onAbort, { once: true });
    request.on("error", () => finish(new Refusal(502, "upstream_error", "The fetch channel is unreachable.")));
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > o.maxResponseBytes) return finish(new Refusal(502, "upstream_response_too_large", "The fetch answer is too large."));
        chunks.push(chunk);
      });
      response.on("error", () => finish(new Refusal(502, "upstream_error", "The fetch answer was cut off.")));
      response.on("end", () => {
        const code = response.headers["x-blacksand-refusal"];
        if (response.statusCode !== 200) {
          const known = typeof code === "string" && /^[a-z_-]{1,64}$/.test(code);
          return finish(new Refusal(known ? response.statusCode! : 502, known ? code : "upstream_error", "Egress refused the fetch."));
        }
        let value: unknown;
        try {
          value = parseStrictJson(Buffer.concat(chunks), { maxBytes: o.maxResponseBytes, maxDepth: 1 });
        } catch {
          return finish(new Refusal(502, "upstream_error", "The fetch answer is not strict JSON."));
        }
        const v = value as Record<string, unknown>;
        if (v === null || typeof v !== "object" || Array.isArray(v) || Object.keys(v).sort().join(",") !== "id,text" || v.id !== o.request.id || typeof v.text !== "string") {
          return finish(new Refusal(502, "upstream_error", "The fetch answer is not {id,text}."));
        }
        finish(null, { id: v.id as string, text: v.text as string });
      });
    });
    request.end(body);
  });
}
