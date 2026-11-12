// `blacksand updates` against a real signed clone (ci/pipeline/updates.mjs verifyClone): an uncommitted change to the
// pin or the approvals is refused before anything is worked out or written, a clean clone is taken, and a change made
// while the derivation runs is caught before the write. Deep: real signed commits.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, key, repository, scratch, signersLine } from "../test/fixtures.ts";
import { APPROVALS, updates, verifyClone } from "./updates.mjs";

after(cleanup);

const PIN = "tooling/blacksand-t3/pin.json";
const FILE = `${JSON.stringify({ note: "synthetic", approvals: [] }, null, 2)}\n`;
const held = { channel: "nightly", pinned: "v0.1.9-nightly.20261110.4478", releases: [{ ref: "v0.1.9-nightly.20261111.4490", held: true, approval: [{ package: "seroval@1.7.11", flag: "new-publisher", before: "a", now: "b" }], hosts: [], tools: [], sources: [], rules: [], fix: [], time: [] }] };

function signedClone() {
  const dir = scratch("updates");
  const owner = key(dir, "owner");
  const repo = repository(path.join(dir, "repo"));
  repo.commit({ ".allowed_signers": `${signersLine("blacksand-owner", owner)}\n`, [PIN]: '{"version":1}\n', [APPROVALS]: FILE }, owner, "first");
  return repo.dir;
}

test("an uncommitted change to the pin or the approvals is refused before anything is worked out or written", async () => {
  for (const file of [PIN, APPROVALS]) {
    const root = signedClone();
    await verifyClone(root);
    fs.appendFileSync(path.join(root, file), file === PIN ? " " : "\n");
    const before = fs.readFileSync(path.join(root, APPROVALS), "utf8");
    let derived = false;
    await assert.rejects(updates(["--approve", "seroval@1.7.11", "--flag", "new-publisher", "--reason", "x"], { root, verify: () => verifyClone(root), derive: async () => ((derived = true), held), out: () => {} }), new RegExp(`files aren't its signed commit's \\(${file.replace(/[.]/g, "\\.")}\\)`));
    assert.equal(derived, false, "refused before the derivation");
    assert.equal(fs.readFileSync(path.join(root, APPROVALS), "utf8"), before);
  }
});

test("a clean signed clone is taken, and a change made while the derivation runs is caught before the write", async () => {
  const root = signedClone();
  await updates(["--approve", "seroval@1.7.11", "--flag", "new-publisher", "--reason", "trusted publishing"], { root, verify: () => verifyClone(root), derive: async () => held, out: () => {} });
  assert.match(fs.readFileSync(path.join(root, APPROVALS), "utf8"), /seroval@1\.7\.11/);
  const late = signedClone();
  await assert.rejects(updates(["--approve", "seroval@1.7.11", "--flag", "new-publisher", "--reason", "x"], { root: late, verify: () => verifyClone(late), derive: async () => (fs.appendFileSync(path.join(late, PIN), " "), held), out: () => {} }), /files aren't its signed commit's/);
  assert.equal(fs.readFileSync(path.join(late, APPROVALS), "utf8"), FILE);
});
