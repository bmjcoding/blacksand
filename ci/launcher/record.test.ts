// How a run ended, from what its guest returned (record.ts judge): only a
// ustar archive's headers, result.json and log are read; a job that exits 0
// without an output the table names fails; a killed guest is "timed out".
// (record.deep.test.ts signs and verifies records with ssh-keygen.)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { ustar } from "../test/fixtures.ts";
import { digest, judge, readTar } from "./record.ts";

test("an archive is read by its headers, and trimmed to its end", () => {
  const archive = Buffer.concat([ustar({ "result.json": '{"exit":0}', log: "hello\n", "outputs/": "", "outputs/verdict": "changed\n" }), Buffer.alloc(4096)]);
  const read = readTar(archive);
  assert.ok(read);
  assert.equal(read.files.get("log")?.toString(), "hello\n");
  assert.deepEqual(read.names, ["result.json", "log", "outputs/", "outputs/verdict"]);
  const judged = judge(archive, { timedOut: false, outputs: ["verdict"] });
  assert.equal(judged.outcome, "passed");
  assert.equal(judged.exit, 0);
  assert.equal(judged.archive?.length, archive.length - 4096);
  assert.equal(digest(judged.log!), digest(Buffer.from("hello\n")));
});

test("each way a run ends", () => {
  const ran = (result: string, files: Record<string, string> = {}) => judge(ustar({ "result.json": result, log: "", ...files }), { timedOut: false, outputs: ["verdict"] });
  assert.equal(ran('{"exit":1}', { "outputs/verdict": "x" }).outcome, "failed");
  assert.equal(ran('{"exit":0}').outcome, "missing-outputs");
  assert.match(ran('{"exit":0}').detail, /left no verdict/);
  assert.equal(ran('{"exit":0}', { "outputs/verdict/": "", "outputs/verdict/a": "" }).outcome, "passed");
  for (const bad of ['{"exit":"0"}', '{"exit":-1}', '{"exit":256}', "not json", "{}"]) assert.equal(ran(bad).outcome, "no-result", bad);
  assert.equal(judge(null, { timedOut: false, outputs: [] }).outcome, "no-result");
  assert.equal(judge(Buffer.from("garbage"), { timedOut: false, outputs: [] }).outcome, "no-result");
  assert.equal(judge(ustar({ "result.json": '{"exit":0}' }), { timedOut: true, outputs: [] }).outcome, "timed-out");
});

test("a header that claims more than the archive holds is refused", () => {
  const archive = ustar({ log: "x".repeat(600) });
  assert.equal(readTar(archive.subarray(0, 700)), null);
  const lying = Buffer.from(archive);
  lying.write("77777777777\0", 124);
  assert.equal(readTar(lying), null);
});

test("an archive holding a link, a special file or a path outside its root is no output at all", () => {
  const withEntry = (name: string, type: string) => {
    const archive = ustar({ "result.json": '{"exit":0}', log: "", "outputs/": "", [name]: "" });
    // The last entry's header: rename it and set its type, as tar would write a symlink or a device.
    const at = archive.length - 1024 - 512;
    archive.fill(0, at, at + 100);
    archive.write(name, at, 100);
    archive.write(type, at + 156);
    return archive;
  };
  assert.ok(readTar(withEntry("outputs/report.md", "0")), "a regular file is fine");
  for (const [name, type] of [["outputs/report.md", "2"], ["outputs/report.md", "1"], ["outputs/dev", "3"], ["outputs/fifo", "6"], ["outputs/../../escape", "0"], ["/etc/passwd", "0"]] as [string, string][]) {
    assert.equal(readTar(withEntry(name, type)), null, `${name} (type ${type})`);
    assert.equal(judge(withEntry(name, type), { timedOut: false, outputs: [] }).outcome, "no-result", `${name} (type ${type})`);
  }
});

test("a folder header claiming a body is no output at all: tar reads that body as headers, so a link could hide in it", () => {
  const header = (name: string, type: string, size: number, link = "") => {
    const block = Buffer.alloc(512);
    block.write(name, 0, 100);
    block.write("0000755\0", 100);
    block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    block.write("00000000000\0", 136);
    block.write(type, 156);
    block.write(link, 157, 100);
    block.write("ustar\u000000", 257);
    block.fill(" ", 148, 156);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return block;
  };
  const start = ustar({ "result.json": '{"exit":0}', log: "" });
  const archive = Buffer.concat([
    start.subarray(0, start.length - 1024),
    header("outputs/", "5", 512),
    // The folder's claimed body: to this reader, skipped bytes; to tar, a symlink's header.
    header("outputs/report.md", "2", 0, "/var/ci/secret"),
    ustar({ "outputs/verdict": "changed\n" }),
  ]);
  // System tar sees the link (the disagreement this guards against).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "folder-body-"));
  fs.writeFileSync(path.join(dir, "out.tar"), archive);
  const listed = spawnSync("tar", ["-tvf", path.join(dir, "out.tar")], { encoding: "utf8", timeout: 30_000 });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(listed.stdout, /outputs\/report\.md -> \/var\/ci\/secret/);
  assert.equal(readTar(archive), null);
  assert.equal(judge(archive, { timedOut: false, outputs: ["verdict"] }).outcome, "no-result");
});
