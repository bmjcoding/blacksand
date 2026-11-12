// The held list's upstream reads (ci/pipeline/held.mjs upstreamGit), through the real lib/git.mjs path with only the
// git program stood in for (so no network): they use a blobless mirror of the pipeline's own, owned by whoever runs
// `blacksand updates`, never the build account's mirror, whose files only that account may read (lib/util.mjs
// mirrorGit refuses the owner there). So listing holds and approving one work on an install with a build account.
// Deep: real git for the mirror's own configuration.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { cleanup, scratch } from "../test/fixtures.ts";
import { deriveHeld, upstreamGit } from "./held.mjs";

after(cleanup);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM = "https://github.com/pingdotgg/t3code.git";

test("upstream is read from the pipeline's own owner-owned mirror, and never through the build account's", async () => {
  const root = scratch("held-root");
  const dir = path.join(root, "tooling", "blacksand-t3", "state", "pipeline-upstream.git");
  // The mirror as a blobless clone leaves it (a real repository, so lib/git.mjs checks its configuration for real).
  fs.mkdirSync(dir, { recursive: true });
  for (const args of [["init", "--bare", "-q", dir], ["-C", dir, "remote", "add", "origin", UPSTREAM], ["-C", dir, "config", "remote.origin.promisor", "true"], ["-C", dir, "config", "remote.origin.partialclonefilter", "blob:none"], ["-C", dir, "config", "extensions.partialclone", "origin"]]) {
    assert.equal(spawnSync("git", args, { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).status, 0, args.join(" "));
  }
  const calls = [];
  const base = "a".repeat(40);
  const next = "b".repeat(40);
  const files = { [`${base}:pnpm-lock.yaml`]: "lock-base", [`${next}:pnpm-lock.yaml`]: "lock-new", [`${next}:apps/server/src/device/deviceToolVersions.json`]: "{}" };
  const execGit = (command, args, options) => {
    calls.push({ args, cwd: options.cwd });
    const op = args.filter((a) => !a.startsWith("-c") && !a.includes("=")).find((a) => ["--version", "fetch", "for-each-ref", "rev-parse", "show", "clone"].includes(a));
    const out = (stdout, status = 0) => ({ status, stdout, stderr: "", signal: null });
    if (op === "--version") return out("git version 2.56.0\n");
    if (op === "for-each-ref") return out("v0.1.9-nightly.20261111.4490\nv0.1.9-nightly.20261110.4478\n");
    if (op === "rev-parse") return out(`${"b".repeat(40)}\n`);
    if (op === "show") return files[args.at(-1)] ? out(files[args.at(-1)]) : out("", 128);
    return out("");
  };
  const git = await upstreamGit({ root, execGit, runCheck: () => ({ status: 0, stdout: "", stderr: "" }) });
  // And the derivation works on it, as `blacksand updates` runs it.
  const pin = { version: 1, channels: { nightly: { ref: "v0.1.9-nightly.20261110.4478", sha: base, evaluatedAt: "2026-11-10T00:00:00.000Z", leftOut: [] } }, deviceTools: [] };
  const held = await deriveHeld({ channel: "nightly", pin, approvals: [], ...git, gate: async (b, n) => (assert.deepEqual([b, n], ["lock-base", "lock-new"]), { young: [], unknown: [], flagged: [{ pkg: "seroval@1.7.11", flags: [{ flag: "new-publisher", before: "a", now: "b" }] }] }) });
  assert.deepEqual(held.releases.map((r) => [r.ref, r.held]), [["v0.1.9-nightly.20261111.4490", true]]);
  // Every read went to this mirror, from the owner's process: fetch, tags, a commit, and files.
  const reads = calls.filter((c) => c.args.includes("-C"));
  assert.ok(reads.length >= 5, `${reads.length} reads`);
  for (const c of reads) assert.equal(c.args[c.args.indexOf("-C") + 1], dir);
});

test("the held list's code never reaches the build account's mirror helpers", () => {
  const source = fs.readFileSync(path.join(HERE, "held.mjs"), "utf8");
  assert.doesNotMatch(source, /lib\/upstream\.mjs|lib\/util\.mjs|mirrorGit|mirrorOut|fetchUpstreamHere/);
});
