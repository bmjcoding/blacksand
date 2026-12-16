// The state directory (S §8.1, §1.2): offline init, the startup checks, the offline archive and the legacy kill migration.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { type FsOps, realFs } from "../src/atomic.ts";
import { readJournal } from "../src/journal.ts";
import { RecordsCorrupt, RecordsUnavailable, ZERO_HASH, segmentName } from "../src/records.ts";
import { type GatewayState, archiveRecords, initState, migrateLegacyKills, openState } from "../src/state.ts";
import { unflushedFs } from "./fixture.ts";

const dirs: string[] = [];
const states: GatewayState[] = [];
afterEach(() => {
  for (const s of states.splice(0)) s.records.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function parent(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-state-"));
  dirs.push(dir);
  return dir;
}
const T0 = Date.UTC(2026, 0, 1);
/** One clock for the file, given to initState too (N3-3): a reopen continues it, as real time would (record time never goes back). */
let clock = T0;
const opts = (extra: Partial<Parameters<typeof openState>[1]> = {}) => {
  return { segmentBytes: 1 << 20, reserveBytes: 1, lineBytes: 1024, now: () => (clock += 1000), freeBytes: () => 1 << 30, fs: unflushedFs, ...extra };
};
const openTracked = (dir: string, extra: Partial<Parameters<typeof openState>[1]> = {}) => {
  const state = openState(dir, opts(extra));
  states.push(state);
  return state;
};
const mode = (file: string) => fs.statSync(file).mode & 0o777;

// Protects: S §8.1 "explicit offline initialization creates a volume identity, empty journal and record genesis only on a
// new directory", with the fixed layout and private modes.
// Breaks if: init reuses a non-empty directory, misses a piece, or leaves group/other access.
test("initState creates the layout once, privately", () => {
  const dir = path.join(parent(), "state");
  const { volumeId } = initState(dir, { now: () => T0 });
  assert.match(volumeId, /^[0-9a-f]{64}$/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["grants", "journal.jsonl", "observed", "records", "volume.json"]);
  assert.equal(fs.readFileSync(path.join(dir, "volume.json"), "utf8"), `{"v":1,"volumeId":"${volumeId}"}\n`);
  assert.equal(fs.readFileSync(path.join(dir, "journal.jsonl"), "utf8"), "");
  assert.deepEqual(fs.readdirSync(path.join(dir, "records")), [segmentName(1)]);
  assert.equal(
    fs.readFileSync(path.join(dir, "records", segmentName(1)), "utf8"),
    `{"v":1,"seq":1,"t":"2026-01-01T00:00:00.000Z","prev":"${ZERO_HASH}","kind":"start","event":"init","volume":"${volumeId}"}\n`,
  );
  for (const sub of ["", "records", "grants", "observed"]) assert.equal(mode(path.join(dir, sub)), 0o700, sub);
  for (const file of ["volume.json", "journal.jsonl", `records/${segmentName(1)}`]) assert.equal(mode(path.join(dir, file)), 0o600, file);
  assert.throws(() => initState(dir, { now: () => (clock += 1000) }), /not empty/);
  const empty = path.join(parent(), "empty");
  fs.mkdirSync(empty, { mode: 0o755 });
  initState(empty, { now: () => (clock += 1000) });
  assert.equal(mode(empty), 0o700);
  const file = path.join(parent(), "file");
  fs.writeFileSync(file, "");
  assert.throws(() => initState(file, { now: () => (clock += 1000) }), /not a directory/);
});

// Protects: openState hands back a working journal and record stream for this volume.
// Breaks if: open skips the genesis, or the pieces are not wired to the directory.
test("openState opens an initialized directory", () => {
  const dir = path.join(parent(), "state");
  const { volumeId } = initState(dir, { now: () => (clock += 1000), fs: unflushedFs });
  const state = openTracked(dir);
  assert.equal(state.volumeId, volumeId);
  assert.equal(state.records.head.seq, 1);
  assert.equal(state.grantsDir, path.join(dir, "grants"));
  assert.equal(state.observedDir, path.join(dir, "observed"));
  state.records.append({ kind: "start", event: "start", torn: null, volume: volumeId });
  assert.deepEqual(state.journal.killSession("iss-a", "ses-1", "owner", "operator"), { durable: true });
});

// Protects: S §8.1 startup refusals: missing or malformed identity, missing journal, loose directory modes, missing
// subdirectories, and records from another volume.
// Breaks if: the gateway starts on any of them.
test("openState refuses a damaged or foreign state directory", () => {
  const fresh = () => {
    const dir = path.join(parent(), "state");
    return { dir, ...initState(dir, { now: () => (clock += 1000), fs: unflushedFs }) };
  };
  {
    const { dir } = fresh();
    fs.rmSync(path.join(dir, "volume.json"));
    assert.throws(() => openTracked(dir), /volume\.json is missing/);
  }
  {
    const { dir, volumeId } = fresh();
    fs.writeFileSync(path.join(dir, "volume.json"), `{"v":1,"volumeId":"${volumeId}","x":1}\n`);
    assert.throws(() => openTracked(dir), /must be exactly/);
    fs.writeFileSync(path.join(dir, "volume.json"), `{"v":1,"volumeId":"${volumeId}","volumeId":"${volumeId}"}\n`);
    assert.throws(() => openTracked(dir), /not strict JSON/);
  }
  {
    const { dir } = fresh();
    fs.rmSync(path.join(dir, "journal.jsonl"));
    assert.throws(() => openTracked(dir), /journal .* is missing/);
  }
  {
    const { dir } = fresh();
    fs.chmodSync(dir, 0o750);
    assert.throws(() => openTracked(dir), /not 700/);
  }
  {
    const { dir } = fresh();
    fs.rmSync(path.join(dir, "observed"), { recursive: true });
    assert.throws(() => openTracked(dir), /observed is missing/);
  }
  {
    const { dir } = fresh();
    fs.writeFileSync(path.join(dir, "volume.json"), `{"v":1,"volumeId":"${"b".repeat(64)}"}\n`);
    assert.throws(() => openTracked(dir), /not the genesis of volume/);
  }
  {
    const { dir } = fresh();
    fs.writeFileSync(path.join(dir, "records", "stray"), "");
    assert.throws(() => openTracked(dir), RecordsCorrupt);
  }
});

/** A state directory with many small segments, one of them ending in a fragment marked by the next start. */
function stateWithSegments() {
  const dir = path.join(parent(), "state");
  initState(dir, { now: () => (clock += 1000), fs: unflushedFs });
  const small = { segmentBytes: 600, lineBytes: 300 };
  let state = openTracked(dir, small);
  state.records.append({ kind: "start", event: "start", torn: null });
  for (let i = 0; i < 6; i++) state.records.append({ kind: "call", event: "end", id: `c${i}`, pad: "x".repeat(60) });
  // Tear the next line: ten bytes land, then the write fails.
  let armed = false;
  const tearing: FsOps = {
    ...unflushedFs,
    write: (fd, data, offset, length) => {
      if (!armed) return realFs.write(fd, data, offset, length);
      armed = false;
      realFs.write(fd, data, offset, 10);
      throw new Error("injected");
    },
  };
  state.records.close();
  state = openTracked(dir, { ...small, fs: tearing });
  state.records.append({ kind: "start", event: "start", torn: null });
  armed = true;
  assert.throws(() => state.records.append({ kind: "call", event: "end", id: "torn" }), RecordsUnavailable);
  state.records.close();
  state = openTracked(dir, small);
  const torn = state.records.torn;
  assert.ok(torn);
  state.records.append({ kind: "start", event: "start", torn });
  for (let i = 0; i < 6; i++) state.records.append({ kind: "call", event: "end", id: `d${i}`, pad: "x".repeat(60) });
  state.records.close();
  return { dir, small, tornSegment: torn.segment };
}

// Protects: S §8.2 last bullet: the owner archives only whole segments of a complete prefix, never the final one; the
// anchor lets the remaining chain verify, including a marker for a fragment that was archived; a crash between the anchor
// and the removals is refused at startup and finished by a rerun.
// Breaks if: a segment is split or the final one moved, copies are not checked, or an interrupted archive starts.
test("archiveRecords moves whole segments and leaves a verifiable anchor", () => {
  const { dir, small, tornSegment } = stateWithSegments();
  const records = path.join(dir, "records");
  const before = fs.readdirSync(records).sort();
  const dest = path.join(parent(), "archive");
  const tornSeq = Number(tornSegment.slice(0, 20));

  // Through a seq in the middle of the segment after the torn one: only whole segments up to the torn one move.
  const { moved, anchor } = archiveRecords(dir, tornSeq + 1, dest, { lineBytes: small.lineBytes, fs: unflushedFs });
  assert.deepEqual(moved, before.filter((name) => name <= tornSegment));
  assert.ok(anchor && anchor.seq === tornSeq);
  assert.deepEqual(fs.readdirSync(dest).sort(), moved);
  assert.deepEqual(fs.readdirSync(records).sort(), [...before.filter((name) => name > tornSegment), "anchor.json"]);

  const state = openTracked(dir, small);
  assert.equal(state.records.archivedThrough, anchor.seq);
  const page = state.records.scan({ after: 0, limit: 500 });
  assert.equal(page.records[0]?.seq, anchor.seq + 1);
  assert.equal(page.records[0]?.event, "start");
  state.records.close();
  states.length = 0;

  // An archive that crashed after its anchor: the archived segments are back beside it.
  const leftover = moved.at(-1) as string;
  fs.copyFileSync(path.join(dest, leftover), path.join(records, leftover));
  assert.throws(() => openTracked(dir, small), (e: unknown) => e instanceof RecordsCorrupt && e.code === "interrupted_archive");
  assert.deepEqual(archiveRecords(dir, anchor.seq, dest, { lineBytes: small.lineBytes, fs: unflushedFs }).moved, []);
  assert.ok(!fs.existsSync(path.join(records, leftover)));
  assert.doesNotThrow(() => openTracked(dir, small));
  states.splice(0).forEach((s) => s.records.close());

  // The final segment never moves.
  const head = openTracked(dir, small).records.head.seq;
  states.splice(0).forEach((s) => s.records.close());
  archiveRecords(dir, head + 100, dest, { lineBytes: small.lineBytes, fs: unflushedFs });
  assert.ok(fs.readdirSync(records).some((name) => name.endsWith(".jsonl")));
  assert.doesNotThrow(() => openTracked(dir, small));
});

// Protects: S §8.1 legacy migration: active kills are preserved under exactly one issuer each, restored session kills
// drop as the old loader dropped them, ambiguous mappings are refused, and existing restrictions are kept.
// Breaks if: an id maps to zero or two issuers, a run and its session map apart, or a restore is ignored.
test("migrateLegacyKills maps live kills to one issuer each", () => {
  const dir = path.join(parent(), "state");
  initState(dir, { now: () => (clock += 1000), fs: unflushedFs });
  const journalFile = path.join(dir, "journal.jsonl");
  const legacy = path.join(parent(), "kills.jsonl");
  const at = "2025-06-01T00:00:00.000Z";
  fs.writeFileSync(
    legacy,
    [
      { op: "kill-session", id: "a-ses-1", at, reason: "x" },
      { op: "kill-session", id: "b-ses-2", at, reason: "x" },
      { op: "restore-session", id: "b-ses-2", at },
      { op: "kill-run", id: "a-run-1", sessionId: "a-ses-1", at, reason: "x" },
      { op: "kill-run", id: "b-run-2", sessionId: null, at, reason: "x" },
    ]
      .map((e) => `${JSON.stringify(e)}\n`)
      .join(""),
  );
  const mapping = [
    { prefix: "a-", iss: "iss-a" },
    { prefix: "b-", iss: "iss-b" },
  ];
  const state = openTracked(dir);
  state.journal.taint("iss-a", "a-ses-1", "read_logs");
  state.records.close();
  states.length = 0;
  const taintAt = readJournal(journalFile)[0]!.at;

  assert.throws(() => migrateLegacyKills(legacy, [...mapping, { prefix: "a", iss: "iss-x" }], journalFile, { fs: unflushedFs }), /matches 2 prefixes/);
  assert.throws(() => migrateLegacyKills(legacy, [mapping[0] as { prefix: string; iss: string }], journalFile, { fs: unflushedFs }), /matches 0 prefixes/);
  assert.equal(readJournal(journalFile).length, 1, "a refused migration writes nothing");

  assert.deepEqual(migrateLegacyKills(legacy, mapping, journalFile, { fs: unflushedFs }), { migrated: 3 });
  assert.deepEqual(readJournal(journalFile), [
    { op: "taint-session", iss: "iss-a", id: "a-ses-1", actor: "gateway", at: taintAt, reason: "untrusted_output", by: "read_logs" },
    { op: "kill-session", iss: "iss-a", id: "a-ses-1", actor: "owner", at, reason: "operator" },
    { op: "kill-run", iss: "iss-a", id: "a-run-1", actor: "owner", at, reason: "operator", sessionId: "a-ses-1" },
    { op: "kill-run", iss: "iss-b", id: "b-run-2", actor: "owner", at, reason: "operator" },
  ]);
  assert.deepEqual(migrateLegacyKills(legacy, mapping, journalFile, { fs: unflushedFs }), { migrated: 0 }, "a rerun adds nothing");

  fs.writeFileSync(legacy, `${JSON.stringify({ op: "kill-run", id: "a-run-9", sessionId: "b-ses-9", at, reason: "x" })}\n`);
  assert.throws(() => migrateLegacyKills(legacy, mapping, journalFile, { fs: unflushedFs }), /different issuers/);
  fs.writeFileSync(legacy, `${JSON.stringify({ op: "kill-session", id: "a-ses-9", at, reason: "x" })}`);
  assert.throws(() => migrateLegacyKills(legacy, mapping, journalFile, { fs: unflushedFs }), /unterminated/);
  fs.writeFileSync(legacy, `${JSON.stringify({ op: "kill-sessions", id: "a-ses-9", at, reason: "x" })}\n`);
  assert.throws(() => migrateLegacyKills(legacy, mapping, journalFile, { fs: unflushedFs }), /damaged/);
});

// N3-3 (Neon round 3, #3): the file's tests give initState the same test clock their opens use, so a genesis line is never
// stamped with real time ahead of that clock (the parallel-load flake). Breaks if: initState stamps real time here.
test("N3-3 initState is stamped by the test clock, so opens after it are never behind", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "state-clock-")), "state");
  const at = (clock += 1000);
  initState(dir, { now: () => at, fs: unflushedFs });
  const state = openTracked(dir);
  assert.equal(Date.parse([...state.records.replay()][0]!.record.t), at);
  assert.ok(state.records.lastTime <= clock + 1000, "the open's clock is not behind the genesis line");
  state.records.close();
});

// K3S-F2: a setgid parent (Linux shared directories; a Kubernetes fsGroup in the k3s run) sets the setgid bit on the state dir.
// The mode check reads the permission bits only, so setgid on its own is tolerated; group access is still refused.
// Breaks if: setgid alone stops the gateway, or the check is loosened to allow group or other access.
test("K3S-F2 the state directory tolerates the setgid bit alone, never group access", { skip: process.platform === "win32" }, () => {
  const dir = path.join(parent(), "state");
  initState(dir, { now: () => (clock += 1000), fs: unflushedFs });
  fs.chmodSync(dir, 0o2700);
  if ((fs.statSync(dir).mode & 0o2000) === 0) return; // this file system does not keep setgid on a directory for this user
  openTracked(dir);
  fs.chmodSync(dir, 0o2770);
  assert.throws(() => openTracked(dir), /has mode 770, not 700/);
});
