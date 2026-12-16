// Deep tier: CLI-only (--require on argv instead of NODE_OPTIONS) child-preload matrix for lib/files/tripwire.cjs
// (moved from build-tripwire.test.mjs to stay within the fast-tier CPU budget; build-tripwire.test.mjs keeps all four
// NODE_OPTIONS child-preload cases plus CLI-only worker preload tests).
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { TRIPWIRE, earlyPreload, receivers, trippedBatch } from "./tripwire-fixtures.mjs";

test("a child spawned from a CLI-only tripwired parent runs the tripwire before any NODE_OPTIONS preload", async () => {
  const net = await receivers();
  try {
    const child = (nodeOptions) => `require("node:child_process").spawnSync(process.execPath, ["-e", ""], { env: { NODE_OPTIONS: ${JSON.stringify(nodeOptions)} } });`;
    const first = earlyPreload(net.dnsPort, "child-first.invalid");
    const before = earlyPreload(net.dnsPort, "child-before.invalid");
    const esm = path.join(path.dirname(first), "early.mjs");
    fs.writeFileSync(esm, `import { promises } from "node:dns"; const r = new promises.Resolver(); r.setServers(["127.0.0.1:${net.dnsPort}"]); await r.resolve4("child-import.invalid").catch(() => {});\n`);
    const cliCases = {
      first: [child(`--require ${first}`), "child-first.invalid"],
      before: [child(`-r ${before} --require ${JSON.stringify(TRIPWIRE)}`), "child-before.invalid"],
      esm: [child(`--import ${esm}`), "child-import.invalid"],
    };
    const cliRes = await trippedBatch(Object.fromEntries(Object.entries(cliCases).map(([k, [code]]) => [k, code])), { cli: true });
    for (const [k, [, host]] of Object.entries(cliCases)) assert.deepEqual(cliRes[k].map((a) => a.host), [host], `cli:${k}`);
    assert.deepEqual(net.seen.dns, []);
  } finally {
    await net.close();
  }
});
