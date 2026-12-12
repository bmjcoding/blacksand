// scripts/land-pr.ts on real signed repositories: Option A local `--no-ff` PR
// landings under a hardware YubiKey final gate. Proves:
//   - a PR branch signed by a separate day-to-day key (not in .allowed_signers)
//     with DCO sign-offs lands cleanly onto `main` via a maintainer-signed merge
//     commit, passes verifyHistory (--first-parent), and pushes to main while
//     leaving unrelated remote feature branches untouched;
//   - unsigned PR commits, missing DCO sign-offs, PR commits signed with a
//     hardware key in .allowed_signers (two-key custody violation), non-rebased
//     PR branches, and accidental merge signing with the day-to-day key are all
//     refused (and rolled back cleanly). Deep: signed histories.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, key, scratch, signersLine, type Key } from "../ci/test/fixtures.ts";
import { landPr } from "./land-pr.ts";
import { remoteRefs } from "./push-main.ts";
import { verifyHistory, type PinCheck } from "./verify-history.ts";

after(cleanup);

const PIN_FILE = "tooling/blacksand-t3/pin.json";
const PIN = `${JSON.stringify({ version: 1, channels: { nightly: { ref: "v0.1.16-nightly.20261211.6081", sha: "a".repeat(40), evaluatedAt: "2026-12-11T00:00:00.000Z", leftOut: [] } } }, null, 2)}\n`;
const AUTHOR = "Bailey <bailey@example.com>";
const passing: PinCheck = async () => null;

function gitIn(cwd: string, args: string[], who = AUTHOR) {
  const [name, email] = [who.slice(0, who.indexOf(" <")), who.slice(who.indexOf("<") + 1, -1)];
  const env = { PATH: process.env.PATH, HOME: cwd, LANG: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  const ran = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8", env });
  assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
}

function world() {
  const dir = scratch("land-pr");
  const yubikey = key(dir, "yubikey");
  const recovery = key(dir, "recovery");
  const onepw = key(dir, "onepassword");
  const remote = path.join(dir, "remote.git");
  gitIn(dir, ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = path.join(dir, "work");
  gitIn(dir, ["init", "-q", "-b", "main", repo]);

  const commit = (files: Record<string, string>, by: Key | null, message: string, signoff = true) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    gitIn(repo, ["add", "-A"]);
    const msg = signoff ? `${message}\n\nSigned-off-by: ${AUTHOR}` : message;
    gitIn(repo, [...(by ? ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${by.private}`, "commit", "-S"] : ["commit", "--no-gpg-sign"]), "-q", "--allow-empty", "-m", msg]);
    return gitIn(repo, ["rev-parse", "HEAD"]);
  };

  const root = commit({ ".allowed_signers": `${signersLine("blacksand-maintainer", yubikey)}\n${signersLine("blacksand-recovery", recovery)}\n`, [PIN_FILE]: PIN, "README.md": "hello\n" }, yubikey, "Genesis");
  gitIn(repo, ["push", "-q", remote, `${root}:refs/heads/main`]);
  return { dir, yubikey, recovery, onepw, remote, repo, root, commit };
}

test("lands a 1Password-signed PR branch via a YubiKey-signed --no-ff merge commit and preserves remote branches", async () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/demo"]);
  const prHead = w.commit({ "feature.txt": "ok\n" }, w.onepw, "Add feature");
  gitIn(w.repo, ["push", "-q", w.remote, `${prHead}:refs/heads/feat/demo`, `${prHead}:refs/pull/42/head`]);
  gitIn(w.repo, ["checkout", "-q", "main"]);

  const res = await landPr({ repo: w.repo, url: w.remote, root: w.root, pr: 42, signingKey: w.yubikey.private, pinCheck: passing });
  assert.equal(res.problem, null);
  assert.equal(res.landed, true);
  assert.equal(res.pushed, true);
  assert.equal(res.prHead, prHead);
  assert.ok(res.mergeCommit);

  const parents = gitIn(w.repo, ["rev-list", "--parents", "-n", "1", res.mergeCommit]).split(" ").slice(1);
  assert.deepEqual(parents, [w.root, prHead], "true --no-ff merge commit");
  const refs = Object.fromEntries(remoteRefs(w.repo, w.remote));
  assert.equal(refs["refs/heads/main"], res.mergeCommit);
  assert.equal(refs["refs/heads/feat/demo"], prHead, "other remote branches stay intact");

  const verified = await verifyHistory({ repo: w.repo, root: w.root, expectHead: res.mergeCommit, pinCheck: null });
  assert.equal(verified.result, "passed", JSON.stringify(verified.checks));
});

test("refuses unsigned PR commits, missing DCO, YubiKey-signed PR commits, stale base, and wrong merge signing key", async () => {
  // Unsigned PR commit
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/unsigned"]);
    w.commit({ "a.txt": "1\n" }, null, "Unsigned");
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const res = await landPr({ repo: w.repo, root: w.root, branch: "feat/unsigned", signingKey: w.yubikey.private, noPush: true, pinCheck: null });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /is unsigned/);
  }

  // Missing DCO sign-off
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/no-dco"]);
    w.commit({ "a.txt": "1\n" }, w.onepw, "No sign-off", false);
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const res = await landPr({ repo: w.repo, root: w.root, branch: "feat/no-dco", signingKey: w.yubikey.private, noPush: true, pinCheck: null });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /no Signed-off-by trailer/);
  }

  // Two-key custody violation: PR branch commit signed with YubiKey in .allowed_signers
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/yubikey-on-branch"]);
    w.commit({ "a.txt": "1\n" }, w.yubikey, "Oops signed PR with YubiKey");
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const res = await landPr({ repo: w.repo, root: w.root, branch: "feat/yubikey-on-branch", signingKey: w.yubikey.private, noPush: true, pinCheck: null });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /signed with hardware key blacksand-maintainer/);
  }

  // Merge commit accidentally signed with 1Password key -> refused AND rolled back to base
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/wrong-merge-key"]);
    w.commit({ "a.txt": "1\n" }, w.onepw, "Good PR");
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const res = await landPr({ repo: w.repo, root: w.root, branch: "feat/wrong-merge-key", signingKey: w.onepw.private, noPush: true, pinCheck: null });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /rolled back/);
    assert.equal(gitIn(w.repo, ["rev-parse", "HEAD"]), w.root, "main rolled back cleanly");
  }

  // Stale base (main advanced after PR branched)
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/stale"]);
    w.commit({ "a.txt": "1\n" }, w.onepw, "PR commit");
    gitIn(w.repo, ["checkout", "-q", "main"]);
    w.commit({ "b.txt": "2\n" }, w.yubikey, "Main moved");
    const res = await landPr({ repo: w.repo, root: w.root, branch: "feat/stale", signingKey: w.yubikey.private, noPush: true, pinCheck: null });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /not based on current main/);
  }
});
