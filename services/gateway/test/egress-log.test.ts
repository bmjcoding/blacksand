// Standing egress's private log (addendum v2 §1 "Bounds and audit"). Protects: every line synced before the call returns; rotation
// at the segment limit; retention counting the active segment and evicting only completed segments; no new accept when retention
// is full of open ones while their ends still land; a failed write fails the sink once and closes traffic over real sockets.
// Breaks if a line is unsynced, an open accept's segment is evicted, or a failing disk leaves tunnels open.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach } from "node:test";

import { type FsOps, realFs } from "../src/atomic.ts";
import { EgressLog, LogFull, LogUnavailable } from "../src/egress-log.ts";
import { connectVia, refusal, stand, stateDir, tempRoot, until, type Stand, test } from "./egress-stand.ts";
import { unflushedFs } from "./fixture.ts";

let s: Stand | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const files = (dir: string) => fs.readdirSync(path.join(dir, "log")).sort();
const PAD = { pad: "p".repeat(900) }; // ~950-byte lines: four fit a 4096-byte segment

test("every line is synced before the call returns", () => {
  const dir = stateDir(tempRoot());
  const synced: number[] = [];
  const fsOps: FsOps = { ...unflushedFs, fsync: (fd) => (synced.push(fd), unflushedFs.fsync(fd)) };
  const log = EgressLog.open(dir, { segmentBytes: 4096, segments: 2, fs: fsOps });
  const before = synced.length;
  const t = log.accept({ listener: "cli-out" });
  assert.equal(synced.length, before + 1);
  log.end(t, { listener: "cli-out", up: 1 });
  assert.equal(synced.length, before + 2);
  const [file] = files(dir);
  assert.equal(fs.readFileSync(path.join(dir, "log", file!), "utf8").split("\n").filter(Boolean).length, 2);
  assert.equal(fs.statSync(path.join(dir, "log")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, "log", file!)).mode & 0o777, 0o600);
});

test("rotation at the segment limit; retention counts the active segment and evicts completed ones only", () => {
  const dir = stateDir(tempRoot());
  const log = EgressLog.open(dir, { segmentBytes: 4096, segments: 3, fs: unflushedFs });
  const held = log.accept(PAD); // keeps segment 1 from eviction
  for (let i = 0; i < 3; i++) log.end(log.accept(PAD), PAD); // fills segment 1 and rotates
  for (let i = 0; i < 8; i++) log.note("refusals", PAD);
  const names = files(dir);
  assert.equal(names.length, 3, "at most `segments` files, the active one included");
  assert.equal(names[0], "00000000000000000001.jsonl", "the segment holding an open accept stays");
  log.end(held, PAD);
  for (let i = 0; i < 8; i++) log.note("refusals", PAD);
  assert.notEqual(files(dir)[0], "00000000000000000001.jsonl", "once completed it may go");
  assert.ok(files(dir).length <= 3);
});

test("retention full of open accepts refuses new accepts (LogFull) while their ends still append", () => {
  const dir = stateDir(tempRoot());
  let ends = 0;
  const fsOps: FsOps = { ...unflushedFs, write: (fd, data, offset, length) => (Buffer.from(data).includes('"kind":"end"') && ends++, realFs.write(fd, data, offset, length)) };
  const log = EgressLog.open(dir, { segmentBytes: 4096, segments: 2, fs: fsOps });
  // Each open ticket keeps 1024 bytes of the active segment for its end: two accepts fill segment 1, the third rotates.
  const open = [log.accept(PAD), log.accept(PAD), log.accept(PAD)];
  assert.throws(() => log.accept(PAD), LogFull);
  for (const t of open) log.end(t, PAD);
  assert.equal(log.healthy, true);
  assert.equal(ends, open.length, "every accept has its end, synced (completed segments may then be evicted)");
  for (const f of files(dir)) assert.ok(fs.statSync(path.join(dir, "log", f)).size <= 4096, f);
});

// Protects (round 1 fixes item 14, A7): retention holds the byte limit (every segment ≤ segmentBytes) with an open ticket in an older
// segment: room for outstanding ends is reserved before new work is accepted, and a note that does not fit waits (LogFull) instead
// of growing the segment. Breaks if ends or aggregates append past segmentBytes, as 4,225 and 4,338-byte segments did.
test("R1-14 A7 retention holds the byte limit with an open ticket in an older segment", () => {
  const dir = stateDir(tempRoot());
  const log = EgressLog.open(dir, { segmentBytes: 4096, segments: 2, fs: unflushedFs });
  const call = { listener: "cli-out", generation: 1, host: "cache.example", port: 443 };
  const end = { ...call, up: 123456, down: 654321, ms: 1234, result: "ok" };
  const held = log.accept(call);
  let completed = 0;
  let full = false;
  for (let i = 0; i < 28; i++) {
    try {
      log.end(log.accept(call), end);
      completed++;
    } catch (error) {
      assert.ok(error instanceof LogFull);
      full = true;
    }
  }
  assert.ok(full && completed > 0, "ordinary calls ran until retention was full");
  assert.throws(() => {
    for (let i = 0; i < 50; i++) log.note("refusals", { listener: "cli-out", counts: { records_unavailable: 1, policy_denied: 2 } });
  }, LogFull, "aggregates wait once only the held end's room is left");
  const sizes = () => files(dir).map((f) => fs.statSync(path.join(dir, "log", f)).size);
  for (const size of sizes()) assert.ok(size <= 4096, `segment of ${size} bytes`);
  log.end(held, end);
  for (const size of sizes()) assert.ok(size <= 4096, `segment of ${size} bytes after the held end`);
  log.note("refusals", { listener: "cli-out", counts: { records_unavailable: 1, policy_denied: 2 } });
  assert.equal(files(dir).length, 2);
  for (const size of sizes()) assert.ok(size <= 4096, `segment of ${size} bytes after the aggregate`);
  assert.equal(log.healthy, true);
});

// Protects (item 14, A7 over real sockets): refusals while retention is blocked stay in memory and are written once it is not,
// within the byte limit. Breaks if an aggregate is dropped or grows a segment past segmentBytes.
test("R1-14 A7 egress keeps refusal aggregates in memory while rotation is blocked", async () => {
  s = await stand({ mode: "scratch", log: { segmentBytes: 4096, segments: 2 }, limits: { connections: 3, perListener: 3 } });
  const held = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(held.status, 200);
  let refused = 0;
  for (let i = 0; i < 40; i++) {
    const t = await connectVia(s.socket("cli-out"), "cache.example:443");
    if (t.status === 503) {
      assert.equal(refusal(t), "records_unavailable");
      refused++;
    }
    t.socket.destroy();
    await until(() => s!.egress.work === 1);
  }
  assert.ok(refused > 0, "retention filled");
  held.socket.destroy();
  await held.closed;
  await until(() => s!.egress.work === 0);
  await s.egress.close();
  const lines = files(s.state).flatMap((f) => fs.readFileSync(path.join(s!.state, "log", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  for (const f of files(s.state)) assert.ok(fs.statSync(path.join(s.state, "log", f)).size <= 4096, f);
  const counted = lines.filter((l) => l.kind === "refusals").reduce((n, l) => n + (l.counts.records_unavailable ?? 0), 0);
  assert.equal(counted, refused, "every refusal reached the log once rotation could proceed");
});

test("a failed write fails the sink once: onFail runs, every later call throws", () => {
  const dir = stateDir(tempRoot());
  let broken = false;
  const fsOps: FsOps = { ...unflushedFs, fsync: (fd) => (broken ? (() => { throw new Error("EIO"); })() : unflushedFs.fsync(fd)) };
  const log = EgressLog.open(dir, { segmentBytes: 4096, segments: 2, fs: fsOps });
  let failed = 0;
  log.onFail(() => failed++);
  log.accept({});
  broken = true;
  assert.throws(() => log.accept({}), LogUnavailable);
  broken = false;
  assert.throws(() => log.note("x", {}), LogUnavailable, "no retry");
  assert.equal(failed, 1);
  assert.equal(log.healthy, false);
});

test("an unexpected file in the log or a widened directory refuses to open", () => {
  const dir = stateDir(tempRoot());
  EgressLog.open(dir, { segmentBytes: 4096, segments: 2 }).close();
  fs.writeFileSync(path.join(dir, "log", "notes"), "x");
  assert.throws(() => EgressLog.open(dir, { segmentBytes: 4096, segments: 2 }), LogUnavailable);
  fs.rmSync(path.join(dir, "log", "notes"));
  fs.chmodSync(path.join(dir, "log"), 0o755);
  assert.throws(() => EgressLog.open(dir, { segmentBytes: 4096, segments: 2 }), LogUnavailable);
});

test("rotation and disk failure over real sockets: tunnels keep their lines across segments; a failing disk closes traffic", async () => {
  let broken = false;
  const fsOps: FsOps = { ...unflushedFs, fsync: (fd) => (broken ? (() => { throw new Error("EIO"); })() : unflushedFs.fsync(fd)) };
  s = await stand({ mode: "scratch", log: { segmentBytes: 4096, segments: 2 }, limits: { connections: 3, perListener: 3 } }, { fs: fsOps });
  for (let i = 0; i < 40; i++) (await connectVia(s.socket("cli-out"), "cache.example:443")).socket.destroy();
  await until(() => s!.egress.work === 0);
  assert.ok(files(s.state).length <= 2, "rotated and evicted within retention");
  const open = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(open.status, 200);
  broken = true;
  const next = await connectVia(s.socket("apps-out"), "apps.example:443");
  assert.equal(next.status, 503, "the accept could not be synced");
  assert.equal(refusal(next), "records_unavailable");
  await open.closed;
  broken = false;
  const after = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(refusal(after), "records_unavailable", "until restart");
  assert.ok(s.reports.includes("records_unavailable"));
});

// R2-6 F5 (Astra round 2 probe: scratch fixture, two 4,096-byte segments, three connection slots, one held tunnel, completed calls
// until the next is refused): readiness withdraws when the next accept cannot fit, and returns once the held ticket ends.
test("R2-6 F5 egress withdraws readiness while its log has no room for the next accept, and returns when room comes back", async () => {
  s = await stand({ mode: "scratch", log: { segmentBytes: 4096, segments: 2 }, limits: { connections: 3, perListener: 3 } });
  const held = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(held.status, 200);
  let refusedAt = -1;
  for (let i = 0; i < 40 && refusedAt < 0; i++) {
    const t = await connectVia(s.socket("cli-out"), "cache.example:443");
    if (t.status === 503) refusedAt = i;
    t.socket.destroy();
    await until(() => s!.egress.work === 1);
  }
  assert.ok(refusedAt > 0, "retention filled");
  await until(() => s!.reports.at(-1) === "records_unavailable");
  held.socket.destroy();
  await held.closed;
  await until(() => s!.egress.work === 0);
  await until(() => s!.reports.at(-1) === "ready");
  assert.equal((await connectVia(s.socket("cli-out"), "cache.example:443")).status, 200);
});
