// The record stream under injected I/O failures and on-disk damage (S §8.2, §10 fault bullets): failed writes close the
// stream until restart, a torn tail is skipped only with its exact marker, and damage stops startup.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { type FsOps, realFs } from "../src/atomic.ts";
import { type RecordsOptions, Records, RecordsCorrupt, RecordsUnavailable, ZERO_HASH, formatLine, segmentName, sha256 } from "../src/records.ts";
import { unflushedFs } from "./fixture.ts";

const dirs: string[] = [];
const open: Records[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 0, 1);
const GENESIS = `${formatLine(1, new Date(T0).toISOString(), ZERO_HASH, { kind: "start", event: "init", volume: "a".repeat(64) })}\n`;

function recordsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-records-faults-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, segmentName(1)), GENESIS);
  return dir;
}

/** unflushedFs (fixture.ts) with armed one-shot faults. Directory syncs are told apart by the "r" open they use. */
function faultyFs() {
  const dirFds = new Set<number>();
  const plan = { write: null as null | "throw" | "zero" | "partial" | "short", fsyncFile: false, fsyncDir: false };
  const fail = () => {
    throw new Error("injected I/O failure");
  };
  const ops: FsOps = {
    ...unflushedFs,
    open: (file, flags, mode) => {
      const fd = realFs.open(file, flags, mode);
      if (flags === "r") dirFds.add(fd);
      return fd;
    },
    close: (fd) => {
      dirFds.delete(fd);
      realFs.close(fd);
    },
    write: (fd, data, offset, length) => {
      const p = plan.write;
      if (p === "throw") {
        plan.write = null;
        return fail();
      }
      if (p === "zero") {
        plan.write = null;
        return 0;
      }
      if (p === "partial") {
        plan.write = "throw"; // ten bytes land, then the rest fails: a torn line
        return realFs.write(fd, data, offset, Math.min(length, 10));
      }
      if (p === "short") return realFs.write(fd, data, offset, Math.min(length, 7));
      return realFs.write(fd, data, offset, length);
    },
    fsync: (fd) => {
      if (dirFds.has(fd) ? plan.fsyncDir : plan.fsyncFile) {
        plan.fsyncDir = plan.fsyncFile = false;
        fail();
      }
      unflushedFs.fsync(fd);
    },
  };
  return { fs: ops, plan };
}

/** One clock for the file: a reopen continues it, as real time would (record time never goes back). */
let clock = T0;
function openRecords(dir: string, extra: Partial<RecordsOptions> = {}): Records {
  const records = Records.open({ dir, segmentBytes: 1 << 20, reserveBytes: 1, lineBytes: 1024, now: () => (clock += 1000), freeBytes: () => 1 << 30, fs: unflushedFs, ...extra });
  open.push(records);
  return records;
}
const closeAndOpen = (records: Records, dir: string, extra: Partial<RecordsOptions> = {}) => {
  records.close();
  return openRecords(dir, extra);
};
const corrupt = (code: string) => (error: unknown) => error instanceof RecordsCorrupt && error.code === code;
const files = (dir: string) => fs.readdirSync(dir).sort();

// Protects: S §8.2 bullet 2: any failed write (thrown, zero-byte, torn, or a failed fsync) makes the stream unavailable until
// restart, with no retry and no head advance; restart then verifies what reached the disk.
// Breaks if: a failed append advances the head, a later append succeeds, or a zero-byte write counts as progress.
test("each failing write step closes the stream until restart", () => {
  for (const fault of ["throw", "zero", "partial", "fsync"] as const) {
    const dir = recordsDir();
    const { fs: ops, plan } = faultyFs();
    let records = openRecords(dir, { fs: ops });
    const first = records.append({ kind: "start", event: "start", torn: null });
    if (fault === "fsync") plan.fsyncFile = true;
    else plan.write = fault;
    assert.throws(() => records.append({ kind: "call", event: "accept", id: "c1" }), RecordsUnavailable, fault);
    assert.equal(records.healthy, false, fault);
    assert.equal(records.head.seq, 2, fault);
    plan.write = null;
    assert.throws(() => records.append({ kind: "control", event: "kill" }), RecordsUnavailable, fault);

    records = closeAndOpen(records, dir);
    assert.equal(records.healthy, true, fault);
    if (fault === "partial") {
      assert.deepEqual(records.torn, { segment: segmentName(2), offset: Buffer.byteLength(`${first.line}\n`), bytes: 10 });
      assert.equal(records.head.seq, 2);
    } else if (fault === "fsync") {
      // The bytes were written before the sync failed: the line survives, unacknowledged. Records never claimed it.
      assert.equal(records.torn, null);
      assert.equal(records.head.seq, 3);
    } else {
      assert.equal(records.torn, null, fault);
      assert.equal(records.head.seq, 2, fault);
    }
  }
});

// Protects: short writes continue; they are not failures.
// Breaks if: the write loop treats a partial count as complete.
test("short writes complete the line", () => {
  const dir = recordsDir();
  const { fs: ops, plan } = faultyFs();
  plan.write = "short";
  let records = openRecords(dir, { fs: ops });
  const line = records.append({ kind: "start", event: "start", torn: null, padding: "p".repeat(100) }).line;
  records = closeAndOpen(records, dir);
  assert.equal([...records.replay()].at(-1)?.line, line);
});

// Protects: the directory sync after creating a segment, at open and at rotation; a failure refuses open or closes the stream.
// Breaks if: a segment is written before its name is durable, or the failure is ignored.
test("directory sync failures at open and at rotation", () => {
  const dir = recordsDir();
  const { fs: ops, plan } = faultyFs();
  plan.fsyncDir = true;
  assert.throws(() => openRecords(dir, { fs: ops }), /injected/);
  // The empty segment that open left holds no record: the next open frees its name.
  let records = openRecords(dir, { fs: ops, segmentBytes: 700, lineBytes: 400 });
  assert.equal(records.torn, null);
  records.append({ kind: "start", event: "start", torn: null });
  records.append({ kind: "call", event: "end", pad: "x".repeat(150) });
  const head = records.head;
  plan.fsyncDir = true;
  assert.throws(() => records.append({ kind: "call", event: "end", pad: "x".repeat(150) }), RecordsUnavailable);
  assert.equal(records.healthy, false);
  assert.deepEqual(records.head, head);
  records = closeAndOpen(records, dir, { segmentBytes: 700, lineBytes: 400 });
  assert.deepEqual(records.head, head);
  assert.equal(records.torn, null);
});

// Protects: S §8.2 bullet 4: a torn tail is skipped and reported, the next start must carry it exactly, prior segments are
// never rewritten, and every later open and scan requires that marker.
// Breaks if: the fragment is truncated away, a start without the marker is accepted, or a scan across the marker fails.
test("a torn tail is skipped only with its exact marker", () => {
  const dir = recordsDir();
  const { fs: ops, plan } = faultyFs();
  let records = openRecords(dir, { fs: ops });
  records.append({ kind: "start", event: "start", torn: null });
  records.append({ kind: "call", event: "accept", id: "c1" });
  plan.write = "partial";
  assert.throws(() => records.append({ kind: "call", event: "end", id: "c1" }), RecordsUnavailable);
  const tornBytes = fs.readFileSync(path.join(dir, segmentName(2)));

  records = closeAndOpen(records, dir);
  const torn = records.torn;
  assert.deepEqual(torn, { segment: segmentName(2), offset: tornBytes.length - 10, bytes: 10 });
  assert.throws(() => records.append({ kind: "call", event: "end", id: "c1" }), TypeError);
  assert.throws(() => records.append({ kind: "start", event: "start", torn: { ...torn, bytes: 9 } }), TypeError);
  assert.throws(() => records.append({ kind: "start", event: "start", torn: null }), TypeError);
  records.append({ kind: "start", event: "start", torn });
  for (let i = 0; i < 3; i++) records.append({ kind: "call", event: "end", id: `d${i}` });
  assert.deepEqual(fs.readFileSync(path.join(dir, segmentName(2))), tornBytes, "the torn segment is never rewritten");

  records = closeAndOpen(records, dir);
  assert.equal(records.torn, null);
  assert.deepEqual(records.scan({ after: 0, limit: 500 }).records.map((r) => r.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(records.scan({ after: 3, limit: 2 }).records.map((r) => [r.seq, r.event]), [[4, "start"], [5, "end"]]);

  // The same files with the marker removed from the start line (its own hash is not used by anything after it here).
  const markerDir = recordsDir();
  fs.copyFileSync(path.join(dir, segmentName(2)), path.join(markerDir, segmentName(2)));
  const startLine = fs.readFileSync(path.join(dir, segmentName(4)), "utf8").split("\n")[0] as string;
  fs.writeFileSync(path.join(markerDir, segmentName(4)), `${startLine.replace(/"torn":\{[^}]*\}/, '"torn":null')}\n`);
  assert.throws(() => openRecords(markerDir), corrupt("marker_missing"));
});

// Protects: a crash during the first write in a fresh segment, and a crash before any write. The segment holds no record,
// so its name is freed; a fragment it held is marked by the next start (offset 0, its own name). A fragment still waiting
// for its marker is carried over instead of lost.
// Breaks if: open trips over the existing name, the replaced segment's marker is refused later, or an earlier marker is
// dropped when the start line carrying it is itself torn.
test("a fresh segment with no complete line is replaced, and pending markers carry over", () => {
  const dir = recordsDir();
  const { fs: ops, plan } = faultyFs();
  let records = openRecords(dir, { fs: ops });
  records = closeAndOpen(records, dir, { fs: ops }); // crash before any write: an empty final segment
  assert.equal(records.torn, null);
  assert.deepEqual(files(dir), [segmentName(1), segmentName(2)]);
  plan.write = "partial";
  assert.throws(() => records.append({ kind: "start", event: "start", torn: null }), RecordsUnavailable);

  records = closeAndOpen(records, dir, { fs: ops });
  assert.deepEqual(records.torn, { segment: segmentName(2), offset: 0, bytes: 10 });
  records.append({ kind: "start", event: "start", torn: records.torn });
  records.append({ kind: "call", event: "accept", id: "c1" });
  plan.write = "partial";
  assert.throws(() => records.append({ kind: "call", event: "end", id: "c1" }), RecordsUnavailable);

  // A fragment in segment 2 now waits for its marker; the start line carrying it is torn too.
  records = closeAndOpen(records, dir, { fs: ops });
  const pending = records.torn;
  assert.equal(pending?.segment, segmentName(2));
  plan.write = "partial";
  assert.throws(() => records.append({ kind: "start", event: "start", torn: pending }), RecordsUnavailable);
  records = closeAndOpen(records, dir, { fs: ops });
  assert.deepEqual(records.torn, pending);
  records.append({ kind: "start", event: "start", torn: pending });
  records = closeAndOpen(records, dir);
  assert.equal(records.head.seq, 4);
  assert.equal([...records.replay()].length, 4);
});

// Protects: S §8.2 bullet 4 rejections: interior damage, a missing segment, a renamed file, an unknown file, an empty
// interior segment, an anchor that does not match, and leftovers of an interrupted archive.
// Breaks if: startup accepts any of them.
test("damage stops open", () => {
  const build = () => {
    const dir = recordsDir();
    const records = openRecords(dir, { segmentBytes: 700, lineBytes: 300 });
    records.append({ kind: "start", event: "start", torn: null });
    for (let i = 0; i < 9; i++) records.append({ kind: "call", event: "end", id: `c${i}`, pad: "x".repeat(60) });
    records.close();
    return { dir, names: files(dir) };
  };
  const opts = { segmentBytes: 700, lineBytes: 300 };

  {
    const { dir, names } = build();
    const file = path.join(dir, names[1] as string);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines[1] = (lines[1] as string).replace('"c', '"C');
    fs.writeFileSync(file, lines.join("\n"));
    assert.throws(() => openRecords(dir, opts), corrupt("damaged"), "a changed line breaks the chain");
  }
  {
    const { dir, names } = build();
    const file = path.join(dir, names[1] as string);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.splice(1, 1);
    fs.writeFileSync(file, lines.join("\n"));
    assert.throws(() => openRecords(dir, opts), corrupt("damaged"), "a removed line is a seq gap");
  }
  {
    const { dir, names } = build();
    fs.rmSync(path.join(dir, names[2] as string));
    assert.throws(() => openRecords(dir, opts), corrupt("missing_segment"));
  }
  {
    const { dir, names } = build();
    const last = names.at(-1) as string;
    fs.renameSync(path.join(dir, last), path.join(dir, segmentName(Number(last.slice(0, 20)) + 1)));
    assert.throws(() => openRecords(dir, opts), corrupt("renamed"));
  }
  {
    const { dir } = build();
    fs.writeFileSync(path.join(dir, "notes.txt"), "");
    assert.throws(() => openRecords(dir, opts), corrupt("unknown_entry"));
  }
  {
    const { dir, names } = build();
    fs.writeFileSync(path.join(dir, names[1] as string), "");
    assert.throws(() => openRecords(dir, opts), corrupt("damaged"));
  }
  {
    const { dir, names } = build();
    assert.throws(() => openRecords(dir, { segmentBytes: 700, lineBytes: 150 }), corrupt("damaged"), "a line over lineBytes");
    // Archive the genesis segment by hand: the anchor must name the last archived line exactly.
    const genesis = path.join(dir, names[0] as string);
    const hash = sha256(fs.readFileSync(genesis));
    fs.writeFileSync(path.join(dir, "anchor.json"), JSON.stringify({ seq: 1, hash }));
    assert.throws(() => openRecords(dir, opts), corrupt("interrupted_archive"));
    fs.rmSync(genesis);
    fs.writeFileSync(path.join(dir, "anchor.json"), JSON.stringify({ seq: 1, hash: "f".repeat(64) }));
    assert.throws(() => openRecords(dir, opts), corrupt("anchor_mismatch"));
    fs.writeFileSync(path.join(dir, "anchor.json"), JSON.stringify({ seq: 1, hash, extra: 1 }));
    assert.throws(() => openRecords(dir, opts), corrupt("anchor_mismatch"));
    fs.writeFileSync(path.join(dir, "anchor.json"), JSON.stringify({ seq: 1, hash }));
    const records = openRecords(dir, opts);
    assert.equal(records.archivedThrough, 1);
    assert.equal(records.scan({ after: 0, limit: 1 }).records[0]?.seq, 2);
  }
});
