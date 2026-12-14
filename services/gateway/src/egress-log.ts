// Standing egress's private audit (addendum v2 §1 "Bounds and audit"): bounded JSONL in `<state>/log/<20-digit seq>.jsonl`,
// separate from the gateway's S §8 records (which stay as they are).
//
// - Every line is synced before the call returns: an `accept` before the dial, its `end` at close, fetch accepts and ends, and
//   refusal aggregates. A line is `{"v":1,"t":"<ISO UTC>","kind":…,…}` and at most 1024 bytes; callers pass only validated fields
//   (listener, generation, approved host and port, counts, result; for fetch only the id and counts).
// - Byte limit: no segment ever passes `segmentBytes`, so the log holds `segments × segmentBytes`. The active segment keeps room
//   for the end line (≤ 1024 bytes) of every open ticket, wherever its accept is, so an end always fits without rotating. A line
//   that would eat into that room opens the next segment (`wx`, directory synced) when retention allows, else it is refused:
//   an accept with `LogFull` (the caller refuses the work), a note with `LogFull` (the caller keeps its aggregate in memory and
//   writes it later). Retention counts the active segment: at most `segments` files. Only completed segments are evicted, oldest
//   first: not the active one and none still holding the accept of an open tunnel or fetch.
// - A failed write, sync, rotation or eviction makes the sink unhealthy until restart: every later call throws `LogUnavailable`
//   and `onFail` runs once, so the caller closes traffic. Nothing is retried.
// - `open` starts a fresh segment after the highest existing one; existing segments are all completed (nothing is open at boot).
// Where protection ends: the log is private (0700 directory, 0600 files) but not tamper-evident; it is evidence for the owner, not
// for a third party.
import path from "node:path";
import { type FsOps, message, realFs, syncDir, writeFully } from "./atomic.ts";

export class LogUnavailable extends Error {}
/** Retention is full of segments still holding open accepts: no new accept until one completes. */
export class LogFull extends Error {}

const SEGMENT = /^([0-9]{20})\.jsonl$/;
const LINE_MAX = 1024;

export interface Ticket {
  readonly segment: number;
  ended: boolean;
}

export class EgressLog {
  readonly #dir: string;
  readonly #fs: FsOps;
  readonly #segmentBytes: number;
  readonly #segments: number;
  readonly #now: () => number;
  /** seq → open tickets in it, for every retained segment (active included). */
  readonly #open = new Map<number, number>();
  /** Open tickets in all segments: each holds LINE_MAX of the active segment for its end line. */
  #outstanding = 0;
  #active = 0;
  #fd: number | null = null;
  #size = 0;
  #healthy = true;
  #onFail: (() => void) | null = null;
  #onChange: (() => void) | null = null;

  private constructor(dir: string, o: { segmentBytes: number; segments: number; fs: FsOps; now: () => number }) {
    this.#dir = dir;
    this.#fs = o.fs;
    this.#segmentBytes = o.segmentBytes;
    this.#segments = o.segments;
    this.#now = o.now;
  }

  /** Open the log under `stateDir` (creating `log/` 0700 when absent) and start a fresh segment. Throws LogUnavailable. */
  static open(stateDir: string, o: { segmentBytes: number; segments: number; fs?: FsOps; now?: () => number }): EgressLog {
    const fsOps = o.fs ?? realFs;
    const dir = path.join(stateDir, "log");
    const log = new EgressLog(dir, { segmentBytes: o.segmentBytes, segments: o.segments, fs: fsOps, now: o.now ?? Date.now });
    try {
      const st = fsOps.stat(dir);
      if (!st) {
        fsOps.mkdir(dir, 0o700);
        syncDir(stateDir, fsOps);
      } else if (!st.isDirectory() || (st.mode & 0o077) !== 0) throw new Error("log is not a private directory");
      const seqs: number[] = [];
      for (const name of fsOps.readdir(dir)) {
        const m = SEGMENT.exec(name);
        if (!m) throw new Error(`unexpected file ${name} in the egress log`);
        seqs.push(Number(m[1]));
      }
      for (const seq of seqs.sort((a, b) => a - b)) log.#open.set(seq, 0);
      log.#active = (seqs.at(-1) ?? 0) + 1;
      if (!log.#evict()) throw new Error("retention cannot make room");
      log.#start(log.#active);
    } catch (error) {
      throw new LogUnavailable(`the egress log cannot be opened: ${message(error)}`);
    }
    return log;
  }

  get healthy(): boolean {
    return this.#healthy;
  }

  /**
   * Whether the next accept (a line of at most LINE_MAX, plus end room for every open ticket and itself) fits now or after a
   * rotation retention allows. A pure check: readiness withdraws while it is false and returns when tickets end (round 2 F5).
   * Temporary, unlike `healthy`: a full retention recovers; a failed sink does not.
   */
  get hasRoom(): boolean {
    const need = LINE_MAX + (this.#outstanding + 1) * LINE_MAX;
    if (this.#size + need <= this.#segmentBytes) return true;
    if (need > this.#segmentBytes) return false;
    const evictable = [...this.#open.entries()].filter(([seq, open]) => seq !== this.#active && open === 0).length;
    return this.#open.size + 1 - evictable <= this.#segments;
  }

  /** Run `callback` after every synced line (accepts, ends and notes change `hasRoom`). */
  onChange(callback: () => void): void {
    this.#onChange = callback;
  }

  /** Run `callback` once when the sink fails. */
  onFail(callback: () => void): void {
    this.#onFail = callback;
  }

  /** Sync an accept line before the dial; the ticket keeps its segment from eviction until `end`. Throws LogFull or LogUnavailable. */
  accept(fields: Record<string, unknown>): Ticket {
    const line = this.#line("accept", fields);
    if (!this.#room(line.length, this.#outstanding + 1)) throw new LogFull("retention is full of open accepts");
    this.#write(line);
    this.#outstanding++;
    this.#open.set(this.#active, (this.#open.get(this.#active) ?? 0) + 1);
    return { segment: this.#active, ended: false };
  }

  /** Sync the end line of `ticket` (once), into the room its accept reserved in the active segment. Throws LogUnavailable. */
  end(ticket: Ticket, fields: Record<string, unknown>): void {
    if (ticket.ended) return;
    const line = this.#line("end", fields);
    ticket.ended = true;
    this.#open.set(ticket.segment, (this.#open.get(ticket.segment) ?? 1) - 1);
    this.#outstanding--;
    this.#write(line);
  }

  /** Sync a line that opens nothing (refusal aggregates), rotating when it must. Throws LogFull (keep it, retry) or LogUnavailable. */
  note(kind: string, fields: Record<string, unknown>): void {
    const line = this.#line(kind, fields);
    if (!this.#room(line.length, this.#outstanding)) throw new LogFull("retention is full: the line waits");
    this.#write(line);
  }

  /** Whether `bytes` more fit the active segment beside the end room of `tickets`, rotating into a fresh segment when retention allows. */
  #room(bytes: number, tickets: number): boolean {
    const need = bytes + tickets * LINE_MAX;
    if (this.#size + need <= this.#segmentBytes) return true;
    if (need > this.#segmentBytes) return false;
    let room = false;
    this.#guard(() => {
      room = this.#evict();
      if (room) this.#rotate();
    });
    return room;
  }

  close(): void {
    if (this.#fd !== null) {
      const fd = this.#fd;
      this.#fd = null;
      try {
        this.#fs.close(fd);
      } catch {
        // Closing after the last synced line loses nothing.
      }
    }
  }

  #line(kind: string, fields: Record<string, unknown>): Buffer {
    if (!this.#healthy) throw new LogUnavailable("the egress log failed");
    const text = `${JSON.stringify({ v: 1, t: new Date(this.#now()).toISOString(), kind, ...fields })}\n`;
    const line = Buffer.from(text, "utf8");
    if (line.length > LINE_MAX) throw new RangeError(`an egress log line is ${line.length} bytes, over ${LINE_MAX}`);
    return line;
  }

  #write(line: Buffer): void {
    this.#guard(() => {
      writeFully(this.#fs, this.#fd!, line);
      this.#fs.fsync(this.#fd!);
      this.#size += line.length;
    });
    // After the caller's own bookkeeping (end decrements before writing), so the callback sees the new room.
    queueMicrotask(() => this.#onChange?.());
  }

  #guard(step: () => void): void {
    if (!this.#healthy || this.#fd === null) throw new LogUnavailable("the egress log failed");
    try {
      step();
    } catch (error) {
      this.#healthy = false;
      this.close();
      const callback = this.#onFail;
      this.#onFail = null;
      callback?.();
      throw new LogUnavailable(`the egress log failed: ${message(error)}`);
    }
  }

  /** Make room for one new segment within retention by evicting completed segments, oldest first. False when it cannot. */
  #evict(): boolean {
    while (this.#open.size + 1 > this.#segments) {
      const victim = [...this.#open.entries()].find(([seq, open]) => seq !== this.#active && open === 0);
      if (!victim) return false;
      this.#fs.unlink(path.join(this.#dir, `${String(victim[0]).padStart(20, "0")}.jsonl`));
      this.#open.delete(victim[0]);
      syncDir(this.#dir, this.#fs);
    }
    return true;
  }

  #rotate(): void {
    this.close();
    this.#start(this.#active + 1);
  }

  #start(seq: number): void {
    const fd = this.#fs.open(path.join(this.#dir, `${String(seq).padStart(20, "0")}.jsonl`), "wx", 0o600);
    syncDir(this.#dir, this.#fs);
    this.#fd = fd;
    this.#active = seq;
    this.#size = 0;
    this.#open.set(seq, 0);
  }
}
