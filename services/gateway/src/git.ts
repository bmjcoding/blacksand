// Git smart HTTP through the gateway (addendum v2 §4 "Git smart HTTP · C1", G:283–342): a run reads and pushes one reviewed
// repository with the run key as its Basic password, and the gateway adds a forge token it holds; the sandbox never sees one.
//
// Order for every request (server.ts has matched the data path and checked the Serve login):
//  1. Git on, an exact route (`git-protocol.ts`), framing: identity bodies only, except one `Content-Encoding: gzip` passed through
//     unchanged on the exact upload-pack POST;
//  2. canonical `Authorization: Basic run:<runKey>` (else 401 `unauthorized` with a Basic challenge, which makes Git call its
//     credential helper), bound to this path through the run registry (§2) every time;
//  3. the repository is reviewed in policy and the run's effective grant gives at least the service's permission;
//  4. charge `calls` and durable `gitCalls` (discovery and probes included), before any body is read;
//  5. a receive-pack POST: read and check the push prefix (one command for `refs/heads/agent/<runId>`, approved capabilities, then
//     PACK, or the exact flush-only probe) before anything is dispatched;
//  6. sync the accept (repository, service; for a push its ref and new commit), get a token from custody (`git-custody.ts`), recheck
//     authority, and dispatch to the policy's exact `<origin>/<owner>/<name>.git` with rebuilt auth;
//  7. the reply: no redirect, status and content type only; the receive-pack advertisement rewritten; the body guarded for the
//     token, bounded in bytes, idle and total time; sync `end`. A push cut after dispatch ends `unknown`: no retry.
// Where its protection ends: the pack is streamed unparsed within `maxPushBytes`; upload-pack reads the whole repository (read
// access is to all of it). The forge's own rule on `main` is the hard boundary if this reader is wrong.

import type http from "node:http";
import { PassThrough, Transform, type TransformCallback } from "node:stream";

import type { Gateway } from "./context.ts";
import type { GitCustody } from "./git-custody.ts";
import { PUSH_PREFIX_BYTES, gitRoute, pushReport, readPushPrefix, stripReceiveAdvertisement, type GitRoute } from "./git-protocol.ts";
import { guarded } from "./guard.ts";
import { Refusal, sendRefusal } from "./http.ts";
import { refusalOf, resultOf } from "./mcp.ts";
import type { GitConfig, GitRepositoryConfig } from "./policy.ts";
import type { Attempt, Run } from "./runs.ts";
import { exchange } from "./upstream.ts";

export const BASIC_CHALLENGE = 'Basic realm="blacksand-git"';
const RANK = { read: 1, write: 2 } as const;
const UPSTREAM_PASS = ["content-type", "accept", "git-protocol"] as const;

/** 401 with the Basic challenge Git answers by calling its credential helper. */
const challenge = (): Refusal => Object.assign(new Refusal(401, "unauthorized", "Git needs the run's Basic credential."), { challenge: BASIC_CHALLENGE });

/** The run key from exactly one canonical `Basic base64("run:" + key)` header, or null. */
export function basicRunKey(values: readonly string[] | undefined): string | null {
  if (!values || values.length !== 1) return null;
  const m = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(values[0]!);
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, "base64");
  if (decoded.toString("base64") !== m[1]) return null; // canonical encoding only
  const text = decoded.toString("latin1");
  const k = /^run:([0-9a-f]{64})$/.exec(text);
  return k ? k[1]! : null;
}

/**
 * Framing for a Git request (in place of the data plane's identity-only rule): no browser Origin, chunked or a length, and a
 * content coding only as one `gzip` on the exact upload-pack POST, passed through unchanged.
 */
export function gitFraming(request: http.IncomingMessage, route: GitRoute): void {
  if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call the gateway.");
  const raw = request.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
  const count = (name: string): number => raw.filter((n) => n === name).length;
  if (count("content-type") > 1 || count("authorization") > 1) throw new Refusal(400, "invalid_request", "A header is repeated.");
  const transfer = request.headers["transfer-encoding"];
  if (count("transfer-encoding") > 1 || (transfer !== undefined && !/^chunked$/i.test(String(transfer).trim()))) throw new Refusal(415, "encoded_request", "Only chunked transfer coding is taken.");
  const coding = request.headers["content-encoding"];
  if (coding === undefined || /^identity$/i.test(String(coding).trim())) return;
  const gzipOk = route.kind === "rpc" && route.service === "git-upload-pack" && count("content-encoding") === 1 && String(coding) === "gzip";
  if (!gzipOk) throw new Refusal(415, "encoded_request", "Only an upload-pack request may be gzip coded.");
}

/** Counts request bytes past the prefix and fails the stream once they pass `max`. */
class Bounded extends Transform {
  #total: number;
  readonly #max: number;
  constructor(max: number, already: number) {
    super();
    this.#max = max;
    this.#total = already;
  }
  override _transform(chunk: Buffer, _e: BufferEncoding, done: TransformCallback): void {
    this.#total += chunk.length;
    if (this.#total > this.#max) return done(new Refusal(413, "payload_too_large", "The push is larger than the repository allows."));
    done(null, chunk);
  }
}

/** Read the push prefix from `request` without consuming the rest: the bytes read so far and the decision. */
function readPrefix(request: http.IncomingMessage, runId: string, signal: AbortSignal, idleMs: number): Promise<{ head: Buffer; decision: ReturnType<typeof readPushPrefix> }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    let idle = setTimeout(() => finish(new Refusal(408, "upload_timeout", "The push did not arrive in time.")), idleMs);
    const finish = (error: Refusal | null, decision?: ReturnType<typeof readPushPrefix>): void => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      request.off("data", onData).off("end", onEnd).off("error", onError);
      signal.removeEventListener("abort", onAbort);
      request.pause();
      if (error) reject(error);
      else resolve({ head: Buffer.concat(chunks), decision: decision! });
    };
    const decide = (ended: boolean): void => {
      const decision = readPushPrefix(Buffer.concat(chunks), ended, runId);
      if (decision.kind !== "more") finish(null, decision);
      else if (ended) finish(null, { kind: "refused", code: "invalid_request", why: "the push prefix is cut" });
    };
    const onData = (chunk: Buffer): void => {
      clearTimeout(idle);
      idle = setTimeout(() => finish(new Refusal(408, "upload_timeout", "The push did not arrive in time.")), idleMs);
      chunks.push(chunk);
      size += chunk.length;
      decide(false);
      if (!done && size >= PUSH_PREFIX_BYTES) finish(null, { kind: "refused", code: "invalid_request", why: "the push prefix is too long" });
    };
    const onEnd = (): void => decide(true);
    const onError = (): void => finish(new Refusal(400, "invalid_request", "The push was cut off."));
    const onAbort = (): void => finish(signal.reason instanceof Refusal ? signal.reason : new Refusal(499, "cancel", "cut"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    request.on("data", onData).on("end", onEnd).on("error", onError);
  });
}

export interface GitDeps {
  gw: Gateway;
  custody: GitCustody;
  /** The data path the request arrived on (addendum §2): the run key must belong to an issuer of this path. */
  path: string;
  /** Take one of the run's in-flight slots (and count its connection), as every data request does (server.ts); returns the release. */
  occupy: (run: Run) => () => void;
}

export async function handleGit(d: GitDeps, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
  const { gw } = d;
  const git = gw.policy.git;
  const controller = new AbortController();
  const gone = (): void => {
    if (!response.writableFinished) controller.abort(new Refusal(499, "cancel", "The caller went away."));
  };
  response.on("close", gone);
  let run: Run | null = null;
  let attempt: Attempt | null = null;
  let dispatched = false;
  let untrack = (): void => {};
  let release = (): void => {};
  let deadline: NodeJS.Timeout | undefined;
  const started = gw.now();
  try {
    if (!git) throw new Refusal(404, "not_found", "Git is off on this gateway.");
    if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call the gateway.");
    const route = gitRoute(request.method ?? "", request.url ?? "");
    if (route === "not_found") throw new Refusal(404, "not_found", "Not a Git route.");
    if (route === "lfs_unsupported") throw new Refusal(404, "lfs_unsupported", "Git LFS is not supported.");
    if (route === "method_not_allowed") throw new Refusal(405, "method_not_allowed", "Not a method this Git route takes.");
    gitFraming(request, route);
    const key = basicRunKey(request.headersDistinct.authorization);
    if (!key) throw challenge();
    run = gw.runs.byRunKey(key, d.path);
    const live = run;
    // The run's in-flight and connection caps hold for Git as for every data request (round 1 N4).
    release = d.occupy(live);
    // Charged before anything about the repository is disclosed: an unknown or ungranted repository costs a call too.
    if (!gw.runs.charge(live, "gitCalls")) throw new Refusal(429, "budget_exhausted", "The run's Git budget is spent.");
    // One absolute bound for the whole exchange: the push prefix, the mint, the forge's head and every byte of its reply (A8).
    deadline = setTimeout(() => controller.abort(new Refusal(504, "upstream_timeout", "The Git exchange ran past its time bound.")), git.limits.totalMs);
    const repo = git.repositories.get(route.repo);
    if (!repo) throw new Refusal(404, "not_found", "Not a reviewed repository.");
    const grantOf = (r: Run): number => RANK[r.effective!.grants.repos[route.repo] as "read" | "write"] ?? 0;
    if (grantOf(live) < RANK[route.permission]) throw new Refusal(403, "policy_denied", "The run is not granted that repository access.");
    untrack = live.track({ abort: (reason) => controller.abort(reason), allowed: (e) => (RANK[e.grants.repos[route.repo] as "read" | "write"] ?? 0) >= RANK[route.permission] });
    const recheck = (): void => {
      gw.runs.assertLive(live);
      if (gw.issuers.blocked(live.iss)) throw new Refusal(403, "issuer_suspended", "The run's issuer is suspended.");
      controller.signal.throwIfAborted();
      if (grantOf(live) < RANK[route.permission]) throw new Refusal(403, "policy_denied", "A renewal narrowed the run past this repository.");
    };

    let body: GitBody | null = null;
    const fields: Record<string, unknown> & { operation: string; opKind: string } = { operation: `git.${route.service}.${route.kind}`, opKind: "git", repo: route.repo };
    // A declared length over the repository's cap is answered before any of the body is read (N5).
    if (route.kind === "rpc" && Number(request.headers["content-length"] ?? 0) > repo.maxPushBytes) throw new Refusal(413, "payload_too_large", "The request is larger than the repository allows.");
    let sideBand = false;
    let pushedRef: string | null = null;
    if (route.kind === "rpc" && route.service === "git-receive-pack") {
      const { head, decision } = await readPrefix(request, live.runId, controller.signal, gw.policy.capacity.idleMs);
      if (decision.kind === "refused") throw new Refusal(decision.code === "git_ref_denied" ? 403 : 400, decision.code, `The push was refused: ${decision.why}.`);
      if (decision.kind === "push") {
        Object.assign(fields, { ref: decision.ref, commit: decision.newId });
        pushedRef = decision.ref;
        sideBand = decision.capabilities.includes("side-band-64k");
      } else fields.probe = true;
      if (head.length > repo.maxPushBytes) throw new Refusal(413, "payload_too_large", "The push is larger than the repository allows.");
      body = streamedBody(request, head, repo, decision.kind === "probe", controller);
    } else if (route.kind === "rpc") body = streamedBody(request, Buffer.alloc(0), repo, false, controller);
    recheck();
    attempt = gw.runs.accept(live, "call", fields, { inputBytes: 0, outputTokens: null, model: false });
    const token = await d.custody.token({ key: repo.key, id: repo.id, fullName: repo.fullName, label: repo.label }, route.permission, { signal: controller.signal, live: recheck });
    recheck();
    dispatched = true;
    await relay(gw, git, repo, route, request, response, body, token, controller.signal, recheck, attempt, started, pushedRef ? { ref: pushedRef, sideBand } : null);
  } catch (error) {
    const refusal = controller.signal.aborted && controller.signal.reason instanceof Refusal ? controller.signal.reason : error instanceof Refusal ? error : refusalOf(error);
    try {
      if (attempt) attempt.end(resultOf(refusal), { refusal: refusal.code, elapsed_ms: gw.now() - started, ...(dispatched ? { outcome: "unknown" } : {}) });
      else if (run && refusal.status !== 499) gw.runs.deny(run, refusal.code, refusal.status, "git");
    } catch {
      // The record could not be written: the caller still gets a refusal, never a silent pass.
    }
    if (!response.headersSent && !response.destroyed) {
      const challengeHeader = (refusal as Refusal & { challenge?: string }).challenge;
      if (challengeHeader) response.setHeader("www-authenticate", challengeHeader);
      sendRefusal(response, refusal);
    } else response.destroy();
  } finally {
    clearTimeout(deadline);
    response.off("close", gone);
    untrack();
    release();
  }
}

/** A request body for the forge, and the call that starts reading the caller's request into it. */
interface GitBody { stream: PassThrough; start: () => void }

/** The request body to dispatch: the already-read prefix, then the rest of the request, bounded; a probe is its four bytes. */
function streamedBody(request: http.IncomingMessage, head: Buffer, repo: Pick<GitRepositoryConfig, "maxPushBytes">, probe: boolean, controller: AbortController): GitBody {
  const out = new PassThrough();
  // Its errors are the exchange's (upstream.ts listens once it owns the stream); this handler keeps an error raised before then,
  // or after the exchange settled, from being an unhandled 'error' event that would end the process (round 2 N1).
  out.on("error", () => {});
  out.write(head);
  if (probe) {
    out.end();
    return { stream: out, start: () => {} };
  }
  const bounded = new Bounded(repo.maxPushBytes, head.length);
  // Over the cap mid-stream: the whole exchange is cut with 413 (the abort reason is what the caller and the record read), not
  // left to surface as an upstream failure (N5).
  bounded.on("error", (error) => (controller.abort(error), out.destroy(error)));
  // The request is read only once the upstream exchange owns the body (called from its last check before sending).
  return { stream: out, start: () => (request.pipe(bounded).pipe(out), request.resume()) };
}

async function relay(
  gw: Gateway, git: GitConfig, repo: GitRepositoryConfig, route: GitRoute, request: http.IncomingMessage, response: http.ServerResponse,
  body: GitBody | null, token: string, signal: AbortSignal, recheck: () => void, attempt: Attempt, started: number,
  push: { ref: string; sideBand: boolean } | null,
): Promise<void> {
  const url = new URL(route.kind === "refs" ? `${repo.origin}/info/refs?service=${route.service}` : `${repo.origin}/${route.service}`);
  const headers: http.OutgoingHttpHeaders = {
    host: url.host,
    authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    "accept-encoding": "identity",
    "user-agent": "blacksand-gateway",
  };
  for (const name of UPSTREAM_PASS) {
    const v = request.headers[name];
    if (typeof v === "string" && /^[\x20-\x7e]{1,256}$/.test(v)) headers[name] = v;
  }
  if (route.kind === "rpc") {
    headers["transfer-encoding"] = "chunked";
    if (request.headers["content-encoding"] === "gzip") headers["content-encoding"] = "gzip";
  }
  const { response: answer } = await exchange(url, {
    method: route.kind === "refs" ? "GET" : "POST", headers, body: body?.stream ?? null, rules: gw.rules.public, resolve: gw.resolve, signal,
    ca: gw.upstreamCa ?? undefined, connectMs: gw.policy.capacity.connectMs, totalMs: Math.max(1, started + git.limits.totalMs - gw.now()), beforeSend: () => (recheck(), body?.start()),
  });
  const status = answer.statusCode ?? 502;
  if (status >= 300 && status < 400) throw (answer.destroy(), new Refusal(502, "upstream_error", "The forge answered with a redirect."));
  const contentType = typeof answer.headers["content-type"] === "string" ? answer.headers["content-type"] : "application/octet-stream";
  const scan = guarded([token]);
  const bytes = { n: 0 };
  // The receive-pack advertisement is rewritten whole (it is small); everything else streams, guarded for the token.
  if (route.kind === "refs" && route.service === "git-receive-pack" && status === 200) {
    const whole = await collect(answer, git.limits.responseBytes, git.limits.idleMs, signal);
    const stripped = stripReceiveAdvertisement(whole.subarray(whole.indexOf("0000") + 4));
    const serviceLine = whole.subarray(0, whole.indexOf("0000") + 4);
    if (!stripped || serviceLine.length === 0) throw new Refusal(502, "upstream_error", "The forge's push advertisement is malformed.");
    const out = await guardAll(Buffer.concat([serviceLine, stripped]), [token]);
    recheck();
    attempt.end("ok", { status, bytes_down: out.length, elapsed_ms: gw.now() - started });
    response.writeHead(status, { "content-type": contentType, "cache-control": "no-store", "content-length": String(out.length) });
    return void response.end(out);
  }
  // A push's reply is read whole (it is small: report status and progress) so the record says what the forge did with the ref,
  // not only that it answered (A1): `ok`, `rejected` (unpack failure or `ng`) or `unknown`.
  if (push && status === 200) {
    const whole = await collect(answer, git.limits.responseBytes, git.limits.idleMs, signal);
    const out = await guardAll(whole, [token]);
    recheck();
    const result = pushReport(whole, push.ref, push.sideBand);
    attempt.end(result === "ok" ? "ok" : "error", { status, bytes_down: out.length, elapsed_ms: gw.now() - started, push: result, ...(result === "unknown" ? { outcome: "unknown" } : {}) });
    response.writeHead(status, { "content-type": contentType, "cache-control": "no-store", "content-length": String(out.length) });
    return void response.end(out);
  }
  recheck();
  response.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  await new Promise<void>((resolve, reject) => {
    let idle = setTimeout(() => fail(new Refusal(504, "upstream_timeout", "The forge went silent.")), git.limits.idleMs);
    let finished = false;
    const fail = (refusal: Refusal): void => {
      if (finished) return;
      finished = true;
      clearTimeout(idle);
      answer.destroy();
      scan.destroy();
      reject(refusal);
    };
    answer.on("data", (chunk: Buffer) => {
      clearTimeout(idle);
      idle = setTimeout(() => fail(new Refusal(504, "upstream_timeout", "The forge went silent.")), git.limits.idleMs);
      bytes.n += chunk.length;
      if (bytes.n > git.limits.responseBytes) return fail(new Refusal(502, "upstream_response_too_large", "The forge's reply is larger than the gateway passes on."));
      if (!scan.write(chunk)) answer.pause();
    });
    scan.on("drain", () => answer.resume());
    answer.on("end", () => scan.end());
    answer.on("error", () => fail(new Refusal(502, "upstream_error", "The forge's reply was cut.")));
    answer.on("aborted", () => fail(new Refusal(502, "upstream_error", "The forge's reply was cut.")));
    scan.on("error", (error) => fail(refusalOf(error)));
    scan.on("data", (chunk: Buffer) => response.write(chunk));
    scan.on("end", () => {
      if (finished) return;
      finished = true;
      clearTimeout(idle);
      try {
        attempt.end(status >= 200 && status < 300 ? "ok" : "error", { status, bytes_down: bytes.n, elapsed_ms: gw.now() - started });
      } catch (error) {
        return reject(error);
      }
      response.end();
      resolve();
    });
    signal.addEventListener("abort", () => fail(signal.reason instanceof Refusal ? signal.reason : new Refusal(499, "cancel", "cut")), { once: true });
  });
}

function collect(answer: http.IncomingMessage, max: number, idleMs: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let idle = setTimeout(() => done(new Refusal(504, "upstream_timeout", "The forge went silent.")), idleMs);
    let settled = false;
    const done = (error: Refusal | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      if (error) (answer.destroy(), reject(error));
      else resolve(Buffer.concat(chunks));
    };
    answer.on("data", (c: Buffer) => {
      clearTimeout(idle);
      idle = setTimeout(() => done(new Refusal(504, "upstream_timeout", "The forge went silent.")), idleMs);
      total += c.length;
      if (total > max) return done(new Refusal(502, "upstream_response_too_large", "The forge's reply is too large."));
      chunks.push(c);
    });
    answer.on("end", () => done(null));
    answer.on("error", () => done(new Refusal(502, "upstream_error", "The forge's reply was cut.")));
    signal.addEventListener("abort", () => done(signal.reason instanceof Refusal ? signal.reason : new Refusal(499, "cancel", "cut")), { once: true });
  });
}

async function guardAll(bytes: Buffer, secrets: string[]): Promise<Buffer> {
  const out: Buffer[] = [];
  const scan = guarded(secrets);
  await new Promise<void>((resolve, reject) => {
    scan.on("data", (c: Buffer) => out.push(c));
    scan.on("end", () => resolve());
    scan.on("error", (e) => reject(refusalOf(e)));
    scan.end(bytes);
  });
  return Buffer.concat(out);
}
