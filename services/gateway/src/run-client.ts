// The client side of a run's control plane (addendum v2 §5; S §2.2), shared by the Kubernetes runner (K/run.ts) and the local
// signer (signer.ts): sign the run's Ed25519 JWT, admit it with a full PUT, renew it, reattach it, and close it.
//
//   PUT    /control/v1/runs/:runId   {token,runKeySha256,deadline,delegations} → {runId,sessionId,leaseExpiresAt,policySha256,imageDigest}
//   DELETE /control/v1/runs/:runId   → {receipt}; a repeat returns the same
//
// What it guarantees the caller:
// - Every PUT carries a freshly signed token whose integer `iat` is higher than any this run sent before, a new `jti`, and
//   `exp ≤ min(iat + 600, deadline)`. None is signed at or past the deadline.
// - A PUT that got no answer (the socket failed, or the call timed out) is uncertain: the next `put()` re-sends the very same bytes
//   while that token is still valid, so the gateway either already holds it (and answers its prior success) or takes it now.
//   Only an answered PUT, or an expired token, lets a new one be signed.
// - An answer is accepted only when it is the full ACK: exactly those five fields, this run and session, a lease inside the
//   token's lifetime, and the pinned policy and image digests. A pin mismatch is `PinMismatch`, on every admission and renewal.
// - `admitRetrying` is the first admission: a PUT that got no answer is sent again (the same bytes, through the same session) a
//   bounded number of times, never past a refusal or the caller's cancellation. The caller closes the run if it still throws.
// - `renewLoop` is one timer per run every 240 s, answering `401 run_unknown` (a gateway that restarted) with a full PUT at once.
//
// The transport: TLS on a Unix socket or TCP, verified against a CA file for a fixed server name, bearer in `Authorization`.
// Plain HTTP exists only for the Kubernetes runner's Unix-socket test shape (K/gateway.ts `unix:`); the signer never uses it.
//
// Where protection ends: this trusts the gateway's answers once its certificate verifies. The signing key is the caller's to
// keep (runner-only file, signer-only file); whoever holds it can sign within the issuer's ceiling until it is rotated out.
import * as http from "node:http";
import * as https from "node:https";
import { checkServerIdentity } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";

import { ID_PATTERN, MAX_TOKEN_SECONDS, type Ed25519Authority, type RunGrants, type RunLimits } from "./ed25519-jwt.ts";

/** An answer from the gateway that refuses or is not what was asked. `refusal` is its `x-blacksand-refusal` code, if any. */
export class ControlError extends Error {
  readonly status: number;
  readonly refusal: string | null;
  constructor(status: number, refusal: string | null, message: string) {
    super(message);
    this.name = "ControlError";
    this.status = status;
    this.refusal = refusal;
  }
}

/** The gateway's ACK names another policy or image than the pins: the run must not go on. */
export class PinMismatch extends ControlError {
  constructor(message: string) {
    super(200, "pin_mismatch", message);
    this.name = "PinMismatch";
  }
}

/** A call that got no answer: the bytes may or may not have reached the gateway. */
export class Unanswered extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unanswered";
  }
}

export interface ControlAnswer {
  status: number;
  refusal: string | null;
  body: unknown;
}

/** One control call. A Buffer body is sent byte for byte; anything else is JSON-encoded. */
export type ControlClient = (method: "PUT" | "DELETE" | "GET", target: string, body?: unknown, signal?: AbortSignal) => Promise<ControlAnswer>;

export interface ControlEndpoint {
  /** A Unix socket path; or null to dial `host()` on `port` over TCP. */
  socketPath: string | null;
  /** The TCP host for each call (read every call, so a moved gateway is followed); null when there is none to dial. */
  host?: () => string | null;
  port?: number;
  /** TLS verified for `serverName` against `ca`. null is plain HTTP: the Kubernetes runner's Unix-socket test shape only. */
  tls: { ca: Buffer | string; serverName: string } | null;
  /** The issuer's control bearer. */
  bearer: string;
  /** Per call (default 30 s). */
  timeoutMs?: number;
  /** Largest answer read (default 16 MiB: a receipt page). */
  maxAnswerBytes?: number;
}

const BEARER = /^[\x21-\x7e]{32,512}$/;

/** A control client over TLS (or, for the runner's test shape, plain HTTP) to `endpoint`. Nothing is sent until it is called. */
export function controlClient(endpoint: ControlEndpoint): ControlClient {
  if (!BEARER.test(endpoint.bearer)) throw new Error("the control bearer isn't one bearer (32-512 printable characters)");
  const timeoutMs = endpoint.timeoutMs ?? 30_000;
  const maxAnswer = endpoint.maxAnswerBytes ?? 16 * 1024 * 1024;
  const { tls } = endpoint;
  return (method, target, body, signal) =>
    new Promise((resolve, reject) => {
      const host = endpoint.socketPath === null ? (endpoint.host?.() ?? null) : null;
      if (endpoint.socketPath === null && !host) return reject(new Unanswered("no checked gateway Pod address to reach control at"));
      const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const headers: Record<string, string> = { authorization: `Bearer ${endpoint.bearer}`, accept: "application/json", ...(data ? { "content-type": "application/json", "content-length": String(data.length) } : {}) };
      const where = endpoint.socketPath === null ? { host: host!, port: endpoint.port } : { socketPath: endpoint.socketPath };
      const options = { method, path: target, headers, timeout: timeoutMs, agent: false as const, ...where, ...(signal ? { signal } : {}) };
      // The certificate must be the gateway's for its fixed name, whatever address or socket was dialed.
      const req = tls
        ? https.request({ ...options, ca: tls.ca, servername: tls.serverName, checkServerIdentity: (_host, cert) => checkServerIdentity(tls.serverName, cert) })
        : http.request(options);
      let answered = false;
      // No verified answer in time, before or after the head: unanswered (round 3 A3-2, N3-2).
      req.on("timeout", () => req.destroy(new Unanswered("the gateway's control endpoint didn't answer in time")));
      req.on("error", (error) => reject(answered || signal?.aborted ? error : new Unanswered(error.message)));
      req.on("response", (res) => {
        answered = true;
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxAnswer) req.destroy(new Error("the gateway's answer is too large"));
          else chunks.push(chunk);
        });
        // The answer was cut after its head (a reset mid-ACK): nothing verified arrived, so the PUT may or may not hold. That is
        // unanswered, as a reset before the head is (round 2 F2, N5); a cut the caller made itself stays its own error.
        res.on("error", (error) => reject(signal?.aborted ? error : new Unanswered(error.message)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          const refusal = res.headers["x-blacksand-refusal"];
          resolve({ status: res.statusCode ?? 0, refusal: typeof refusal === "string" ? refusal : null, body: parsed });
        });
      });
      req.end(data ?? undefined);
    });
}

export const runPath = (runId: string): string => {
  if (!ID_PATTERN.test(runId)) throw new Error(`run ID ${JSON.stringify(runId)} isn't an ID`);
  return `/control/v1/runs/${runId}`;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const refused = (what: string, a: ControlAnswer): ControlError => new ControlError(a.status, a.refusal, `${what}: the gateway answered ${a.status}${a.refusal ? ` ${a.refusal}` : ""}`);

export interface AdmitBody {
  token: string;
  runKeySha256: string;
  deadline: number;
  /** Endpoint name → the user's JWT for it. */
  delegations: Record<string, string>;
}

export interface Admitted {
  runId: string;
  sessionId: string;
  leaseExpiresAt: string;
  policySha256: string;
  imageDigest: string;
}

const ACK_KEYS = "imageDigest,leaseExpiresAt,policySha256,runId,sessionId";

/** PUT: admit the run, or renew it (always the full body). The answer must be exactly the ACK's five fields, for this run. */
export async function admit(client: ControlClient, runId: string, body: AdmitBody | Buffer, signal?: AbortSignal): Promise<Admitted> {
  const a = await client("PUT", runPath(runId), body, signal);
  const b = a.body;
  if (a.status !== 200 || !isObject(b)) throw refused(`admitting run ${runId}`, a);
  if (Object.keys(b).sort().join(",") !== ACK_KEYS || b.runId !== runId || typeof b.sessionId !== "string" || typeof b.leaseExpiresAt !== "string" || typeof b.policySha256 !== "string" || typeof b.imageDigest !== "string") {
    throw new ControlError(a.status, null, `admitting run ${runId}: the gateway's answer is malformed`);
  }
  return { runId, sessionId: b.sessionId, leaseExpiresAt: b.leaseExpiresAt, policySha256: b.policySha256, imageDigest: b.imageDigest };
}

/** DELETE: close the run (the gateway drains it and freezes its receipt). A repeat returns the same receipt. */
export async function close(client: ControlClient, runId: string, signal?: AbortSignal): Promise<{ receipt: Record<string, unknown> }> {
  const a = await client("DELETE", runPath(runId), undefined, signal);
  if (a.status !== 200 || !isObject(a.body) || !isObject(a.body.receipt)) throw refused(`closing run ${runId}`, a);
  return { receipt: a.body.receipt };
}

/** What one run is: fixed for its whole life, so every PUT keeps the gateway's immutable binding. */
export interface RunBinding {
  runId: string;
  sessionId: string;
  /** Absolute end, integer epoch seconds (the run ID embeds it). */
  deadline: number;
  subject: string;
  grants: RunGrants;
  limits?: Partial<RunLimits>;
  runKeySha256: string;
  delegations: Record<string, string>;
}

/** The release's pins the gateway must report on every ACK: its policy bytes' SHA-256 and `sha256:<hex>` image digest. */
export interface Pins {
  policySha256: string;
  imageDigest: string;
}

export interface RunSession {
  /** Admit, renew or reattach: a full PUT (the uncertain one again while valid), its ACK verified. */
  put(signal?: AbortSignal): Promise<Admitted>;
  /** DELETE the run. */
  close(signal?: AbortSignal): Promise<{ receipt: Record<string, unknown> }>;
  /** The token of the last verified ACK, and the lease it reported (null before the first). */
  readonly token: string | null;
  readonly leaseExpiresAt: string | null;
  /** The highest `iat` signed so far (0 before the first). */
  readonly lastIat: number;
  /** The `iat` of the token the last verified ACK took (0 before the first): renewals are due 240 s after it. */
  readonly ackedIat: number;
  /** The last PUT got no answer, and its bytes are kept for the next `put()`. */
  readonly uncertain: boolean;
}

/** A run's control session: one binding, one signer, increasing issuance, verified ACKs. */
export function runSession(o: { client: ControlClient; authority: Ed25519Authority; binding: RunBinding; pins: Pins; now(): number }): RunSession {
  const { binding, pins } = o;
  let lastIat = 0;
  let ackedIat = 0;
  let token: string | null = null;
  let lease: string | null = null;
  /** The last PUT that got no answer, kept to re-send byte for byte while its token is valid. */
  let pending: { bytes: Buffer; token: string; iat: number; exp: number } | null = null;

  const sign = (nowSeconds: number) => {
    const iat = Math.max(nowSeconds, lastIat + 1);
    if (iat >= binding.deadline) throw new Error("the run reached its deadline");
    const signed = o.authority.sign({
      runId: binding.runId, sessionId: binding.sessionId, deadline: binding.deadline, subject: binding.subject, grants: binding.grants,
      ...(binding.limits === undefined ? {} : { limits: binding.limits }), ttlSeconds: MAX_TOKEN_SECONDS, nowSeconds: iat,
    });
    lastIat = iat;
    const body: AdmitBody = { token: signed, runKeySha256: binding.runKeySha256, deadline: binding.deadline, delegations: binding.delegations };
    return { bytes: Buffer.from(JSON.stringify(body)), token: signed, iat, exp: Math.min(iat + MAX_TOKEN_SECONDS, binding.deadline) };
  };

  return {
    get token() {
      return token;
    },
    get leaseExpiresAt() {
      return lease;
    },
    get lastIat() {
      return lastIat;
    },
    get ackedIat() {
      return ackedIat;
    },
    get uncertain() {
      return pending !== null;
    },
    async put(signal) {
      const nowMs = o.now();
      const attempt = pending && pending.exp * 1000 > nowMs ? pending : sign(Math.floor(nowMs / 1000));
      pending = null;
      let answer: Admitted;
      try {
        answer = await admit(o.client, binding.runId, attempt.bytes, signal);
      } catch (error) {
        // Unanswered: the gateway may hold it. Keep the bytes for the next attempt; never sign over an uncertain PUT.
        // One classification with the retry (admitRetrying, renewLoop): `isUnanswered` keeps the bytes for the same PUT again.
        if (isUnanswered(error)) pending = attempt;
        throw error;
      }
      checkAck(answer, binding, pins, attempt.exp, o.now());
      token = attempt.token;
      ackedIat = attempt.iat;
      lease = answer.leaseExpiresAt;
      return answer;
    },
    close: (signal) => close(o.client, binding.runId, signal),
  };
}

/** The full ACK (its exact fields are checked by `admit`), or a throw: this run and session, a lease inside the token, both pins. */
export function checkAck(answer: Admitted, binding: Pick<RunBinding, "runId" | "sessionId">, pins: Pins, exp: number, nowMs: number): void {
  if (answer.runId !== binding.runId || answer.sessionId !== binding.sessionId) throw new ControlError(200, null, "the gateway admitted the run under another session");
  const leaseMs = Date.parse(answer.leaseExpiresAt);
  if (!Number.isFinite(leaseMs) || new Date(leaseMs).toISOString() !== answer.leaseExpiresAt) throw new ControlError(200, null, "the gateway's lease isn't an ISO time");
  if (leaseMs > exp * 1000 || leaseMs <= nowMs) throw new ControlError(200, null, "the gateway's lease isn't inside the token's lifetime");
  if (answer.policySha256 !== pins.policySha256) throw new PinMismatch("the gateway's loaded policy isn't the pinned one");
  if (answer.imageDigest !== pins.imageDigest) throw new PinMismatch("the gateway reports another image than the pinned one");
}

/** How often a run's authority is renewed. */
export const RENEW_MS = 240_000;

export interface Renewal {
  /** Stops the loop and waits for a PUT in flight. */
  stop(): Promise<void>;
  /** Why renewal ended for good (a refusal, the caller's own check, or the deadline), if it did; null while it runs or after a normal stop. */
  readonly failure: string | null;
  readonly renewals: number;
}

/** A call that got no answer (`Unanswered`, or a transport error a client threw as is): the bytes may have reached the gateway. */
const UNANSWERED = /ECONN|EPIPE|ENOENT|socket hang up|didn't answer/;
export const isUnanswered = (error: unknown): boolean =>
  error instanceof Unanswered || (error instanceof Error && !(error instanceof ControlError) && UNANSWERED.test(error.message));

/**
 * The first admission of a run: `put` (a session's, so a retry re-sends the uncertain PUT's very bytes while its token is valid)
 * until a verified ACK. Only a call that got no answer is tried again, `attempts` times in all, `delayMs` apart; a refusal, a
 * malformed ACK, a pin mismatch, the deadline or `signal` ends it at once with that error. When it throws the gateway may hold
 * the run: the caller closes it (a DELETE the gateway records even ahead of the admission).
 */
export async function admitRetrying<T>(put: (signal?: AbortSignal) => Promise<T>, o: { signal?: AbortSignal; attempts?: number; delayMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown> } = {}): Promise<T> {
  const attempts = o.attempts ?? 3;
  const sleep = o.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, signal ? { signal } : {}));
  for (let n = 1; ; n++) {
    try {
      return await put(o.signal);
    } catch (error) {
      if (n >= attempts || o.signal?.aborted || !isUnanswered(error)) throw error;
    }
    await sleep(o.delayMs ?? 1_000, o.signal);
    o.signal?.throwIfAborted();
  }
}

/**
 * One renewal loop per run: every 240 s, until `deadlineMs` or a refusal, `put()` re-sends the full PUT (a run session signs a
 * fresh token, or re-sends an uncertain one). A `401 run_unknown` (the gateway restarted and has no live authority for the run) is
 * answered at once with another full PUT. A call that gets no answer is retried at the next renewal; work can fail in that gap.
 * `tick()` runs first on every round, for the caller's own checks: a throw there ends the loop. The clock is read before every
 * PUT: none is sent at or past the deadline. A deadline timer of its own runs from the start, independent of the rounds, so a
 * renewal still waiting for its answer never delays the cutoff: at the deadline the loop ends and the round's `signal` aborts
 * that call. When the loop ends for good `onEnd` is called once with why, so the caller stops the run's work rather than leave it
 * running without authority; a normal `stop()` calls nothing. `onRenewed` runs after each verified renewal (the signer replaces its
 * token file there). Timers are the global ones, so tests drive it with mock timers.
 */
export function renewLoop(options: { deadlineMs: number; now(): number; put(signal: AbortSignal): Promise<void>; tick?(signal: AbortSignal): Promise<void>; onEnd?(reason: string): void; onRenewed?(): void | Promise<void> }): Renewal {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let failure: string | null = null;
  let renewals = 0;
  let inFlight: Promise<void> = Promise.resolve();
  const cancel = new AbortController();
  const PAST = "the run reached its deadline";
  const clear = () => {
    if (timer) clearTimeout(timer);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    timer = deadlineTimer = null;
  };
  const end = (reason: string) => {
    if (stopped) return;
    stopped = true;
    failure = reason;
    clear();
    // Whatever renewal is still waiting is cut: the loop is over, its answer would change nothing.
    cancel.abort(new Error(reason));
    options.onEnd?.(reason);
  };
  const put = async () => {
    if (options.now() >= options.deadlineMs) throw new Error(PAST);
    await options.put(cancel.signal);
  };
  const round = async () => {
    try {
      await options.tick?.(cancel.signal);
      try {
        await put();
      } catch (error) {
        if (!(error instanceof ControlError) || error.refusal !== "run_unknown") throw error;
        await put();
      }
      renewals++;
      await options.onRenewed?.();
    } catch (error) {
      if (stopped) return;
      const message = error instanceof Error ? error.message : String(error);
      if (!isUnanswered(error) || message === PAST) return end(message);
    }
    schedule();
  };
  const schedule = () => {
    if (stopped) return;
    const left = options.deadlineMs - options.now();
    if (left <= 0) return end(PAST);
    timer = setTimeout(() => {
      timer = null;
      inFlight = round();
    }, Math.min(RENEW_MS, left));
  };
  const arm = () => {
    if (stopped) return;
    const left = options.deadlineMs - options.now();
    if (left <= 0) return end(PAST);
    // Woken early (a timer's delay is capped, or the clock moved): wait again for the rest.
    deadlineTimer = setTimeout(() => (options.now() >= options.deadlineMs ? end(PAST) : arm()), Math.min(left, 2 ** 31 - 1));
  };
  arm();
  schedule();
  return {
    async stop() {
      stopped = true;
      clear();
      await inFlight;
    },
    get failure() {
      return failure;
    },
    get renewals() {
      return renewals;
    },
  };
}
