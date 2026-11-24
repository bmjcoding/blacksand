// scripts/verify-history.ts's command line, before it reads any history: what
// it refuses as a usage error (exit 2). The checks themselves run on signed
// histories in verify-history.deep.test.ts.

import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { main } from "./verify-history.ts";

const run = async (argv: string[]) => {
  const err: string[] = [];
  const exit = await main(argv, { out: () => assert.fail("printed a report for a usage error"), err: (text) => void err.push(text) }, os.tmpdir(), async () => assert.fail("no pin check for a usage error"));
  return { exit, err: err.join("") };
};

test("verify-history needs the first commit's full SHA, an existing clone and known options", async () => {
  for (const argv of [[], ["--root"], ["--root", "abc123"], ["--root", "A".repeat(40)], ["--root", "a".repeat(41)], ["--root", "a".repeat(40), "--tip", "HEAD"], ["--root", "a".repeat(40), "--expect-head", "abc"]]) {
    const { exit, err } = await run(argv);
    assert.equal(exit, 2, argv.join(" "));
    assert.match(err, /usage: node scripts\/verify-history\.ts --root <sha>/);
  }
  assert.match((await run(["--root", "a".repeat(40), "--repo", path.join(os.tmpdir(), "no-such-clone-for-verify-history")])).err, /doesn't exist/);
  assert.match((await run(["--root", "a".repeat(40), "--expect-head", "main"])).err, /--expect-head takes a full commit SHA/);
});
