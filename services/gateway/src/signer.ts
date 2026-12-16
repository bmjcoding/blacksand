// The local run signer (addendum v2 §5; fixture `signer`, cases `profile`, `linux-mode`, `no-extra-cli-signer`): the only process on
// a Builder or guest that holds an issuer's signing key and control bearer. Clients ask it, on a local Unix socket, to start, renew
// and stop runs; it signs exactly the named profile's grants and limits, admits the run at the gateway's control plane, and hands
// back a run key and a token file. `node src/signer.ts` with exactly BLACKSAND_POLICY_FILE, BLACKSAND_POLICY_SHA256 and
// BLACKSAND_STATE_DIR (lifecycle.ts); nothing has a default.
//
//   POST /v1/start {"profile"?}  → 200, one JSON line {runId,tokenFile,runKey,leaseExpiresAt,gateway}, then held open until stop or EOF
//   POST /v1/renew {"runId"}     → {runId,leaseExpiresAt}: renews now only when a renewal is due (240 s after the last verified
//                                  issuance) or the last one got no answer
//   POST /v1/stop  {"runId"}     → {runId,stopped:true}: ends renewal, removes the token file, DELETEs the run
//
// What it protects, in order:
// - Startup: the process runs as the policy's uid; the signing key and control bearer are regular files the signer owns at 0600;
//   the state directory is the signer's at 0700 (journal and start rate live there); the token directory is the signer's, in the
//   connector group, 0750 (Darwin) or 2750 (Linux). The socket binds through listen.ts (shared 0660 in its leaf) before the
//   journal or a token file is read or written, so an unsafe leaf or a live signer on the socket exits 1 `bind_unsafe` having
//   touched nothing; requests wait until it is ready (run fix F1). A start record left open by an earlier process is closed
//   (DELETE), never resumed, and every leftover token file is removed. Before it reports ready it writes (and removes) one file the way it writes
//   tokens, so a umask, group or directory that would break every start fails at boot instead.
// - Requests: POST only, three paths, no Origin, bounded strict JSON with exact keys. A start is refused past `startsPerMinute`
//   (counted from the journal, so a restart does not reset it); an unknown profile is 403 `policy_denied`.
// - A start syncs a journal record (IDs, deadline, profile, the run key's SHA-256: no raw keys) before the PUT, then verifies the
//   full ACK and both pins (run-client.ts). A first PUT that got no answer is sent again, byte for byte, a bounded number of
//   times (run-client.ts `admitRetrying`); the launcher leaving or a refusal ends that, and the run is closed. Only after that ACK is the JWT written: atomically, 0640, in the connector group, in the
//   signer's directory, at a name the signer derives from the run ID (no caller path, no symlink followed).
// - Renewal: one timer every 240 s per run (run-client.ts). A renewal replaces the file only after its verified ACK; a failed one
//   never extends the lease. Stop, a terminal refusal, the deadline, or the start connection closing (launcher loss) ends renewal,
//   removes the file and DELETEs the run. A DELETE that got no clear answer is retried in the background until the gateway answers;
//   it is never followed by a PUT, so no run is resurrected.
//
// Where protection ends: interactive sessions sharing a UID (or in the connector group) are one trust domain: any of them may
// start, renew or stop runs and read their token files. The gateway decides what a run may actually do (its ceiling ∩ the grants
// signed here). A stolen signing key signs within the issuer's ceiling until it is rotated out of the gateway's JWKS.
import { createPrivateKey, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { realFs, writeAtomic, type FsOps } from "./atomic.ts";
import { ID_PATTERN, createEd25519Authority, newRunId, newRunKey, runKeySha256, type Ed25519Authority } from "./ed25519-jwt.ts";
import { Refusal, readBody, sendJson, sendRefusal } from "./http.ts";
import { parseStrictJson } from "./json.ts";
import { Fatal, checkRoleEnv, createLifecycle, fatalCode, type Lifecycle } from "./lifecycle.ts";
import { bindHeld, realSystem, type BindSystem, type Held as HeldBinds } from "./listen.ts";
import { ControlError, PinMismatch, RENEW_MS, Unanswered, admitRetrying, controlClient, isUnanswered, renewLoop, runSession, type ControlClient, type Renewal, type RunSession } from "./run-client.ts";
import { loadSignerPolicy, type SignerPolicy } from "./signer-policy.ts";

export interface SignerOptions {
  policy: SignerPolicy;
  policySha256: string;
  stateDir: string;
  /** Epoch milliseconds (default Date.now). */
  now?: () => number;
  /** The bind helper's view of the platform (tests run the Linux rules on a Mac). */
  system?: BindSystem;
  /** The process uid (default process.getuid). */
  uid?: () => number;
  /** Supervisor lines (default: stdout and process.exit). */
  life?: Lifecycle;
  /** Delay before retrying an unanswered DELETE (default 5 s, doubling to 5 min). */
  closeRetryMs?: number;
  /** Delay between the attempts of a first PUT that got no answer (default 1 s). */
  admitRetryMs?: number;
  /** Tests hold that delay open to act inside it (admitRetrying's sleep); the service sleeps on a timer. */
  admitSleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  /** How long one control call may take (default the control client's 30 s; tests shorten it). */
  controlTimeoutMs?: number;
  /** Tests pass storage calls that skip the drive flush (test/fixture.ts unflushedFs); the service uses node:fs. */
  fs?: FsOps;
}

export interface Signer {
  socket: string;
  /** Stop every run (DELETE each), close the socket and the journal. */
  close(): Promise<void>;
  /** Runs this process holds, by run ID (tests). */
  readonly runs: ReadonlyMap<string, { leaseExpiresAt: string | null; tokenFile: string }>;
}

const MAX_BODY = 1024;
const BODY_MS = 5_000;
const JOURNAL = "journal.jsonl";
const RATE_WINDOW_MS = 60_000;
/** Codes the gateway may answer a start or renewal with that the caller is told as they are (A:163 and §3). */
const PASSED = new Set(["policy_denied", "expired", "run_unknown", "run_conflict", "capacity_exceeded", "issuer_suspended", "suspend_unavailable", "state_unavailable"]);

interface Held {
  runId: string;
  session: RunSession;
  tokenFile: string;
  deadline: number;
  renewal: Renewal | null;
  response: http.ServerResponse | null;
  stopping: Promise<void> | null;
  /** Serializes PUTs and file replacement for this run. */
  chain: Promise<unknown>;
  /** Cuts this run's PUT or retry wait in flight: the launcher leaving, a stop, shutdown (round 2 F1, N2). */
  cut: AbortController;
  /** The gateway answered `run_unknown`: the next PUT is a reattachment, sent whether or not a renewal is due. */
  reattach: boolean;
}

type JournalLine =
  | { v: 1; op: "start"; at: number; runId: string; sessionId: string; deadline: number; profile: string; keySha256: string }
  | { v: 1; op: "end"; at: number; runId: string; result: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A file only the signer may read: regular (no symlink), owned by `uid`, mode exactly 0600. Its bytes, or Fatal. */
function readPrivateFile(file: string, uid: number, what: string): Buffer {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new Fatal("invalid_config", `the ${what} cannot be read`);
  }
  if (!st.isFile() || st.uid !== uid || (st.mode & 0o7777) !== 0o600) throw new Fatal("invalid_config", `the ${what} must be a regular file the signer owns at 0600`);
  return fs.readFileSync(file);
}

/** A directory owned by `uid` with exactly `mode` (and `gid` when given). */
function checkDir(dir: string, uid: number, mode: number, gid: number | null, code: "state_unavailable" | "bind_unsafe", what: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    throw new Fatal(code, `the ${what} is missing`);
  }
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== mode || (gid !== null && st.gid !== gid)) {
    throw new Fatal(code, `the ${what} must be the signer's directory at ${mode.toString(8)}${gid === null ? "" : ` in group ${gid}`}`);
  }
}

/** The journal: one line per start and end, appended and synced. No raw key is ever written. */
class Journal {
  readonly #file: string;
  readonly #fs: FsOps;
  #lines: JournalLine[] = [];
  constructor(dir: string, uid: number, fsOps: FsOps) {
    this.#file = path.join(dir, JOURNAL);
    this.#fs = fsOps;
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(this.#file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Fatal("state_unavailable", "the journal cannot be read");
    }
    if (st && (!st.isFile() || st.uid !== uid || (st.mode & 0o7777) !== 0o600)) throw new Fatal("state_unavailable", "the journal must be a regular file the signer owns at 0600");
    if (!st) return;
    const text = fs.readFileSync(this.#file, "utf8");
    if (text && !text.endsWith("\n")) throw new Fatal("state_unavailable", "the journal ends mid-line");
    for (const raw of text.split("\n").filter(Boolean)) {
      let line: unknown;
      try {
        line = parseStrictJson(Buffer.from(raw), { maxBytes: 4096, maxDepth: 2 });
      } catch {
        throw new Fatal("state_unavailable", "the journal holds a line that is not strict JSON");
      }
      if (!isObject(line) || line.v !== 1 || (line.op !== "start" && line.op !== "end") || typeof line.runId !== "string" || !ID_PATTERN.test(line.runId) || !Number.isSafeInteger(line.at)) {
        throw new Fatal("state_unavailable", "the journal holds a line of another form");
      }
      this.#lines.push(line as JournalLine);
    }
  }
  /** Starts with no end: runs an earlier process left. */
  open(): Extract<JournalLine, { op: "start" }>[] {
    const ended = new Set(this.#lines.filter((l) => l.op === "end").map((l) => l.runId));
    return this.#lines.filter((l): l is Extract<JournalLine, { op: "start" }> => l.op === "start" && !ended.has(l.runId));
  }
  startsSince(ms: number): number {
    return this.#lines.filter((l) => l.op === "start" && l.at > ms).length;
  }
  append(line: JournalLine): void {
    const fd = fs.openSync(this.#file, "a", 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(line)}\n`);
      this.#fs.fsync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.#lines.push(line);
  }
  /** Keep only open runs and the starts inside the rate window, replaced atomically. */
  compact(nowMs: number): void {
    const open = new Set(this.open().map((l) => l.runId));
    const keep = this.#lines.filter((l) => open.has(l.runId) || (l.op === "start" && l.at > nowMs - RATE_WINDOW_MS) || (l.op === "end" && this.#lines.some((s) => s.op === "start" && s.runId === l.runId && s.at > nowMs - RATE_WINDOW_MS)));
    writeAtomic(this.#file, keep.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600, fs: this.#fs });
    this.#lines = keep;
  }
  get size(): number {
    return this.#lines.length;
  }
}

/** Start the signer: check identity and files, close what an earlier process left open, bind, and report ready. Throws Fatal. */
export async function startSigner(o: SignerOptions): Promise<Signer> {
  const { policy } = o;
  const now = o.now ?? Date.now;
  const system = o.system ?? realSystem;
  const life = o.life ?? createLifecycle({ role: "signer", mode: "production" });
  const uid = (o.uid ?? (() => process.getuid!()))();
  if (uid !== policy.uid) throw new Fatal("invalid_config", "the signer is not running as the policy's uid");

  const keyPem = readPrivateFile(policy.keyFile, uid, "signing key").toString("utf8");
  try {
    if (createPrivateKey(keyPem).asymmetricKeyType !== "ed25519") throw new Error("type");
  } catch {
    throw new Fatal("invalid_config", "the signing key is not an Ed25519 private key");
  }
  const bearer = readPrivateFile(policy.controlFile, uid, "control bearer").toString("utf8").trim();
  if (!/^[\x21-\x7e]{32,512}$/.test(bearer)) throw new Fatal("invalid_config", "the control bearer file does not hold one bearer");
  let ca: Buffer;
  try {
    ca = fs.readFileSync(policy.caFile);
  } catch {
    throw new Fatal("invalid_config", "the CA file cannot be read");
  }
  const listenerId = `${policy.issuer}-signer`;
  // Bind early, serve late (run fix F1): the socket is bound before the journal or a token file is read or written, so a second
  // start against a live signer exits `bind_unsafe` having touched nothing. Requests wait until the signer is ready.
  const server = http.createServer({ maxHeaderSize: 4096, headersTimeout: BODY_MS, requestTimeout: 0 }, (request, response) => {
    void (async () => {
      try {
        const route = Object.hasOwn(routes, request.url ?? "") ? routes[request.url!] : undefined;
        if (!route) throw new Refusal(404, "not_found", "No such signer route.");
        if (request.method !== "POST") throw new Refusal(405, "method_not_allowed", "Signer routes take POST.");
        if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "The signer takes no browser requests.");
        if (closed) throw new Refusal(503, "state_unavailable", "The signer is stopping.");
        await route(request, response);
      } catch (error) {
        answerError(response, error);
      }
    })();
  });
  server.maxConnections = 256;
  let binds: HeldBinds;
  try {
    binds = await bindHeld([{ id: listenerId, server, at: { socket: policy.socket, access: "shared", gid: policy.gid }, tls: false }], { soleBinder: true, system });
  } catch (error) {
    throw new Fatal("bind_unsafe", (error as Error).message);
  }
  const runs = new Map<string, Held>();
  const timers = new Set<NodeJS.Timeout>();
  let closed = false;
  /** A startup step after the bind failed: nothing keeps running, the socket is closed and removed, and the error is thrown. */
  const abandon = async (error: unknown): Promise<never> => {
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    await binds.abandon();
    throw error;
  };
  let journal!: Journal;
  try {
    checkDir(o.stateDir, uid, 0o700, null, "state_unavailable", "state directory");
    checkDir(policy.tokenRoot, uid, system.platform === "linux" ? 0o2750 : 0o750, policy.gid, "bind_unsafe", "token directory");
    journal = new Journal(o.stateDir, uid, o.fs ?? realFs);
  } catch (error) {
    await abandon(error);
  }

  const authority: Ed25519Authority = createEd25519Authority({ issuer: policy.issuer, audience: policy.audience, privateKeyPem: keyPem });
  const client: ControlClient = controlClient({ socketPath: policy.controlSocket, tls: { ca, serverName: policy.gatewayServerName }, bearer, ...(o.controlTimeoutMs === undefined ? {} : { timeoutMs: o.controlTimeoutMs }) });
  const pins = { policySha256: policy.gatewayPolicySha256, imageDigest: policy.gatewayImageDigest };

  // --- closing a run, and reconciling a close that got no answer -------------------------------------------------------------
  const removeToken = (file: string): void => {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  /** DELETE until the gateway answers; then record the end. Never PUTs, so a run is never resurrected. */
  const reconcileClose = async (runId: string, delayMs = o.closeRetryMs ?? 5_000): Promise<void> => {
    let result: string;
    try {
      const a = await client("DELETE", `/control/v1/runs/${runId}`);
      // Answered: closed now, closed before, or never known to this gateway. Each ends the record; a 5xx is no answer yet.
      if (a.status >= 500) throw new Unanswered(`the gateway answered ${a.status}`);
      result = a.status === 200 ? "closed" : (a.refusal ?? String(a.status));
    } catch (error) {
      if (closed || !isUnanswered(error)) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        void reconcileClose(runId, Math.min(delayMs * 2, 300_000));
      }, delayMs);
      timer.unref();
      timers.add(timer);
      return;
    }
    try {
      journal.append({ v: 1, op: "end", at: now(), runId, result });
    } catch {
      // The end could not be recorded: the next boot finds the start open and closes it again (a repeated DELETE is harmless).
    }
  };

  const stopping = new Set<Promise<void>>();
  const stopRun = (held: Held): Promise<void> => {
    if (held.stopping) return held.stopping;
    held.stopping = (async () => {
      // Cut first: a PUT out or a retry waiting ends now, so nothing is sent after the DELETE below (round 2 F1, N2).
      held.cut.abort(new Error("the run is stopping"));
      await held.renewal?.stop();
      // A PUT already out finishes (or is cut) first, so its token file is never written after this removes it.
      await held.chain;
      try {
        removeToken(held.tokenFile);
      } finally {
        runs.delete(held.runId);
        if (held.response && !held.response.writableEnded) held.response.end();
        await reconcileClose(held.runId);
      }
    })();
    const tracked = held.stopping.catch(() => undefined).finally(() => stopping.delete(tracked));
    stopping.add(tracked);
    return held.stopping;
  };

  /**
   * One PUT for `held` (admission, renewal or reattachment); the token file is replaced only after the verified ACK. `onlyIf` is
   * checked inside the serialized step, so two callers that both found a renewal due send one PUT.
   */
  const putAndWrite = (held: Held, signal?: AbortSignal, onlyIf?: () => boolean): Promise<void> => {
    const next = held.chain.then(async () => {
      // Inside the serialized step: a run being stopped (or a signer shutting down) sends nothing more.
      if (closed || held.stopping) throw new Error("the run is stopping");
      if (onlyIf && !onlyIf()) return;
      try {
        // Every PUT for the run takes the run's cut as well as its caller's signal: admission, the timer and the renew RPC alike,
        // so a stop or shutdown ends a renewal held open by the gateway at once (round 3 A3-1, N3-1).
        await held.session.put(signal ? AbortSignal.any([signal, held.cut.signal]) : held.cut.signal);
      } catch (error) {
        if (error instanceof ControlError && error.refusal === "run_unknown") held.reattach = true;
        throw error;
      }
      held.reattach = false;
      if (closed || held.stopping) throw new Error("the run is stopping");
      writeToken(held.tokenFile, held.session.token!);
      // A verified ACK with both pins: ready again if a mismatch had withdrawn it (a transition only; otherwise nothing is written).
      if (!closed) life.emitReady({ policySha256: o.policySha256, listeners: [listenerId] });
    });
    held.chain = next.catch(() => undefined);
    return next;
  };
  /**
   * Whether `held` needs a PUT now: 240 s after its last verified issuance (whatever lease the deadline capped it to), after an
   * unanswered PUT, or to reattach after `run_unknown`. One check for the timer and the renew RPC, run inside the serialized step.
   */
  const due = (held: Held) => (): boolean => held.reattach || held.session.uncertain || now() >= held.session.ackedIat * 1000 + RENEW_MS;
  const writeToken = (file: string, jwt: string): void => {
    writeAtomic(file, jwt, { mode: 0o640, ...(o.fs ? { fs: o.fs } : {}) });
    const st = fs.lstatSync(file);
    // The group comes from the signer's directory (BSD semantics on Darwin, setgid on Linux): verify, never assume.
    if (!st.isFile() || st.uid !== uid || st.gid !== policy.gid || (st.mode & 0o7777) !== 0o640) {
      removeToken(file);
      throw new Fatal("bind_unsafe", "the token file is not 0640 in the connector group");
    }
  };

  // --- what an earlier process left (only once this process holds the socket) -------------------------------------------------
  try {
    for (const entry of fs.readdirSync(policy.tokenRoot)) removeToken(path.join(policy.tokenRoot, entry));
    for (const left of journal.open()) void reconcileClose(left.runId);
    journal.compact(now());
  } catch (error) {
    await abandon(new Fatal("state_unavailable", (error as Error).message));
  }
  // Readiness proves a token file can be written as starts write it (mode, group, directory), so a umask or group that would
  // refuse every start after its admission fails here, before anything is served.
  const probe = path.join(policy.tokenRoot, `.ready-${randomBytes(8).toString("hex")}`);
  try {
    writeToken(probe, "probe");
    removeToken(probe);
  } catch (error) {
    await abandon(error instanceof Fatal ? error : new Fatal("bind_unsafe", "a token file cannot be written in the token directory"));
  }

  // --- requests -------------------------------------------------------------------------------------------------------------
  const answerError = (response: http.ServerResponse, error: unknown): void => {
    if (error instanceof Refusal) return sendRefusal(response, error);
    if (error instanceof PinMismatch) {
      life.emitUnavailable({ code: "pin_mismatch" });
      return sendRefusal(response, new Refusal(503, "state_unavailable", "The gateway is not the pinned one."));
    }
    if (error instanceof ControlError && error.refusal && PASSED.has(error.refusal)) return sendRefusal(response, new Refusal(error.status, error.refusal, "The gateway refused the run."));
    sendRefusal(response, new Refusal(503, "state_unavailable", "The run could not be admitted."));
  };

  const body = async (request: http.IncomingMessage, keys: readonly string[], required: readonly string[]): Promise<Record<string, unknown>> => {
    const raw = await readBody(request, MAX_BODY, BODY_MS, new AbortController().signal);
    let value: unknown;
    try {
      value = parseStrictJson(raw, { maxBytes: MAX_BODY, maxDepth: 1 });
    } catch {
      throw new Refusal(400, "invalid_request", "The body must be one strict JSON object.");
    }
    if (!isObject(value) || !Object.keys(value).every((k) => keys.includes(k)) || !required.every((k) => Object.hasOwn(value, k))) throw new Refusal(400, "invalid_request", `The body is {${keys.join(",")}}.`);
    return value;
  };
  const heldRun = (value: Record<string, unknown>): Held => {
    if (typeof value.runId !== "string" || !ID_PATTERN.test(value.runId)) throw new Refusal(400, "invalid_request", "runId must be a run ID.");
    const held = runs.get(value.runId);
    if (!held || held.stopping) throw new Refusal(401, "run_unknown", "This signer holds no such run.");
    return held;
  };

  const start = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const value = await body(request, ["profile"], []);
    const profileName = value.profile === undefined ? policy.defaultProfile : value.profile;
    if (typeof profileName !== "string" || !Object.hasOwn(policy.profiles, profileName)) throw new Refusal(403, "policy_denied", "No such profile.");
    const profile = policy.profiles[profileName]!;
    const nowMs = now();
    if (journal.startsSince(nowMs - RATE_WINDOW_MS) >= policy.startsPerMinute) throw new Refusal(429, "capacity_exceeded", "Too many starts this minute.");
    const deadline = Math.floor(nowMs / 1000) + profile.limits.runSeconds;
    const runId = newRunId(policy.prefix, deadline);
    const sessionId = `${policy.prefix}s${randomBytes(16).toString("hex")}`;
    const runKey = newRunKey();
    const keySha256 = runKeySha256(runKey);
    try {
      journal.append({ v: 1, op: "start", at: nowMs, runId, sessionId, deadline, profile: profileName, keySha256 });
      if (journal.size > 4096) journal.compact(nowMs);
    } catch {
      throw new Refusal(503, "state_unavailable", "The start could not be recorded.");
    }
    const session = runSession({
      client, authority, pins, now,
      binding: { runId, sessionId, deadline, subject: `${policy.issuer}/${profileName}`, grants: profile.grants, limits: profile.limits, runKeySha256: keySha256, delegations: {} },
    });
    const cut = new AbortController();
    const held: Held = { runId, session, tokenFile: path.join(policy.tokenRoot, runId), deadline, renewal: null, response: null, stopping: null, chain: Promise.resolve(), cut, reattach: false };
    runs.set(runId, held);
    // The launcher may go away while the PUT is out: the PUT (or the wait before a retry) is cut, and the run is stopped, never
    // left admitted.
    let lost = false;
    response.once("close", () => {
      lost = true;
      cut.abort(new Error("the launcher went away"));
      if (runs.has(runId)) stopRun(held).catch(() => undefined);
    });
    try {
      await admitRetrying((signal) => putAndWrite(held, signal), { signal: cut.signal, ...(o.admitRetryMs === undefined ? {} : { delayMs: o.admitRetryMs }), ...(o.admitSleep ? { sleep: o.admitSleep } : {}) });
    } catch (error) {
      await stopRun(held);
      throw error;
    }
    if (lost || held.stopping) return;
    held.renewal = renewLoop({
      deadlineMs: deadline * 1000,
      now,
      // The timer takes the same due check as the renew RPC (round 2 F3): a renewal the RPC just sent is not sent again.
      put: (signal) => putAndWrite(held, signal, due(held)),
      onEnd: () => void stopRun(held).catch(() => undefined),
    });
    held.response = response;
    response.setHeader("content-type", "application/x-ndjson");
    response.setHeader("cache-control", "no-store");
    response.writeHead(200);
    response.write(`${JSON.stringify({ runId, tokenFile: held.tokenFile, runKey, leaseExpiresAt: session.leaseExpiresAt, gateway: policy.gateway })}\n`);
  };

  const renew = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const held = heldRun(await body(request, ["runId"], ["runId"]));
    // Only a due renewal (240 s after the last verified issuance, whatever lease the deadline capped it to) or a reattachment
    // after an unanswered one is sent: a caller cannot make the signer sign at will. Rechecked inside the serialized step.
    try {
      await putAndWrite(held, undefined, due(held));
    } catch (error) {
      // One classification with the session and the retries (round 3 A3-2, N3-2): an unanswered PUT keeps the run for its retry.
      if (!isUnanswered(error) && !(error instanceof ControlError && error.refusal === "run_unknown")) stopRun(held).catch(() => undefined);
      throw error;
    }
    sendJson(response, 200, { runId: held.runId, leaseExpiresAt: held.session.leaseExpiresAt });
  };

  const stop = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const held = heldRun(await body(request, ["runId"], ["runId"]));
    await stopRun(held);
    sendJson(response, 200, { runId: held.runId, stopped: true });
  };

  const routes: Record<string, (q: http.IncomingMessage, r: http.ServerResponse) => Promise<void>> = { "/v1/start": start, "/v1/renew": renew, "/v1/stop": stop };
  binds.open();
  life.emitReady({ policySha256: o.policySha256, listeners: [listenerId] });

  return {
    socket: policy.socket,
    get runs() {
      return new Map([...runs].map(([id, held]) => [id, { leaseExpiresAt: held.session.leaseExpiresAt, tokenFile: held.tokenFile }]));
    },
    async close() {
      closed = true;
      life.emitUnavailable({ code: "shutdown" });
      // Stop every run first (each DELETE tried once), then the socket.
      await Promise.all([...runs.values()].map((held) => stopRun(held).catch(() => undefined)));
      await Promise.all([...stopping]);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      // A start still held open (its run already stopped above) must not keep the socket's close waiting (round 2 N2).
      server.closeAllConnections();
      await Promise.all(binds.bound.map((b) => b.close()));
    },
  };
}

/** `node src/signer.ts`: the service. Every failure before readiness exits 1 with one fixed code on stderr. */
async function main(): Promise<void> {
  const life = createLifecycle({ role: "signer", mode: "production" });
  try {
    const env = checkRoleEnv("signer", process.env);
    const { policy, sha256 } = loadSignerPolicy(env.policyFile, env.policySha256);
    // The handler is in place before anything can report ready, so a SIGTERM never meets the default action (as egress.ts).
    let signer: Signer | null = null;
    let stopping = false;
    life.onSigterm({ close: async () => ((stopping = true), await signer?.close()), timeoutMs: 10_000 });
    signer = await startSigner({ policy, policySha256: sha256, stateDir: env.stateDir, life });
    if (stopping) await signer.close();
  } catch (error) {
    life.fatal(fatalCode(error));
  }
}

// The real paths, as egress.ts compares them: started through a symlink (an install's `current` link) it still runs.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) await main();
