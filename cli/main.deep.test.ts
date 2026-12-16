// Deep tier: command-sweep variants of cli/main.ts under the preload (moved from cli/main.test.ts to stay within the fast-tier
// CPU budget; cli/main.test.ts keeps real-process probes for help, root refusal in both JSON and text, and SEA verify/merge).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { ROOT, probe } from "./main-probe.ts";

describe("cli/main entry sweep", { concurrency: true }, () => {
  test("help with plain and builder envs changes nothing on disk and starts nothing", async () => {
    const envs = [{}, { BLACKSAND_T3_ROLE: "builder" }];
    const results = await Promise.all(envs.map((env) => probe(["--json", "help"], env)));
    results.forEach((help, i) => {
      assert.deepEqual([help.exit, JSON.parse(help.out).schema, help.tried], [0, "blacksand.help/1", []], JSON.stringify(envs[i]));
    });
  });

  test("root is refused across subcommands before any command module loads", async () => {
    const cmds = [["verify"], ["t3", "status"], ["merge", "1"]];
    const [roots, json] = await Promise.all([
      Promise.all(cmds.map((args) => probe(args, { PROBE_UID0: "1", BLACKSAND_T3_ROLE: "builder" }))),
      probe(["--json", "help"], { PROBE_UID0: "1" }),
    ]);
    roots.forEach((root, i) => {
      assert.equal(root.exit, 4, cmds[i]!.join(" "));
      assert.deepEqual(root.tried, []);
      assert.deepEqual(root.loaded.sort(), ["package.json", "src/core/envelope.ts", "cli/main.ts"].sort());
    });
    assert.equal(JSON.parse(json.out).error.code, "root");
  });

  test("single binary refuses verify --repo and push before running git", async () => {
    const [named, push] = await Promise.all([
      probe(["--json", "verify", "--repo", ROOT], { PROBE_SEA: "1" }),
      probe(["push"], { PROBE_SEA: "1" }),
    ]);
    assert.deepEqual([named.exit, JSON.parse(named.out).error.code, named.tried], [2, "usage", []]);
    assert.equal(push.exit, 4);
    assert.deepEqual(push.tried, []);
    assert.match(push.err, /runs from a clone of the repository/);
  });
});
