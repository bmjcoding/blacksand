// The state directory (S §8.1, §1.2): one per gateway, mode 0700, on storage only this gateway writes (no lock file).
//
//   volume.json                         {"v":1,"volumeId":"<64 hex>"}   written by offline init only
//   journal.jsonl                       kills, taint, flags (journal.ts)
//   records/<20-digit first seq>.jsonl  the record stream (records.ts), optional records/anchor.json after an archive
//   grants/                             one 0600 file per grant (grants.ts)
//   observed/                           last proven CLI User-Agent per provider
//
// Offline tools, run by the owner with the gateway stopped:
// - `initState` creates all of it, only in a missing or empty directory. `volume.json` is written last, so an interrupted
//   init leaves a directory `openState` refuses and `initState` will not reuse; the owner removes it and runs init again.
// - `archiveRecords` moves whole segments that end at or before a sequence to another directory: each is copied, synced
//   and compared, then `records/anchor.json` is written (the commit point), then the originals are removed. A rerun after
//   a crash finishes the removals. It never splits a segment, and never moves the one holding the head line or any after
//   it. Which records live or replayable runs still need is the owner's call (S §8.2 last bullet): it checks only the chain.
// - `migrateLegacyKills` turns the old kills.ts journal into journal entries under an owner-supplied issuer/prefix mapping.
//
// `openState` is the gateway's startup check: the layout, the directory mode on POSIX, the volume identity, the journal,
// the record chain, and that the first record (when not archived) is the genesis of this same volume.

import { randomBytes } from "node:crypto";
import path from "node:path";

import { type FsOps, message, realFs, syncDir, writeAtomic, writeFully } from "./atomic.ts";
import { Journal, type IssuerRow, type JournalEntry, readJournal, serializeJournal } from "./journal.ts";
import { parseStrictJson } from "./json.ts";
import { ANCHOR_FILE, Records, ZERO_HASH, formatLine, inspectRecords, segmentName } from "./records.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const DIR_MODE = 0o700;
const VOLUME = "volume.json";
const JOURNAL = "journal.jsonl";
const RECORDS = "records";
const GRANTS = "grants";
const OBSERVED = "observed";

export interface OpenStateOptions {
  segmentBytes: number;
  reserveBytes: number;
  lineBytes: number;
  now: () => number;
  fs?: FsOps;
  freeBytes?: () => number;
}

export interface GatewayState {
  volumeId: string;
  journal: Journal;
  records: Records;
  grantsDir: string;
  observedDir: string;
}

function makeDir(fsOps: FsOps, dir: string): void {
  fsOps.mkdir(dir, DIR_MODE);
  fsOps.chmod(dir, DIR_MODE); // exact, whatever the umask
}

export function initState(dir: string, opts: { fs?: FsOps; now?: () => number } = {}): { volumeId: string } {
  const fsOps = opts.fs ?? realFs;
  const now = opts.now ?? Date.now;
  const existing = fsOps.stat(dir);
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`${dir} exists and is not a directory`);
    if (fsOps.readdir(dir).length > 0) throw new Error(`${dir} is not empty: state is initialized only in a new directory`);
    fsOps.chmod(dir, DIR_MODE);
  } else {
    makeDir(fsOps, dir);
  }
  const volumeId = randomBytes(32).toString("hex");
  const records = path.join(dir, RECORDS);
  makeDir(fsOps, records);
  const genesis = Buffer.from(`${formatLine(1, new Date(now()).toISOString(), ZERO_HASH, { kind: "start", event: "init", volume: volumeId })}\n`, "utf8");
  const fd = fsOps.open(path.join(records, segmentName(1)), "wx", 0o600);
  try {
    writeFully(fsOps, fd, genesis);
    fsOps.fsync(fd);
  } finally {
    fsOps.close(fd);
  }
  syncDir(records, fsOps);
  writeAtomic(path.join(dir, JOURNAL), "", { fs: fsOps });
  makeDir(fsOps, path.join(dir, GRANTS));
  makeDir(fsOps, path.join(dir, OBSERVED));
  writeAtomic(path.join(dir, VOLUME), `${JSON.stringify({ v: 1, volumeId })}\n`, { fs: fsOps });
  return { volumeId };
}

function checkDir(fsOps: FsOps, dir: string): void {
  const stat = fsOps.stat(dir);
  if (!stat?.isDirectory()) throw new Error(`${dir} is missing or not a directory`);
  if (process.platform !== "win32" && (stat.mode & 0o777) !== DIR_MODE) throw new Error(`${dir} has mode ${(stat.mode & 0o777).toString(8)}, not 700`);
}

function readVolume(fsOps: FsOps, dir: string): string {
  const file = path.join(dir, VOLUME);
  if (!fsOps.stat(file)?.isFile()) throw new Error(`${file} is missing: initialize the state directory offline first`);
  let value: unknown;
  try {
    value = parseStrictJson(fsOps.readFile(file), { maxBytes: 1024, maxDepth: 1 });
  } catch (error) {
    throw new Error(`${file} is not strict JSON: ${message(error)}`);
  }
  const v = value as Record<string, unknown> | null;
  if (v === null || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length !== 2 || v.v !== 1 || typeof v.volumeId !== "string" || !HEX64.test(v.volumeId)) {
    throw new Error(`${file} must be exactly {"v":1,"volumeId":"<64 hex>"}`);
  }
  return v.volumeId;
}

export function openState(dir: string, opts: OpenStateOptions): GatewayState {
  const fsOps = opts.fs ?? realFs;
  for (const sub of ["", RECORDS, GRANTS, OBSERVED]) checkDir(fsOps, path.join(dir, sub));
  const volumeId = readVolume(fsOps, dir);
  const journal = Journal.open(path.join(dir, JOURNAL), { fs: fsOps, now: opts.now });
  const records = Records.open({
    dir: path.join(dir, RECORDS),
    segmentBytes: opts.segmentBytes,
    reserveBytes: opts.reserveBytes,
    lineBytes: opts.lineBytes,
    now: opts.now,
    fs: fsOps,
    ...(opts.freeBytes ? { freeBytes: opts.freeBytes } : {}),
  });
  if (records.archivedThrough === 0) {
    const first = records.replay().next();
    const genesis = first.done ? undefined : first.value.record;
    if (genesis?.kind !== "start" || genesis.event !== "init" || genesis.volume !== volumeId) {
      records.close();
      throw new Error(`the first record in ${path.join(dir, RECORDS)} is not the genesis of volume ${volumeId}`);
    }
  }
  return { volumeId, journal, records, grantsDir: path.join(dir, GRANTS), observedDir: path.join(dir, OBSERVED) };
}

/** Offline: archive whole segments ending at or before `throughSeq` into `destDir`. Returns what moved and the anchor. */
export function archiveRecords(dir: string, throughSeq: number, destDir: string, opts: { lineBytes: number; fs?: FsOps }): { moved: string[]; anchor: { seq: number; hash: string } | null } {
  const fsOps = opts.fs ?? realFs;
  const records = path.join(dir, RECORDS);
  if (!Number.isSafeInteger(throughSeq) || throughSeq < 1) throw new RangeError("throughSeq must be a positive integer");
  const layout = inspectRecords(records, opts.lineBytes, fsOps);
  if (!fsOps.stat(destDir)) makeDir(fsOps, destDir);
  // A crash after the anchor was written left these behind: remove them once their copies check out.
  for (const name of layout.leftovers) removeCopied(fsOps, records, destDir, name);
  if (layout.leftovers.length > 0) syncDir(records, fsOps);
  // The segment holding the head line stays, and so does an empty segment after it: the chain must keep a line to continue.
  const headSeq = layout.segments.at(-1)?.lastSeq ?? 0;
  const chosen = layout.segments.filter((segment) => segment.lastSeq <= throughSeq && segment.lastSeq < headSeq);
  const last = chosen.at(-1);
  if (!last) return { moved: [], anchor: layout.anchor };
  for (const { name } of chosen) {
    const bytes = fsOps.readFile(path.join(records, name));
    const copy = path.join(destDir, name);
    if (fsOps.stat(copy)) {
      // Left by an interrupted run of this tool before its anchor: reuse it only when it is the same bytes.
      if (!fsOps.readFile(copy).equals(bytes)) throw new Error(`${copy} exists and differs from ${name}`);
      continue;
    }
    const fd = fsOps.open(copy, "wx", 0o600);
    try {
      writeFully(fsOps, fd, bytes);
      fsOps.fsync(fd);
    } finally {
      fsOps.close(fd);
    }
    if (!fsOps.readFile(copy).equals(bytes)) throw new Error(`the archived copy of ${name} does not match`);
  }
  syncDir(destDir, fsOps);
  const anchor = { seq: last.lastSeq, hash: last.lastHash };
  writeAtomic(path.join(records, ANCHOR_FILE), `${JSON.stringify(anchor)}\n`, { fs: fsOps });
  for (const { name } of chosen) removeCopied(fsOps, records, destDir, name);
  syncDir(records, fsOps);
  return { moved: chosen.map((segment) => segment.name), anchor };
}

function removeCopied(fsOps: FsOps, records: string, destDir: string, name: string): void {
  const copy = path.join(destDir, name);
  if (!fsOps.stat(copy) || !fsOps.readFile(copy).equals(fsOps.readFile(path.join(records, name)))) {
    throw new Error(`${name} lies before the archive anchor but ${destDir} holds no identical copy`);
  }
  fsOps.unlink(path.join(records, name));
}

type LegacyEntry =
  | { op: "kill-session"; id: string; at: string }
  | { op: "restore-session"; id: string; at: string }
  | { op: "kill-run"; id: string; sessionId: string | null; at: string };

function readLegacy(fsOps: FsOps, file: string): LegacyEntry[] {
  const bytes = fsOps.readFile(file);
  if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] !== 0x0a) throw new Error(`the legacy journal ${file} ends in an unterminated line`);
  const out: LegacyEntry[] = [];
  let start = 0;
  for (let line = 1; start < bytes.byteLength; line++) {
    const lf = bytes.indexOf(0x0a, start);
    const fail = (why: string): never => {
      throw new Error(`the legacy journal ${file} line ${line} is damaged (${why})`);
    };
    let value: unknown;
    try {
      value = parseStrictJson(bytes.subarray(start, lf), { maxBytes: 4096, maxDepth: 1 });
    } catch (error) {
      fail(message(error));
    }
    const e = value as Record<string, unknown> | null;
    if (e === null || typeof e !== "object" || Array.isArray(e)) fail("not an object");
    const entry = e as Record<string, unknown>;
    if (typeof entry.id !== "string" || entry.id === "" || typeof entry.at !== "string" || Number.isNaN(Date.parse(entry.at))) fail("bad id or at");
    const id = entry.id as string;
    const at = new Date(entry.at as string).toISOString();
    if (entry.op === "restore-session") out.push({ op: "restore-session", id, at });
    else if (entry.op === "kill-session" && typeof entry.reason === "string") out.push({ op: "kill-session", id, at });
    else if (entry.op === "kill-run" && typeof entry.reason === "string" && (entry.sessionId === null || (typeof entry.sessionId === "string" && entry.sessionId !== ""))) {
      out.push({ op: "kill-run", id, sessionId: entry.sessionId as string | null, at });
    } else fail("unknown entry");
    start = lf + 1;
  }
  return out;
}

/**
 * Offline: replays the old kills.ts journal (restores drop the session kills before them, as its loader did), maps each
 * kill still in force to exactly one issuer by id prefix, and adds them to `journalFile` with actor `owner`, reason
 * `operator`. A run kill's session must map to the same issuer. Refuses an id that matches no prefix or more than one.
 * Restrictions already in the journal are kept as they are.
 */
export function migrateLegacyKills(legacyFile: string, mapping: { prefix: string; iss: string }[], journalFile: string, opts: { fs?: FsOps } = {}): { migrated: number } {
  const fsOps = opts.fs ?? realFs;
  for (const m of mapping) if (typeof m.prefix !== "string" || m.prefix === "" || typeof m.iss !== "string" || m.iss === "") throw new Error("each mapping needs a prefix and an issuer");
  const issuerOf = (id: string): string => {
    const matches = mapping.filter((m) => id.startsWith(m.prefix));
    if (matches.length !== 1) throw new Error(`legacy id ${JSON.stringify(id)} matches ${matches.length} prefixes; the mapping must name exactly one issuer for it`);
    return (matches[0] as { iss: string }).iss;
  };
  const sessions = new Map<string, string>();
  const runs = new Map<string, { sessionId: string | null; at: string }>();
  for (const entry of readLegacy(fsOps, legacyFile)) {
    if (entry.op === "kill-session") sessions.set(entry.id, entry.at);
    else if (entry.op === "restore-session") sessions.delete(entry.id);
    else runs.set(entry.id, { sessionId: entry.sessionId, at: entry.at });
  }
  const added: JournalEntry[] = [];
  for (const [id, at] of sessions) added.push({ op: "kill-session", iss: issuerOf(id), id, actor: "owner", at, reason: "operator" });
  for (const [id, kill] of runs) {
    const iss = issuerOf(id);
    if (kill.sessionId !== null && issuerOf(kill.sessionId) !== iss) throw new Error(`legacy run ${JSON.stringify(id)} and its session map to different issuers`);
    added.push({ op: "kill-run", iss, id, actor: "owner", at: kill.at, reason: "operator", ...(kill.sessionId === null ? {} : { sessionId: kill.sessionId }) });
  }
  const existing = readJournal(journalFile, fsOps);
  const key = (e: JournalEntry | IssuerRow) => JSON.stringify([e.op, e.iss, e.op === "issuer-state" ? "" : e.id]);
  const present = new Set(existing.map(key));
  const fresh = added.filter((e) => !present.has(key(e)));
  writeAtomic(journalFile, serializeJournal([...existing, ...fresh]), { fs: fsOps });
  // Read back through the gateway's own loader: what was written must be what the gateway will accept.
  readJournal(journalFile, fsOps);
  return { migrated: fresh.length };
}
