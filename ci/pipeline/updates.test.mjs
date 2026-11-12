// `blacksand updates` (ci/pipeline/updates.mjs): it lists the holds with their evidence, writes exactly the entry a
// hold names (and refuses one this machine's own derivation doesn't show, or one without a reason), refuses an
// unverified clone, and signs and commits nothing.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { APPROVALS, addApprovals, updates } from "./updates.mjs";

const held = {
  channel: "nightly",
  pinned: "v0.1.9-nightly.20261110.4478",
  releases: [{ ref: "v0.1.9-nightly.20261111.4490", held: true, approval: [{ package: "seroval@1.7.11", flag: "new-publisher", before: "alice", now: "bob" }], fix: [], time: [{ pkg: "left-pad@1.4.0", publishedAt: "2026-11-11T01:00:00Z" }] }],
};
const FILE = `${JSON.stringify({ note: "synthetic", approvals: [{ package: "earlier@1.0.0", flag: "new-publisher", reason: "an earlier approval" }] }, null, 2)}\n`;

function clone() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-updates-"));
  fs.mkdirSync(path.dirname(path.join(root, APPROVALS)), { recursive: true });
  fs.writeFileSync(path.join(root, APPROVALS), FILE);
  const git = (...args) => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "--no-gpg-sign", "-m", "start");
  return { root, git };
}

test("it shows each hold with its evidence and the exact command, and writes nothing unasked", async () => {
  const { root } = clone();
  try {
    const out = [];
    assert.equal(await updates([], { root, verify: () => {}, derive: async () => held, out: (line) => out.push(line) }), 0);
    assert.match(out.join("\n"), /needs your approval: seroval@1\.7\.11 new-publisher \(before: alice; now: bob\)/);
    assert.match(out.join("\n"), /blacksand updates --approve seroval@1\.7\.11 --flag new-publisher --reason "<why you accept it>"/);
    assert.match(out.join("\n"), /waiting, no action: left-pad@1\.4\.0/);
    assert.equal(fs.readFileSync(path.join(root, APPROVALS), "utf8"), FILE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("it writes exactly the entry the hold names, and signs and commits nothing", async () => {
  const { root, git } = clone();
  try {
    const before = git("rev-parse", "HEAD").stdout;
    await updates(["--approve", "seroval@1.7.11", "--flag", "new-publisher", "--reason", "moved to trusted publishing from its own repository"], { root, verify: () => {}, derive: async () => held, out: () => {} });
    const written = JSON.parse(fs.readFileSync(path.join(root, APPROVALS), "utf8"));
    assert.deepEqual(written.approvals, [...JSON.parse(FILE).approvals, { package: "seroval@1.7.11", flag: "new-publisher", reason: "moved to trusted publishing from its own repository" }]);
    assert.equal(written.note, "synthetic");
    assert.equal(git("rev-parse", "HEAD").stdout, before, "no commit");
    assert.equal(git("status", "--porcelain").stdout.trim(), `M ${APPROVALS}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("it refuses an entry its own derivation doesn't show, a repeat, a missing reason, and an unverified clone", async () => {
  assert.throws(() => addApprovals(FILE, [{ package: "seroval@1.7.11", flag: "install-script-added", reason: "x" }], held), /nothing this machine worked out holds seroval@1\.7\.11 on install-script-added/);
  assert.throws(() => addApprovals(FILE, [{ package: "seroval@1.7.12", flag: "new-publisher", reason: "x" }], held), /nothing this machine worked out holds/);
  assert.throws(() => addApprovals(FILE, [{ package: "seroval@1.7.11", flag: "new-publisher", reason: " " }], held), /needs your reason/);
  assert.throws(() => addApprovals(FILE, [{ package: "seroval@1.7.11", flag: "new-publisher", reason: "<why you accept it>" }], held), /needs your reason/);
  const already = addApprovals(FILE, [{ package: "seroval@1.7.11", flag: "new-publisher", reason: "ok" }], held);
  assert.throws(() => addApprovals(already, [{ package: "seroval@1.7.11", flag: "new-publisher", reason: "again" }], held), /approved already/);
  const { root } = clone();
  try {
    await assert.rejects(updates([], { root, verify: () => { throw new Error("this clone isn't the owner's signed code"); }, derive: async () => held, out: () => {} }), /isn't the owner's signed code/);
    await assert.rejects(updates(["--approve", "seroval@1.7.11"], { root, verify: () => {}, derive: async () => held, out: () => {} }), /each --approve needs its own --flag and --reason/);
    assert.equal(fs.readFileSync(path.join(root, APPROVALS), "utf8"), FILE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a host, device tool or source hold is settled by exactly its one line, and only for what's held", async () => {
  const { addListed, LISTS } = await import("./updates.mjs");
  const listsHeld = { channel: "nightly", pinned: "v0.1.9-nightly.20261110.4478", releases: [{ ref: "v0.1.9-nightly.20261111.4490", held: true, approval: [], fix: [], time: [], rules: [], hosts: [{ host: "api.new.example", where: "packages/x/src/a.ts:12" }], tools: ["agent-device@0.22.0"], sources: [{ key: "thing@1.0.0", from: "https://example.invalid/thing.tgz", integrity: "sha512-abc" }] }] };
  const list = "# a comment\nknown.example # earlier\n";
  assert.equal(addListed("host", list, "api.new.example", "the release-notes fetch, stripped by rule x", listsHeld), `${list}api.new.example # the release-notes fetch, stripped by rule x\n`);
  assert.equal(addListed("tool", "", "agent-device@0.22.0", "read it: no network calls", listsHeld), "\nagent-device@0.22.0 # read it: no network calls\n");
  assert.equal(addListed("source", "", "thing@1.0.0", "a vendored fork, these exact bytes", listsHeld), "\nthing@1.0.0 sha512-abc # a vendored fork, these exact bytes\n");
  assert.throws(() => addListed("host", list, "other.example", "x", listsHeld), /nothing this machine worked out holds other\.example/);
  assert.throws(() => addListed("tool", list, "api.new.example", "x", listsHeld), /isn.t one name@version/);
  assert.throws(() => addListed("host", list, "api.new.example", "two\nlines", listsHeld), /one line/);
  assert.throws(() => addListed("host", "api.new.example # before\n", "api.new.example", "x", listsHeld), /listed already/);
  assert.deepEqual(Object.keys(LISTS), ["host", "tool", "source"]);
  // Through the command: only the named list changes.
  const { root } = clone();
  try {
    for (const file of Object.values(LISTS)) fs.writeFileSync(path.join(root, file), list);
    await updates(["--approve-host", "api.new.example", "--reason", "looked at it"], { root, verify: () => {}, derive: async () => listsHeld, out: () => {} });
    assert.equal(fs.readFileSync(path.join(root, LISTS.host), "utf8"), `${list}api.new.example # looked at it\n`);
    assert.equal(fs.readFileSync(path.join(root, LISTS.tool), "utf8"), list);
    assert.equal(fs.readFileSync(path.join(root, APPROVALS), "utf8"), FILE);
    await assert.rejects(updates(["--approve-host", "a", "--approve-tool", "b", "--reason", "x"], { root, verify: () => {}, derive: async () => listsHeld, out: () => {} }), /each take one item/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("approving one source writes that one entry and nothing more, whatever the lockfile's evidence holds", async () => {
  const { addListed } = await import("./updates.mjs");
  const { knownResolutions } = await import("../../tooling/blacksand-t3/lib/gates.mjs");
  const { deriveHeld } = await import("./held.mjs");
  const pin = { version: 1, channels: { nightly: { ref: "v0.1.9-nightly.20261110.4478", sha: "a".repeat(40), evaluatedAt: "2026-11-10T00:00:00.000Z", leftOut: [] } }, deviceTools: [] };
  const refusing = async () => { throw new Error("pnpm-lock.yaml: thing@1.0.0 is resolved from https://example.invalid/t.tgz, not the npm registry; list it"); };
  const derive = (integrity) => deriveHeld({ channel: "nightly", pin, approvals: [], tags: ["v0.1.9-nightly.20261111.4490"], revParse: () => "b".repeat(40), show: (sha, file) => (file.endsWith(".json") ? "{}" : "lock"), gate: refusing, integrityOf: () => integrity });
  // The critic's evidence: an integrity carrying a second line. It's never a source to list, so nothing is written.
  const injected = await derive("sha512-YWJj\nother@9.9.9 sha512-ZGVm");
  assert.throws(() => addListed("source", "", "thing@1.0.0", "x", injected), /nothing this machine worked out holds thing@1\.0\.0/);
  // Even handed a crafted held list, the entry is checked before it's written.
  const crafted = { releases: [{ ref: "v1", held: true, approval: [], hosts: [], tools: ["a@1.0.0\nb@2.0.0"], sources: [{ key: "thing@1.0.0", integrity: "sha512-YWJj\nother@9.9.9 sha512-ZGVm" }], rules: [], fix: [], time: [] }] };
  assert.throws(() => addListed("source", "", "thing@1.0.0", "x", crafted), /integrity isn't one/);
  assert.throws(() => addListed("tool", "", "a@1.0.0\nb@2.0.0", "x", crafted), /isn't one name@version/);
  assert.throws(() => addListed("host", "", "a.example # b.example", "x", crafted), /isn't one hostname/);
  // A real one: exactly one entry, as the build reads the file.
  const real = await derive("sha512-YWJjZGVm");
  const written = addListed("source", "# sources\n", "thing@1.0.0", "a vendored fork", real);
  assert.deepEqual([...knownResolutions(written)], [["thing@1.0.0", "sha512-YWJjZGVm"]]);
});
