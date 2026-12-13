// Atomic replacement (S §8.1): the file holds the old bytes or the new ones, and the caller is told which failures leave
// that uncertain.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { AtomicError, type FsOps, realFs, writeAtomic } from "../src/atomic.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-atomic-"));
  dirs.push(dir);
  return dir;
};

/** realFs with some calls replaced; `calls` logs every call by name. */
function faulty(overrides: Partial<FsOps> = {}) {
  const calls: string[] = [];
  const ops = {} as Record<string, unknown>;
  for (const [name, real] of Object.entries(realFs)) {
    const use = (overrides as Record<string, unknown>)[name] ?? real;
    ops[name] = (...args: unknown[]) => {
      calls.push(name);
      return (use as (...a: unknown[]) => unknown)(...args);
    };
  }
  return { fs: ops as unknown as FsOps, calls };
}
const boom = () => {
  throw new Error("injected");
};
const failsWith = (uncertain: boolean) => (error: unknown) => error instanceof AtomicError && error.uncertain === uncertain;

// Protects: the success path: full bytes, mode 0600, temp created exclusively beside the target, directory synced, no temp left.
// Breaks if: the temp is opened without `wx`, the directory is not synced, or a temp file is left behind.
test("writeAtomic replaces the file, syncs the directory and leaves no temp file", () => {
  const dir = tempDir();
  const file = path.join(dir, "j.jsonl");
  fs.writeFileSync(file, "old\n");
  const opened: string[] = [];
  const { fs: ops, calls } = faulty({
    open: (f, flags, mode) => {
      opened.push(`${f === dir ? "dir" : path.dirname(f) === dir ? "beside" : "elsewhere"}:${flags}`);
      return realFs.open(f, flags, mode);
    },
  });
  writeAtomic(file, "new contents\n", { fs: ops });
  assert.equal(fs.readFileSync(file, "utf8"), "new contents\n");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ["j.jsonl"]);
  assert.deepEqual(opened, ["beside:wx", "dir:r"]);
  assert.deepEqual(calls.filter((c) => c === "fsync").length, 2);
  assert.ok(calls.indexOf("rename") < calls.lastIndexOf("fsync"), "directory sync after the rename");
});

// Protects: short writes continue until every byte is down.
// Breaks if: the loop assumes one write takes all the bytes.
test("short writes are continued", () => {
  const dir = tempDir();
  const file = path.join(dir, "f");
  const { fs: ops } = faulty({ write: (fd, data, offset, length) => realFs.write(fd, data, offset, Math.min(length, 3)) });
  writeAtomic(file, "0123456789abcdef", { fs: ops });
  assert.equal(fs.readFileSync(file, "utf8"), "0123456789abcdef");
});

// Protects: every failure before the rename leaves the target untouched, removes the temp file and reports certain failure.
// Breaks if: a zero-byte write spins or counts as progress, the temp is left, or the error claims uncertainty.
test("failures before the rename leave the old file and no temp", () => {
  const cases: [string, Partial<FsOps>][] = [
    ["open", { open: boom }],
    ["write", { write: boom }],
    ["zero write", { write: () => 0 }],
    ["fsync", { fsync: boom }],
    ["close", { close: boom }],
  ];
  for (const [name, overrides] of cases) {
    const dir = tempDir();
    const file = path.join(dir, "f");
    fs.writeFileSync(file, "old");
    const { fs: ops } = faulty(overrides);
    assert.throws(() => writeAtomic(file, "new", { fs: ops }), failsWith(false), name);
    assert.equal(fs.readFileSync(file, "utf8"), "old", name);
    assert.deepEqual(fs.readdirSync(dir), ["f"], name);
  }
});

// Protects: a failure at the rename or the directory sync is reported as uncertain, so the caller blocks service.
// Breaks if: either is reported as a clean failure.
test("failures at the rename or the directory sync are uncertain", () => {
  const dir = tempDir();
  const file = path.join(dir, "f");
  fs.writeFileSync(file, "old");
  assert.throws(() => writeAtomic(file, "new", { fs: faulty({ rename: boom }).fs }), failsWith(true));
  assert.deepEqual(fs.readdirSync(dir), ["f"]);
  let fsyncs = 0;
  const dirSyncFails = faulty({
    fsync: (fd) => {
      if (++fsyncs === 2) boom();
      realFs.fsync(fd);
    },
  });
  assert.throws(() => writeAtomic(file, "new", { fs: dirSyncFails.fs }), failsWith(true));
  assert.equal(fs.readFileSync(file, "utf8"), "new");
});
