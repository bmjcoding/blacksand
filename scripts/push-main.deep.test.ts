// scripts/push-main.ts against local bare destinations: it pushes exactly the
// checked commit and tag object to the one URL named, or nothing. The launch
// gate ties the first push to the recorded checkpoint (one parent, the root;
// docs only; the recorded identity and maintainer key), the recorded tag
// object (its own target, signed by that key) and an empty destination, and
// leaves exactly main and the tag. URL rewrites, tag following and refs that
// move after the checks change nothing. A repair replaces main only from the
// expected remote head, over the last good commit. Deep: signed histories.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, key, scratch, signersLine, type Key } from "../ci/test/fixtures.ts";
import { main, pushMain, remoteRefs, type PushOptions } from "./push-main.ts";
import type { PinCheck } from "./verify-history.ts";

after(cleanup);

const PIN_FILE = "tooling/blacksand-t3/pin.json";
const DOCS = "tooling/blacksand-t3/docs/install/clone.md";
const PIN = `${JSON.stringify({ version: 1, channels: { nightly: { ref: "v0.1.12-nightly.20261122.5111", sha: "a".repeat(40), evaluatedAt: "2026-11-22T00:00:00.000Z", leftOut: [] } }, deviceTools: [] }, null, 2)}\n`;
const IDENTITY = "bmjcoding <1+bmjcoding@users.noreply.github.com>";
const passing: PinCheck = async () => null;
const inert: PinCheck = async () => assert.fail("no online check for a candidate that's refused offline");

function gitIn(cwd: string, args: string[], who = IDENTITY) {
  const [name, email] = [who.slice(0, who.indexOf(" <")), who.slice(who.indexOf("<") + 1, -1)];
  const env = { PATH: process.env.PATH, HOME: cwd, LANG: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  const ran = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8", env });
  assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
}
const fingerprintOf = (k: Key) => spawnSync("ssh-keygen", ["-lf", `${k.private}.pub`], { encoding: "utf8" }).stdout.split(" ")[1]!;

function world() {
  const dir = scratch("push-main");
  const maintainer = key(dir, "maintainer");
  const recovery = key(dir, "recovery");
  const stranger = key(dir, "stranger");
  const remote = path.join(dir, "remote.git");
  gitIn(dir, ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = path.join(dir, "publish");
  gitIn(dir, ["init", "-q", "-b", "main", repo]);
  const commit = (files: Record<string, string>, by: Key | null, message: string, who = IDENTITY) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    gitIn(repo, ["add", "-A"], who);
    gitIn(repo, [...(by ? ["-c", "gpg.format=ssh", "-c", `user.signingkey=${by.private}`, "commit", "-S"] : ["commit", "--no-gpg-sign"]), "-q", "--allow-empty", "-m", message], who);
    return gitIn(repo, ["rev-parse", "HEAD"]);
  };
  const root = commit({ ".allowed_signers": `${signersLine("blacksand-maintainer", maintainer)}\n${signersLine("blacksand-recovery", recovery)}\n`, [PIN_FILE]: PIN, [DOCS]: "root: <filled in by Commit 2>\n", "README.md": "1\n" }, maintainer, "Commit 1");
  const checkpoint = commit({ [DOCS]: `root: ${root}\n` }, maintainer, "Commit 2");
  const tag = (name: string, by: Key | null, at = "HEAD") => {
    gitIn(repo, by ? ["-c", "gpg.format=ssh", "-c", `user.signingkey=${by.private}`, "tag", "-s", "-m", name, name, at] : ["tag", name, at]);
    return gitIn(repo, ["rev-parse", `refs/tags/${name}`]);
  };
  const launchTag = tag("blacksand-launch", maintainer);
  const launch = { checkpoint, fingerprint: fingerprintOf(maintainer), identity: IDENTITY };
  const push = (options: Partial<PushOptions> = {}) => pushMain({ repo, url: remote, root, pinCheck: passing, ...options });
  const launchPush = (options: Partial<PushOptions> = {}) => push({ launch, tag: "blacksand-launch", tagObject: launchTag, ...options });
  const refs = () => Object.fromEntries(remoteRefs(repo, remote));
  return { dir, maintainer, recovery, stranger, remote, repo, root, checkpoint, launchTag, launch, commit, tag, push, launchPush, refs };
}

test("the launch pushes exactly the recorded checkpoint and tag object to the empty destination, and nothing else", async () => {
  const w = world();
  // A tag the push must not follow, and a push URL on a remote that mustn't be used.
  gitIn(w.repo, ["tag", "-a", "-m", "stray", "stray", w.checkpoint]);
  gitIn(w.repo, ["config", "push.followTags", "true"]);
  gitIn(w.repo, ["remote", "add", "origin", w.remote]);
  gitIn(w.repo, ["config", "remote.origin.pushurl", path.join(w.dir, "elsewhere.git")]);
  const result = await w.launchPush();
  assert.equal(result.problem, null, JSON.stringify(result.report?.checks));
  assert.deepEqual(w.refs(), { "refs/heads/main": w.checkpoint, "refs/tags/blacksand-launch": w.launchTag });
  // The next push is a fast-forward of what the destination has.
  const next = w.commit({ "docs.md": "1\n" }, w.maintainer, "docs");
  assert.equal((await w.push()).problem, null);
  assert.deepEqual(w.refs(), { "refs/heads/main": next, "refs/tags/blacksand-launch": w.launchTag });
});

test("the launch refuses anything but what was recorded, and pushes nothing", async () => {
  const cases: [string, (w: ReturnType<typeof world>) => Partial<PushOptions> | void, RegExp][] = [
    ["a commit after the checkpoint", (w) => void w.commit({ "x.md": "1\n" }, w.maintainer, "more"), /HEAD is \w+, not the recorded checkpoint/],
    ["another checkpoint than recorded", (w) => ({ launch: { ...w.launch, checkpoint: w.root } }), /not the recorded checkpoint/],
    ["a recorded fingerprint that isn't the signer's", (w) => ({ launch: { ...w.launch, fingerprint: fingerprintOf(w.recovery) } }), /the root is signed by blacksand-maintainer SHA256:\S+, not blacksand-maintainer/],
    ["another identity", (w) => ({ launch: { ...w.launch, identity: "someone <someone@example.com>" } }), /author or committer is .*, not someone/],
    ["a tag object other than recorded", (w) => ({ tagObject: "f".repeat(40) }), /tag blacksand-launch is \w+, not the recorded/],
    ["no recorded tag object", () => ({ tagObject: null }), /--launch needs --tag and the recorded --tag-object/],
    ["a destination that isn't empty", (w) => void gitIn(w.repo, ["push", "-q", w.remote, `${w.root}:refs/tags/early`]), /isn't empty \(refs\/tags\/early\)/],
  ];
  for (const [what, make, why] of cases) {
    const w = world();
    const options = make(w) ?? {};
    const before = w.refs();
    const result = await w.launchPush({ pinCheck: inert, ...options });
    assert.equal(result.pushed, false, what);
    assert.match(result.problem ?? "", why, what);
    assert.deepEqual(w.refs(), before, `${what}: the destination is untouched`);
  }
  // A checkpoint that changes more than the docs, one by another key, and tags that aren't the maintainer's own of the checkpoint.
  const more = world();
  gitIn(more.repo, ["reset", "-q", "--hard", more.root]);
  const wide = more.commit({ [DOCS]: "root: filled\n", "README.md": "changed too\n" }, more.maintainer, "Commit 2, too wide");
  const wideTag = more.tag("wide", more.maintainer);
  assert.match((await more.launchPush({ launch: { ...more.launch, checkpoint: wide }, tag: "wide", tagObject: wideTag, pinCheck: inert })).problem ?? "", /changes .*README\.md.*, not only/);
  const byRecovery = world();
  gitIn(byRecovery.repo, ["reset", "-q", "--hard", byRecovery.root]);
  const other = byRecovery.commit({ [DOCS]: "root: filled\n" }, byRecovery.recovery, "Commit 2 by the recovery key");
  const otherTag = byRecovery.tag("by-recovery", byRecovery.maintainer);
  assert.match((await byRecovery.launchPush({ launch: { ...byRecovery.launch, checkpoint: other }, tag: "by-recovery", tagObject: otherTag, pinCheck: inert })).problem ?? "", /the checkpoint is signed by blacksand-recovery/);
  for (const [name, make, why] of [
    ["recovery-tag", (w: ReturnType<typeof world>) => w.tag("recovery-tag", w.recovery), /signed by blacksand-recovery \S+, not blacksand-maintainer/],
    ["light", (w: ReturnType<typeof world>) => w.tag("light", null), /lightweight tag/],
    ["nested", (w: ReturnType<typeof world>) => (gitIn(w.repo, ["-c", "gpg.format=ssh", "-c", `user.signingkey=${w.maintainer.private}`, "tag", "-s", "-m", "nested", "nested", w.launchTag]), gitIn(w.repo, ["rev-parse", "refs/tags/nested"])), /isn't a tag of \w+ itself/],
  ] as const) {
    const w = world();
    const object = make(w);
    const result = await w.launchPush({ tag: name, tagObject: object, pinCheck: inert });
    assert.match(result.problem ?? "", why, name);
    assert.deepEqual(w.refs(), {});
  }
});

test("one destination, reached as written: a rewrite, a relative URL or an unnamed GitHub repository refuses before anything", async () => {
  const w = world();
  gitIn(w.repo, ["config", `url.${path.join(w.dir, "evil.git")}.insteadOf`, w.remote]);
  assert.match((await w.launchPush({ pinCheck: inert })).problem ?? "", /rewrites URLs/);
  const v = world();
  assert.match((await v.launchPush({ url: "remote.git", pinCheck: inert })).problem ?? "", /neither a GitHub repository URL .* nor an absolute path/);
  assert.match((await v.launchPush({ url: "git@github.com:bmjcoding/blacksand.git", pinCheck: inert })).problem ?? "", /is bmjcoding\/blacksand; name that repository and its id with --github/);
  assert.match((await v.launchPush({ url: "git@github.com:bmjcoding/blacksand.git", github: { repo: "example/other", id: 1, pushKey: null }, pinCheck: inert })).problem ?? "", /is bmjcoding\/blacksand; name that repository/);
  // The repository's own check runs right before the push, and its problems stop it.
  let asked: unknown = null;
  const refused = await v.launchPush({ github: { repo: "bmjcoding/blacksand", id: 42, pushKey: "ssh-ed25519 AAAA" }, checkGithub: (args) => ((asked = args), { problems: ["2 deploy keys can write; there must be exactly one"], facts: { full_name: "bmjcoding/blacksand", id: 42, visibility: "private" } }) });
  assert.match(refused.problem ?? "", /bmjcoding\/blacksand isn't as it must be \(2 deploy keys can write/);
  assert.deepEqual(asked, { repo: "bmjcoding/blacksand", id: 42, visibility: "private", pushKey: "ssh-ed25519 AAAA", empty: true });
  assert.deepEqual(v.refs(), {});
});

test("refs that move after the checks don't change what's pushed", async () => {
  const w = world();
  const result = await w.launchPush({
    beforePush: () => {
      w.commit({ evil: "1\n" }, null, "unchecked");
      gitIn(w.repo, ["tag", "-f", "blacksand-launch"]);
    },
  });
  assert.equal(result.problem, null);
  assert.deepEqual(w.refs(), { "refs/heads/main": w.checkpoint, "refs/tags/blacksand-launch": w.launchTag });
});

test("a repair replaces main only from the expected head, over the last good commit, with a signed checkpoint", async () => {
  const w = world();
  assert.equal((await w.launchPush()).problem, null);
  const lastGood = w.checkpoint;
  // A hostile commit lands on the destination (the stolen key, pushed around the gate).
  const hostile = path.join(w.dir, "hostile");
  gitIn(w.dir, ["clone", "-q", w.remote, hostile]);
  fs.writeFileSync(path.join(hostile, "evil"), "1\n");
  gitIn(hostile, ["add", "-A"]);
  gitIn(hostile, ["-c", "gpg.format=ssh", "-c", `user.signingkey=${w.maintainer.private}`, "commit", "-q", "-S", "-m", "hostile"]);
  gitIn(hostile, ["push", "-q", "origin", "main"]);
  const bad = gitIn(hostile, ["rev-parse", "HEAD"]);
  // The repair: the recovery key replaces the stolen key, on top of the last good commit, tagged.
  const replacement = key(w.dir, "maintainer-2");
  w.commit({ ".allowed_signers": `${signersLine("blacksand-maintainer", replacement)}\n${signersLine("blacksand-recovery", w.recovery)}\n` }, w.recovery, "Replace the stolen maintainer key");
  const repairTag = w.tag("repair-1", w.recovery);
  const repair = { expectRemote: bad, lastGood };
  assert.match((await w.push({ repair: { ...repair, expectRemote: lastGood }, tag: "repair-1", pinCheck: inert })).problem ?? "", /main is \w+, not the expected/);
  assert.match((await w.push({ repair, pinCheck: inert })).problem ?? "", /--repair needs a signed --tag/);
  assert.match((await w.push({ repair: { ...repair, lastGood: bad }, tag: "repair-1", pinCheck: inert })).problem ?? "", /isn't in HEAD's history/);
  assert.equal(w.refs()["refs/heads/main"], bad, "nothing pushed yet");
  const result = await w.push({ repair, tag: "repair-1" });
  assert.equal(result.problem, null, JSON.stringify(result.report?.checks));
  assert.deepEqual(w.refs(), { "refs/heads/main": gitIn(w.repo, ["rev-parse", "HEAD"]), "refs/tags/blacksand-launch": w.launchTag, "refs/tags/repair-1": repairTag });
});

test("the command line: usage errors exit 2; a refusal says why and exits 1", async () => {
  const w = world();
  const run = async (argv: string[]) => {
    const [out, err] = [[] as string[], [] as string[]];
    const exit = await main(argv, { out: (t) => void out.push(t), err: (t) => void err.push(t) }, w.dir, passing);
    return { exit, out: out.join(""), err: err.join("") };
  };
  assert.equal((await run(["--repo", w.repo, "--root", w.root])).exit, 2, "no --url");
  assert.equal((await run(["--repo", w.repo, "--url", w.remote, "--root", w.root, "--launch"])).exit, 2, "a launch without its records");
  assert.equal((await run(["--repo", w.repo, "--url", w.remote, "--root", w.root, "--repair"])).exit, 2);
  assert.equal((await run(["--repo", w.repo, "--url", w.remote, "--root", w.root, "--github", "bmjcoding/blacksand"])).exit, 2, "--github needs --github-id");
  const refused = await run(["--repo", w.repo, "--url", w.remote, "--root", w.root]);
  assert.equal(refused.exit, 1);
  assert.match(refused.err, /^not pushed: .* has no main; the first push is --launch/);
  const pushed = await run(["--repo", w.repo, "--url", w.remote, "--root", w.root, "--tag", "blacksand-launch", "--tag-object", w.launchTag, "--launch", "--checkpoint", w.checkpoint, "--maintainer-fingerprint", w.launch.fingerprint, "--identity", IDENTITY]);
  assert.equal(pushed.exit, 0, pushed.err);
  assert.match(pushed.out, /its refs read back exactly/);
});
