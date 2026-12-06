// Kill Switch state, durable across a gateway restart.
//
// One small gateway task holds the kills in memory and keeps a journal file of the ones in force. Every change has one commit
// point: the journal as it will be is written in full to a file beside it, synced, and renamed over the journal. Before the rename
// the journal on disk is untouched; after it the change is durable. So a 200 means the change is on disk, and a failure at any
// earlier step leaves the journal exactly as the last acknowledged change left it. A caller that shows kill state reads it from
// GET /control/v1/sessions/:id/status.
//
// When a change cannot be committed the two directions differ, and both lean toward refusing calls:
// - a kill is applied in memory anyway and reported as not durable (the caller gets a 500 and reads the status);
// - a restore is not applied, so the session stays killed.
//
// At start a journal with a damaged record stops the gateway: guessing which kills it held could lift one. Only a torn last line
// is dropped; the commit by rename never leaves one, so it can only come from a journal written some other way.
//
// A session kill lasts until the session is restored. A run kill is permanent for that run. Entries older than the retention are
// dropped at load: a run's token lives ten minutes at most, so a run kill a day old has nothing left to stop, and a session kill
// is kept thirty days.
import fs from "node:fs";
import path from "node:path";

const RUN_KILL_RETENTION_MS = 24 * 3_600_000;
const SESSION_KILL_RETENTION_MS = 30 * 24 * 3_600_000;

type JournalEntry =
  | { op: "kill-session"; id: string; at: string; reason: string }
  | { op: "restore-session"; id: string; at: string }
  | { op: "kill-run"; id: string; sessionId: string | null; at: string; reason: string };

function parseEntry(line: string): JournalEntry | null {
  let entry: Partial<Record<string, unknown>> | null;
  try {
    entry = JSON.parse(line) as Partial<Record<string, unknown>> | null;
  } catch {
    return null;
  }
  if (entry === null || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id || typeof entry.at !== "string" || Number.isNaN(Date.parse(entry.at))) return null;
  if (entry.op === "restore-session") return { op: "restore-session", id: entry.id, at: entry.at };
  if (typeof entry.reason !== "string") return null;
  if (entry.op === "kill-session") return { op: "kill-session", id: entry.id, at: entry.at, reason: entry.reason };
  if (entry.op === "kill-run" && (entry.sessionId === null || typeof entry.sessionId === "string")) return { op: "kill-run", id: entry.id, sessionId: entry.sessionId, at: entry.at, reason: entry.reason };
  return null;
}

export class KillState {
  readonly #file: string | null;
  readonly #sessions = new Map<string, { at: string; reason: string }>();
  readonly #runs = new Map<string, { sessionId: string | null; at: string; reason: string }>();

  /** Without a file the kills live in memory only, which is what a test or a single-process local stack wants. */
  constructor(file?: string) {
    this.#file = file ? path.resolve(file) : null;
    if (!this.#file) return;
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    if (fs.existsSync(this.#file)) {
      const lines = fs.readFileSync(this.#file, "utf8").split("\n");
      // What follows the last line feed is an append that never finished.
      lines.pop();
      for (const [index, line] of lines.entries()) {
        const entry = parseEntry(line);
        if (!entry) throw new Error(`The kill journal ${this.#file} has a damaged record on line ${index + 1}. The gateway will not start on a journal it cannot read in full.`);
        this.#apply(entry);
      }
    }
    this.#prune();
    this.#commit(this.#sessions, this.#runs);
  }

  #apply(entry: JournalEntry): void {
    if (entry.op === "kill-session") this.#sessions.set(entry.id, { at: entry.at, reason: entry.reason });
    else if (entry.op === "restore-session") this.#sessions.delete(entry.id);
    else this.#runs.set(entry.id, { sessionId: entry.sessionId, at: entry.at, reason: entry.reason });
  }

  #prune(): void {
    const now = Date.now();
    for (const [id, kill] of this.#runs) if (now - Date.parse(kill.at) > RUN_KILL_RETENTION_MS) this.#runs.delete(id);
    for (const [id, kill] of this.#sessions) if (now - Date.parse(kill.at) > SESSION_KILL_RETENTION_MS) this.#sessions.delete(id);
  }

  /**
   * Make the journal hold exactly these kills: write them in full to a file beside it, sync that, and rename it over the journal.
   * Throws when any step fails; the journal is then what it was.
   */
  #commit(sessions: ReadonlyMap<string, { at: string; reason: string }>, runs: ReadonlyMap<string, { sessionId: string | null; at: string; reason: string }>): void {
    if (!this.#file) return;
    const entries: JournalEntry[] = [
      ...[...sessions].map(([id, kill]): JournalEntry => ({ op: "kill-session", id, ...kill })),
      ...[...runs].map(([id, kill]): JournalEntry => ({ op: "kill-run", id, ...kill })),
    ];
    const bytes = Buffer.from(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), "utf8");
    const tmp = `${this.#file}.tmp`;
    try {
      const fd = fs.openSync(tmp, "w", 0o600);
      try {
        // A write may take fewer bytes than it was given: keep writing until the whole journal is down.
        for (let written = 0; written < bytes.length; ) written += fs.writeSync(fd, bytes, written, bytes.length - written);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.#file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** Apply a kill, committed when it can be. False when it is in force in memory only. */
  #kill(entry: JournalEntry): boolean {
    this.#apply(entry);
    try {
      this.#commit(this.#sessions, this.#runs);
      return true;
    } catch {
      return false;
    }
  }

  killSession(sessionId: string, reason: string): boolean {
    return this.#kill({ op: "kill-session", id: sessionId, at: new Date().toISOString(), reason });
  }

  killRun(runId: string, sessionId: string | null, reason: string): boolean {
    if (this.#runs.size > 10_000) this.#prune();
    return this.#kill({ op: "kill-run", id: runId, sessionId, at: new Date().toISOString(), reason });
  }

  /** Lift a session's kill. Throws when the journal without it cannot be committed, and then the session is still killed. */
  restoreSession(sessionId: string): void {
    if (!this.#sessions.has(sessionId)) return;
    const without = new Map(this.#sessions);
    without.delete(sessionId);
    this.#commit(without, this.#runs);
    this.#sessions.delete(sessionId);
  }

  isKilled(runId: string, sessionId: string): boolean {
    return this.#runs.has(runId) || this.#sessions.has(sessionId);
  }

  sessionStatus(sessionId: string): { killed: boolean; killedRuns: string[] } {
    const killedRuns: string[] = [];
    for (const [id, kill] of this.#runs) if (kill.sessionId === sessionId) killedRuns.push(id);
    return { killed: this.#sessions.has(sessionId), killedRuns };
  }
}
