// scripts/push-main.ts against local bare destinations: it pushes exactly the
// checked commit (and optional signed tag object) to the one URL named, or
// nothing, while leaving unrelated feature/PR branches on the remote untouched.
// URL rewrites, tag following and refs that move after the checks change
// nothing. A repair replaces main only from the expected remote head, over the
// last good commit. Deep: signed histories.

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
const PIN = `${JSON.stringify({ version: 1, channels: { nightly: { ref: "v0.1.16-nightly.20261211.6081", sha: "a".repeat(40), evaluatedAt: "2026-12-11T00:00:00.000Z", leftOut: [] } } }, null, 2)}\n`;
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
    gitIn(repo, [...(by ? ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${by.private}`, "commit", "-S"] : ["commit", "--no-gpg-sign"]), "-q", "--allow-empty", "-m", message], who);
    return gitIn(repo, ["rev-parse", "HEAD"]);
  };
  const root = commit({ ".allowed_signers": `${signersLine("blacksand-maintainer", maintainer)}\n${signersLine("blacksand-recovery", recovery)}\n`, [PIN_FILE]: PIN, "README.md": "1\n" }, maintainer, "Commit 1");
  gitIn(repo, ["push", "-q", remote, `${root}:refs/heads/main`]);
  const tag = (name: string, by: Key | null, at = "HEAD") => {
    gitIn(repo, by ? ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${by.private}`, "tag", "-s", "-m", name, name, at] : ["tag", name, at]);
    return gitIn(repo, ["rev-parse", `refs/tags/${name}`]);
  };
  const push = (options: Partial<PushOptions> = {}) => pushMain({ repo, url: remote, root, pinCheck: passing, ...options });
  const refs = () => Object.fromEntries(remoteRefs(repo, remote));
  return { dir, maintainer, recovery, stranger, remote, repo, root, commit, tag, push, refs };
}

test("pushes fast-forward commits and signed tags without failing on unrelated feature branches", async () => {
  const w = world();
  // An unrelated PR branch on the remote must not block pushing main.
  gitIn(w.repo, ["push", "-q", w.remote, `${w.root}:refs/heads/feat/other`]);
  // A stray tag and remote.origin.pushurl must not be followed or used.
  const next = w.commit({ "docs.md": "1\n" }, w.maintainer, "docs");
  gitIn(w.repo, ["tag", "-a", "-m", "stray", "stray", next]);
  gitIn(w.repo, ["config", "push.followTags", "true"]);
  gitIn(w.repo, ["remote", "add", "origin", w.remote]);
  gitIn(w.repo, ["config", "remote.origin.pushurl", path.join(w.dir, "elsewhere.git")]);

  const releaseTag = w.tag("v1", w.maintainer);
  const result = await w.push({ tag: "v1" });
  assert.equal(result.problem, null, JSON.stringify(result.report?.checks));
  assert.deepEqual(w.refs(), {
    "refs/heads/main": next,
    "refs/heads/feat/other": w.root,
    "refs/tags/v1": releaseTag,
  });
});

test("refuses bad URLs, URL rewrites, unsigned tags, and optional --check-github failures", async () => {
  const w = world();
  w.commit({ "x.md": "1\n" }, w.maintainer, "next");
  gitIn(w.repo, ["config", `url.${path.join(w.dir, "evil.git")}.insteadOf`, w.remote]);
  assert.match((await w.push({ pinCheck: inert })).problem ?? "", /rewrites URLs/);

  const v = world();
  v.commit({ "x.md": "1\n" }, v.maintainer, "next");
  assert.match((await v.push({ url: "remote.git", pinCheck: inert })).problem ?? "", /neither a GitHub repository URL .* nor an absolute path/);
  assert.match((await v.push({ url: "git@github.com:bmjcoding/blacksand.git", github: { repo: "example/other", id: 1, pushKey: null }, pinCheck: inert })).problem ?? "", /is bmjcoding\/blacksand, not --github example\/other/);

  // Optional --check-github failure blocks the push.
  let asked: unknown = null;
  const refused = await v.push({
    github: { repo: "bmjcoding/blacksand", id: 42, pushKey: "ssh-ed25519 AAAA" },
    checkGithub: (args) => ((asked = args), { problems: ["2 deploy keys can write; there must be exactly one"], facts: { full_name: "bmjcoding/blacksand", id: 42, visibility: "public" } }),
  });
  assert.match(refused.problem ?? "", /bmjcoding\/blacksand isn't as it must be \(2 deploy keys can write/);
  assert.deepEqual(asked, { repo: "bmjcoding/blacksand", id: 42, pushKey: "ssh-ed25519 AAAA" });

  // Lightweight and stranger-signed tags are refused.
  v.tag("light", null);
  assert.match((await v.push({ tag: "light", pinCheck: inert })).problem ?? "", /lightweight tag/);
  v.tag("stranger-tag", v.stranger);
  assert.match((await v.push({ tag: "stranger-tag", pinCheck: inert })).problem ?? "", /isn't signed by a key .* \.allowed_signers lists/);
});

test("refs that move after the checks don't change what's pushed", async () => {
  const w = world();
  const checked = w.commit({ "ok.md": "1\n" }, w.maintainer, "checked");
  const okTag = w.tag("ok-tag", w.maintainer);
  const result = await w.push({
    tag: "ok-tag",
    beforePush: () => {
      w.commit({ evil: "1\n" }, null, "unchecked");
      gitIn(w.repo, ["tag", "-f", "ok-tag"]);
    },
  });
  assert.equal(result.problem, null);
  assert.deepEqual(w.refs(), { "refs/heads/main": checked, "refs/tags/ok-tag": okTag });
});

test("a repair replaces main only from the expected head, over the last good commit, with a signed checkpoint", async () => {
  const w = world();
  const lastGood = w.root;
  const hostile = path.join(w.dir, "hostile");
  gitIn(w.dir, ["clone", "-q", w.remote, hostile]);
  fs.writeFileSync(path.join(hostile, "evil"), "1\n");
  gitIn(hostile, ["add", "-A"]);
  gitIn(hostile, ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${w.maintainer.private}`, "commit", "-q", "-S", "-m", "hostile"]);
  gitIn(hostile, ["push", "-q", "origin", "main"]);
  const bad = gitIn(hostile, ["rev-parse", "HEAD"]);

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
  assert.deepEqual(w.refs(), { "refs/heads/main": gitIn(w.repo, ["rev-parse", "HEAD"]), "refs/tags/repair-1": repairTag });
});

test("the command line: usage errors exit 2; a refusal says why and exits 1", async () => {
  const w = world();
  const run = async (argv: string[]) => {
    const [out, err] = [[] as string[], [] as string[]];
    const exit = await main(argv, { out: (t) => void out.push(t), err: (t) => void err.push(t) }, w.dir, passing);
    return { exit, out: out.join(""), err: err.join("") };
  };
  assert.equal((await run(["--repo", w.repo, "--root", w.root])).exit, 2, "no --url");
  assert.equal((await run(["--repo", w.repo, "--url", w.remote, "--root", w.root, "--repair"])).exit, 2);
  assert.equal((await run(["--repo", w.repo, "--url", w.remote, "--root", w.root, "--github", "bmjcoding/blacksand"])).exit, 2, "--github needs --github-id");
  w.commit({ "good.md": "1\n" }, w.maintainer, "good");
  const pushed = await run(["--repo", w.repo, "--url", w.remote, "--root", w.root]);
  assert.equal(pushed.exit, 0, pushed.err);
  assert.match(pushed.out, /main read back exactly/);
});
