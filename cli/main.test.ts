// The entry point as a process: cli/main.ts under a preload that refuses and
// records every filesystem change and child process, and lists the modules
// that load. It can also make the process look like root (PROBE_UID0) or like
// a single binary (PROBE_SEA: node:sea becomes a module whose isSea() says yes), neither of which a
// test can be for real.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { probe } from "./main-probe.ts";

// Core real-process probes for help, root refusal (JSON + text) and SEA verify/merge; command-sweep variants are in cli/main.deep.test.ts.
describe("cli/main entry", { concurrency: true }, () => {
test("help changes nothing on disk and starts nothing, wherever a leftover build role points", async () => {
  const help = await probe(["--json", "help"], { PROBE_SEA: "1", BLACKSAND_T3_ROLE: "builder" });
  assert.deepEqual([help.exit, JSON.parse(help.out).schema, help.tried], [0, "blacksand.help/1", []]);
});

test("root is refused before any command's module loads", async () => {
  const [root, plain] = await Promise.all([
    probe(["--json", "help"], { PROBE_UID0: "1", BLACKSAND_T3_ROLE: "builder" }),
    probe(["help"], { PROBE_UID0: "1" }),
  ]);
  assert.equal(root.exit, 4);
  assert.deepEqual(root.tried, []);
  assert.deepEqual(root.loaded.sort(), ["package.json", "src/core/envelope.ts", "cli/main.ts"].sort());
  assert.equal(JSON.parse(root.out).error.code, "root");
  assert.match(plain.err, /^blacksand: refusing to run as root/);
});

test("a single binary's verify and merge refuse before running git or reading a history", async () => {
  // From source, this clone (a repository with its own signed history) is what verify would read: the binary reads none.
  const [sea, merge] = await Promise.all([
    probe(["--json", "verify"], { PROBE_SEA: "1" }),
    probe(["merge", "1"], { PROBE_SEA: "1" }),
  ]);
  assert.equal(sea.exit, 4);
  assert.deepEqual(sea.tried, []);
  const envelope = JSON.parse(sea.out);
  assert.deepEqual([envelope.schema, envelope.error.code, envelope.checks], ["blacksand.error/1", "verify/no-anchor", undefined]);
  assert.match(envelope.error.text, /no trust anchor yet: blacksand init will record your signing key and first commit; until then, verify from a clone/);
  assert.equal(merge.exit, 4);
  assert.deepEqual(merge.tried, []);
  assert.match(merge.err, /runs from a clone of the repository/);
});
});
