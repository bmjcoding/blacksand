// The runner's side of the gateway's control plane (spec §2.2, §8.3): admit a
// run, renew it, close it, and read back and check its frozen receipt.
//
//   PUT    /control/v1/runs/:runId            {token,runKeySha256,deadline,delegations}
//   DELETE /control/v1/runs/:runId            → {receipt}; a repeat returns the same
//   GET    /control/v1/runs/:runId/receipt?after=&limit=   → {receipt,lines,next,through}
//
// It reaches the private control endpoint at the gateway Pod's own address: the
// IPv4 the runner checked last, on the control port, over HTTPS verifying the
// gateway's certificate for the installation's fixed gateway name against the
// runner's trusted roots (no Service, so a replacement Pod is followed at its
// new address); or a Unix socket on a Mac. The bearer is read from a
// runner-only file and sent only there. Where its protection ends: the runner
// trusts the gateway's answers about its own records; the receipt check here
// proves the lines are the run's own and whole as the gateway exported them,
// not that the gateway wrote them honestly (pin heads externally for that).

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { checkServerIdentity } from "node:tls";

import { ID_PATTERN, MAX_TOKEN_SECONDS } from "../../../services/gateway/src/ed25519-jwt.ts";
import { PORTS, sha256 } from "./policy.ts";

/** What the runner needs to talk to its gateway, all inputs: nothing here defaults an address, a port or a name. */
export interface GatewaySettings {
  issuer: string;
  /** The issuer's ID prefix: every run and session ID starts with it. */
  prefix: string;
  audience: string;
  /** The issuer's Ed25519 private key (PEM), runner-only, outside every sandbox. */
  signingKeyFile: string;
  /** The issuer's control bearer, runner-only. */
  controlBearerFile: string;
  /**
   * `pod`: the gateway Pod's IPv4 the runner last checked, on the control port, TLS verified for `name` (k3s and EKS); or
   * `unix:/ABSOLUTE/PATH` (a Mac's control socket).
   */
  control: string;
  /** The installation CA (PEM): verifies the control endpoint, and every client in a sandbox trusts it for the gateway. */
  trustedRootsFile: string;
  /** The installation's one fixed gateway name, on the gateway's certificate; sandboxes reach it through hostAliases. */
  name: string;
  /** The gateway's listener ports. Data and CONNECT must equal the floor's; control is outside both. */
  ports: { data: number; connect: number; control: number };
  /** The pinned gateway image, `registry/name@sha256:…`. */
  image: string;
  /** SHA-256 of the gateway's signed policy bytes, from the verified release. */
  policySha256: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const DIGEST_PINNED = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@(sha256:[0-9a-f]{64})$/;

/** The digest an image pin names (`sha256:…`), or null. */
export const pinDigest = (image: string) => DIGEST_PINNED.exec(image)?.[1] ?? null;

/** What's wrong with the settings, if anything: an empty list means the runner may use them. */
export function settingsProblems(s: GatewaySettings): string[] {
  const problems: string[] = [];
  const need = (ok: boolean, text: string) => void (ok || problems.push(text));
  need(ID_PATTERN.test(s.issuer), "the issuer isn't an ID");
  need(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(s.prefix), "the prefix isn't an ID prefix");
  need(/^[\x21-\x7e]{1,120}$/.test(s.audience), "the audience isn't 1-120 printable characters");
  for (const [what, file] of [["signing key", s.signingKeyFile], ["control bearer", s.controlBearerFile], ["trusted roots", s.trustedRootsFile]] as const) need(path.isAbsolute(file), `the ${what} file isn't an absolute path`);
  need(s.control === "pod" || /^unix:\/\S+$/.test(s.control), "the control address isn't pod or unix:/PATH");
  need(DNS_NAME.test(s.name), "the gateway name isn't a DNS name");
  const { data, connect, control } = s.ports;
  for (const port of [data, connect, control]) need(Number.isInteger(port) && port >= 1 && port <= 65535, `port ${port} isn't 1-65535`);
  // The floor admits exactly its own pair: a listener on any other port is unreachable, and a wider floor isn't this one.
  need(data === PORTS.model && connect === PORTS.connect, `the data and CONNECT ports must be the floor's, ${PORTS.model} and ${PORTS.connect}`);
  need(control !== data && control !== connect, "the control port must be outside both floor ports");
  need(pinDigest(s.image) !== null, "the gateway image isn't pinned by digest");
  need(HEX64.test(s.policySha256), "the policy digest isn't 64 hex digits");
  return problems;
}

/** A runner-only file: a regular file no group or other user can read. Its bytes, or a throw saying which check failed. */
export function readPrivate(file: string, what: string): Buffer {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`the ${what} file isn't a regular file`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`the ${what} file is readable by others: chmod 600 it`);
  return fs.readFileSync(file);
}

export class GatewayError extends Error {
  readonly status: number;
  /** The gateway's `x-blacksand-refusal` code, when it refused. */
  readonly refusal: string | null;
  constructor(status: number, refusal: string | null, message: string) {
    super(message);
    this.status = status;
    this.refusal = refusal;
  }
}

export interface ControlAnswer {
  status: number;
  refusal: string | null;
  body: unknown;
}

/** One control call: method, path under the control plane, a JSON body, and a signal that abandons it. */
export type ControlClient = (method: "PUT" | "DELETE" | "GET", target: string, body?: unknown, signal?: AbortSignal) => Promise<ControlAnswer>;

/** Receipt pages hold at most 500 lines of at most 16 KiB: an answer past this is refused. */
const MAX_ANSWER = 16 * 1024 * 1024;
const CALL_TIMEOUT_MS = 30_000;

/**
 * The control client for these settings: the bearer and roots read now, from their files; nothing is sent yet. With `pod`,
 * every call dials `address()` (the gateway Pod's IPv4 as the runner last checked it) on the control port, so a replaced
 * Pod is reached at its new address. Where it ends: the address only says where to dial; the certificate, verified for the
 * fixed name against the installation CA, is what says the gateway answered.
 */
export function controlClient(s: GatewaySettings, address: () => string | null = () => null): ControlClient {
  const bearer = readPrivate(s.controlBearerFile, "control bearer").toString("utf8").trim();
  if (!/^[\x21-\x7e]{32,512}$/.test(bearer)) throw new Error("the control bearer file doesn't hold one bearer (32-512 printable characters)");
  const socket = s.control.startsWith("unix:") ? s.control.slice("unix:".length) : null;
  const ca = socket === null ? fs.readFileSync(s.trustedRootsFile) : null;
  return (method, target, body, signal) =>
    new Promise((resolve, reject) => {
      const host = socket === null ? address() : null;
      if (socket === null && !host) return reject(new Error("no checked gateway Pod address to reach control at"));
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, accept: "application/json", ...(data ? { "content-type": "application/json", "content-length": String(data.length) } : {}) };
      const options = { method, path: target, headers, timeout: CALL_TIMEOUT_MS, agent: false as const, ...(signal ? { signal } : {}) };
      // TLS to the Pod's address, verified for the fixed gateway name, so the certificate is the one Pod replacement keeps.
      const req = host
        ? https.request({ ...options, host, port: s.ports.control, ca: ca ?? undefined, servername: s.name, checkServerIdentity: (_host, cert) => checkServerIdentity(s.name, cert) })
        : http.request({ ...options, socketPath: socket ?? "" });
      req.on("timeout", () => req.destroy(new Error("the gateway's control endpoint didn't answer in time")));
      req.on("error", reject);
      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER) req.destroy(new Error("the gateway's answer is too large"));
          else chunks.push(chunk);
        });
        res.on("error", reject);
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

const runPath = (runId: string) => {
  if (!ID_PATTERN.test(runId)) throw new Error(`run ID ${JSON.stringify(runId)} isn't an ID`);
  return `/control/v1/runs/${runId}`;
};

const refused = (what: string, a: ControlAnswer) => new GatewayError(a.status, a.refusal, `${what}: the gateway answered ${a.status}${a.refusal ? ` ${a.refusal}` : ""}`);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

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

/** PUT: admit the run, or renew it with a fresh token (always the full body). */
export async function admit(client: ControlClient, runId: string, body: AdmitBody, signal?: AbortSignal): Promise<Admitted> {
  const a = await client("PUT", runPath(runId), body, signal);
  const b = a.body;
  if (a.status !== 200 || !isObject(b)) throw refused(`admitting run ${runId}`, a);
  if (b.runId !== runId || typeof b.sessionId !== "string" || typeof b.leaseExpiresAt !== "string" || typeof b.policySha256 !== "string" || typeof b.imageDigest !== "string") {
    throw new GatewayError(a.status, null, `admitting run ${runId}: the gateway's answer is malformed`);
  }
  return { runId, sessionId: b.sessionId, leaseExpiresAt: b.leaseExpiresAt, policySha256: b.policySha256, imageDigest: b.imageDigest };
}

export interface GatewayReceipt {
  schema: "blacksand.gateway-receipt/1";
  issuer: string;
  run: string;
  session: string;
  imageDigest: string;
  policySha256: string;
  firstSeq: number;
  lastSeq: number;
  rows: number;
  digest: string;
  headAtEnd: string;
}

/** DELETE: close the run (the gateway drains it and freezes its receipt). A repeat returns the same receipt. */
export async function close(client: ControlClient, runId: string): Promise<{ receipt: GatewayReceipt }> {
  const a = await client("DELETE", runPath(runId));
  if (a.status !== 200 || !isObject(a.body) || !isObject(a.body.receipt)) throw refused(`closing run ${runId}`, a);
  return { receipt: a.body.receipt as unknown as GatewayReceipt };
}

const PAGE = 500;
/** More pages than a run can have lines: a gateway that keeps answering is refused, not followed. */
const MAX_PAGES = 100_000;

/** GET every page of the run's frozen receipt, in order: the exact line strings and the receipt they belong to. */
export async function receiptLines(client: ControlClient, runId: string): Promise<{ receipt: GatewayReceipt; lines: string[] }> {
  const lines: string[] = [];
  let receipt: GatewayReceipt | null = null;
  let after = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const a = await client("GET", `${runPath(runId)}/receipt?after=${after}&limit=${PAGE}`);
    const b = a.body;
    if (a.status !== 200 || !isObject(b) || !isObject(b.receipt) || !Array.isArray(b.lines) || !b.lines.every((l) => typeof l === "string")) throw refused(`reading run ${runId}'s receipt`, a);
    const r = b.receipt as unknown as GatewayReceipt;
    if (receipt && JSON.stringify(receipt) !== JSON.stringify(r)) throw new Error(`run ${runId}'s receipt changed between pages`);
    receipt = r;
    lines.push(...(b.lines as string[]));
    const { next, through } = b;
    if (!Number.isSafeInteger(next) || !Number.isSafeInteger(through)) throw new Error(`run ${runId}'s receipt page has no continuation`);
    // Done at the run's last line, or at an empty page that has reached the frozen end. A page that doesn't move is refused.
    if ((next as number) >= r.lastSeq || (b.lines.length === 0 && (next as number) >= (through as number))) return { receipt: r, lines };
    if ((next as number) <= after) throw new Error(`run ${runId}'s receipt pages don't advance`);
    after = next as number;
  }
  throw new Error(`run ${runId}'s receipt has more pages than a run can have`);
}

export interface ReceiptExpect {
  issuer: string;
  run: string;
  session: string;
  imageDigest: string;
  policySha256: string;
}

const KINDS = new Set(["start", "stop", "control", "call", "credential", "deny", "guard", "quota"]);
/** Fields the gateway's query projection never exports (S §8.2): a receipt's lines are that projection. */
const PRIVATE_FIELDS = ["keyHash", "subject", "payload"] as const;

/**
 * What's wrong with a receipt and its lines, if anything: an empty list means they are the run's own, whole and in order as the
 * gateway exported them (its query projection, with no private admission field). `digest` is SHA-256 of the lines exactly as
 * exported, each followed by LF; `headAtEnd` is the raw global head, checked for form only (pin heads externally to rely on
 * it). Sequence numbers rise strictly but may skip (other runs' lines interleave); the run's lines open with its admission and
 * close with its end; every accepted attempt ends exactly once.
 */
export function receiptProblems(receipt: GatewayReceipt, lines: readonly string[], expect: ReceiptExpect): string[] {
  const problems: string[] = [];
  const need = (ok: boolean, text: string) => void (ok || problems.push(text));
  need(receipt.schema === "blacksand.gateway-receipt/1", `the receipt's schema is ${JSON.stringify(receipt.schema)}`);
  need(receipt.issuer === expect.issuer && receipt.run === expect.run && receipt.session === expect.session, "the receipt is for another issuer, run or session");
  need(receipt.imageDigest === expect.imageDigest, "the receipt names another gateway image than the pin");
  need(receipt.policySha256 === expect.policySha256, "the receipt names another policy than the pin");
  need(HEX64.test(receipt.digest) && HEX64.test(receipt.headAtEnd), "the receipt's digests are malformed");
  need(receipt.rows === lines.length, `the receipt counts ${receipt.rows} lines, ${lines.length} came back`);
  need(sha256(lines.map((l) => `${l}\n`).join("")) === receipt.digest, "the lines don't hash to the receipt's digest");
  const open = new Set<string>();
  const ended = new Set<string>();
  let last = 0;
  lines.forEach((line, i) => {
    let e: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isObject(parsed) || line.includes("\n")) throw new Error("not one object");
      e = parsed;
    } catch {
      return void problems.push(`line ${i + 1} isn't one JSON object`);
    }
    const seq = e.seq;
    if (e.v !== 1 || !Number.isSafeInteger(seq) || typeof e.prev !== "string" || !HEX64.test(e.prev) || typeof e.kind !== "string" || !KINDS.has(e.kind) || typeof e.event !== "string") problems.push(`line ${i + 1} isn't a record line`);
    if (e.iss !== expect.issuer || e.run !== expect.run) problems.push(`line ${i + 1} is another run's`);
    // The receipt exports the query projection: a private admission digest on any line means these aren't the exported lines.
    for (const field of PRIVATE_FIELDS) if (field in e) problems.push(`line ${i + 1} carries the private field ${field}`);
    if (typeof seq === "number") {
      if (seq <= last) problems.push(`line ${i + 1}'s sequence ${seq} doesn't follow ${last}`);
      last = seq;
      if (i === 0 && seq !== receipt.firstSeq) problems.push("the first line isn't the receipt's first");
      if (i === lines.length - 1 && seq !== receipt.lastSeq) problems.push("the last line isn't the receipt's last");
    }
    if (i === 0 && !(e.kind === "control" && e.event === "admit")) problems.push("the run's lines don't open with its admission");
    if (i === lines.length - 1 && !(e.kind === "control" && e.event === "end")) problems.push("the run's lines don't close with its end");
    // Matched attempts: one end for every accept, per kind and ID.
    if ((e.kind === "call" || e.kind === "credential") && typeof e.id === "string") {
      const id = `${e.kind}/${e.id}`;
      if (e.event === "accept") {
        if (open.has(id) || ended.has(id)) problems.push(`attempt ${id} is accepted twice`);
        open.add(id);
      } else if (e.event === "end") {
        if (!open.delete(id)) problems.push(`attempt ${id} ends without its accept`);
        ended.add(id);
      }
    }
  });
  if (!lines.length) problems.push("the receipt has no lines");
  for (const id of open) problems.push(`attempt ${id} was accepted and never ended`);
  return problems;
}

export interface CallSummary {
  operation: string | null;
  model: string | null;
  result: string | null;
  status: number | null;
  returned_model: string | null;
}
export interface IntranetSummary {
  endpoint: string;
  operation: string | null;
  result: string | null;
  status: number | null;
}
export interface TunnelSummary {
  host: string;
  port: number | null;
  result: string | null;
}
export interface ToolSummary {
  operation: string | null;
  tool: string | null;
  result: string | null;
  status: number | null;
}
/** Every other ended attempt: usage reads, side operations, and any whose accept names no known kind (`kind` null). */
export interface OtherSummary {
  kind: string | null;
  operation: string | null;
  result: string | null;
  status: number | null;
}

export interface ReceiptSummary {
  /** Inference only: attempts whose accept says `opKind: "model"`. */
  model_calls: CallSummary[];
  intranet_calls: IntranetSummary[];
  tunnels: TunnelSummary[];
  tool_calls: ToolSummary[];
  other_calls: OtherSummary[];
  /** First refusals, by the gateway's fixed reason code, as `deny` lines report them. */
  denied: Record<string, number>;
}

const text = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);

/**
 * What the run did, from its own receipt lines: each ended `call` attempt, classified by the operation kind its accept line
 * persists (`opKind`), and the first refusals. Nothing is guessed from other fields: an accept without a known kind is
 * counted among the other calls, never as a model call. A summary only: the receipt and its lines are the evidence.
 */
export function summarize(lines: readonly string[]): ReceiptSummary {
  const out: ReceiptSummary = { model_calls: [], intranet_calls: [], tunnels: [], tool_calls: [], other_calls: [], denied: {} };
  const accepted = new Map<string, Record<string, unknown>>();
  for (const line of lines) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.kind === "deny") {
      const reason = text(e.reason) ?? "unknown";
      out.denied[reason] = (out.denied[reason] ?? 0) + 1;
    }
    if (e.kind !== "call" || typeof e.id !== "string") continue;
    if (e.event === "accept") accepted.set(e.id, e);
    if (e.event !== "end") continue;
    const a = accepted.get(e.id) ?? {};
    const [operation, result, status] = [text(a.operation), text(e.result), num(e.status)];
    switch (a.opKind) {
      case "model":
        out.model_calls.push({ operation, model: text(a.model), result, status, returned_model: text(e.returned_model) });
        break;
      case "tunnel":
        out.tunnels.push({ host: text(a.host) ?? "unknown", port: num(a.port), result });
        break;
      case "intranet":
        out.intranet_calls.push({ endpoint: text(a.endpoint) ?? "unknown", operation, result, status });
        break;
      case "mcp":
        out.tool_calls.push({ operation, tool: text(a.tool), result, status });
        break;
      default:
        out.other_calls.push({ kind: a.opKind === "usage" || a.opKind === "side" ? a.opKind : null, operation, result, status });
    }
  }
  return out;
}

/** How often a run's authority is renewed, and the longest any one token lives. */
export const RENEW_MS = 240_000;
export const TOKEN_SECONDS = MAX_TOKEN_SECONDS;

export interface Renewal {
  /** Stops the loop and waits for a PUT in flight. */
  stop(): Promise<void>;
  /** Why renewal ended for good (a refusal, the run's own check, or the deadline), if it did; null while it runs or after a normal stop. */
  readonly failure: string | null;
  readonly renewals: number;
}

/** A call that got no answer: the gateway being replaced, retried at the next round rather than ending the loop. */
const UNANSWERED = /ECONN|EPIPE|ENOENT|socket hang up|didn't answer/;

/**
 * One renewal loop per run: every 240 s, until `deadlineMs` or a refusal, `put()` re-sends the full PUT with a freshly signed
 * token. A `401 run_unknown` (the gateway restarted and has no live authority for the run) is answered at once with another
 * full PUT. A call that gets no answer (the gateway being replaced) is retried at the next renewal; work can fail in that
 * gap. `tick()` runs first on every round, for the runner's own checks (the gateway Pod's address): a throw there ends the
 * loop. The clock is read before every PUT: none is sent at or past the deadline. A deadline timer of its own runs from the
 * start, independent of the rounds, so a renewal still waiting for its answer never delays the cutoff: at the deadline the
 * loop ends and the round's `signal` aborts that call. When the loop ends for good (a refusal, a failed check, or the
 * deadline) `onEnd` is called once with why, so the runner stops the run's work rather than leave it running without
 * authority; a normal `stop()` calls nothing. Timers are the global ones, so tests drive it with mock timers.
 */
export function renewLoop(options: { deadlineMs: number; now(): number; put(signal: AbortSignal): Promise<void>; tick?(signal: AbortSignal): Promise<void>; onEnd?(reason: string): void }): Renewal {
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
        if (!(error instanceof GatewayError) || error.refusal !== "run_unknown") throw error;
        await put();
      }
      renewals++;
    } catch (error) {
      if (stopped) return;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof GatewayError || !(error instanceof Error) || message === PAST || !UNANSWERED.test(message)) return end(message);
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
