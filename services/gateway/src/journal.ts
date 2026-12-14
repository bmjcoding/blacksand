// The journal (S §8.1, Guard §3.2 with S Appendix A, addendum §3): kills, taint, flags and issuer suspension, keyed by issuer,
// durable across restarts.
//
// `journal.jsonl` is a snapshot: one line per restriction in force, `{op,iss,id,actor,at,reason,sessionId?,by?}`, and the
// whole file is replaced atomically (atomic.ts) on every change. Ops: `kill-run` (id = run, optional sessionId),
// `kill-session`, `taint-session` (by = tool), `flag-session` (by = `<tool>:<hookId>`). `actor` and `reason` are fixed codes.
// Each restriction is stored once. Nothing is pruned by age or size.
//
// `issuer-state` rows (addendum §3 step 2) hold the latest suspension state of one issuer each: `{op,iss,generation,suspended,
// actor,at,reason}` when suspended, `{op,iss,generation,suspended:false,actor,at,priorGeneration,notBeforeIat}` once resumed.
// A change allocates 1 + the highest generation any row holds (the first is 1), replacing that issuer's row; rows are never
// removed. A suspension tightens (memory first); a resume loosens (on disk first).
//
// Directions differ, and both lean toward refusing work:
// - Tightening (kill, taint, flag) applies in memory first and stays in force even when the write fails; the call answers
//   `durable: false` and the caller refuses what depended on it. A later change retries the write (an already-present
//   restriction reports durable only once a write has succeeded since the failure).
// - Loosening (admin `restoreSession`, the only one) writes the snapshot without the kill first and drops it in memory only
//   after that is durable. A failed write throws and the session stays killed.
// - A failure at or after the rename (AtomicError.uncertain) sets `blocked`: the server must refuse service until the owner
//   recovers (S §8.1 last paragraph). It stays set until restart.
// Run kills, taint and flags are never removed. A missing file (state is initialized offline), a malformed, unknown-field,
// duplicate or unterminated line stops `open`: guessing what a damaged journal held could lift a kill.

import { AtomicError, type FsOps, message, realFs, writeAtomic } from "./atomic.ts";
import { parseStrictJson } from "./json.ts";

export const JOURNAL_OPS = ["kill-run", "kill-session", "taint-session", "flag-session"] as const;
/** The suspension reasons an owner may give (addendum §3 step 1). */
export const SUSPEND_REASONS = ["compromise", "operator"] as const;
export type SuspendReason = (typeof SUSPEND_REASONS)[number];

/** One issuer's latest suspension state (addendum §3 step 2). */
export interface IssuerRow {
  op: "issuer-state";
  iss: string;
  generation: number;
  suspended: boolean;
  actor: "owner";
  at: string;
  /** Suspended rows only. */
  reason?: SuspendReason;
  /** Resumed rows only: the suspended row's generation this resume ended, and the first `iat` second admissions must exceed. */
  priorGeneration?: number;
  notBeforeIat?: number;
}
export type JournalOp = (typeof JOURNAL_OPS)[number];
export const JOURNAL_ACTORS = ["owner", "issuer", "gateway"] as const;
export type JournalActor = (typeof JOURNAL_ACTORS)[number];
/** Kill reasons, then the taint reason, then the flag reasons (a hook's flag verdict, deny verdict, or failure). */
export const KILL_REASONS = ["operator", "compromise", "budget", "deadline"] as const;
export type KillReason = (typeof KILL_REASONS)[number];
export const FLAG_REASONS = ["hook_flag", "hook_deny", "hook_failure"] as const;
export type FlagReason = (typeof FLAG_REASONS)[number];
export const JOURNAL_REASONS = [...KILL_REASONS, "untrusted_output", ...FLAG_REASONS] as const;
export type JournalReason = (typeof JOURNAL_REASONS)[number];

export interface JournalEntry {
  op: JournalOp;
  iss: string;
  id: string;
  actor: JournalActor;
  at: string;
  reason: JournalReason;
  sessionId?: string;
  by?: string;
}

export interface SessionStatus {
  killed: boolean;
  killedRuns: { id: string; actor: string; reason: string; at: string }[];
  tainted: { by: string; at: string; reason: string } | null;
  flagged: { by: string; at: string; reason: string } | null;
  /** The session kill's reason, or null when the session is not killed. */
  reason: string | null;
}

const FIELDS = new Set(["op", "iss", "id", "actor", "at", "reason", "sessionId", "by"]);
const MAX_ID = 512;
const MAX_LINE = 4096;
const ISO_MS = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

const isName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_ID && !/[\u0000-\u001f\u007f]/.test(value);
const isTime = (value: unknown): value is string => typeof value === "string" && ISO_MS.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const has = <T extends string>(list: readonly T[], value: unknown): value is T => (list as readonly unknown[]).includes(value);
const keyOf = (op: JournalOp | "issuer-state", iss: string, id: string): string => JSON.stringify([op, iss, id]);
const entryKey = (e: JournalEntry | IssuerRow): string => (e.op === "issuer-state" ? keyOf(e.op, e.iss, "") : keyOf(e.op, e.iss, e.id));

const ISSUER_FIELDS = new Set(["op", "iss", "generation", "suspended", "actor", "at", "reason", "priorGeneration", "notBeforeIat"]);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The issuer row this value is, or why it is not one. */
function checkIssuerRow(e: Record<string, unknown>): IssuerRow | string {
  for (const key of Object.keys(e)) if (!ISSUER_FIELDS.has(key)) return `unknown field ${key}`;
  if (!isName(e.iss) || !isCount(e.generation) || typeof e.suspended !== "boolean" || e.actor !== "owner" || !isTime(e.at)) return "bad issuer row";
  if (e.suspended) {
    if (!has(SUSPEND_REASONS, e.reason) || Object.hasOwn(e, "priorGeneration") || Object.hasOwn(e, "notBeforeIat")) return "bad suspended row";
  } else if (Object.hasOwn(e, "reason") || !isCount(e.priorGeneration) || e.priorGeneration >= e.generation || !isCount(e.notBeforeIat)) return "bad resumed row";
  return e as unknown as IssuerRow;
}

/** The entry this value is, or why it is not one. */
function checkEntry(value: unknown): JournalEntry | IssuerRow | string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "not an object";
  const e = value as Record<string, unknown>;
  if (e.op === "issuer-state") return checkIssuerRow(e);
  for (const key of Object.keys(e)) if (!FIELDS.has(key)) return `unknown field ${key}`;
  if (!has(JOURNAL_OPS, e.op)) return "unknown op";
  if (!isName(e.iss) || !isName(e.id)) return "bad iss or id";
  if (!has(JOURNAL_ACTORS, e.actor)) return "unknown actor";
  if (!has(JOURNAL_REASONS, e.reason)) return "unknown reason";
  if (!isTime(e.at)) return "bad at";
  const restriction = e.op === "taint-session" || e.op === "flag-session";
  if (restriction ? !isName(e.by) : Object.hasOwn(e, "by")) return restriction ? "missing by" : "by on a kill";
  if (Object.hasOwn(e, "sessionId") && (e.op !== "kill-run" || !isName(e.sessionId))) return "bad sessionId";
  return e as unknown as JournalEntry;
}

/** Reads and checks a journal file's entries and issuer rows (also used by the offline migration). */
export function readJournal(file: string, fsOps: FsOps = realFs): (JournalEntry | IssuerRow)[] {
  if (!fsOps.stat(file)?.isFile()) throw new Error(`the journal ${file} is missing: initialize the state directory offline first`);
  const bytes = fsOps.readFile(file);
  if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] !== 0x0a) throw new Error(`the journal ${file} ends in an unterminated line`);
  const entries: (JournalEntry | IssuerRow)[] = [];
  const seen = new Set<string>();
  let start = 0;
  for (let line = 1; start < bytes.byteLength; line++) {
    const lf = bytes.indexOf(0x0a, start);
    let entry: JournalEntry | IssuerRow | string;
    try {
      entry = checkEntry(parseStrictJson(bytes.subarray(start, lf), { maxBytes: MAX_LINE, maxDepth: 1 }));
    } catch (error) {
      entry = message(error);
    }
    if (typeof entry === "string") throw new Error(`the journal ${file} line ${line} is damaged (${entry}); the gateway will not start on a journal it cannot read in full`);
    const key = entryKey(entry);
    if (seen.has(key)) throw new Error(`the journal ${file} line ${line} repeats a restriction`);
    seen.add(key);
    entries.push(entry);
    start = lf + 1;
  }
  return entries;
}

/** The exact journal bytes for these entries, keys in the fixed order. */
export function serializeJournal(entries: Iterable<JournalEntry | IssuerRow>): string {
  let out = "";
  for (const e of entries) {
    if (e.op === "issuer-state") {
      const row: IssuerRow = { op: e.op, iss: e.iss, generation: e.generation, suspended: e.suspended, actor: e.actor, at: e.at };
      if (e.reason !== undefined) row.reason = e.reason;
      if (e.priorGeneration !== undefined) row.priorGeneration = e.priorGeneration;
      if (e.notBeforeIat !== undefined) row.notBeforeIat = e.notBeforeIat;
      out += `${JSON.stringify(row)}\n`;
      continue;
    }
    const line: JournalEntry = { op: e.op, iss: e.iss, id: e.id, actor: e.actor, at: e.at, reason: e.reason };
    if (e.sessionId !== undefined) line.sessionId = e.sessionId;
    if (e.by !== undefined) line.by = e.by;
    out += `${JSON.stringify(line)}\n`;
  }
  return out;
}

export class Journal {
  readonly #file: string;
  readonly #fs: FsOps;
  readonly #now: () => number;
  readonly #entries = new Map<string, JournalEntry | IssuerRow>();
  /** The last write failed: memory holds restrictions the file may not. */
  #dirty = false;
  #blocked = false;

  private constructor(file: string, fsOps: FsOps, now: () => number, entries: (JournalEntry | IssuerRow)[]) {
    this.#file = file;
    this.#fs = fsOps;
    this.#now = now;
    for (const entry of entries) this.#entries.set(entryKey(entry), entry);
  }

  static open(file: string, opts: { fs?: FsOps; now?: () => number } = {}): Journal {
    const fsOps = opts.fs ?? realFs;
    return new Journal(file, fsOps, opts.now ?? Date.now, readJournal(file, fsOps));
  }

  /** An uncertain rename or directory sync happened: refuse service until the owner recovers. */
  get blocked(): boolean {
    return this.#blocked;
  }

  killRun(iss: string, runId: string, sessionId: string | null, actor: JournalActor, reason: KillReason): { durable: boolean } {
    return { durable: this.#tighten({ op: "kill-run", iss, id: runId, actor, reason, ...(sessionId === null ? {} : { sessionId }) }, KILL_REASONS).durable };
  }

  killSession(iss: string, sessionId: string, actor: JournalActor, reason: KillReason): { durable: boolean } {
    return { durable: this.#tighten({ op: "kill-session", iss, id: sessionId, actor, reason }, KILL_REASONS).durable };
  }

  /** `by` is the configured tool whose output was untrusted. `added` is true only for the call that made the transition. */
  taint(iss: string, sessionId: string, by: string): { durable: boolean; added: boolean } {
    return this.#tighten({ op: "taint-session", iss, id: sessionId, actor: "gateway", reason: "untrusted_output", by }, ["untrusted_output"]);
  }

  /** `by` is `<tool>:<hookId>`. `added` is true only for the call that made the transition. */
  flag(iss: string, sessionId: string, by: string, reason: FlagReason): { durable: boolean; added: boolean } {
    return this.#tighten({ op: "flag-session", iss, id: sessionId, actor: "gateway", reason, by }, FLAG_REASONS);
  }

  #tighten(fields: Omit<JournalEntry, "at">, reasons: readonly JournalReason[]): { durable: boolean; added: boolean } {
    const entry = { ...fields, at: new Date(this.#now()).toISOString() } as JournalEntry;
    const problem = checkEntry(entry);
    if (typeof problem === "string" || !has(reasons, entry.reason)) throw new TypeError(`invalid journal ${fields.op}: ${typeof problem === "string" ? problem : "reason"}`);
    const key = keyOf(entry.op, entry.iss, entry.id);
    const added = !this.#entries.has(key);
    if (!added) {
      if (!this.#dirty) return { durable: true, added };
    } else {
      this.#entries.set(key, entry);
    }
    return { durable: this.#commit(this.#entries.values()), added };
  }

  #commit(entries: Iterable<JournalEntry | IssuerRow>): boolean {
    try {
      writeAtomic(this.#file, serializeJournal(entries), { fs: this.#fs });
      this.#dirty = false;
      return true;
    } catch (error) {
      this.#dirty = true;
      if (error instanceof AtomicError && error.uncertain) this.#blocked = true;
      return false;
    }
  }

  /** Admin only. Throws when the journal without the kill cannot be written; the session then stays killed. */
  restoreSession(iss: string, sessionId: string): void {
    const key = keyOf("kill-session", iss, sessionId);
    if (!this.#entries.has(key)) return;
    const rest = [...this.#entries].filter(([k]) => k !== key).map(([, entry]) => entry);
    try {
      writeAtomic(this.#file, serializeJournal(rest), { fs: this.#fs });
    } catch (error) {
      if (error instanceof AtomicError && error.uncertain) this.#blocked = true;
      throw error;
    }
    this.#entries.delete(key);
    this.#dirty = false;
  }

  // ---- Issuer suspension (addendum §3) ----

  /** The issuer's latest row, or null when it was never suspended. */
  issuer(iss: string): IssuerRow | null {
    return (this.#entries.get(keyOf("issuer-state", iss, "")) as IssuerRow | undefined) ?? null;
  }

  /** Every issuer row, by issuer. */
  issuers(): IssuerRow[] {
    return [...this.#entries.values()].filter((e): e is IssuerRow => e.op === "issuer-state");
  }

  /** The highest generation any row holds; 0 with none (the published snapshot's generation). */
  get generation(): number {
    return this.issuers().reduce((max, row) => Math.max(max, row.generation), 0);
  }

  /**
   * Suspend `iss` (a tightening: in memory first). An issuer already suspended keeps its row (an identical retry reconciles
   * without a new generation). `durable` says whether the snapshot holding the row is on disk; a failed write keeps it in force.
   */
  suspendIssuer(iss: string, reason: SuspendReason): { row: IssuerRow; changed: boolean; durable: boolean } {
    const current = this.issuer(iss);
    if (current?.suspended) return { row: current, changed: false, durable: this.#dirty ? this.#commit(this.#entries.values()) : true };
    const row: IssuerRow = { op: "issuer-state", iss, generation: this.generation + 1, suspended: true, actor: "owner", at: new Date(this.#now()).toISOString(), reason };
    if (typeof checkIssuerRow(row as unknown as Record<string, unknown>) === "string") throw new TypeError("invalid issuer row");
    this.#entries.set(keyOf("issuer-state", iss, ""), row);
    return { row, changed: true, durable: this.#commit(this.#entries.values()) };
  }

  /**
   * Resume `iss` from its suspended row `generation` (a loosening: on disk first). The new row records the prior generation and
   * `notBeforeIat = max(suspendedAtSec + cooldown, resumedAtSec)`. Throws when it cannot be written; the issuer stays suspended.
   */
  resumeIssuer(iss: string, generation: number, cooldownSeconds: number): IssuerRow {
    const current = this.issuer(iss);
    if (!current?.suspended || current.generation !== generation) throw new TypeError("resume needs the suspended row's generation");
    const nowMs = this.#now();
    const row: IssuerRow = {
      op: "issuer-state", iss, generation: this.generation + 1, suspended: false, actor: "owner", at: new Date(nowMs).toISOString(),
      priorGeneration: generation, notBeforeIat: Math.max(Math.floor(Date.parse(current.at) / 1000) + cooldownSeconds, Math.floor(nowMs / 1000)),
    };
    const next = new Map(this.#entries);
    next.set(keyOf("issuer-state", iss, ""), row);
    try {
      writeAtomic(this.#file, serializeJournal(next.values()), { fs: this.#fs });
    } catch (error) {
      if (error instanceof AtomicError && error.uncertain) this.#blocked = true;
      throw error;
    }
    this.#entries.set(keyOf("issuer-state", iss, ""), row);
    this.#dirty = false;
    return row;
  }

  isRunKilled(iss: string, runId: string): boolean {
    return this.#entries.has(keyOf("kill-run", iss, runId));
  }

  isSessionKilled(iss: string, sessionId: string): boolean {
    return this.#entries.has(keyOf("kill-session", iss, sessionId));
  }

  status(iss: string, sessionId: string): SessionStatus {
    const kill = this.#entries.get(keyOf("kill-session", iss, sessionId)) as JournalEntry | undefined;
    const taint = this.#entries.get(keyOf("taint-session", iss, sessionId)) as JournalEntry | undefined;
    const flag = this.#entries.get(keyOf("flag-session", iss, sessionId)) as JournalEntry | undefined;
    const killedRuns: SessionStatus["killedRuns"] = [];
    for (const e of this.#entries.values()) {
      if (e.op === "kill-run" && e.iss === iss && e.sessionId === sessionId) killedRuns.push({ id: e.id, actor: e.actor, reason: e.reason, at: e.at });
    }
    return {
      killed: kill !== undefined,
      killedRuns,
      tainted: taint ? { by: taint.by as string, at: taint.at, reason: taint.reason } : null,
      flagged: flag ? { by: flag.by as string, at: flag.at, reason: flag.reason } : null,
      reason: kill?.reason ?? null,
    };
  }
}
