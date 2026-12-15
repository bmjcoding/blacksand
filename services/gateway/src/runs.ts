// One run lifecycle (spec §2.2) and its budgets (§6.1 steps 1–3, §8.2 budget blocks).
//
// A run exists for the gateway only once its issuer's control plane has PUT it: a verified token, the hash of the sandbox's run
// key, the absolute deadline and any delegations. The first PUT commits an `admit` record line before the run goes live; a newer
// full PUT may only narrow it; DELETE or the deadline closes it, drains its work, commits `end` and freezes a receipt. Both data
// carriers (the run key, or the current JWT) resolve to a live in-memory admission and nothing else. A restart rebuilds bindings,
// highest issuance, ceilings, spend and terminal state from verified records, with no live authority until a full PUT restores
// it. Where its protection ends: a stolen run key spends the remaining grant until the run ends or is killed (§0).
import { createHash, randomBytes } from "node:crypto";
import type { RepoAccess, RunClaims, RunGrants, RunLimits } from "./ed25519-jwt.ts";
import { ID_PATTERN, LIMIT_NAMES, MAX_JWT_BYTES, MAX_TOKEN_SECONDS, runIdDeadline } from "./ed25519-jwt.ts";
import { REFUSAL_CODES, Refusal } from "./http.ts";
import type { Journal, JournalActor, KillReason } from "./journal.ts";
import type { GatewayPolicy, Principal } from "./policy.ts";
import { canonical, sha256 } from "./policy.ts";
import type { ParsedRecord, RecordInput, Records } from "./records.ts";
import { RecordsUnavailable } from "./records.ts";
import { TokenVerifier } from "./tokens.ts";

export type Counter = "calls" | "modelCalls" | "usageCalls" | "intranetCalls" | "gitCalls" | "tunnels";
/** Cumulative counters, allocated in durable blocks. `tunnels` is a concurrency cap (S §6.5), held in memory only. */
type Durable = Exclude<Counter, "tunnels">;
const COUNTERS: readonly Durable[] = ["calls", "modelCalls", "usageCalls", "intranetCalls", "gitCalls"];
/** How many calls one durable `control/budget` line allocates. After a crash the unused tail of a block counts as spent. */
const BLOCK = 8;
/** Lines kept back per live run for its closing, end, an emergency kill and its first denials, so those always commit (S §8.2). */
const RUN_FIXED_LINES = 3;
/** One reserved line per refusal code a run can be denied with (S §10 catalogue): each reason's first denial always commits. */
const RUN_DENY_LINES = REFUSAL_CODES.length;
/** An ended run's frozen receipt stays readable this long past its deadline, so a slow teardown still collects it. */
const RECEIPT_GRACE_MS = MAX_TOKEN_SECONDS * 1000;
const DELEGATION_MARGIN_MS = 5_000;

export interface Effective { grants: RunGrants; limits: RunLimits }

export type Result = "ok" | "error" | "timeout" | "cancel" | "limit" | "killed";

/** Something open on a run's behalf: a call, a tunnel, a hook. Cut when the run is killed, closes, expires or narrows past it. */
export interface Work {
  abort(reason: Refusal): void;
  /** Whether the work is still within these permissions (a narrowing renewal cuts what is not). */
  allowed(effective: Effective): boolean;
}

export interface Receipt {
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

/** One accepted upstream attempt: its `accept` line is durable; `end` writes its one terminal line. */
export interface Attempt {
  readonly id: string;
  readonly requestId: string;
  readonly reserved: { input_bytes: number; output_tokens: number | null };
  /** Write one line linked to this attempt from the lines reserved at accept (`linkedLines`). */
  linked(input: RecordInput): void;
  /** Write the attempt's end line. Throws RecordsUnavailable when it cannot be written; a second call does nothing. */
  end(result: Result, fields?: Record<string, unknown>): void;
}

const key = (iss: string, runId: string): string => `${iss}\n${runId}`;
/** How many runs the registry does not hold may have first control refusals tracked; past it, new ones are only counted. */
const CONTROL_DENIALS_MAX = 10_000;
const bump = (counts: Map<string, number>, reason: string, by = 1): void => void counts.set(reason, Math.min(Number.MAX_SAFE_INTEGER, (counts.get(reason) ?? 0) + by));
/** Raise each reason's count to the recorded total (at least 1: a recorded reason was refused). */
const mergeMax = (counts: Map<string, number>, totals: Record<string, unknown>): void => {
  for (const [reason, n] of Object.entries(totals)) counts.set(reason, Math.max(counts.get(reason) ?? 0, Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : 1));
};
/** A suspended issuer's refusal, the same before and after a restart (addendum §3 step 3). */
const suspended = (): Refusal => new Refusal(403, "issuer_suspended", "The issuer is suspended.");
/** The one answer for a run key that resolves to nothing on this path: unknown and wrong-path keys are indistinguishable. */
const unknownKey = (): Refusal => new Refusal(401, "run_unknown", "No live run holds that key.");
const intersect = <T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean = Object.is): T[] => a.filter((x) => b.some((y) => eq(x, y)));
const egressEq = (x: { host: string; port: number; private: boolean }, y: { host: string; port: number; private: boolean }): boolean => x.host === y.host && x.port === y.port && x.private === y.private;
/** Repository access as a rank: absent 0 < read 1 < write 2. */
const repoRank = (access: RepoAccess | undefined): number => (access === "write" ? 2 : access === "read" ? 1 : 0);
/** The repositories both maps grant, each at the lower of the two accesses (absent < read < write). */
export function intersectRepos(a: Readonly<Record<string, RepoAccess>>, b: Readonly<Record<string, RepoAccess>>): Record<string, RepoAccess> {
  const out: Record<string, RepoAccess> = {};
  for (const [repo, access] of Object.entries(a)) {
    const rank = Math.min(repoRank(access), repoRank(Object.hasOwn(b, repo) ? b[repo] : undefined));
    if (rank > 0) out[repo] = rank === 2 ? "write" : "read";
  }
  return out;
}
const subset = (inner: Effective, outer: Effective): boolean => {
  const g = inner.grants;
  const o = outer.grants;
  const within = <T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean = Object.is) => a.every((x) => b.some((y) => eq(x, y)));
  return within(g.allowedTools, o.allowedTools) && within(g.allowedModels, o.allowedModels) && within(g.billing, o.billing) && within(g.operations, o.operations) &&
    within(g.egress, o.egress, egressEq) && within(g.intranet, o.intranet) && (!g.creditFallback || o.creditFallback) &&
    Object.entries(g.repos).every(([repo, access]) => repoRank(access) <= repoRank(Object.hasOwn(o.repos, repo) ? o.repos[repo] : undefined)) &&
    LIMIT_NAMES.every((k) => inner.limits[k] <= outer.limits[k]);
};

export class Run {
  readonly iss: string;
  readonly runId: string;
  sessionId: string;
  readonly deadline: number;
  keyHash: string | null = null;
  subjectDigest: string | null = null;
  state: "dormant" | "live" | "closing" | "ended" = "dormant";
  /** The latest admitted token, in memory only. */
  token: string | null = null;
  claims: RunClaims | null = null;
  highestIat = 0;
  payloadDigest: string | null = null;
  ceiling: Effective | null = null;
  effective: Effective | null = null;
  leaseUntilMs = 0;
  readonly firstAccepted = new Map<string, number>();
  delegations = new Map<string, string>();
  readonly spent: Record<Durable, number> = { calls: 0, modelCalls: 0, usageCalls: 0, intranetCalls: 0, gitCalls: 0 };
  readonly allocated: Record<Durable, number> = { calls: 0, modelCalls: 0, usageCalls: 0, intranetCalls: 0, gitCalls: 0 };
  /** Tunnels open now (S §6.5 caps their count). Memory only: a restart has none open. */
  openTunnels = 0;
  /** Data-plane requests in flight now, bounded by `inflight`. */
  openRequests = 0;
  /** Data-plane connections this run has used and that are still open (keep-alive included, until each closes). With tunnels,
   *  bounded by `connections` across both carriers (S §6.1 step 1). */
  readonly sockets = new Set<object>();
  /** Reserved first-denial lines still unused. */
  denyLines = 0;
  inputBytes = 0;
  outputTokens = 0;
  /** An attempt on a protocol without a supported cap ended with unknown usage: no further model attempts on this budget. */
  uncappedUnknown = false;
  firstSeq = 0;
  policySha256 = "";
  imageDigest = "";
  readonly work = new Set<Work>();
  readonly outstanding = new Map<string, { output: number | null; capped: boolean; model: boolean }>();
  /** Attempts whose required end line failed: until a restart's replay accounts for them, the run does not close cleanly. */
  readonly unsettled = new Set<string>();
  readonly denials = new Map<string, number>();
  receipt: Receipt | null = null;
  endSeq = 0;
  closing: Promise<Receipt> | null = null;
  #lock: Promise<unknown> = Promise.resolve();
  #drained: (() => void) | null = null;

  constructor(iss: string, runId: string, sessionId: string, deadline: number) {
    this.iss = iss;
    this.runId = runId;
    this.sessionId = sessionId;
    this.deadline = deadline;
  }

  /** Serialize all mutations for this run. */
  locked<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.#lock.then(fn, fn);
    this.#lock = next.catch(() => {});
    return next;
  }

  /** Track open work. Returns the function that removes it. */
  track(item: Work): () => void {
    this.work.add(item);
    return () => {
      this.work.delete(item);
      if (this.work.size === 0 && this.outstanding.size === 0) this.#drained?.();
    };
  }

  cut(reason: Refusal, keep?: (w: Work) => boolean): void {
    for (const item of [...this.work]) if (!keep?.(item)) item.abort(reason);
  }

  drained(): Promise<void> {
    if (this.work.size === 0 && this.outstanding.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#drained = () => {
        this.#drained = null;
        resolve();
      };
    });
  }

  settleCheck(): void {
    if (this.work.size === 0 && this.outstanding.size === 0) this.#drained?.();
  }
}

export interface RunsOptions {
  policy: GatewayPolicy;
  policySha256: string;
  imageDigest: string;
  records: Records;
  journal: Journal;
  verifier: TokenVerifier;
  now: () => number;
  /** Whether this operation id may be dispatched for this issuer now (route state and qualification). */
  usableOperation: (iss: string, operation: string) => boolean;
  /** The grant store's blocked flag (an unfinished loosening of a grant file). */
  grantsBlocked?: () => boolean;
  /** How many runs not held may have first control denials tracked (default CONTROL_DENIALS_MAX; tests lower it). */
  controlDenialsMax?: number;
}

/** Restore intents in the record stream with no `restore` or `restore-failed` after them, by issuer and session. */
export function pendingRestores(records: Iterable<{ record: ParsedRecord }>): Map<string, { iss: string; session: string; seq: number }> {
  const intents = new Map<string, { iss: string; session: string; seq: number }>();
  for (const { record } of records) {
    if (record.kind !== "control" || typeof record.iss !== "string" || typeof record.session !== "string" || record.run !== undefined) continue;
    const k = `${record.iss}\n${record.session}`;
    if (record.event === "restore-intent") intents.set(k, { iss: record.iss, session: record.session, seq: record.seq });
    else if (record.event === "restore" || record.event === "restore-failed") intents.delete(k);
  }
  return intents;
}

/**
 * The owner's offline recovery of one unfinished restore (`main.ts resolve-restore`). Only the exact outstanding intent is
 * paired: a journal without the kill finished the restore on disk (`restore`), one still holding it never loosened
 * (`restore-failed`). A typo or a second invocation finds no pending intent and writes nothing.
 */
export function resolveRestore(records: Records, journal: Journal, iss: string, session: string, start: RecordInput): "restore" | "restore-failed" {
  if (!pendingRestores(records.replay()).has(`${iss}\n${session}`)) throw new Error(`no unfinished restore of session ${session} (issuer ${iss}) is in the records`);
  const event = journal.isSessionKilled(iss, session) ? "restore-failed" : "restore";
  records.append(start);
  records.append({ kind: "control", event, iss, session, actor: "owner", reason: "recovered" });
  return event;
}

/** Issuer resume intents with no `issuer-resume` or `issuer-resume-failed` after them, by issuer (addendum §3 step 6). */
export function pendingResumes(records: Iterable<{ record: ParsedRecord }>): Map<string, { iss: string; generation: number; seq: number }> {
  const intents = new Map<string, { iss: string; generation: number; seq: number }>();
  for (const { record } of records) {
    if (record.kind !== "control" || typeof record.iss !== "string" || record.run !== undefined) continue;
    if (record.event === "issuer-resume-intent" && typeof record.generation === "number") intents.set(record.iss, { iss: record.iss, generation: record.generation, seq: record.seq });
    else if (record.event === "issuer-resume" || record.event === "issuer-resume-failed") intents.delete(record.iss);
  }
  return intents;
}

/**
 * The owner's offline recovery of one unfinished issuer resume (`main.ts resolve-resume`), by the same rule as resolve-restore: a
 * journal whose row for the issuer is the resume of the intent's generation finished it on disk (`issuer-resume`); one still
 * holding that suspension never loosened (`issuer-resume-failed`). No pending intent: nothing is written.
 */
export function resolveResume(records: Records, journal: Journal, iss: string, start: RecordInput): "issuer-resume" | "issuer-resume-failed" {
  const intent = pendingResumes(records.replay()).get(iss);
  if (!intent) throw new Error(`no unfinished resume of issuer ${iss} is in the records`);
  const row = journal.issuer(iss);
  const done = row !== null && !row.suspended && row.priorGeneration === intent.generation;
  records.append(start);
  if (done) records.append({ kind: "control", event: "issuer-resume", iss, generation: row.generation, priorGeneration: intent.generation, actor: "owner", reason: "recovered" });
  else records.append({ kind: "control", event: "issuer-resume-failed", iss, generation: intent.generation, actor: "owner", reason: "recovered" });
  return done ? "issuer-resume" : "issuer-resume-failed";
}

export class RunRegistry {
  readonly #o: RunsOptions;
  readonly #runs = new Map<string, Run>();
  /** Runs whose first PUT is in progress: concurrent identical first PUTs share one Run and its lock. */
  readonly #pending = new Map<string, Run>();
  readonly #byKey = new Map<string, Run>();
  /** Session restores whose journal change is on disk but whose completion line is not: still killed here. */
  readonly #restoring = new Set<string>();
  #blocked = false;
  /** Issuers blocked in memory (addendum §3 step 1): set before the journal row is written, cleared only after a resume's ACK. */
  readonly #blockedIssuers = new Set<string>();
  /** Every admitted key hash with a future deadline, live or ended, by hash (addendum §3 step 3): never reused through its
   *  deadline, and answered `issuer_suspended` while its issuer is suspended, also after a restart. */
  readonly #reserved = new Map<string, { iss: string; runId: string; deadline: number }>();
  /** Called with an issuer the moment it is blocked, so Git, fetch and other planes cut their own work too. */
  readonly #onBlock = new Set<(iss: string) => void>();
  /** Attempts a crash left without an end: shown as unknown in the usage view (never given a synthetic end line). */
  readonly orphans = new Set<string>();
  /** Credential accepts holding a reserved line for their end, by attempt id. */
  readonly #credentialEnds = new Map<string, { use(n?: number): void; release(): void }>();
  /** Saturating counts of refusals before authentication: memory only (S §8.2). */
  readonly unauthenticated = new Map<string, number>();
  /** Saturating counts of refused control PUTs that leave no record line, by reason: memory only (S §8.2). See `admit`. */
  readonly controlRefusals = new Map<string, number>();
  /**
   * First control-PUT refusals, by (iss, run), of runs the registry does not hold: each reason's count, its first line written.
   * Rebuilt from the records on restart and handed to the run when it is admitted or closed, so a reason never gets a second
   * first line (S §8.2).
   */
  readonly #unheldDenials = new Map<string, { deadline: number; reasons: Map<string, number> }>();
  /** During `rebuild` only: the runs the records admit or close, and their first refusals before that, kept apart from the
   *  bound on `#unheldDenials` (each is handed to its run when replay reaches its admission or close). */
  readonly #replayHeld = new Set<string>();
  readonly #replayInterim = new Map<string, Map<string, number>>();
  #timers = new Map<string, NodeJS.Timeout>();

  constructor(options: RunsOptions) {
    this.#o = options;
  }

  get policy(): GatewayPolicy {
    return this.#o.policy;
  }

  /** Append one record line; RecordsUnavailable propagates. `ordinary` lines stop at the reserve; reserved ones always try. */
  write(input: RecordInput, ordinary = true): { seq: number; line: string } {
    const records = this.#o.records;
    if (!records.healthy) throw new RecordsUnavailable("records are unavailable");
    // Never write a line dated before the last one: a clock rolled back stops service (S §2.2).
    if (this.clockBehind()) throw new RecordsUnavailable("the clock is behind the last record");
    // A quota observation linked to an open credential attempt (an owner check) uses a line that attempt reserved.
    if (input.kind === "quota" && typeof input.id === "string" && this.#credentialEnds.has(input.id)) {
      const out = records.append(input);
      this.#credentialEnds.get(input.id)!.use(1);
      return out;
    }
    if (input.kind === "credential" && typeof input.id === "string") {
      // A credential accept holds one line for its end, and `linkedLines` more for observations linked to it.
      if (input.event === "accept") {
        const { linkedLines, ...line } = input;
        const claim = records.claim(2 + (typeof linkedLines === "number" ? linkedLines : 0));
        if (!claim) throw new RecordsUnavailable("records are at their reserve");
        try {
          const out = records.append(line);
          claim.use(1);
          this.#credentialEnds.set(input.id, claim);
          return out;
        } catch (error) {
          claim.release();
          throw error;
        }
      }
      if (input.event === "end") {
        const held = this.#credentialEnds.get(input.id);
        this.#credentialEnds.delete(input.id);
        try {
          return records.append(input);
        } finally {
          held?.release();
        }
      }
    }
    if (ordinary) {
      const claim = records.claim(1);
      if (!claim) throw new RecordsUnavailable("records are at their reserve");
      try {
        return records.append(input);
      } finally {
        claim.release();
      }
    }
    return records.append(input);
  }

  /** The clock is behind the durable time watermark (the last record line). */
  clockBehind(): boolean {
    return this.#o.now() < this.#o.records.lastTime;
  }

  /** An unfinished loosening here: service stops until the owner recovers (S §8.1). */
  get blocked(): boolean {
    return this.#blocked;
  }

  /**
   * The one blocked check every plane uses (S §8.1): an unfinished or uncertain loosening in the journal, the run registry or
   * the grant store, or a clock behind the last record.
   */
  stateBlocked(): boolean {
    return this.#o.journal.blocked || this.#blocked || (this.#o.grantsBlocked?.() ?? false) || this.clockBehind();
  }

  /** A session kill in force here: in the journal, or with its restore not yet recorded as complete. */
  sessionKilled(iss: string, sessionId: string): boolean {
    return this.#o.journal.isSessionKilled(iss, sessionId) || this.#restoring.has(`${iss}\n${sessionId}`);
  }

  // ---- Issuer suspension (addendum §3) ----

  /** Whether `iss` is suspended: blocked in memory, or suspended in the journal's latest row. */
  issuerBlocked(iss: string): boolean {
    return this.#blockedIssuers.has(iss) || this.#o.journal.issuer(iss)?.suspended === true;
  }

  /** Register a cut for other planes (Git, fetch): called with each issuer as it is blocked. Returns the unregister function. */
  onIssuerBlocked(listener: (iss: string) => void): () => void {
    this.#onBlock.add(listener);
    return () => this.#onBlock.delete(listener);
  }

  /**
   * Block `iss` in memory before anything is written (addendum §3 step 1): every run of it loses its live authority (carriers,
   * delegations) and its open work, waiters, streams and tunnels, is cut; other planes' listeners cut theirs.
   */
  blockIssuer(iss: string): void {
    this.#blockedIssuers.add(iss);
    for (const run of [...this.#runs.values(), ...this.#pending.values()]) {
      if (run.iss !== iss) continue;
      run.delegations = new Map();
      run.token = null;
      if (run.keyHash && this.#byKey.get(run.keyHash) === run) this.#byKey.delete(run.keyHash);
      if (run.state === "live") run.state = "dormant";
      run.cut(suspended());
    }
    for (const listener of this.#onBlock) {
      try {
        listener(iss);
      } catch {
        // A plane's cut that throws still leaves the block in force here.
      }
    }
  }

  /** Lift the in-memory block, after a resume's row is durable and its snapshot acknowledged. */
  unblockIssuer(iss: string): void {
    this.#blockedIssuers.delete(iss);
  }

  /** Durably end every admission of `iss` (addendum §3 step 2): each run closes, drains its cuts and commits `end`. */
  async endIssuerRuns(iss: string): Promise<void> {
    // Admissions in flight finish (and refuse, being blocked) first; then every run not yet ended closes.
    await Promise.all([...this.#pending.values()].filter((r) => r.iss === iss).map((r) => r.locked(() => undefined)));
    const open = [...this.#runs.values()].filter((r) => r.iss === iss && r.state !== "ended");
    await Promise.all(open.map((r) => this.close(r.iss, r.runId, "suspended", { internal: true }).catch(() => undefined)));
  }

  /** Fence recovery (addendum §3 step 2 "On failure"): an uncertain suspension or resume stops loosening until the owner recovers. */
  fence(): void {
    this.#blocked = true;
  }

  /** PUT's issuer check (addendum §3 steps 3, 6): not suspended, and past a resume's fence by clock and by `iat`. */
  #assertIssuerOpen(iss: string, iat: number): void {
    if (this.issuerBlocked(iss)) throw suspended();
    const row = this.#o.journal.issuer(iss);
    if (row && !row.suspended && row.notBeforeIat !== undefined) {
      const nowS = Math.floor(this.#o.now() / 1000);
      if (nowS < row.notBeforeIat || iat <= row.notBeforeIat) throw new Refusal(403, "issuer_suspended", "The issuer was resumed: admissions need a fresh token issued after its cooldown.");
    }
  }

  #reserve(keyHash: string, iss: string, runId: string, deadline: number): void {
    if (Number.isSafeInteger(deadline) && deadline * 1000 > this.#o.now()) this.#reserved.set(keyHash, { iss, runId, deadline });
  }

  /** A reserved key hash of another run, with its deadline still ahead. */
  #reservedFor(keyHash: string): { iss: string; runId: string; deadline: number } | null {
    const entry = this.#reserved.get(keyHash);
    if (!entry) return null;
    if (entry.deadline * 1000 <= this.#o.now()) {
      this.#reserved.delete(keyHash);
      return null;
    }
    return entry;
  }

  // ---- Restart: rebuild from verified records (S §2.2 "Restart") ----

  /** Replay every record line, then finish interrupted closes and end runs a changed release or the deadline left behind. */
  /** web_fetch accepts of the minute before the last rebuild (web-fetch.ts seeds its rolling caps from them). */
  readonly recentFetches: { iss: string; run: string; t: number }[] = [];

  rebuild(): void {
    const nowMs = this.#o.now();
    let lastT = 0;
    const credentialOpen = new Set<string>();
    // Runs the records will hold (an admission or a close): their first refusals are kept whatever their deadline now, so the
    // end line that closes them carries them (R1). Other runs' refusals are kept only while their ID can still be PUT.
    for (const { record } of this.#o.records.replay()) {
      if (record.kind === "control" && (record.event === "admit" || record.event === "closing") && record.iss !== undefined && record.run !== undefined) this.#replayHeld.add(key(record.iss, record.run));
    }
    for (const { record } of this.#o.records.replay()) {
      lastT = Math.max(lastT, Date.parse(record.t));
      // Credential attempts (owner checks, refreshes, custody actions) carry no run: an accept without its end is an orphan too.
      if (record.kind === "credential" && typeof record.id === "string") {
        if (record.event === "accept") credentialOpen.add(record.id);
        else if (record.event === "end") credentialOpen.delete(record.id);
      }
      if (record.iss === undefined || record.run === undefined) continue;
      // The local fetch tool's rolling caps survive a restart: its accepts of the last minute, collected on this one pass.
      if (record.kind === "call" && record.event === "accept" && record.tool === "web_fetch" && nowMs - Date.parse(record.t) < 60_000) {
        this.recentFetches.push({ iss: record.iss, run: record.run, t: Date.parse(record.t) });
      }
      this.#replayLine(record);
    }
    this.#replayHeld.clear();
    this.#replayInterim.clear();
    // Refuse service on clock rollback past the durable time watermark.
    if (nowMs < lastT) throw new Error(`the clock (${new Date(nowMs).toISOString()}) is behind the last record (${new Date(lastT).toISOString()}): refusing to start`);
    // An unpaired restore intent whose journal change reached disk is an unfinished loosening: refuse to start (S §8.1).
    // One whose journal still holds the kill never loosened anything, and the stricter state simply stands.
    for (const id of credentialOpen) this.orphans.add(id);
    for (const { iss, session } of pendingRestores(this.#o.records.replay()).values()) {
      if (!this.#o.journal.isSessionKilled(iss, session)) throw new Error(`a restore of session ${session} (issuer ${iss}) is unfinished: check the journal, then run \`node src/main.ts resolve-restore ${iss} ${session}\``);
    }
    // The same for an issuer resume (addendum §3 step 7): its intent on disk with the journal already resumed is unfinished.
    for (const { iss, generation } of pendingResumes(this.#o.records.replay()).values()) {
      const row = this.#o.journal.issuer(iss);
      if (!(row?.suspended && row.generation === generation)) throw new Error(`a resume of issuer ${iss} (generation ${generation}) is unfinished: check the journal, then run \`node src/main.ts resolve-resume ${iss}\``);
    }
    for (const run of this.#runs.values()) {
      // Charge unused block tails, and full reservations for attempts with no end (crash orphans read unknown).
      for (const c of COUNTERS) run.spent[c] = run.allocated[c];
      for (const [id, o] of run.outstanding) {
        if (o.output !== null) run.outputTokens += o.output;
        if (o.model && !o.capped) run.uncappedUnknown = true;
        this.orphans.add(id);
      }
      run.outstanding.clear();
    }
  }

  #replayLine(r: ParsedRecord): void {
    const k = key(r.iss!, r.run!);
    let run = this.#runs.get(k);
    if (r.kind === "control" && (r.event === "admit" || r.event === "closing") && !run) {
      run = new Run(r.iss!, r.run!, typeof r.session === "string" ? r.session : "", Number(r.deadline));
      run.firstSeq = r.seq;
      this.#runs.set(k, run);
      this.#adoptDenials(run);
    }
    // A run kill's line carries the totals flushed at the kill: never fewer at the end (R2).
    const killed = r.kind === "control" && r.event === "kill" && r.scope === "run" && typeof r.denials === "object" && r.denials !== null ? (r.denials as Record<string, unknown>) : null;
    if (!run) {
      if (r.kind === "deny" && typeof r.reason === "string") this.#replayUnheldDenials(r.iss!, r.run!, { [r.reason]: 1 });
      else if (killed) this.#replayUnheldDenials(r.iss!, r.run!, killed);
      return;
    }
    if (killed) mergeMax(run.denials, killed);
    if (r.kind === "control") {
      if (r.event === "admit") {
        this.#reserve(String(r.keyHash), r.iss!, r.run!, Number(r.deadline));
        run.keyHash = String(r.keyHash);
        run.subjectDigest = String(r.subject);
        run.highestIat = Number(r.iat);
        run.payloadDigest = String(r.payload);
        run.ceiling = r.effective as Effective;
        run.policySha256 = String(r.policy);
        run.imageDigest = String(r.image);
      } else if (r.event === "renew") {
        run.highestIat = Number(r.iat);
        run.payloadDigest = String(r.payload);
        run.ceiling = r.effective as Effective;
      } else if (r.event === "budget") {
        const counter = r.counter as Durable;
        if (COUNTERS.includes(counter)) run.allocated[counter] = Math.max(run.allocated[counter], Number(r.allocated));
      } else if (r.event === "closing") {
        run.state = "closing";
        if (!run.policySha256 && typeof r.policy === "string") run.policySha256 = r.policy;
        if (!run.imageDigest && typeof r.image === "string") run.imageDigest = r.image;
      }
      else if (r.event === "end") {
        run.state = "ended";
        run.endSeq = r.seq;
        // The totals the end line flushed: a later kill never reports fewer (F2).
        if (typeof r.denials === "object" && r.denials !== null) mergeMax(run.denials, r.denials as Record<string, unknown>);
      }
    } else if (r.kind === "call" || r.kind === "credential") {
      if (r.event === "accept" && typeof r.id === "string") {
        const reserved = r.reserved as { input_bytes?: number; output_tokens?: number | null } | undefined;
        run.inputBytes += reserved?.input_bytes ?? 0;
        run.outstanding.set(r.id, { output: reserved?.output_tokens ?? null, capped: reserved?.output_tokens !== null && reserved?.output_tokens !== undefined, model: r.opKind === "model" });
      } else if (r.event === "end" && typeof r.id === "string") {
        const o = run.outstanding.get(r.id);
        run.outstanding.delete(r.id);
        const usage = r.usage as { native?: Record<string, unknown> } | null | undefined;
        const output = typeof r.output_tokens === "number" ? r.output_tokens : null;
        if (output !== null) run.outputTokens += output;
        else if (o?.output !== null && o?.output !== undefined) run.outputTokens += o.output;
        if (o && o.model && !o.capped && output === null && usage === null) run.uncappedUnknown = true;
      }
    } else if (r.kind === "deny" && typeof r.reason === "string") run.denials.set(r.reason, Math.max(1, run.denials.get(r.reason) ?? 0));
  }

  /** Finish what the last process left: interrupted closes, runs past their deadline, runs admitted under another release. */
  async finishInterrupted(): Promise<void> {
    const nowS = Math.floor(this.#o.now() / 1000);
    for (const run of [...this.#runs.values()]) {
      if (run.state === "ended") {
        if (run.deadline * 1000 + RECEIPT_GRACE_MS <= this.#o.now()) this.#forget(run);
        else this.#schedule(run);
        continue;
      }
      const changed = run.policySha256 !== this.#o.policySha256 || run.imageDigest !== this.#o.imageDigest;
      // A suspended issuer's admissions end before readiness (addendum §3 step 2 "Rebuild and finish cuts before readiness").
      const off = this.issuerBlocked(run.iss);
      if (run.state === "closing" || changed || off || run.deadline <= nowS) await this.close(run.iss, run.runId, changed ? "release_changed" : off ? "suspended" : run.deadline <= nowS ? "deadline" : "interrupted", { internal: true });
      else this.#schedule(run);
    }
  }

  // ---- Admission (S §2.2) ----

  #principal(iss: string): Principal {
    const p = this.#o.policy.principals.get(iss);
    if (!p) throw new Refusal(401, "unauthorized", "Unknown issuer.");
    return p;
  }

  /**
   * A run ID, checked before any lookup in the order addendum §2 fixes for every run route: the raw ID (400 invalid_id), the
   * authenticated issuer's prefix (403 policy_denied), the embedded deadline's grammar (400 invalid_id), then expiry (401 expired)
   * unless `expiry` is false (a frozen receipt and a repeated close stay readable through their grace). Returns the deadline.
   */
  checkId(iss: string, runId: string, opts: { expiry?: boolean } = {}): number {
    const prefix = this.#principal(iss).prefix;
    if (!ID_PATTERN.test(runId)) throw new Refusal(400, "invalid_id", "The run id is not valid.");
    if (!runId.startsWith(prefix)) throw new Refusal(403, "policy_denied", "The run id is not under this issuer's prefix.");
    const deadline = runIdDeadline(runId, prefix);
    if (deadline === null) throw new Refusal(400, "invalid_id", "The run id is not valid for this issuer.");
    if (opts.expiry !== false && deadline <= Math.floor(this.#o.now() / 1000)) throw new Refusal(401, "expired", "The run's deadline has passed.");
    return deadline;
  }

  /** A session ID: the raw ID (400 invalid_id), then the authenticated issuer's prefix (403 policy_denied). */
  checkSession(iss: string, sessionId: string): string {
    if (!ID_PATTERN.test(sessionId)) throw new Refusal(400, "invalid_id", "The session id is not valid.");
    if (!sessionId.startsWith(this.#principal(iss).prefix)) throw new Refusal(403, "policy_denied", "The session id is not under this issuer's prefix.");
    return sessionId;
  }

  #effective(principal: Principal, claims: RunClaims): Effective {
    const policy = this.#o.policy;
    const c = claims.grants;
    const ceiling = principal.grants;
    const catalogueModels = [...policy.providers.values()].flatMap((p) => p.models);
    const grants: RunGrants = {
      allowedTools: intersect(intersect(c.allowedTools, ceiling.allowedTools), [...policy.tools.keys()]),
      allowedModels: intersect(intersect(c.allowedModels, ceiling.allowedModels), catalogueModels),
      billing: intersect(c.billing, ceiling.billing),
      operations: intersect(c.operations, ceiling.operations).filter((op) => this.#o.usableOperation(principal.iss, op)),
      egress: intersect(c.egress, ceiling.egress, egressEq),
      intranet: intersect(intersect(c.intranet, ceiling.intranet), [...policy.intranet.keys()]),
      creditFallback: c.creditFallback && ceiling.creditFallback,
      // Catalogue ∩ ceiling ∩ claim, each repository at the lowest of the three accesses.
      repos: intersectRepos(intersectRepos(c.repos, ceiling.repos), Object.fromEntries([...policy.repositories].map((repo) => [repo, "write" as const]))),
    };
    grants.operations = grants.operations.filter((op) => grants.billing.includes(policy.routes.get(op)!.billing));
    const limits = Object.fromEntries(LIMIT_NAMES.map((k) => [k, Math.min(claims.limits?.[k] ?? principal.limits[k], principal.limits[k])])) as RunLimits;
    return { grants, limits };
  }

  #delegations(value: unknown, effective: Effective): Map<string, string> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refusal(400, "invalid_request", "delegations must be an object.");
    const out = new Map<string, string>();
    const nowMs = this.#o.now();
    for (const [name, jwt] of Object.entries(value)) {
      const endpoint = this.#o.policy.intranet.get(name);
      if (!endpoint || !effective.grants.intranet.includes(name)) throw new Refusal(403, "policy_denied", "A delegation names an endpoint the run is not granted.");
      if (typeof jwt !== "string" || jwt.length > MAX_JWT_BYTES || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(jwt)) throw new Refusal(400, "invalid_request", "A delegation is not a JWT.");
      const claims = delegationClaims(jwt);
      if (!claims || !(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(endpoint.audience)) throw new Refusal(403, "policy_denied", "A delegation is not for its endpoint's audience.");
      if (typeof claims.exp !== "number" || claims.exp * 1000 <= nowMs + DELEGATION_MARGIN_MS) throw new Refusal(401, "expired", "A delegation has expired.");
      out.set(name, jwt);
    }
    return out;
  }

  /**
   * PUT /control/v1/runs/:runId by an authenticated issuer. A refusal leaves a record line only once the issuer's token has
   * verified and names this run and deadline: then the first per (iss, run, reason) is written, as a data-plane refusal is (S §8.2
   * `deny`; the Linux VM Node 26 rerun found ten refused PUTs had left nothing to read). Before that point the ID is the caller's
   * and is never written: the refusal is counted in `controlRefusals` only.
   */
  async admit(iss: string, runId: string, body: unknown): Promise<{ runId: string; sessionId: string; leaseExpiresAt: string; policySha256: string; imageDigest: string }> {
    const bound: { deadline?: number } = {};
    try {
      return await this.#admit(iss, runId, body, bound);
    } catch (error) {
      if (error instanceof Refusal && error.status !== 499) {
        if (bound.deadline === undefined) this.countControlRefusal(error);
        else this.#controlDeny(iss, runId, bound.deadline, error);
      }
      throw error;
    }
  }

  /** Count a control PUT refused before any record could name its run (also the route's own refusals, control.ts). */
  countControlRefusal(refusal: Refusal): void {
    if (refusal.status !== 499) bump(this.controlRefusals, refusal.code);
  }

  /**
   * A refused PUT whose token verified for this run. A run the registry holds coalesces through its own denials, unless it is
   * closing or ended: its receipt is frozen, so the refusal is counted outside it. Any other run through `#unheldDenials`, bounded
   * by `controlDenialsMax` runs. A refusal is marked written only once its line is; one that cannot be written, or arrives past
   * the bound, is counted in `controlRefusals`.
   */
  #controlDeny(iss: string, runId: string, deadline: number, refusal: Refusal): void {
    const k = key(iss, runId);
    const run = this.#runs.get(k);
    if (run && (run.state === "closing" || run.state === "ended")) return bump(this.controlRefusals, refusal.code);
    try {
      if (run) return this.deny(run, refusal.code, refusal.status, "control.put");
      const entry = this.#unheldDenials.get(k);
      if (entry?.reasons.has(refusal.code)) return bump(entry.reasons, refusal.code);
      if (!entry && this.#unheldDenials.size >= (this.#o.controlDenialsMax ?? CONTROL_DENIALS_MAX)) {
        const nowS = Math.floor(this.#o.now() / 1000);
        for (const [other, e] of this.#unheldDenials) if (e.deadline <= nowS) this.#unheldDenials.delete(other);
        if (this.#unheldDenials.size >= (this.#o.controlDenialsMax ?? CONTROL_DENIALS_MAX)) return bump(this.controlRefusals, refusal.code);
      }
      this.write({ kind: "deny", event: "deny", iss, run: runId, reason: refusal.code, status: refusal.status, operation: "control.put" });
      const held = entry ?? { deadline, reasons: new Map<string, number>() };
      held.reasons.set(refusal.code, 1);
      this.#unheldDenials.set(k, held);
    } catch {
      // Records unavailable: the caller still gets its refusal, and the next one tries the line again.
      bump(this.controlRefusals, refusal.code);
    }
  }

  /**
   * Replayed first refusals (a `deny` line, or a run kill's totals) of a run not (yet) held. Kept for a run the records go on to
   * admit or close, whatever its deadline, apart from the bound; otherwise only while its ID can still be PUT, within the bound.
   */
  #replayUnheldDenials(iss: string, runId: string, totals: Record<string, unknown>): void {
    // A kill with nothing refused yet takes no slot (F1).
    if (Object.keys(totals).length === 0) return;
    const k = key(iss, runId);
    if (this.#replayHeld.has(k)) {
      const interim = this.#replayInterim.get(k) ?? new Map<string, number>();
      mergeMax(interim, totals);
      return void this.#replayInterim.set(k, interim);
    }
    const prefix = this.#o.policy.principals.get(iss)?.prefix;
    const deadline = (prefix === undefined ? null : runIdDeadline(runId, prefix)) ?? 0;
    if (deadline <= Math.floor(this.#o.now() / 1000)) return;
    let entry = this.#unheldDenials.get(k);
    // The same bound as live refusals: past it, a recovered ID is not tracked (F1).
    if (!entry && this.#unheldDenials.size >= (this.#o.controlDenialsMax ?? CONTROL_DENIALS_MAX)) return;
    entry ??= { deadline, reasons: new Map<string, number>() };
    mergeMax(entry.reasons, totals);
    this.#unheldDenials.set(k, entry);
  }

  /** A run entering the registry takes over the first refusals recorded before it was held, counts included. */
  #adoptDenials(run: Run): void {
    const k = key(run.iss, run.runId);
    const interim = this.#replayInterim.get(k);
    this.#replayInterim.delete(k);
    for (const [reason, n] of interim ?? []) bump(run.denials, reason, n);
    const entry = this.#unheldDenials.get(k);
    if (!entry) return;
    this.#unheldDenials.delete(k);
    for (const [reason, n] of entry.reasons) bump(run.denials, reason, n);
  }

  async #admit(iss: string, runId: string, body: unknown, bound: { deadline?: number }): Promise<{ runId: string; sessionId: string; leaseExpiresAt: string; policySha256: string; imageDigest: string }> {
    const idDeadline = this.checkId(iss, runId);
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Refusal(400, "invalid_request", "The body must be an object.");
    const b = body as Record<string, unknown>;
    const keys = Object.keys(b).sort().join(",");
    if (keys !== "deadline,delegations,runKeySha256,token") throw new Refusal(400, "invalid_request", "The body is {token, runKeySha256, deadline, delegations}.");
    if (typeof b.token !== "string" || typeof b.runKeySha256 !== "string" || !/^[0-9a-f]{64}$/.test(b.runKeySha256) || b.deadline !== idDeadline) throw new Refusal(400, "invalid_request", "The body's fields are not valid.");
    const claims = await this.#o.verifier.verify(iss, b.token);
    const matches = claims.runId === runId && claims.deadline === idDeadline;
    // From here a refusal may be recorded: the ID is the one the issuer signed.
    if (matches) bound.deadline = idDeadline;
    // Suspension right after verification, before any lookup or closed-run conflict (addendum §3 step 3).
    this.#assertIssuerOpen(iss, claims.iat);
    if (!matches) throw new Refusal(400, "invalid_id", "The token is for another run or deadline.");
    const principal = this.#principal(iss);
    const k = key(iss, runId);
    let existing = this.#runs.get(k) ?? this.#pending.get(k);
    if (!existing) this.#pending.set(k, (existing = new Run(iss, runId, claims.sessionId, claims.deadline)));
    const run = existing;
    return run.locked(async () => {
      try {
        return await this.#admitLocked(run, k, iss, runId, b, claims, principal);
      } finally {
        if (this.#pending.get(k) === run) this.#pending.delete(k);
      }
    });
  }

  async #admitLocked(existing: Run, k: string, iss: string, runId: string, b: Record<string, unknown>, claims: RunClaims, principal: Principal) {
    {
      // Restrictions are rechecked after every wait.
      this.checkId(iss, runId);
      this.#assertIssuerOpen(iss, claims.iat);
      if (this.stateBlocked() || !this.#o.records.healthy) throw new Refusal(503, "state_unavailable", "The gateway admits nothing until the owner recovers its state.");
      if (existing.state === "closing" || existing.state === "ended") throw new Refusal(409, "run_conflict", "That run has closed.");
      if (this.#o.journal.isRunKilled(iss, runId) || this.sessionKilled(iss, claims.sessionId)) throw new Refusal(403, "run_killed", "The run or its session is killed.");
      const effective = this.#effective(principal, claims);
      const delegations = this.#delegations(b.delegations, effective);
      const subject = sha256(`${iss}\n${claims.sub}`);
      const payload = sha256(canonical({ claims, delegations: Object.fromEntries([...delegations].map(([n, d]) => [n, sha256(d)])) }));
      const keyHash = b.runKeySha256 as string;
      const nowMs = this.#o.now();
      const first = existing.firstAccepted.get(claims.jti) ?? nowMs;
      const lease = Math.min(claims.exp * 1000, first + MAX_TOKEN_SECONDS * 1000);

      if (!this.#runs.has(k)) {
        // S §2.2 / §3.3: the run's whole life fits the issuer's runSeconds.
        if (claims.deadline * 1000 - nowMs > effective.limits.runSeconds * 1000) throw new Refusal(403, "policy_denied", "The run's deadline is past the issuer's runSeconds.");
        // A key hash bound to any run not yet ended, live or dormant after a restart, is refused; so is one any admission
        // reserved through its deadline, ended runs included (addendum §3 step 3).
        for (const other of this.#runs.values()) if (other !== existing && other.state !== "ended" && other.keyHash === keyHash) throw new Refusal(409, "run_conflict", "That run key is already bound to another run.");
        const held = this.#reservedFor(keyHash);
        if (held && (held.iss !== iss || held.runId !== runId)) throw new Refusal(409, "run_conflict", "That run key was bound to another run.");
        if (this.#liveCount() >= this.#o.policy.capacity.runs) throw new Refusal(429, "capacity_exceeded", "The gateway admits no more runs now.");
        const reserve = this.#o.records.claim(RUN_FIXED_LINES + RUN_DENY_LINES);
        if (!reserve) throw new RecordsUnavailable("records are at their reserve");
        let line: { seq: number };
        try {
          line = this.write({
            kind: "control", event: "admit", iss, run: runId, session: claims.sessionId, deadline: claims.deadline, subject, keyHash,
            lease: new Date(lease).toISOString(), iat: claims.iat, payload, effective, policy: this.#o.policySha256, image: this.#o.imageDigest,
          });
        } catch (error) {
          reserve.release();
          throw error;
        }
        this.#reserve(keyHash, iss, runId, claims.deadline);
        Object.assign(existing, { keyHash, subjectDigest: subject, highestIat: claims.iat, payloadDigest: payload, ceiling: effective, firstSeq: line.seq, policySha256: this.#o.policySha256, imageDigest: this.#o.imageDigest, denyLines: RUN_DENY_LINES });
        this.#reserves.set(existing, reserve);
        this.#runs.set(k, existing);
        this.#adoptDenials(existing);
        this.#schedule(existing);
      } else {
        // The binding is immutable: same key, session, subject and deadline.
        if (existing.keyHash !== keyHash || existing.sessionId !== claims.sessionId || existing.subjectDigest !== subject || existing.deadline !== claims.deadline) throw new Refusal(409, "run_conflict", "The PUT changes the run's binding.");
        if (claims.iat < existing.highestIat) throw new Refusal(409, "run_conflict", "An older issuance.");
        if (claims.iat === existing.highestIat) {
          if (payload !== existing.payloadDigest) throw new Refusal(409, "run_conflict", "The same issuance with a different payload.");
          // The same PUT: the prior success while valid, nothing recharged or reset. After a restart this reattaches.
          if (existing.state === "live" && existing.token === b.token) return this.#answer(existing);
        } else {
          if (!existing.ceiling || !subset(effective, existing.ceiling)) throw new Refusal(409, "run_conflict", "A renewal may only narrow the run.");
          this.write({ kind: "control", event: "renew", iss, run: runId, session: claims.sessionId, iat: claims.iat, payload, effective, lease: new Date(lease).toISOString() });
          existing.highestIat = claims.iat;
          existing.payloadDigest = payload;
          existing.ceiling = effective;
        }
        if (!this.#reserves.has(existing)) {
          // After a restart: only the catalogue reasons this run has not yet been denied for still need a line.
          const unseen = REFUSAL_CODES.filter((c) => !existing.denials.has(c)).length;
          const reserve = this.#o.records.claim(RUN_FIXED_LINES + unseen);
          if (!reserve) throw new RecordsUnavailable("records are at their reserve");
          this.#reserves.set(existing, reserve);
          existing.denyLines = unseen;
        }
      }
      // Just before the run goes live: a suspension that landed during this admission's writes still refuses it.
      if (this.issuerBlocked(iss)) throw suspended();
      // Commit before swapping, then cut work no longer authorized.
      if (existing.keyHash) this.#byKey.delete(existing.keyHash);
      existing.firstAccepted.set(claims.jti, first);
      existing.token = b.token as string;
      existing.claims = claims;
      existing.effective = existing.ceiling;
      existing.delegations = delegations;
      existing.leaseUntilMs = lease;
      existing.state = "live";
      this.#byKey.set(keyHash, existing);
      existing.cut(new Refusal(403, "policy_denied", "A renewal narrowed the run past this work."), (w) => w.allowed(existing.effective!));
      this.#scheduleLease(existing);
      return this.#answer(existing);
    }
  }

  readonly #reserves = new Map<Run, { release(): void; use?(n?: number): void }>();
  #leaseTimers = new Map<Run, NodeJS.Timeout>();

  #answer(run: Run) {
    return { runId: run.runId, sessionId: run.sessionId, leaseExpiresAt: new Date(run.leaseUntilMs).toISOString(), policySha256: this.#o.policySha256, imageDigest: this.#o.imageDigest };
  }

  #liveCount(): number {
    let n = 0;
    for (const run of this.#runs.values()) if (run.state === "live" || run.state === "dormant") n++;
    return n;
  }

  /** Expiry cuts open work and disables both carriers until a valid renewal. A local timer: it calls nothing upstream. */
  #scheduleLease(run: Run): void {
    clearTimeout(this.#leaseTimers.get(run));
    const timer = setTimeout(() => {
      if (run.state === "live" && this.#o.now() >= run.leaseUntilMs) run.cut(new Refusal(401, "expired", "The run's token expired."));
    }, Math.max(0, run.leaseUntilMs - this.#o.now()) + 1);
    timer.unref();
    this.#leaseTimers.set(run, timer);
  }

  /** The absolute deadline closes the run; after it the terminal entry is discarded. */
  #schedule(run: Run): void {
    const k = key(run.iss, run.runId);
    clearTimeout(this.#timers.get(k));
    const ended = run.state === "ended";
    const at = run.deadline * 1000 + (ended ? RECEIPT_GRACE_MS : 0);
    const ms = Math.max(0, at - this.#o.now());
    const timer = setTimeout(() => {
      // A timer can wake early (its delay is capped at 2^31−1 ms): re-arm until the deadline really has passed.
      if (this.#o.now() < at) return this.#schedule(run);
      if (run.state === "ended") return this.#forget(run);
      void this.close(run.iss, run.runId, "deadline", { internal: true }).catch(() => {});
    }, Math.min(ms, 2 ** 31 - 1));
    timer.unref();
    this.#timers.set(k, timer);
  }

  #forget(run: Run): void {
    const k = key(run.iss, run.runId);
    clearTimeout(this.#timers.get(k));
    clearTimeout(this.#leaseTimers.get(run));
    this.#timers.delete(k);
    this.#leaseTimers.delete(run);
    if (this.#runs.get(k) === run) this.#runs.delete(k);
    if (run.keyHash && this.#byKey.get(run.keyHash) === run) this.#byKey.delete(run.keyHash);
  }

  // ---- Carriers (S §2.1 table) ----

  /**
   * The live run a data-plane request is for. Exactly one carrier: `Authorization: Bearer <run key or JWT>`, or for Anthropic
   * routes `x-api-key: <run key or JWT>`. Duplicate, mixed or malformed carriers are refused. Kill, closing and expiry are checked
   * only after authentication, so an invalid token learns nothing about another run.
   */
  async authenticate(headers: { authorization?: string[] | undefined; "x-api-key"?: string[] | undefined }, allowApiKey: boolean, path: string): Promise<Run> {
    const auth = headers.authorization ?? [];
    const keys = headers["x-api-key"] ?? [];
    // An `x-api-key` byte-equal to the one Bearer value is that carrier repeated (Grok Build sends both, k3s run 2), not a
    // second one; any other `x-api-key` beside a Bearer is still a mixed carrier.
    const repeated = auth.length === 1 && keys.length === 1 && auth[0] === `Bearer ${keys[0]}`;
    const apiKey = repeated || !allowApiKey ? [] : keys;
    if (!allowApiKey && keys.length && !repeated) throw new Refusal(401, "unauthorized", "This route takes a Bearer carrier only.");
    if (auth.length + apiKey.length !== 1) throw new Refusal(401, "unauthorized", "Exactly one carrier is required.");
    let value: string;
    if (auth.length === 1) {
      const m = /^Bearer ([\x21-\x7e]+)$/.exec(auth[0]!);
      if (!m) throw new Refusal(401, "unauthorized", "The carrier is malformed.");
      value = m[1]!;
    } else value = apiKey[0]!;
    if (/^[0-9a-f]{64}$/.test(value)) return this.byRunKey(value, path);
    // A token of an issuer this path does not serve is refused before it is verified or looked up (addendum §2).
    const iss = TokenVerifier.claimedIssuer(value);
    if (!iss || this.#o.policy.principals.get(iss)?.listener !== path) throw new Refusal(401, "unauthorized", "The carrier is not a run key or a run token for this listener.");
    const claims = await this.#o.verifier.verify(iss, value);
    // Suspension right after path match and verification, before the current-token lookup (addendum §3 step 3).
    if (this.issuerBlocked(iss)) throw suspended();
    const run = this.#runs.get(key(iss, claims.runId));
    // A direct JWT must match the latest admitted token exactly.
    if (!run || run.token !== value) throw new Refusal(401, "run_unknown", "That token is not the run's current admission.");
    this.assertLive(run);
    return run;
  }

  /**
   * The live run a run key (64 lowercase hex) belongs to on logical path `path`: the CONNECT carrier, and the key form of the data
   * carriers. A key no run holds and a key of a run whose issuer uses another path get the identical refusal.
   */
  byRunKey(value: string, path: string): Run {
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Refusal(401, "unauthorized", "The carrier is malformed.");
    const hash = sha256(Buffer.from(value, "ascii"));
    const run = this.#byKey.get(hash);
    if (!run) {
      // A denial-only hash: an admission of a suspended issuer on this path, live or ended, through its deadline.
      const held = this.#reservedFor(hash);
      if (held && this.#o.policy.principals.get(held.iss)?.listener === path && this.issuerBlocked(held.iss)) throw suspended();
      throw unknownKey();
    }
    if (this.#o.policy.principals.get(run.iss)?.listener !== path) throw unknownKey();
    this.assertLive(run);
    return run;
  }

  /** Kill, suspension, closing, lease expiry and deadline, in that order. */
  assertLive(run: Run): void {
    if (this.#o.journal.isRunKilled(run.iss, run.runId) || this.sessionKilled(run.iss, run.sessionId)) throw new Refusal(403, "run_killed", "The run is killed.");
    if (this.issuerBlocked(run.iss)) throw suspended();
    if (run.state !== "live" || !run.effective) throw new Refusal(401, "run_unknown", "The run is not live.");
    if (this.stateBlocked()) throw new Refusal(503, "state_unavailable", "The gateway is not serving until the owner recovers its state.");
    const nowMs = this.#o.now();
    if (nowMs >= run.leaseUntilMs) throw new Refusal(401, "expired", "The run's token has expired.");
    if (nowMs >= run.deadline * 1000) throw new Refusal(401, "expired", "The run's deadline has passed.");
  }

  // ---- Budgets (S §6.1 step 3, §8.2) ----

  /**
   * Charge one unit of `counter` (and `calls` with it), before any body is read, refusals included. Durable blocks are allocated
   * ahead of use, never beyond the limit; a killed or spent run allocates none. False when the budget is spent (saturating).
   */
  charge(run: Run, counter: Counter | null): boolean {
    const limits = run.effective!.limits;
    const limitOf = (c: Durable): number => limits[c];
    // A tunnel charges `calls` durably and takes one of the run's concurrent tunnel slots in memory.
    if (counter === "tunnels" && (run.openTunnels >= limits.tunnels || run.openTunnels + run.sockets.size >= limits.connections)) return false;
    const counters: Durable[] = counter && counter !== "calls" && counter !== "tunnels" ? ["calls", counter] : ["calls"];
    for (const c of counters) if (run.spent[c] >= limitOf(c)) return false;
    for (const c of counters) {
      if (run.spent[c] + 1 > run.allocated[c]) {
        const allocated = Math.min(limitOf(c), run.allocated[c] + BLOCK);
        this.write({ kind: "control", event: "budget", iss: run.iss, run: run.runId, session: run.sessionId, counter: c, allocated });
        run.allocated[c] = allocated;
      }
      run.spent[c]++;
    }
    if (counter === "tunnels") run.openTunnels++;
    return true;
  }

  /** Give back a tunnel slot when it closes. */
  releaseTunnel(run: Run): void {
    run.openTunnels = Math.max(0, run.openTunnels - 1);
  }

  /** Record the first pre-accept refusal per (iss, run, reason); count repeats in memory. Throws RecordsUnavailable. */
  deny(run: Run | null, reason: string, status: number, operation: string | null): void {
    if (!run) {
      this.unauthenticated.set(reason, Math.min(Number.MAX_SAFE_INTEGER, (this.unauthenticated.get(reason) ?? 0) + 1));
      return;
    }
    const seen = run.denials.get(reason) ?? 0;
    if (seen === 0) {
      const line: RecordInput = { kind: "deny", event: "deny", iss: run.iss, run: run.runId, session: run.sessionId, reason, status, operation: operation ?? "unknown" };
      // A catalogue reason's first denial uses a line the run reserved at admission; any other reason needs ordinary space.
      const reserve = this.#reserves.get(run);
      if (reserve && run.denyLines > 0 && (REFUSAL_CODES as readonly string[]).includes(reason)) {
        this.write(line, false);
        reserve.use?.(1);
        run.denyLines--;
      } else this.write(line);
    }
    run.denials.set(reason, Math.min(Number.MAX_SAFE_INTEGER, seen + 1));
  }

  /**
   * Reserve bytes and output tokens and commit the `accept` line before anything goes upstream (S §6.1 step 5). `outputTokens` is
   * the requested cap, or null on a protocol without one (then the policy's outputTokens is a measured stop threshold).
   */
  accept(run: Run, kind: "call" | "credential", fields: Record<string, unknown> & { operation: string; opKind?: string }, reserve: { inputBytes: number; outputTokens: number | null; model: boolean; linkedLines?: number }, requestId?: string): Attempt {
    const limits = run.effective!.limits;
    if (reserve.model && run.uncappedUnknown) throw new Refusal(429, "budget_exhausted", "An earlier attempt's usage is unknown; no further model attempts on this budget.");
    if (run.inputBytes + reserve.inputBytes > limits.inputBytes) throw new Refusal(429, "budget_exhausted", "The run's input bytes are spent.");
    if (reserve.model && run.outputTokens + (reserve.outputTokens ?? 0) > limits.outputTokens) throw new Refusal(429, "budget_exhausted", "The run's output tokens are spent.");
    if (reserve.model && reserve.outputTokens === null && run.outputTokens >= limits.outputTokens) throw new Refusal(429, "budget_exhausted", "The run's output tokens are spent.");
    // The end line, and any lines linked to this attempt (quota observations, guard verdicts), are reserved before accept.
    const linked = reserve.linkedLines ?? 0;
    const endLine = this.#o.records.claim(1 + linked);
    if (!endLine) throw new RecordsUnavailable("records are at their reserve");
    let linkedLeft = linked;
    const id = `a${randomBytes(8).toString("hex")}`;
    const rid = requestId ?? `r${randomBytes(8).toString("hex")}`;
    const reserved = { input_bytes: reserve.inputBytes, output_tokens: reserve.outputTokens };
    try {
      this.write({ kind, event: "accept", iss: run.iss, run: run.runId, session: run.sessionId, id, requestId: rid, ...fields, opKind: fields.opKind ?? (reserve.model ? "model" : "side"), reserved });
    } catch (error) {
      endLine.release();
      throw error;
    }
    run.inputBytes += reserve.inputBytes;
    if (reserve.outputTokens !== null) run.outputTokens += reserve.outputTokens;
    run.outstanding.set(id, { output: reserve.outputTokens, capped: reserve.outputTokens !== null, model: reserve.model });
    let ended = false;
    return {
      id,
      requestId: rid,
      reserved,
      linked: (input) => {
        if (ended || linkedLeft <= 0) throw new Error("no reserved line left for this attempt");
        linkedLeft--;
        this.write({ ...input, iss: run.iss, run: run.runId, session: run.sessionId, id }, false);
        endLine.use(1);
      },
      end: (result, extra = {}) => {
        if (ended) return;
        ended = true;
        try {
          this.write({ kind, event: "end", iss: run.iss, run: run.runId, session: run.sessionId, id, requestId: rid, operation: fields.operation, result, ...extra }, false);
        } catch (error) {
          // A required end that did not commit: the attempt is an orphan (unknown, full reservation kept) and the run cannot
          // close cleanly until a restart's replay accounts for it (S §8.2). The work is no longer outstanding here.
          run.outstanding.delete(id);
          run.unsettled.add(id);
          this.orphans.add(id);
          if (reserve.model && reserve.outputTokens === null) run.uncappedUnknown = true;
          endLine.release();
          run.settleCheck();
          throw error;
        }
        // Settled only once the end is durable: actual output replaces the reservation; unknown usage keeps all of it.
        const output = typeof extra.output_tokens === "number" ? extra.output_tokens : null;
        if (output !== null) run.outputTokens += output - (reserve.outputTokens ?? 0);
        else if (reserve.model && reserve.outputTokens === null && extra.usage === null) run.uncappedUnknown = true;
        run.outstanding.delete(id);
        endLine.release();
        run.settleCheck();
      },
    };
  }

  // ---- Close (S §2.2 "DELETE or absolute deadline") ----

  /** Close a run: admission first, then `closing`, drain, `end`, receipt. A repeat returns the same receipt. */
  close(iss: string, runId: string, reason: string, opts: { internal?: boolean } = {}): Promise<Receipt> {
    const k = key(iss, runId);
    if (!opts.internal) {
      // Prefix and grammar before the lookup; expiry only for a run not yet ended (its frozen receipt answers through the grace).
      this.checkId(iss, runId, { expiry: false });
      if (this.#runs.get(k)?.state !== "ended") this.checkId(iss, runId);
    }
    let run = this.#runs.get(k);
    if (!run) {
      // DELETE overtook the first PUT: the ID is closed for good.
      const deadline = runIdDeadline(runId, this.#principal(iss).prefix) ?? 0;
      run = new Run(iss, runId, "", deadline);
      run.policySha256 = this.#o.policySha256;
      run.imageDigest = this.#o.imageDigest;
      this.#runs.set(k, run);
      this.#adoptDenials(run);
      this.#schedule(run);
    }
    const target = run;
    // An ended run (also after a restart) answers its frozen receipt and writes nothing.
    if (target.state === "ended") return Promise.resolve(this.receipt(target));
    target.closing ??= target.locked(async () => {
      if (target.receipt) return target.receipt;
      if (target.unsettled.size) throw new Refusal(503, "records_unavailable", "An attempt's end line did not commit: restart the gateway so its records account for it before this run closes.");
      if (target.state !== "closing") {
        // The release pins travel on the closing line, so a run a DELETE closed before any admission replays with them.
        const line = this.write({ kind: "control", event: "closing", iss, run: runId, ...(target.sessionId ? { session: target.sessionId } : {}), reason, deadline: target.deadline, policy: target.policySha256, image: target.imageDigest }, false);
        if (!target.firstSeq) target.firstSeq = line.seq;
        target.state = "closing";
      }
      if (target.keyHash) this.#byKey.delete(target.keyHash);
      target.delegations = new Map();
      target.token = null;
      target.cut(new Refusal(401, "run_unknown", "The run is closing."));
      await target.drained();
      if (target.unsettled.size) throw new Refusal(503, "records_unavailable", "An attempt's end line did not commit: restart the gateway so its records account for it before this run closes.");
      const end = this.write({
        kind: "control", event: "end", iss, run: runId, ...(target.sessionId ? { session: target.sessionId } : {}), reason, spent: { ...target.spent }, inputBytes: target.inputBytes,
        outputTokens: target.outputTokens, denials: Object.fromEntries(target.denials),
      }, false);
      target.state = "ended";
      target.endSeq = end.seq;
      this.#reserves.get(target)?.release();
      this.#reserves.delete(target);
      // One expiry for the ended run, at deadline plus grace, whatever closed it (S §2.2 terminal lookups).
      this.#schedule(target);
      return this.receipt(target);
    }).catch((error: unknown) => {
      // A failed close never reports success; a retry after recovery runs it again.
      target.closing = null;
      throw error;
    });
    return target.closing;
  }

  /** Build (once) the frozen receipt from the record lines between the run's first line and its end. */
  receipt(run: Run): Receipt {
    if (run.receipt) return run.receipt;
    // One pass over the run's lines: the exported projection is hashed and counted as it is read; only bounds are kept.
    const digest = createHash("sha256");
    let rows = 0;
    let firstSeq = 0;
    let lastSeq = 0;
    let lastRaw = "";
    // One sequential read of the run's span: the exported projection is hashed and counted as it is read.
    for (const { line, record } of this.#o.records.lines(run.firstSeq - 1, run.endSeq)) {
      if (record.iss !== run.iss || record.run !== run.runId) continue;
      digest.update(`${exportLine(record)}\n`);
      rows++;
      firstSeq ||= record.seq;
      lastSeq = record.seq;
      lastRaw = line;
    }
    run.receipt = {
      schema: "blacksand.gateway-receipt/1", issuer: run.iss, run: run.runId, session: run.sessionId, imageDigest: run.imageDigest, policySha256: run.policySha256,
      firstSeq, lastSeq, rows, digest: digest.digest("hex"),
      // The raw global head at the end: the hash of the end line exactly as stored, for comparison with an external pin.
      headAtEnd: sha256(lastRaw.endsWith("\n") ? lastRaw : `${lastRaw}\n`),
    };
    return run.receipt;
  }

  /** GET /control/v1/runs/:runId/receipt: the frozen receipt and one page of its exact lines. */
  receiptPage(iss: string, runId: string, after: number, limit: number): { receipt: Receipt; lines: string[]; next: number; through: number } {
    this.checkId(iss, runId, { expiry: false });
    const run = this.#runs.get(key(iss, runId));
    // A frozen receipt stays readable through its grace period; anything else is rejected as expired.
    if (run?.state !== "ended") this.checkId(iss, runId);
    if (!run || run.state !== "ended") throw new Refusal(404, "not_found", "No closed run by that id.");
    const receipt = this.receipt(run);
    const page = this.#o.records.scan({ after: Math.max(after, receipt.firstSeq - 1), through: receipt.lastSeq, limit, filter: (r) => r.iss === iss && r.run === runId });
    return { receipt, lines: page.records.map(exportLine), next: page.next, through: receipt.lastSeq };
  }

  // ---- Kills (S §8.1) ----

  /** Kill one run: in force in memory at once, journaled, recorded, work cut. Returns whether it is durable. */
  killRun(iss: string, runId: string, actor: JournalActor, reason: KillReason): boolean {
    const run = this.#runs.get(key(iss, runId));
    const { durable } = this.#o.journal.killRun(iss, runId, run?.sessionId || null, actor, reason);
    let recorded = true;
    // The totals so far: the run's own, or, before its admission, the refusals recorded for its ID (R2).
    const denials = run?.denials ?? this.#unheldDenials.get(key(iss, runId))?.reasons ?? new Map<string, number>();
    try {
      this.write({ kind: "control", event: "kill", iss, run: runId, ...(run?.sessionId ? { session: run.sessionId } : {}), scope: "run", actor, reason, denials: Object.fromEntries(denials) }, false);
    } catch {
      recorded = false;
    }
    if (run) {
      run.delegations = new Map();
      run.cut(new Refusal(403, "run_killed", "The run was killed."));
    }
    return durable && recorded;
  }

  killSession(iss: string, sessionId: string, actor: JournalActor, reason: KillReason): boolean {
    const { durable } = this.#o.journal.killSession(iss, sessionId, actor, reason);
    let recorded = true;
    try {
      this.write({ kind: "control", event: "kill", iss, session: sessionId, scope: "session", actor, reason }, false);
    } catch {
      recorded = false;
    }
    for (const run of this.#runs.values()) {
      if (run.iss !== iss || run.sessionId !== sessionId) continue;
      // A restore needs a new admission: drop the live authority.
      run.delegations = new Map();
      run.token = null;
      if (run.keyHash) this.#byKey.delete(run.keyHash);
      if (run.state === "live") run.state = "dormant";
      run.cut(new Refusal(403, "run_killed", "The session was killed."));
    }
    return durable && recorded;
  }

  /** Admin only. Sync intent, loosen the journal, then record completion. Failed writes keep the stricter state. */
  restoreSession(iss: string, sessionId: string): void {
    if (this.stateBlocked()) throw new Refusal(503, "state_unavailable", "An earlier loosening is unfinished.");
    const k = `${iss}\n${sessionId}`;
    this.write({ kind: "control", event: "restore-intent", iss, session: sessionId, actor: "owner" }, false);
    // Still killed here until the completion line commits, whatever the journal file now says.
    this.#restoring.add(k);
    try {
      this.#o.journal.restoreSession(iss, sessionId);
    } catch (error) {
      // The journal kept the kill: pair the intent so a restart need not stop, and keep the stricter state.
      // An uncertain journal write may have dropped the kill on disk: leave the intent unpaired, so startup refuses if the kill
      // is gone, and block service now. Only a certain failure (the journal kept the kill) is recorded as `restore-failed`.
      if (this.#o.journal.blocked) {
        this.#blocked = true;
        throw error;
      }
      this.#restoring.delete(k);
      try {
        this.write({ kind: "control", event: "restore-failed", iss, session: sessionId, actor: "owner" }, false);
      } catch {
        // An unpaired intent with the kill still in the journal is safe at restart.
      }
      throw error;
    }
    try {
      this.write({ kind: "control", event: "restore", iss, session: sessionId, actor: "owner" }, false);
    } catch (error) {
      // The journal is looser than the record stream says: block service until the owner recovers.
      this.#blocked = true;
      throw error;
    }
    this.#restoring.delete(k);
  }

  find(iss: string, runId: string): Run | undefined {
    return this.#runs.get(key(iss, runId));
  }

  runs(): IterableIterator<Run> {
    return this.#runs.values();
  }

  /** Stop every local timer (shutdown). */
  stop(): void {
    for (const t of this.#timers.values()) clearTimeout(t);
    for (const t of this.#leaseTimers.values()) clearTimeout(t);
  }
}

/** Fields of record lines that never leave in an export or a query (S §8.2: private admission digests). */
export const PRIVATE_FIELDS = new Set(["keyHash", "subject", "payload", "fetchUrl"]);
/** The private fields the owner's `GET /admin/v1/records?includePrivate=1` adds back (addendum §4): the fetch URL only. */
export const OWNER_READABLE_FIELDS = new Set(["fetchUrl"]);

/** A record line as it leaves the gateway, in a receipt or a query: the stored line without private digests. */
export function exportLine(record: ParsedRecord): string {
  return JSON.stringify(Object.fromEntries(Object.entries(record).filter(([k]) => !PRIVATE_FIELDS.has(k))));
}

/** A delegation's claims, read but not verified (the endpoint verifies it): routing guards only. */
export function delegationClaims(jwt: string): Record<string, unknown> | null {
  try {
    const claims: unknown = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof claims === "object" && claims !== null && !Array.isArray(claims) ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export { ID_PATTERN };
