import assert from "node:assert/strict";
import { test } from "node:test";

import type { Context } from "../../src/core/command.ts";
import { fakeClock } from "../../src/core/clock.ts";
import type { HeadCheck } from "../../src/trust/check.ts";
import { ANCHOR_NOTE, anchorLines, trustChecks, verify } from "./verify.ts";

const HEAD = "1234567890".repeat(4);
const TAKEN = { result: "verified" as const, commits: [] };
const CLEAN = { refused: null, differs: [], outside: ["node_modules/"] };

test("verify names the verified commit only when its history is taken and every file is that commit's", () => {
  const clean = trustChecks({ head: HEAD, history: TAKEN, tree: CLEAN });
  assert.equal(clean.commit, HEAD);
  assert.deepEqual(clean.checks.map((check) => [check.id, check.ok]), [["trust/history", true], ["trust/working-tree", true]]);
  assert.match(clean.checks[0]?.text ?? "", /every later first-parent commit by a key its first parent lists$/);
  assert.equal(clean.checks[1]?.text, "every file is 1234567890's (ignored, so outside the comparison: node_modules/)");

  const dirty = trustChecks({ head: HEAD, history: TAKEN, tree: { refused: null, differs: Array.from({ length: 7 }, (_, i) => `file${i}`), outside: [] } });
  assert.equal(dirty.commit, null);
  assert.match(dirty.checks[1]?.text ?? "", /^7 path\(s\) differ from 1234567890, .*: file0, file1, file2, file3, file4, …$/);

  const uncompared = trustChecks({ head: HEAD, history: TAKEN, tree: { refused: "a.ts is marked skip-worktree in the index, which this check doesn't model", differs: [], outside: [] } });
  assert.deepEqual([uncompared.commit, uncompared.checks[1]?.ok, uncompared.checks[1]?.text], [null, false, "a.ts is marked skip-worktree in the index, which this check doesn't model"]);

  const refused = trustChecks({ head: HEAD, history: { result: "refused", message: "commit 1234567890 isn't signed" }, tree: CLEAN });
  assert.deepEqual([refused.commit, refused.checks[0]?.ok, refused.checks[0]?.text], [null, false, "commit 1234567890 isn't signed"]);
});

test("blacksand verify --json reports the head check it's given, and refuses without a receipt", async () => {
  const out: string[] = [];
  const ctx = (headCheck: () => HeadCheck): Context => ({ json: true, io: { out: (text) => void out.push(text), err: () => {} }, clock: fakeClock(), run: () => ({ status: 0, signal: null }), headCheck });
  const exit = await verify.run([], ctx(() => ({ head: HEAD, history: TAKEN, tree: CLEAN })));
  const envelope = JSON.parse(out.join(""));
  assert.equal(exit, 4);
  assert.deepEqual([envelope.schema, envelope.result, envelope.blacksand.commit, envelope.warnings[0].code], ["blacksand.verify/1", "refused", HEAD, "verify/no-receipt"]);
});

const MAINTAINER = { principals: "blacksand-maintainer", type: "sk-ssh-ed25519@openssh.com", fingerprint: "SHA256:BpyDHJ8Qm3F/3at6p0jNaRLMB2tszGHwTQIOkdqk9J4" };
const RECOVERY = { principals: "blacksand-recovery", type: "ssh-ed25519", fingerprint: "SHA256:bhuFlUFnB8tiLTFqYDDTnrE1U1Dlm+CuQ0H8tP7P+EY" };
const ROOT = "c0ffee0000".repeat(4);

test("verify prints the first commit and the listed keys, HEAD's only when they differ, with the warning beside them", () => {
  assert.deepEqual(anchorLines({ roots: [ROOT], rootSigners: [MAINTAINER, RECOVERY], headSigners: [MAINTAINER, RECOVERY] }), [
    `first commit: ${ROOT}`,
    "first commit lists: blacksand-maintainer sk-ssh-ed25519@openssh.com SHA256:BpyDHJ8Qm3F/3at6p0jNaRLMB2tszGHwTQIOkdqk9J4",
    "first commit lists: blacksand-recovery ssh-ed25519 SHA256:bhuFlUFnB8tiLTFqYDDTnrE1U1Dlm+CuQ0H8tP7P+EY",
    `note: ${ANCHOR_NOTE}`,
  ]);
  const rotated = anchorLines({ roots: [ROOT], rootSigners: [MAINTAINER, RECOVERY], headSigners: [RECOVERY, { principals: "blacksand-maintainer", type: "ssh-ed25519", fingerprint: null }] });
  assert.deepEqual(rotated.filter((line) => line.startsWith("HEAD lists: ")), ["HEAD lists: blacksand-recovery ssh-ed25519 SHA256:bhuFlUFnB8tiLTFqYDDTnrE1U1Dlm+CuQ0H8tP7P+EY", "HEAD lists: blacksand-maintainer ssh-ed25519 (unreadable key)"]);
  assert.equal(anchorLines({ roots: [ROOT, HEAD], rootSigners: null, headSigners: null })[0], `first commits: ${ROOT}, ${HEAD} (a single history has one)`);
  assert.match(ANCHOR_NOTE, /can't vouch for itself/);
  assert.match(ANCHOR_NOTE, /tooling\/blacksand-t3\/docs\/install\/clone\.md/);
});

test("blacksand verify --json adds the anchor within blacksand.verify/1, and the text names it", async () => {
  const anchor = { roots: [ROOT], rootSigners: [MAINTAINER, RECOVERY], headSigners: [MAINTAINER, RECOVERY] };
  const run = async (json: boolean) => {
    const out: string[] = [];
    const ctx: Context = { json, io: { out: (text) => void out.push(text), err: () => {} }, clock: fakeClock(), run: () => ({ status: 0, signal: null }), headCheck: () => ({ head: HEAD, history: TAKEN, tree: CLEAN, anchor }) };
    return { exit: await verify.run([], ctx), out: out.join("") };
  };
  const json = await run(true);
  const envelope = JSON.parse(json.out);
  assert.equal(json.exit, 4, "no receipt yet: the anchor doesn't change the exit code");
  assert.deepEqual([envelope.schema, envelope.result, envelope.anchor], ["blacksand.verify/1", "refused", anchor]);
  const text = await run(false);
  assert.match(text.out, new RegExp(`first commit: ${ROOT}`));
  assert.match(text.out, /first commit lists: blacksand-recovery ssh-ed25519 SHA256:/);
  assert.match(text.out, /not verified: nothing has been applied/);
});
