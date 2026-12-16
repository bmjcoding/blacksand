// The record stream (S §8.2, §8.3 paging): line format, chain, rotation, replay, admission space and paging.
// Failures and damage are in records-faults.test.ts.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { realFs } from "../src/atomic.ts";
import { type RecordsOptions, Records, RecordsUnavailable, ZERO_HASH, formatLine, segmentName, sha256 } from "../src/records.ts";
import { unflushedFs } from "./fixture.ts";

const dirs: string[] = [];
const open: Records[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 0, 1);
const GENESIS = formatLine(1, new Date(T0).toISOString(), ZERO_HASH, { kind: "start", event: "init", volume: "a".repeat(64) });

/** A records directory holding only the genesis line, as offline init leaves it. */
function recordsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-records-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, segmentName(1)), `${GENESIS}\n`);
  return dir;
}

/** One clock for every open in a file: a reopen continues it, as real time would (record time never goes back). */
let clock = T0;
function openRecords(dir: string, extra: Partial<RecordsOptions> = {}): Records {
  const records = Records.open({ dir, segmentBytes: 1 << 20, reserveBytes: 1, lineBytes: 1024, now: () => (clock += 1000), freeBytes: () => 1 << 30, fs: unflushedFs, ...extra });
  open.push(records);
  return records;
}
const reopen = (records: Records, dir: string, extra: Partial<RecordsOptions> = {}) => {
  records.close();
  return openRecords(dir, extra);
};

// Protects: the fixed line format: head keys, then bindings, then payload, in that order whatever the input order; `prev`
// is SHA-256 of the previous exact line with its LF; `t` comes from the injected clock.
// Breaks if: keys follow the caller's order, bindings are mixed into the payload, or the chain hashes other bytes.
test("lines have the fixed key order and chain to the previous exact line", () => {
  const dir = recordsDir();
  const records = openRecords(dir, { fs: realFs });
  assert.deepEqual(records.head, { seq: 1, hash: sha256(Buffer.from(`${GENESIS}\n`)) });
  assert.equal(records.torn, null);
  const written = records.append({ op: "messages", requestId: "q1", event: "accept", id: "c1", session: "s1", kind: "call", run: "r1", iss: "iss-a" });
  const expected = `{"v":1,"seq":2,"t":"2026-01-01T00:00:01.000Z","prev":"${sha256(Buffer.from(`${GENESIS}\n`))}","kind":"call","event":"accept","iss":"iss-a","run":"r1","session":"s1","id":"c1","requestId":"q1","op":"messages"}`;
  assert.equal(written.line, expected);
  assert.equal(written.hash, sha256(Buffer.from(`${expected}\n`)));
  assert.deepEqual(records.head, { seq: 2, hash: written.hash });
  assert.equal(records.lastTime, T0 + 1000);
  assert.equal(fs.readFileSync(path.join(dir, segmentName(2)), "utf8"), `${expected}\n`);
});

// Protects: malformed input and oversize lines are programming errors that write nothing and leave the stream healthy.
// Breaks if: the writer accepts writer-owned fields, unknown kinds, or a line over lineBytes.
test("malformed or oversize lines are refused without harming the stream", () => {
  const records = openRecords(recordsDir(), { lineBytes: 300 });
  assert.throws(() => records.append({ kind: "nope" as "call", event: "x" }), TypeError);
  assert.throws(() => records.append({ kind: "call", event: "" }), TypeError);
  assert.throws(() => records.append({ kind: "call", event: "x", seq: 9 }), TypeError);
  assert.throws(() => records.append({ kind: "call", event: "x", run: 7 as unknown as string }), TypeError);
  assert.throws(() => records.append({ kind: "call", event: "x", big: "y".repeat(300) }), RangeError);
  assert.equal(records.healthy, true);
  assert.equal(records.head.seq, 1);
  assert.equal(records.append({ kind: "call", event: "x" }).seq, 2);
});

// Protects: restart verifies the chain, opens a fresh exclusive segment named for the next seq, and replays every line.
// Breaks if: open appends to an old segment, misnames the fresh one, or replay drops or reorders lines.
test("reopen verifies, starts a fresh segment and replays in order", () => {
  const dir = recordsDir();
  let records = openRecords(dir);
  const lines = [GENESIS];
  for (let i = 0; i < 5; i++) lines.push(records.append({ kind: "control", event: "admit", run: `r${i}` }).line);
  const head = records.head;
  records = reopen(records, dir);
  assert.deepEqual(records.head, head);
  assert.ok(fs.existsSync(path.join(dir, segmentName(7))));
  assert.deepEqual([...records.replay()].map((e) => e.line), lines);
  assert.deepEqual([...records.replay()].map((e) => e.record.seq), [1, 2, 3, 4, 5, 6]);
  records.append({ kind: "start", event: "start", torn: null });
  assert.deepEqual(fs.readdirSync(dir).sort(), [segmentName(1), segmentName(2), segmentName(7)]);
});

// Protects: rotation keeps every segment within segmentBytes and names each by its first seq; the chain spans segments.
// Breaks if: rotation happens after the limit is passed, or a rotated segment breaks verification on reopen.
test("rotation keeps segments within segmentBytes and verifies across them", () => {
  const dir = recordsDir();
  let records = openRecords(dir, { segmentBytes: 600, lineBytes: 300 });
  for (let i = 0; i < 12; i++) records.append({ kind: "call", event: "end", id: `c${i}` });
  const names = fs.readdirSync(dir).sort();
  assert.ok(names.length > 3);
  for (const name of names) {
    assert.ok(fs.statSync(path.join(dir, name)).size <= 600);
    const first = fs.readFileSync(path.join(dir, name), "utf8").split("\n")[0] as string;
    assert.equal(JSON.parse(first).seq, Number(name.slice(0, 20)));
  }
  records = reopen(records, dir, { segmentBytes: 600, lineBytes: 300 });
  assert.equal(records.head.seq, 13);
  assert.equal([...records.replay()].length, 13);
});

// Protects: ordinary admission stops at the reserve, counting every outstanding claim (S §8.2 bullet 1).
// Breaks if: outstanding claims are not subtracted, used lines are not freed, or a failing free-space probe admits work.
test("claims stop admission at the reserve", () => {
  let free = 30_000;
  const records = openRecords(recordsDir(), { lineBytes: 300, reserveBytes: 3_000, freeBytes: () => free });
  const big = records.claim(80);
  assert.ok(big);
  assert.equal(records.claim(11), null);
  const small = records.claim(10);
  assert.ok(small);
  assert.equal(records.claim(1), null);
  big.use(5);
  assert.ok(records.claim(5));
  assert.equal(records.claim(1), null);
  big.release();
  big.release();
  assert.ok(records.claim(75));
  free = 0;
  assert.equal(records.claim(1), null);
  const failing = openRecords(recordsDir(), {
    freeBytes: () => {
      throw new Error("statfs failed");
    },
  });
  assert.equal(failing.claim(1), null);
  assert.throws(() => records.claim(0), RangeError);
});

// Protects: paging (S §8.3): exclusive after, inclusive frozen through, limit 1–500, maxScan, continuation on empty filtered
// pages, head included.
// Breaks if: through moves with later appends, an empty filtered page ends paging early, or limits are not enforced.
test("scan pages by after, frozen through, limit and maxScan", () => {
  const dir = recordsDir();
  const records = openRecords(dir, { segmentBytes: 2_000, lineBytes: 300 });
  for (let i = 0; i < 40; i++) records.append({ kind: "call", event: "end", run: i % 4 === 0 ? "a" : "b" });
  const head = records.head;

  const first = records.scan({ after: 0, limit: 5 });
  assert.deepEqual(first.records.map((r) => r.seq), [1, 2, 3, 4, 5]);
  assert.equal(first.next, 5);
  assert.equal(first.through, 41);
  assert.deepEqual(first.head, head);
  assert.equal(first.lines[0], GENESIS);

  // Page a filtered view to the end with a small scan budget: pages may be empty, `next` always advances.
  const through = head.seq;
  records.append({ kind: "call", event: "end", run: "a" }); // after the freeze: never seen below
  const seen: number[] = [];
  let after = 0;
  let pages = 0;
  let empty = 0;
  while (after < through) {
    const page = records.scan({ after, through, limit: 3, maxScan: 2, filter: (r) => r.run === "a" });
    assert.ok(page.next > after);
    if (page.records.length === 0) empty++;
    seen.push(...page.records.map((r) => r.seq));
    after = page.next;
    pages++;
  }
  assert.ok(empty > 0);
  assert.equal(after, through);
  assert.deepEqual(seen, Array.from({ length: 10 }, (_, i) => 2 + 4 * i));
  assert.ok(pages >= 20);

  assert.deepEqual(records.scan({ after: 41, through: 41, limit: 10 }).records, []);
  assert.equal(records.scan({ after: 41, through: 41, limit: 10 }).next, 41);
  assert.equal(records.scan({ after: 0, through: 10_000, limit: 500 }).through, 42);
  for (const limit of [0, 501, 1.5]) assert.throws(() => records.scan({ after: 0, limit }), RangeError);
  assert.throws(() => records.scan({ after: -1, limit: 1 }), RangeError);
});

// Protects (review A17, item 28): a page reads from the nearest checkpoint, not the whole segment, both for lines this process
// wrote and after a restart. Breaks if: `after` near the end of a long segment parses or reads every earlier line.
test("a page scan starts at the nearest checkpoint, before and after a restart", () => {
  const dir = recordsDir();
  let bytesRead = 0;
  // fsync is a no-op here: this test is about what a scan reads, and 12,000 synced appends would take a minute.
  const counting = { ...realFs, fsync: () => {}, readAt: (file: string, offset: number, length: number) => {
    const out = realFs.readAt!(file, offset, length);
    bytesRead += out.length;
    return out;
  } };
  let records = openRecords(dir, { segmentBytes: 64 << 20, fs: counting });
  for (let i = 0; i < 12_000; i++) records.append({ kind: "control", event: "budget", n: i });
  const segmentSize = fs.statSync(path.join(dir, segmentName(2))).size;
  // Round 2 F9: the first, a middle and the last page each read a bounded amount, never the whole suffix.
  const page = (r: Records, after: number) => {
    bytesRead = 0;
    const got = r.scan({ after, limit: 1 });
    assert.equal(got.records[0]!.seq, after + 1);
    assert.ok(bytesRead < segmentSize / 20, `after ${after}: read ${bytesRead} of ${segmentSize} bytes`);
  };
  for (const after of [1, 6000, records.head.seq - 1]) page(records, after);
  records = reopen(records, dir, { segmentBytes: 64 << 20, fs: counting });
  for (const after of [1, 6000, records.head.seq - 1]) page(records, after);
  // Pages still walk in order across checkpoints and segments.
  const all: number[] = [];
  for (let after = 0; ; ) {
    const page = records.scan({ after, limit: 500, maxScan: 10_000 });
    all.push(...page.records.map((x) => x.seq));
    if (page.next >= page.through) break;
    after = page.next;
  }
  assert.equal(all.length, records.head.seq);
  assert.ok(all.every((seq, i) => seq === i + 1));
});

// Protects (round 2 F8, item 4): record time never goes back at append, and a refused line leaves the writer healthy.
test("a line dated before the last one is refused; the writer stays healthy", () => {
  const dir = recordsDir();
  let clock = T0 + 10_000;
  const records = openRecords(dir, { now: () => clock });
  records.append({ kind: "control", event: "budget" });
  clock -= 5_000;
  assert.throws(() => records.append({ kind: "control", event: "budget" }), RecordsUnavailable);
  assert.equal(records.healthy, true);
  clock += 10_000;
  records.append({ kind: "control", event: "budget" });
});
