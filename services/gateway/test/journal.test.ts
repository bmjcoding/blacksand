// The journal (S §8.1, Guard §3.2): kills, taint and flags per issuer, durable, never pruned, loosened only by admin restore.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { AtomicError, type FsOps, realFs } from "../src/atomic.ts";
import { Journal } from "../src/journal.ts";
import { unflushedFs } from "./fixture.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function journalFile(contents = ""): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-journal-"));
  dirs.push(dir);
  const file = path.join(dir, "journal.jsonl");
  fs.writeFileSync(file, contents);
  return file;
}
const T0 = Date.UTC(2026, 0, 1);
const now = () => T0;

/** unflushedFs (fixture.ts) whose atomic writes fail while `fail` is set: "before" fails the temp write, "rename" the rename. */
function faultyFs() {
  const state = { fail: null as null | "before" | "rename", renames: 0 };
  const boom = () => {
    throw new Error("injected");
  };
  const ops: FsOps = {
    ...unflushedFs,
    fsync: (fd) => (state.fail === "before" ? boom() : unflushedFs.fsync(fd)),
    rename: (from, to) => {
      if (state.fail === "rename") boom();
      state.renames++;
      realFs.rename(from, to);
    },
  };
  return { fs: ops, state };
}

// Protects: S §8.1: the snapshot has exactly the fixed fields and order, each restriction once, keyed by issuer, and a
// reopened journal holds the same state; status carries each restriction's reason; `added` marks the one transition (round 1 #24).
// Breaks if: entries gain fields, duplicate on repeat, mix issuers, do not survive a restart, or a repeat reports a transition.
test("restrictions are written once per issuer and survive a reopen", () => {
  const file = journalFile();
  const journal = Journal.open(file, { now });
  assert.deepEqual(journal.killRun("iss-a", "run-1", "ses-1", "issuer", "operator"), { durable: true });
  assert.deepEqual(journal.killRun("iss-a", "run-1", "ses-1", "issuer", "operator"), { durable: true });
  assert.deepEqual(journal.killRun("iss-a", "run-2", null, "owner", "compromise"), { durable: true });
  assert.deepEqual(journal.killSession("iss-b", "ses-1", "owner", "operator"), { durable: true });
  assert.deepEqual(journal.taint("iss-a", "ses-1", "read_logs"), { durable: true, added: true });
  assert.deepEqual(journal.flag("iss-a", "ses-1", "read_logs:defender", "hook_flag"), { durable: true, added: true });
  assert.deepEqual(journal.flag("iss-a", "ses-1", "read_logs:other", "hook_deny"), { durable: true, added: false }, "only the first flag is a transition");
  const at = new Date(T0).toISOString();
  assert.equal(
    fs.readFileSync(file, "utf8"),
    [
      `{"op":"kill-run","iss":"iss-a","id":"run-1","actor":"issuer","at":"${at}","reason":"operator","sessionId":"ses-1"}`,
      `{"op":"kill-run","iss":"iss-a","id":"run-2","actor":"owner","at":"${at}","reason":"compromise"}`,
      `{"op":"kill-session","iss":"iss-b","id":"ses-1","actor":"owner","at":"${at}","reason":"operator"}`,
      `{"op":"taint-session","iss":"iss-a","id":"ses-1","actor":"gateway","at":"${at}","reason":"untrusted_output","by":"read_logs"}`,
      `{"op":"flag-session","iss":"iss-a","id":"ses-1","actor":"gateway","at":"${at}","reason":"hook_flag","by":"read_logs:defender"}`,
      "",
    ].join("\n"),
  );
  const again = Journal.open(file, { now: () => T0 + 365 * 86_400_000 * 10 });
  assert.equal(again.isRunKilled("iss-a", "run-1"), true);
  assert.equal(again.isRunKilled("iss-b", "run-1"), false);
  assert.equal(again.isSessionKilled("iss-b", "ses-1"), true);
  assert.equal(again.isSessionKilled("iss-a", "ses-1"), false);
  assert.deepEqual(again.status("iss-a", "ses-1"), {
    killed: false,
    killedRuns: [{ id: "run-1", actor: "issuer", reason: "operator", at }],
    tainted: { by: "read_logs", at, reason: "untrusted_output" },
    flagged: { by: "read_logs:defender", at, reason: "hook_flag" },
    reason: null,
  });
  assert.deepEqual(again.status("iss-b", "ses-1"), { killed: true, killedRuns: [], tainted: null, flagged: null, reason: "operator" });
});

// Protects: S §8.1 "Tightening takes effect immediately in memory, even on sink failure ... Never claim durability on
// failure", and the retry on the next change; Guard §3.2 "taint_not_durable".
// Breaks if: a failed write drops the restriction, reports durable, or a repeat reports durable without a successful write.
test("a failed tightening stays in force, reports not durable, and is retried", () => {
  const file = journalFile();
  const { fs: ops, state } = faultyFs();
  const journal = Journal.open(file, { fs: ops, now });
  state.fail = "before";
  assert.deepEqual(journal.taint("iss-a", "ses-1", "read_logs"), { durable: false, added: true });
  assert.deepEqual(journal.killRun("iss-a", "run-1", null, "gateway", "budget"), { durable: false });
  assert.equal(journal.status("iss-a", "ses-1").tainted?.by, "read_logs");
  assert.equal(journal.isRunKilled("iss-a", "run-1"), true);
  assert.deepEqual(journal.taint("iss-a", "ses-1", "read_logs"), { durable: false, added: false }, "a repeat during the failure is still not durable");
  assert.equal(journal.blocked, false);
  assert.equal(fs.readFileSync(file, "utf8"), "");
  state.fail = null;
  assert.deepEqual(journal.taint("iss-a", "ses-1", "read_logs"), { durable: true, added: false }, "the repeat retries the write");
  assert.equal(fs.readFileSync(file, "utf8").split("\n").length, 3);
  const renames = state.renames;
  assert.deepEqual(journal.taint("iss-a", "ses-1", "other_tool"), { durable: true, added: false });
  assert.equal(state.renames, renames, "an already-durable restriction is not rewritten");
  assert.equal(journal.status("iss-a", "ses-1").tainted?.by, "read_logs", "the first taint is kept");
});

// Protects: S §8.1: only admin restore loosens, and only a session kill; it writes first and drops in memory only after;
// a failed write keeps the session killed; an uncertain rename blocks service.
// Breaks if: restore removes run kills, taint or flag, loosens memory before the write, or ignores an uncertain rename.
test("restore lifts only a session kill, and only after the write", () => {
  const file = journalFile();
  const { fs: ops, state } = faultyFs();
  const journal = Journal.open(file, { fs: ops, now });
  journal.killSession("iss-a", "ses-1", "issuer", "operator");
  journal.killRun("iss-a", "run-1", "ses-1", "issuer", "operator");
  journal.taint("iss-a", "ses-1", "read_logs");
  journal.flag("iss-a", "ses-1", "read_logs:defender", "hook_failure");

  state.fail = "before";
  assert.throws(() => journal.restoreSession("iss-a", "ses-1"), (e: unknown) => e instanceof AtomicError && !e.uncertain);
  assert.equal(journal.isSessionKilled("iss-a", "ses-1"), true);
  assert.equal(journal.blocked, false);
  state.fail = "rename";
  assert.throws(() => journal.restoreSession("iss-a", "ses-1"), (e: unknown) => e instanceof AtomicError && e.uncertain);
  assert.equal(journal.isSessionKilled("iss-a", "ses-1"), true);
  assert.equal(journal.blocked, true);

  state.fail = null;
  journal.restoreSession("iss-a", "ses-1");
  journal.restoreSession("iss-a", "ses-1");
  assert.equal(journal.isSessionKilled("iss-a", "ses-1"), false);
  const status = Journal.open(file, { now }).status("iss-a", "ses-1");
  assert.equal(status.killed, false);
  assert.equal(status.killedRuns.length, 1);
  assert.ok(status.tainted && status.flagged);
});

// Protects: an uncertain write during tightening also blocks service (S §8.1 last paragraph).
// Breaks if: only restore sets `blocked`.
test("an uncertain rename while tightening blocks service", () => {
  const { fs: ops, state } = faultyFs();
  const journal = Journal.open(journalFile(), { fs: ops, now });
  state.fail = "rename";
  assert.deepEqual(journal.killSession("iss-a", "ses-1", "owner", "compromise"), { durable: false });
  assert.equal(journal.isSessionKilled("iss-a", "ses-1"), true);
  assert.equal(journal.blocked, true);
});

// Protects: S §8.1 "Missing identity, missing journal, malformed or unterminated journal lines stop startup".
// Breaks if: open creates a missing journal, skips a bad line, accepts unknown fields or codes, or a repeated restriction.
test("a missing, malformed or unterminated journal stops open", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-journal-"));
  dirs.push(dir);
  assert.throws(() => Journal.open(path.join(dir, "journal.jsonl")), /missing/);
  const good = '{"op":"kill-session","iss":"i","id":"s","actor":"owner","at":"2026-01-01T00:00:00.000Z","reason":"operator"}';
  assert.doesNotThrow(() => Journal.open(journalFile(`${good}\n`)));
  for (const bad of [
    good,
    `${good}\n\n`,
    `${good}\n${good}\n`,
    `${good.replace("}", ',"extra":1}')}\n`,
    `${good.replace('"owner"', '"agent"')}\n`,
    `${good.replace('"operator"', '"because"')}\n`,
    `${good.replace('"kill-session"', '"restore-session"')}\n`,
    `${good.replace("2026-01-01T00:00:00.000Z", "yesterday")}\n`,
    `${good.replace("}", ',"by":"x"}')}\n`,
    `${good.replace('"actor"', '"actor":"owner","actor"')}\n`,
    '{"op":"taint-session","iss":"i","id":"s","actor":"gateway","at":"2026-01-01T00:00:00.000Z","reason":"untrusted_output"}\n',
    "not json\n",
  ]) {
    assert.throws(() => Journal.open(journalFile(bad)), Error, JSON.stringify(bad));
  }
});

// Protects: actors and reasons are fixed codes, enforced on the write side too.
// Breaks if: a caller can store free text as an actor, reason or empty id.
test("unknown codes and empty ids are programming errors", () => {
  const journal = Journal.open(journalFile(), { now });
  assert.throws(() => journal.killRun("iss-a", "run-1", null, "agent" as "owner", "operator"), TypeError);
  assert.throws(() => journal.killSession("iss-a", "ses-1", "owner", "untrusted_output" as "operator"), TypeError);
  assert.throws(() => journal.flag("iss-a", "ses-1", "t:h", "operator" as "hook_flag"), TypeError);
  assert.throws(() => journal.taint("iss-a", "", "t"), TypeError);
  assert.throws(() => journal.taint("iss-a", "ses-1", ""), TypeError);
});
