// The record stream (S §8.2, §8.3 paging): one ordered, synchronous writer of hash-chained JSONL segments.
//
// Layout: `records/<20-digit first seq>.jsonl` segments, plus an optional `records/anchor.json` `{"seq":N,"hash":"<hex>"}`
// left by the offline archive (state.ts) meaning lines 1..N were moved away and the first segment continues from them.
//
// A line is `{"v":1,"seq":N,"t":"<ISO UTC ms>","prev":"<64 hex>","kind":K,"event":E,` then `iss,run,session,id,requestId`
// when present, then the payload fields, then LF. Its exact bytes including the LF are what the next line's `prev` hashes
// (SHA-256 hex); the first line ever has 64 zeros. `line` strings handed out by this module omit the LF: the exact bytes are
// always `line + "\n"`. `lineBytes` bounds a line including its LF.
//
// Rules this module enforces:
// - `open` verifies every segment before any work: names in order, each line strict JSON (json.ts) with `v`, a +1 `seq`,
//   the `prev` chain, a canonical `t`, a known kind, length ≤ lineBytes. Interior damage, a gap between files, a file whose
//   name is not its first seq, an unknown file, an anchor the first segment does not continue: `RecordsCorrupt`. Nothing is
//   rewritten or truncated.
// - Only bytes after the last LF of the final segment (a write that never finished) may be skipped. `open` reports them in
//   `torn`, and the caller's first line, a `start`, must carry `torn` exactly (append enforces it). On every later read the
//   segment after a fragment must open with that exact marker.
// - The final segment with no complete line at all (created, then a crash before or during its first write) holds no record.
//   `open` removes it, because the fresh segment needs its name; a fragment it held is reported in `torn` with offset 0, and
//   the next `start` line marks it as replaced (segment = its own name, offset 0). If an earlier fragment was still waiting
//   for its marker, that earlier one is reported instead and the removed file's bytes go unreported.
// - `open` then creates a fresh exclusive (`wx`) segment and syncs the directory; it writes no line. Rotation does the same
//   when the next line would make the segment exceed `segmentBytes`.
// - `append` writes the full line and fsyncs it. Any failure makes the stream unhealthy until restart (no retries), and
//   every later append throws `RecordsUnavailable`. A malformed input or a line over `lineBytes` is a programming error
//   (TypeError / RangeError) and changes nothing.
// - `claim` is ordinary admission's space check (S §8.2 bullet 1): free space minus every outstanding claim minus this one
//   must stay at or above `reserveBytes`; kill and drain lines do not claim and keep the reserve.
// - `scan` pages by exclusive `after`, inclusive frozen `through` (default the head at call time), `limit` 1–500 matching
//   lines and at most `maxScan` lines examined (default 10000). `next` is the `after` for the next page, returned even when a
//   filtered page is empty; the range is done when `next >= through`. Pages before an archive anchor start at the anchor.
// Where the protection ends: an unkeyed chain cannot prove integrity against the writer or the storage administrator. Pin
// heads outside the gateway (receipts carry `headAtEnd`).

import { createHash } from "node:crypto";
import path from "node:path";

import { type FsOps, message, realFs, syncDir, writeFully } from "./atomic.ts";
import { parseStrictJson } from "./json.ts";

export const RECORD_KINDS = ["start", "stop", "control", "call", "credential", "deny", "guard", "quota"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export interface RecordInput {
  kind: RecordKind;
  event: string;
  iss?: string;
  run?: string;
  session?: string;
  id?: string;
  requestId?: string;
  [field: string]: unknown;
}

export interface ParsedRecord extends RecordInput {
  v: 1;
  seq: number;
  t: string;
  prev: string;
}

/** A fragment skipped at open: `bytes` bytes at `offset` in `segment` (a file name in records/). */
export interface Torn {
  segment: string;
  offset: number;
  bytes: number;
}

export interface Head {
  seq: number;
  hash: string;
}

export interface Claim {
  /** The reserved lines were written: free `n` (default 1) of them from the reservation. */
  use(n?: number): void;
  /** Free what is left of the reservation. */
  release(): void;
}

export interface ScanQuery {
  after: number;
  through?: number;
  limit: number;
  filter?: (record: ParsedRecord) => boolean;
  maxScan?: number;
}

export interface ScanPage {
  lines: string[];
  records: ParsedRecord[];
  next: number;
  through: number;
  head: Head;
}

export interface RecordsOptions {
  dir: string;
  segmentBytes: number;
  reserveBytes: number;
  lineBytes: number;
  now: () => number;
  fs?: FsOps;
  /** Free bytes on the records volume; default statfs on `dir`. */
  freeBytes?: () => number;
}

/** The stream cannot take a line: a write failed earlier or just now. Callers answer `503 records_unavailable`. */
export class RecordsUnavailable extends Error {
  constructor(text: string, options?: { cause: unknown }) {
    super(text, options);
    this.name = "RecordsUnavailable";
  }
}

export type CorruptCode = "damaged" | "missing_segment" | "renamed" | "anchor_mismatch" | "marker_missing" | "unknown_entry" | "no_records" | "interrupted_archive";

/** The records on disk are not a verifiable chain. Startup stops; scans refuse. */
export class RecordsCorrupt extends Error {
  readonly code: CorruptCode;
  constructor(code: CorruptCode, text: string) {
    super(text);
    this.name = "RecordsCorrupt";
    this.code = code;
  }
}

export const ZERO_HASH = "0".repeat(64);
export const SEGMENT_NAME = /^[0-9]{20}\.jsonl$/;
export const ANCHOR_FILE = "anchor.json";
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_MS = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const HEAD_KEYS = new Set(["v", "seq", "t", "prev", "kind", "event"]);
const BINDING_KEYS = ["iss", "run", "session", "id", "requestId"] as const;
const LF = 0x0a;

export const segmentName = (firstSeq: number): string => `${String(firstSeq).padStart(20, "0")}.jsonl`;
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The exact line (without LF) for these values. Keys in the fixed order; throws TypeError on malformed input. */
export function formatLine(seq: number, t: string, prev: string, input: RecordInput): string {
  if (!(RECORD_KINDS as readonly string[]).includes(input.kind)) throw new TypeError(`unknown record kind ${String(input.kind)}`);
  if (typeof input.event !== "string" || input.event === "") throw new TypeError("a record needs an event");
  const parts = [`"v":1`, `"seq":${seq}`, `"t":${JSON.stringify(t)}`, `"prev":${JSON.stringify(prev)}`, `"kind":${JSON.stringify(input.kind)}`, `"event":${JSON.stringify(input.event)}`];
  for (const key of BINDING_KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "") throw new TypeError(`record field ${key} must be a non-empty string`);
    parts.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
  }
  for (const [key, value] of Object.entries(input)) {
    if (key === "v" || key === "seq" || key === "t" || key === "prev") throw new TypeError(`record field ${key} is set by the writer`);
    if (value === undefined || HEAD_KEYS.has(key) || (BINDING_KEYS as readonly string[]).includes(key)) continue;
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError(`record field ${key} is not JSON`);
    parts.push(`${JSON.stringify(key)}:${json}`);
  }
  return `{${parts.join(",")}}`;
}

/** The record a verified line holds, or a reason it is not one. */
function checkRecord(value: unknown): ParsedRecord | string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "not an object";
  const r = value as Record<string, unknown>;
  if (r.v !== 1) return "v is not 1";
  if (!Number.isSafeInteger(r.seq) || (r.seq as number) < 1) return "bad seq";
  if (typeof r.t !== "string" || !ISO_MS.test(r.t) || Number.isNaN(Date.parse(r.t)) || new Date(r.t).toISOString() !== r.t) return "bad t";
  if (typeof r.prev !== "string" || !HEX64.test(r.prev)) return "bad prev";
  if (!(RECORD_KINDS as readonly unknown[]).includes(r.kind)) return "unknown kind";
  if (typeof r.event !== "string" || r.event === "") return "bad event";
  for (const key of BINDING_KEYS) if (Object.hasOwn(r, key) && (typeof r[key] !== "string" || r[key] === "")) return `bad ${key}`;
  return r as ParsedRecord;
}

const isTorn = (value: unknown): value is Torn => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const t = value as Record<string, unknown>;
  return (
    Object.keys(t).length === 3 &&
    typeof t.segment === "string" &&
    SEGMENT_NAME.test(t.segment) &&
    Number.isSafeInteger(t.offset) &&
    (t.offset as number) >= 0 &&
    Number.isSafeInteger(t.bytes) &&
    (t.bytes as number) > 0
  );
};
const sameTorn = (value: unknown, want: Torn): boolean => isTorn(value) && value.segment === want.segment && value.offset === want.offset && value.bytes === want.bytes;

interface Entry {
  line: string;
  record: ParsedRecord;
  hash: string;
  /** Byte offset of the line in its segment. */
  offset: number;
}

/** Page scans read segments in blocks of this many bytes. */
const SCAN_BLOCK = 65_536;

/** Every this many lines a segment keeps a checkpoint (seq → byte offset), so a page scan starts near its `after`. */
const CHECKPOINT_LINES = 256;

/** Where a walk through the chain stands before a segment. */
interface Walk {
  seq: number;
  hash: string;
  /** A fragment ended the previous segment: this segment's first line must be a `start` carrying exactly it. */
  pending: Torn | null;
  /** This is the first segment after an archive anchor: a marker may name an archived (earlier) segment. */
  afterAnchor: boolean;
}

/** Verifies one segment's bytes against the walk, advancing it. Returns its whole lines and any trailing fragment. */
function readSegment(name: string, buf: Buffer, walk: Walk, last: boolean, lineBytes: number): { entries: Entry[]; fragment: Torn | null } {
  const firstSeq = Number(name.slice(0, 20));
  const entries: Entry[] = [];
  let start = 0;
  for (let lf = buf.indexOf(LF, start); lf !== -1; lf = buf.indexOf(LF, start)) {
    const where = `${name} at byte ${start}`;
    const first = entries.length === 0;
    if (lf + 1 - start > lineBytes) throw new RecordsCorrupt("damaged", `record line ${where} is longer than ${lineBytes} bytes`);
    let parsed: unknown;
    try {
      parsed = parseStrictJson(buf.subarray(start, lf), { maxBytes: lineBytes, maxDepth: 32 });
    } catch (error) {
      throw new RecordsCorrupt("damaged", `record line ${where} is not strict JSON: ${message(error)}`);
    }
    const record = checkRecord(parsed);
    if (typeof record === "string") throw new RecordsCorrupt("damaged", `record line ${where}: ${record}`);
    if (first && record.seq !== firstSeq) throw new RecordsCorrupt("renamed", `segment ${name} starts at seq ${record.seq}, not the seq its name says`);
    if (record.seq !== walk.seq + 1) {
      throw new RecordsCorrupt(first ? "missing_segment" : "damaged", `record line ${where} has seq ${record.seq}, expected ${walk.seq + 1}`);
    }
    if (record.prev !== walk.hash) {
      throw new RecordsCorrupt(first && walk.afterAnchor ? "anchor_mismatch" : "damaged", `record line ${where} does not chain to the line before it`);
    }
    const torn = record.kind === "start" ? record.torn : undefined;
    if (first && walk.pending) {
      if (record.kind !== "start" || !sameTorn(torn, walk.pending)) throw new RecordsCorrupt("marker_missing", `segment ${name} does not open with the marker for the fragment in ${walk.pending.segment}`);
      walk.pending = null;
    } else if (torn !== undefined && torn !== null) {
      const replaced = isTorn(torn) && torn.segment === name && torn.offset === 0;
      const archived = isTorn(torn) && walk.afterAnchor && torn.segment < name;
      if (!first || !(replaced || archived)) throw new RecordsCorrupt("marker_missing", `record line ${where} carries a torn marker that matches no fragment`);
    }
    const hash = sha256(buf.subarray(start, lf + 1));
    entries.push({ line: buf.toString("utf8", start, lf), record, hash, offset: start });
    walk.seq = record.seq;
    walk.hash = hash;
    walk.afterAnchor = false;
    start = lf + 1;
  }
  const fragment = start < buf.length ? { segment: name, offset: start, bytes: buf.length - start } : null;
  if (entries.length === 0) {
    if (!last) throw new RecordsCorrupt("damaged", `segment ${name} holds no complete line`);
    if (firstSeq !== walk.seq + 1) throw new RecordsCorrupt("missing_segment", `segment ${name} does not follow seq ${walk.seq}`);
  } else if (fragment && !last) {
    walk.pending = fragment;
  }
  return { entries, fragment };
}

function readAnchor(fsOps: FsOps, dir: string): Head | null {
  const file = path.join(dir, ANCHOR_FILE);
  if (!fsOps.stat(file)) return null;
  let value: unknown;
  try {
    value = parseStrictJson(fsOps.readFile(file), { maxBytes: 4096, maxDepth: 1 });
  } catch (error) {
    throw new RecordsCorrupt("anchor_mismatch", `${file} is not strict JSON: ${message(error)}`);
  }
  const a = value as Record<string, unknown> | null;
  if (a === null || typeof a !== "object" || Array.isArray(a) || Object.keys(a).length !== 2 || !Number.isSafeInteger(a.seq) || (a.seq as number) < 1 || typeof a.hash !== "string" || !HEX64.test(a.hash)) {
    throw new RecordsCorrupt("anchor_mismatch", `${file} must be exactly {"seq":N,"hash":"<64 hex>"}`);
  }
  return { seq: a.seq as number, hash: a.hash };
}

/** One segment as known to the open stream: enough to start a verified walk at it. */
interface Segment {
  name: string;
  firstSeq: number;
  start: Walk;
  /** Sparse index: the seq and byte offset of every CHECKPOINT_LINES-th line, from the first. */
  checkpoints: { seq: number; offset: number }[];
}

const checkpointsOf = (entries: readonly Entry[]): { seq: number; offset: number }[] =>
  entries.filter((_, i) => i % CHECKPOINT_LINES === 0).map((e) => ({ seq: e.record.seq, offset: e.offset }));

/**
 * Verifies the whole records directory without changing it (the offline archive's view): each segment with the seq and
 * hash of its last line (an empty final segment repeats the previous one's). Leftover segments at or before an anchor (an
 * interrupted archive) are listed in `leftovers` instead of verified.
 */
export function inspectRecords(dir: string, lineBytes: number, fsOps: FsOps = realFs): { anchor: Head | null; segments: { name: string; lastSeq: number; lastHash: string }[]; leftovers: string[] } {
  const { anchor, names, leftovers } = listRecords(fsOps, dir, true);
  const walk: Walk = { seq: anchor?.seq ?? 0, hash: anchor?.hash ?? ZERO_HASH, pending: null, afterAnchor: anchor !== null };
  const segments = names.map((name, i) => {
    readSegment(name, fsOps.readFile(path.join(dir, name)), walk, i === names.length - 1, lineBytes);
    return { name, lastSeq: walk.seq, lastHash: walk.hash };
  });
  return { anchor, segments, leftovers };
}

function listRecords(fsOps: FsOps, dir: string, allowLeftovers: boolean): { anchor: Head | null; names: string[]; leftovers: string[] } {
  const stat = fsOps.stat(dir);
  if (!stat?.isDirectory()) throw new RecordsCorrupt("no_records", `${dir} is not a directory`);
  const names: string[] = [];
  for (const entry of fsOps.readdir(dir)) {
    if (entry === ANCHOR_FILE) continue;
    if (!SEGMENT_NAME.test(entry)) throw new RecordsCorrupt("unknown_entry", `${path.join(dir, entry)} is not a record segment`);
    names.push(entry);
  }
  names.sort();
  const anchor = readAnchor(fsOps, dir);
  const leftovers = anchor ? names.filter((name) => Number(name.slice(0, 20)) <= anchor.seq) : [];
  if (leftovers.length > 0 && !allowLeftovers) {
    throw new RecordsCorrupt("interrupted_archive", `segments ${leftovers.join(", ")} lie at or before the archive anchor: finish the archive before starting`);
  }
  return { anchor, names: names.slice(leftovers.length), leftovers };
}

export class Records {
  readonly #fs: FsOps;
  readonly #dir: string;
  readonly #segmentBytes: number;
  readonly #reserveBytes: number;
  readonly #lineBytes: number;
  readonly #now: () => number;
  readonly #freeBytes: () => number;
  readonly #segments: Segment[];
  readonly #start: Walk;
  readonly #archivedThrough: number;
  readonly torn: Torn | null;
  #fd: number | null;
  #size = 0;
  #head: Head;
  #lastTime: number;
  #healthy = true;
  #claimed = 0;
  /** The next line must be a `start` carrying exactly this `torn` (undefined once any line is written). */
  #mustMark: Torn | null | undefined;

  private constructor(o: RecordsOptions, fsOps: FsOps, fd: number, segments: Segment[], start: Walk, head: Head, lastTime: number, torn: Torn | null, archivedThrough: number) {
    this.#fs = fsOps;
    this.#dir = o.dir;
    this.#segmentBytes = o.segmentBytes;
    this.#reserveBytes = o.reserveBytes;
    this.#lineBytes = o.lineBytes;
    this.#now = o.now;
    this.#freeBytes =
      o.freeBytes ??
      (() => {
        const s = fsOps.statfs(o.dir);
        return Number(s.bavail) * Number(s.bsize);
      });
    this.#fd = fd;
    this.#segments = segments;
    this.#start = start;
    this.#head = head;
    this.#lastTime = lastTime;
    this.torn = torn;
    this.#mustMark = torn;
    this.#archivedThrough = archivedThrough;
  }

  static open(o: RecordsOptions): Records {
    for (const key of ["segmentBytes", "reserveBytes", "lineBytes"] as const) {
      if (!Number.isSafeInteger(o[key]) || o[key] < 1) throw new RangeError(`records ${key} must be a positive safe integer`);
    }
    if (o.lineBytes > o.segmentBytes) throw new RangeError("records lineBytes must not exceed segmentBytes");
    const fsOps = o.fs ?? realFs;
    const { anchor, names } = listRecords(fsOps, o.dir, false);
    const start: Walk = { seq: anchor?.seq ?? 0, hash: anchor?.hash ?? ZERO_HASH, pending: null, afterAnchor: anchor !== null };
    const walk: Walk = { ...start };
    const segments: Segment[] = [];
    let torn: Torn | null = null;
    let lastTime = Number.NaN;
    for (const [i, name] of names.entries()) {
      const last = i === names.length - 1;
      const before: Walk = { ...walk };
      const { entries, fragment } = readSegment(name, fsOps.readFile(path.join(o.dir, name)), walk, last, o.lineBytes);
      if (entries.length === 0) {
        // The final segment holds no record: free its name for the fresh segment (module header).
        torn = walk.pending ?? fragment;
        walk.pending = null;
        fsOps.unlink(path.join(o.dir, name));
        syncDir(o.dir, fsOps);
        continue;
      }
      segments.push({ name, firstSeq: Number(name.slice(0, 20)), start: before, checkpoints: checkpointsOf(entries) });
      lastTime = Date.parse((entries.at(-1) as Entry).record.t);
      if (last && fragment) torn = fragment;
    }
    if (segments.length === 0) throw new RecordsCorrupt("no_records", `${o.dir} holds no complete record line (initialize state offline first)`);
    const name = segmentName(walk.seq + 1);
    const fd = fsOps.open(path.join(o.dir, name), "wx", 0o600);
    try {
      syncDir(o.dir, fsOps);
    } catch (error) {
      fsOps.close(fd);
      throw error;
    }
    segments.push({ name, firstSeq: walk.seq + 1, start: { seq: walk.seq, hash: walk.hash, pending: torn, afterAnchor: false }, checkpoints: [] });
    return new Records(o, fsOps, fd, segments, start, { seq: walk.seq, hash: walk.hash }, lastTime, torn, anchor?.seq ?? 0);
  }

  get head(): Head {
    return { ...this.#head };
  }

  /** False after any failed write, until restart. */
  get healthy(): boolean {
    return this.#healthy;
  }

  /** Milliseconds of the last line's `t` (the durable time watermark). */
  get lastTime(): number {
    return this.#lastTime;
  }

  /** Lines 1..N were archived (0 when none were). */
  get archivedThrough(): number {
    return this.#archivedThrough;
  }

  append(input: RecordInput): { seq: number; hash: string; line: string } {
    if (this.#fd === null) throw new RecordsUnavailable("the record stream is closed");
    if (!this.#healthy) throw new RecordsUnavailable("the record stream failed a write and takes no more lines until restart");
    if (this.#mustMark !== undefined && this.#mustMark !== null && (input.kind !== "start" || !sameTorn(input.torn, this.#mustMark))) {
      throw new TypeError("the first line after a torn tail must be a start line carrying `torn` exactly");
    }
    const seq = this.#head.seq + 1;
    const time = this.#now();
    // Record time never goes back: a line dated before the last one is refused (the writer stays healthy; S §2.2).
    if (Number.isFinite(this.#lastTime) && time < this.#lastTime) throw new RecordsUnavailable("the clock is behind the last record");
    const line = formatLine(seq, new Date(time).toISOString(), this.#head.hash, input);
    const bytes = Buffer.from(`${line}\n`, "utf8");
    if (bytes.byteLength > this.#lineBytes) throw new RangeError(`a ${input.kind}/${input.event} line is ${bytes.byteLength} bytes, over lineBytes ${this.#lineBytes}`);
    let offset = 0;
    try {
      if (this.#size > 0 && this.#size + bytes.byteLength > this.#segmentBytes) this.#rotate(seq);
      offset = this.#size;
      writeFully(this.#fs, this.#fd, bytes);
      this.#fs.fsync(this.#fd);
    } catch (error) {
      this.#healthy = false;
      throw new RecordsUnavailable(`record write failed: ${message(error)}`, { cause: error });
    }
    const hash = sha256(bytes);
    const current = this.#segments[this.#segments.length - 1]!;
    if ((seq - current.firstSeq) % CHECKPOINT_LINES === 0) current.checkpoints.push({ seq, offset });
    this.#size += bytes.byteLength;
    this.#head = { seq, hash };
    this.#lastTime = time;
    this.#mustMark = undefined;
    return { seq, hash, line };
  }

  #rotate(seq: number): void {
    const name = segmentName(seq);
    const fd = this.#fs.open(path.join(this.#dir, name), "wx", 0o600);
    const old = this.#fd;
    this.#fd = fd;
    this.#size = 0;
    this.#segments.push({ name, firstSeq: seq, start: { seq: this.#head.seq, hash: this.#head.hash, pending: null, afterAnchor: false }, checkpoints: [] });
    if (old !== null) {
      try {
        this.#fs.close(old);
      } catch {
        // Its lines were synced one by one; a close error loses nothing written.
      }
    }
    syncDir(this.#dir, this.#fs);
  }

  #extra: () => number = () => 0;

  /** Space other writers on this volume must keep (the journal's next replacement copy): held back from every claim. */
  holdBack(bytes: () => number): void {
    this.#extra = bytes;
  }

  /** Free bytes left for ordinary claims after outstanding claims and held-back space; NaN if the volume can't be read. */
  available(): number {
    try {
      return this.#freeBytes() - this.#claimed - this.#extra();
    } catch {
      return NaN;
    }
  }

  get reserveBytes(): number {
    return this.#reserveBytes;
  }

  claim(lines: number): Claim | null {
    if (!Number.isSafeInteger(lines) || lines < 1) throw new RangeError("a claim is a positive number of lines");
    const need = lines * this.#lineBytes;
    let free: number;
    try {
      free = this.#freeBytes();
    } catch {
      return null;
    }
    if (!Number.isFinite(free) || free - this.#claimed - this.#extra() - need < this.#reserveBytes) return null;
    this.#claimed += need;
    let left = need;
    return {
      use: (n = 1) => {
        const bytes = Math.min(left, Math.max(0, n) * this.#lineBytes);
        left -= bytes;
        this.#claimed -= bytes;
      },
      release: () => {
        this.#claimed -= left;
        left = 0;
      },
    };
  }

  /** Every line in order, verified again as it is read (startup rebuild). */
  *replay(): Generator<{ line: string; record: ParsedRecord }> {
    for (const entry of this.#walk(0, { ...this.#start })) yield { line: entry.line, record: entry.record };
  }

  *#walk(from: number, walk: Walk): Generator<Entry> {
    const segments = this.#segments.slice(from);
    for (const [i, segment] of segments.entries()) {
      const { entries } = readSegment(segment.name, this.#fs.readFile(path.join(this.#dir, segment.name)), walk, i === segments.length - 1, this.#lineBytes);
      yield* entries;
    }
  }

  scan(q: ScanQuery): ScanPage {
    const maxScan = q.maxScan ?? 10_000;
    if (!Number.isSafeInteger(q.after) || q.after < 0) throw new RangeError("after must be a non-negative integer");
    if (!Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > 500) throw new RangeError("limit must be 1–500");
    if (!Number.isSafeInteger(maxScan) || maxScan < 1) throw new RangeError("maxScan must be a positive integer");
    if (q.through !== undefined && (!Number.isSafeInteger(q.through) || q.through < 0)) throw new RangeError("through must be a non-negative integer");
    const head = this.head;
    const through = Math.min(q.through ?? head.seq, head.seq);
    const after = Math.max(q.after, this.#archivedThrough);
    const page: ScanPage = { lines: [], records: [], next: after, through, head };
    if (after >= through) {
      page.next = Math.max(after, through);
      return page;
    }
    let scanned = 0;
    for (const { line, record } of this.lines(after, through)) {
      scanned++;
      page.next = record.seq;
      if (!q.filter || q.filter(record)) {
        page.lines.push(line);
        page.records.push(record);
      }
      if (page.lines.length === q.limit || scanned === maxScan) return page;
    }
    page.next = through;
    return page;
  }

  /**
   * Lines after `after` through `through`, in order, read lazily in bounded blocks from the nearest checkpoint: a page or a
   * receipt reads only what it consumes (plus at most one block and one checkpoint interval). Lines were verified at open or
   * when this process wrote them, so this parses but does not re-hash.
   */
  *lines(after: number, through: number): Generator<{ line: string; record: ParsedRecord }> {
    let index = 0;
    for (const [i, segment] of this.#segments.entries()) if (segment.firstSeq <= after + 1) index = i;
    for (let i = index; i < this.#segments.length; i++) {
      const segment = this.#segments[i]!;
      let offset = 0;
      if (i === index) for (const c of segment.checkpoints) if (c.seq <= after + 1) offset = c.offset;
      const file = path.join(this.#dir, segment.name);
      let carry: Buffer = Buffer.alloc(0);
      for (;;) {
        const block = this.#fs.readAt ? this.#fs.readAt(file, offset, SCAN_BLOCK) : this.#fs.readFile(file).subarray(offset, offset + SCAN_BLOCK);
        offset += block.length;
        const buf = carry.length ? Buffer.concat([carry, block]) : block;
        let start = 0;
        for (let lf = buf.indexOf(LF); lf !== -1; start = lf + 1, lf = buf.indexOf(LF, start)) {
          const record = checkRecord(parseStrictJson(buf.subarray(start, lf), { maxBytes: this.#lineBytes, maxDepth: 32 }));
          if (typeof record === "string") throw new RecordsCorrupt("damaged", `record line in ${segment.name}: ${record}`);
          if (record.seq <= after) continue;
          if (record.seq > through) return;
          yield { line: buf.toString("utf8", start, lf), record };
        }
        carry = buf.subarray(start);
        if (block.length < SCAN_BLOCK) break;
      }
    }
  }

  close(): void {
    if (this.#fd === null) return;
    const fd = this.#fd;
    this.#fd = null;
    this.#fs.close(fd);
  }
}
