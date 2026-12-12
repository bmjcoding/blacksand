// scripts/verify-history.ts on real signed histories: the pre-push gate and the
// post-push CI check for main. A genesis root signed by the maintainer key, a
// rotation signed by the recovery key, and the ways a candidate must fail: the
// wrong first commit, a second first commit, an unsigned or unlisted commit, a
// changed working tree, a broken pin, a push that isn't a fast-forward, a HEAD
// that isn't the one a push will send, and a moved pin naming a tag upstream
// doesn't have, judged by this script's own code on the captured pin blob. No
// online check, and nothing from the candidate, runs once an offline check has
// failed. Deep: signed histories.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, git, key, repository, scratch, signersLine, type Key } from "../ci/test/fixtures.ts";
import { anchorOf } from "../src/trust/check.ts";
import { localGit } from "../src/trust/git.ts";
import { fingerprint } from "../src/trust/signers.ts";
import { main, trustedPinCheck, verifyHistory, type Options, type PinCheck } from "./verify-history.ts";

after(cleanup);

const PIN_FILE = "tooling/blacksand-t3/pin.json";
const TAG = (build: number) => `v0.1.12-nightly.20261122.${build}`;
const pin = (build: number, sha: string) => `${JSON.stringify({ version: 1, channels: { nightly: { ref: TAG(build), sha, evaluatedAt: "2026-11-22T00:00:00.000Z", leftOut: [] } } }, null, 2)}\n`;

/** A pin check that must never be reached, and one that records each call. */
const inert: PinCheck = async () => assert.fail("the online pin check ran after an offline check failed");
const recording = (answer: string | null) => {
  const calls: unknown[] = [];
  const check: PinCheck = async (p) => (calls.push(p), answer);
  return { calls, check };
};

/** Upstream with two release tags; a genesis root (maintainer and recovery listed, signed by the maintainer) and a launch checkpoint on top. */
function genesis() {
  const dir = scratch("verify-history");
  const upstream = repository(path.join(dir, "upstream"));
  const releases = [upstream.commit({ file: "1\n" }, null, "upstream 1"), upstream.commit({ file: "2\n" }, null, "upstream 2")];
  git(upstream.dir, ["tag", TAG(5111), releases[0]!]);
  git(upstream.dir, ["tag", TAG(5200), releases[1]!]);
  const maintainer = key(dir, "maintainer");
  const recovery = key(dir, "recovery");
  const repo = repository(path.join(dir, "public"));
  const list = (...keys: [string, Key][]) => `${keys.map(([principal, k]) => signersLine(principal, k)).join("\n")}\n`;
  const root = repo.commit({ ".allowed_signers": list(["blacksand-maintainer", maintainer], ["blacksand-recovery", recovery]), [PIN_FILE]: pin(5111, releases[0]!), ".gitignore": "node_modules/\n", "README.md": "public\n" }, maintainer, "Commit 1");
  const checkpoint = repo.commit({ "README.md": `public, first commit ${root}\n` }, maintainer, "Commit 2");
  const check = (options: Partial<Options> = {}) => verifyHistory({ repo: repo.dir, root, pinCheck: null, ...options });
  const failing = (report: Awaited<ReturnType<typeof check>>) => report.checks.filter((c) => !c.ok).map((c) => c.id);
  return { dir, upstream, releases, maintainer, recovery, repo, root, checkpoint, list, check, failing };
}

test("the launch checkpoint passes from its genesis root, and the anchor names the root and both genesis keys", async () => {
  const g = genesis();
  const report = await g.check({ expectHead: g.checkpoint });
  assert.equal(report.result, "passed", JSON.stringify(report.checks));
  assert.equal(report.head, g.checkpoint);
  assert.deepEqual(report.checks.map((c) => c.id), ["history/head", "history/root", "history/signatures", "history/working-tree", "pin/valid", "pin/upstream"]);
  const [, maintainerKey = ""] = g.maintainer.public.split(" ");
  const [, recoveryKey = ""] = g.recovery.public.split(" ");
  const keys = [
    { principals: "blacksand-maintainer", type: "ssh-ed25519", fingerprint: fingerprint("ssh-ed25519", maintainerKey) },
    { principals: "blacksand-recovery", type: "ssh-ed25519", fingerprint: fingerprint("ssh-ed25519", recoveryKey) },
  ];
  assert.ok(keys.every((k) => k.fingerprint?.startsWith("SHA256:")));
  assert.deepEqual(anchorOf(localGit(g.repo.dir), g.checkpoint), { roots: [g.root], rootSigners: keys, headSigners: keys });
});

test("another first commit, or a second one merged in, is refused even when every commit is signed", async () => {
  const g = genesis();
  assert.deepEqual(g.failing(await g.check({ root: "f".repeat(40) })), ["history/root"]);
  // A signed history from elsewhere, joined by a signed merge: two first commits.
  const other = repository(path.join(g.dir, "other"));
  other.commit({ ".allowed_signers": g.list(["blacksand-maintainer", g.maintainer]), [PIN_FILE]: pin(5111, g.releases[0]!) }, g.maintainer, "elsewhere");
  git(g.repo.dir, ["fetch", "-q", other.dir, "main"]);
  git(g.repo.dir, ["-c", "gpg.format=ssh", "-c", `user.signingkey=${g.maintainer.private}`, "merge", "-q", "-S", "--allow-unrelated-histories", "-X", "ours", "-m", "join", "FETCH_HEAD"]);
  const report = await g.check();
  assert.equal(report.result, "failed");
  assert.match(report.checks.find((c) => c.id === "history/root")?.text ?? "", /2 first commits/);
});

test("an unsigned commit, or one by a key the list doesn't have, fails the signatures", async () => {
  const g = genesis();
  g.repo.commit({ "a.txt": "1\n" }, null, "unsigned");
  assert.deepEqual(g.failing(await g.check()), ["history/signatures"]);
  const h = genesis();
  h.repo.commit({ "a.txt": "1\n" }, key(h.dir, "stranger"), "stranger");
  assert.match((await h.check()).checks.find((c) => c.id === "history/signatures")?.text ?? "", /isn't signed by a key in \.allowed_signers/);
});

test("Option A: a PR branch signed by a day-to-day key passes when merged via a maintainer-signed --no-ff merge commit", async () => {
  const g = genesis();
  const dayKey = key(g.dir, "onepassword");
  git(g.repo.dir, ["checkout", "-q", "-b", "feat/pr"]);
  g.repo.commit({ "pr.txt": "from pr\n" }, dayKey, "PR commit signed by day-to-day key");
  git(g.repo.dir, ["checkout", "-q", "main"]);
  git(g.repo.dir, ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${g.maintainer.private}`, "merge", "-q", "--no-ff", "-S", "-m", "Merge PR", "feat/pr"]);
  const report = await g.check();
  assert.equal(report.result, "passed", JSON.stringify(report.checks));

  // If the merge commit itself is signed by the day-to-day key (not in .allowed_signers), it fails.
  git(g.repo.dir, ["checkout", "-q", "-b", "feat/pr2"]);
  g.repo.commit({ "pr2.txt": "from pr2\n" }, dayKey, "PR2 commit");
  git(g.repo.dir, ["checkout", "-q", "main"]);
  git(g.repo.dir, ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${dayKey.private}`, "merge", "-q", "--no-ff", "-S", "-m", "Bad merge", "feat/pr2"]);
  assert.deepEqual(g.failing(await g.check()), ["history/signatures"]);
});

test("the recovery key rotates a lost maintainer key: the rotation passes, and the old key signs nothing after it", async () => {
  const g = genesis();
  const replacement = key(g.dir, "maintainer-2");
  g.repo.commit({ ".allowed_signers": g.list(["blacksand-maintainer", replacement], ["blacksand-recovery", g.recovery]) }, g.recovery, "Rotate the maintainer key");
  assert.equal((await g.check()).result, "passed");
  g.repo.commit({ "a.txt": "by the new key\n" }, replacement, "after the rotation");
  assert.equal((await g.check()).result, "passed");
  g.repo.commit({ "a.txt": "by the lost key\n" }, g.maintainer, "the lost key");
  assert.deepEqual(g.failing(await g.check()), ["history/signatures"]);
});

test("a working tree that isn't HEAD's, or a pin that's invalid or a symlink, fails", async () => {
  const g = genesis();
  fs.writeFileSync(path.join(g.repo.dir, "README.md"), "edited\n");
  assert.deepEqual(g.failing(await g.check()), ["history/working-tree"]);
  fs.mkdirSync(path.join(g.repo.dir, "node_modules"));
  git(g.repo.dir, ["checkout", "-q", "--", "README.md"]);
  assert.equal((await g.check()).result, "passed", "ignored paths are outside the comparison");

  const h = genesis();
  h.repo.commit({ [PIN_FILE]: '{"version":1,"channels":{"nightly":{"ref":"main"}}}\n' }, h.maintainer, "a broken pin");
  assert.match((await h.check()).checks.find((c) => c.id === "pin/valid")?.text ?? "", /isn't a valid pin/);
  const s = genesis();
  fs.rmSync(path.join(s.repo.dir, PIN_FILE));
  fs.symlinkSync("../README.md", path.join(s.repo.dir, PIN_FILE));
  s.repo.commit({}, s.maintainer, "a symlinked pin");
  assert.match((await s.check()).checks.find((c) => c.id === "pin/valid")?.text ?? "", /mode 120000, not a regular file/);
});

test("no online check runs after any offline check fails, and nothing from the candidate ever runs", async () => {
  // A candidate whose own pin checker would leave a mark if anything ran it.
  const trap = (g: ReturnType<typeof genesis>) => {
    const mark = path.join(g.dir, "candidate-code-ran");
    g.repo.commit({ "tooling/blacksand-t3/bin/t3": `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran");\n` }, g.maintainer, "a candidate's own pin-check");
    return mark;
  };
  const failures: [string, (g: ReturnType<typeof genesis>) => Partial<Options> | void][] = [
    ["history/root", () => ({ root: "e".repeat(40) })],
    ["history/head", () => ({ expectHead: "d".repeat(40) })],
    ["history/signatures", (g) => void g.repo.commit({ [PIN_FILE]: pin(5200, g.releases[1]!) }, null, "unsigned pin")],
    ["history/working-tree", (g) => void fs.writeFileSync(path.join(g.repo.dir, "stray.txt"), "x\n")],
    ["pin/valid", (g) => void g.repo.commit({ [PIN_FILE]: "{}\n" }, g.maintainer, "an empty pin")],
    ["history/fast-forward", (g) => {
      git(g.repo.dir, ["reset", "-q", "--hard", g.root]);
      g.repo.commit({ [PIN_FILE]: pin(5200, g.releases[1]!) }, g.maintainer, "a rewritten main");
      return { since: g.checkpoint };
    }],
  ];
  for (const [id, fail] of failures) {
    const g = genesis();
    const mark = trap(g);
    const options = fail(g) ?? {};
    const report = await g.check({ pinCheck: inert, ...options });
    assert.equal(report.result, "failed", id);
    assert.ok(g.failing(report).includes(id), `${id}: ${JSON.stringify(report.checks)}`);
    assert.equal(report.checks.find((c) => c.id === "pin/upstream")?.text, "not checked upstream: an offline check above failed", id);
    assert.equal(fs.existsSync(mark), false, `${id}: nothing from the candidate ran`);
  }
});

test("a moved pin is judged by the verifier's own tag check, on the pin blob of the commit checked", async () => {
  const g = genesis();
  const mark = path.join(g.dir, "candidate-code-ran");
  const docs = g.repo.commit({ "docs.md": "1\n", "tooling/blacksand-t3/bin/t3": `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran");\n` }, g.maintainer, "docs");
  const trusted = trustedPinCheck(g.upstream.dir);
  // Nothing about the pin changed since: no online check.
  const unchanged = recording(null);
  assert.equal((await g.check({ since: g.checkpoint, pinCheck: unchanged.check })).result, "passed");
  assert.equal(unchanged.calls.length, 0);
  // A pin of a real release: passes the trusted check.
  g.repo.commit({ [PIN_FILE]: pin(5200, g.releases[1]!) }, g.maintainer, "Pin nightly 5200");
  assert.equal((await g.check({ since: docs, pinCheck: trusted })).result, "passed");
  // The candidate's working tree says one pin, the commit another: the commit's blob is what's judged.
  const seen = recording(null);
  await g.check({ since: docs, pinCheck: seen.check });
  assert.equal((seen.calls[0] as { channels: { nightly: { ref: string } } }).channels.nightly.ref, TAG(5200));
  // A pin of a tag upstream doesn't have, or at another commit: refused by the trusted check.
  const moved = g.repo.commit({ [PIN_FILE]: pin(5300, g.releases[1]!) }, g.maintainer, "Pin a tag upstream doesn't have");
  const missing = await g.check({ since: docs, pinCheck: trusted });
  assert.deepEqual(g.failing(missing), ["pin/upstream"]);
  assert.match(missing.checks.at(-1)?.text ?? "", /upstream's v0\.1\.12-nightly\.20261122\.5300 is missing/);
  git(g.repo.dir, ["reset", "-q", "--hard", `${moved}~1`]);
  g.repo.commit({ [PIN_FILE]: pin(5200, g.releases[0]!) }, g.maintainer, "Pin 5200 at the wrong commit");
  assert.match((await g.check({ since: docs, pinCheck: trusted })).checks.at(-1)?.text ?? "", /but upstream's v0\.1\.12-nightly\.20261122\.5200 is/);
  // Skipped only when asked, and said so.
  assert.match((await g.check({ since: docs, pinCheck: null })).checks.at(-1)?.text ?? "", /not checked upstream \(--no-pin-check\)/);
  assert.equal(fs.existsSync(mark), false, "the candidate's own bin/t3 never ran");
});

test("the command line: exit 0 or 1 with each check named, 2 on a usage error, and a shallow clone is refused", async () => {
  const g = genesis();
  const run = async (argv: string[]) => {
    const [out, err] = [[] as string[], [] as string[]];
    const exit = await main(argv, { out: (t) => void out.push(t), err: (t) => void err.push(t) }, g.repo.dir, trustedPinCheck(g.upstream.dir));
    return { exit, out: out.join(""), err: err.join("") };
  };
  const passed = await run(["--root", g.root, "--expect-head", g.checkpoint]);
  assert.equal(passed.exit, 0, passed.out);
  assert.match(passed.out, new RegExp(`^ok   history/root: HEAD's only first commit is ${g.root}$`, "m"));
  assert.match(passed.out, /^ok {3}pin\/upstream: every tag the pin at \w+ names still names its commit upstream$/m);
  assert.match(passed.out, new RegExp(`^passed: ${g.checkpoint}$`, "m"));
  const json = JSON.parse((await run(["--root", g.root, "--json", "--no-pin-check"])).out);
  assert.deepEqual([json.schema, json.result, json.head], ["blacksand.verify-history/1", "passed", g.checkpoint]);
  assert.equal((await run(["--root", "f".repeat(40)])).exit, 1);
  assert.equal((await run(["--root", g.root, "--expect-head", g.root])).exit, 1);
  assert.equal((await run([])).exit, 2);
  assert.equal((await run(["--root", g.root.slice(0, 12)])).exit, 2);
  assert.equal((await run(["--root", g.root, "--expect-head", "HEAD"])).exit, 2);
  assert.equal((await run(["--root", g.root, "--bogus"])).exit, 2);

  const shallow = path.join(g.dir, "shallow");
  git(g.dir, ["clone", "-q", "--depth", "1", `file://${g.repo.dir}`, shallow]);
  const report = await verifyHistory({ repo: shallow, root: g.root, pinCheck: inert });
  assert.match(report.checks.find((c) => c.id === "history/signatures")?.text ?? "", /shallow/);
});
