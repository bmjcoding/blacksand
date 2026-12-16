// scripts/land-pr.ts on real signed repositories: Option A local `--no-ff` PR
// landings under a hardware YubiKey final gate. Proves:
//   - a PR branch signed by a separate day-to-day key (not in .allowed_signers)
//     with DCO sign-offs lands cleanly onto `main` via a maintainer-signed merge
//     commit, passes verifyHistory (--first-parent), and pushes to main while
//     leaving unrelated remote feature branches untouched;
//   - unsigned PR commits, missing DCO sign-offs, PR commits signed with a
//     hardware key in .allowed_signers (two-key custody violation), non-rebased
//     PR branches, and accidental merge signing with the day-to-day key are all
//     refused, with the caller's checkout untouched;
//   - with --pin-file, a stand-in signing program that asks for a YubiKey PIN with
//     ssh-keygen's own prompt gets it through scripts/askpass-pin.sh, once, and the
//     file is gone after signing, whether it signed or not;
//   - a rolled-back or forged main, a PR head with an invalid pin, and a PR head
//     that moved are refused before anything is signed, and a temporary worktree
//     that can't be removed loses only its own registration. Deep: signed histories.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, key, scratch, signersLine, type Key } from "./git-fixtures.ts";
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

  // Landing left the caller's checkout where it was; check what was pushed by checking it out.
  assert.equal(gitIn(w.repo, ["rev-parse", "HEAD"]), w.root);
  gitIn(w.repo, ["checkout", "-q", "--detach", res.mergeCommit]);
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

  // Merge commit accidentally signed with 1Password key -> refused, nothing kept, checkout untouched
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/wrong-merge-key"]);
    w.commit({ "a.txt": "1\n" }, w.onepw, "Good PR");
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const res = await landPr({ repo: w.repo, root: w.root, branch: "feat/wrong-merge-key", signingKey: w.onepw.private, noPush: true, pinCheck: null });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /failed verification, so nothing was pushed/);
    assert.equal(gitIn(w.repo, ["rev-parse", "HEAD"]), w.root, "the checkout's main never moved");
    assert.equal(gitIn(w.repo, ["status", "--porcelain"]), "", "no merge left in progress");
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

test("--pin-file hands the PIN to the signing program through the askpass helper with no terminal, once, and the file is gone after signing", async () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/pin"]);
  const prHead = w.commit({ "pin.txt": "ok\n" }, w.onepw, "PIN landing");
  gitIn(w.repo, ["checkout", "-q", "main"]);

  // Stands in for ssh-keygen with a YubiKey: asks SSH_ASKPASS for the PIN with ssh-keygen's prompt (a
  // test key can't be made to ask for a FIDO PIN), checks the touch notice gets no answer and a second
  // PIN prompt gets nothing, then signs with the plain test key.
  const program = path.join(w.dir, "sk-ssh-keygen");
  fs.writeFileSync(program, `#!/bin/sh
set -eu
[ "\${SSH_ASKPASS_REQUIRE-}" = force ] || { echo "askpass isn't forced" >&2; exit 1; }
notice=$(SSH_ASKPASS_PROMPT=none "$SSH_ASKPASS" "Confirm user presence for key ED25519-SK SHA256:test")
[ -z "$notice" ] || { echo "the touch notice got an answer" >&2; exit 1; }
pin=$("$SSH_ASKPASS" "Enter PIN for ED25519-SK key SHA256:test: ") || { echo "no PIN" >&2; exit 1; }
[ "$pin" = 271828 ] || { echo "wrong PIN" >&2; exit 1; }
if "$SSH_ASKPASS" "Enter PIN for ED25519-SK key SHA256:test: " >/dev/null 2>&1; then echo "the PIN was readable twice" >&2; exit 1; fi
exec ssh-keygen "$@"
`, { mode: 0o755 });
  const pinAt = (pin: string) => {
    const file = path.join(w.dir, `pin-${pin}`);
    fs.writeFileSync(file, `${pin}\n`, { mode: 0o600 });
    return file;
  };
  const land = (pinFile: string, report: (line: string) => void) =>
    landPr({ repo: w.repo, url: w.remote, root: w.root, branch: "feat/pin", signingKey: w.yubikey.private, sshProgram: program, interactive: false, pinFile, pinCheck: passing, report });

  // A wrong PIN: signing fails, nothing lands, and the file is gone all the same.
  const wrong = pinAt("000000");
  const refused = await land(wrong, () => {});
  assert.equal(refused.landed, false);
  assert.match(refused.problem ?? "", /signing merge commit failed: .*wrong PIN/);
  assert.equal(fs.existsSync(wrong), false);
  assert.equal(remoteRefs(w.repo, w.remote).get("refs/heads/main"), w.root);

  const right = pinAt("271828");
  const lines: string[] = [];
  const res = await land(right, (line) => lines.push(line));
  assert.equal(res.problem, null);
  assert.equal(res.pushed, true);
  assert.equal(res.prHead, prHead);
  assert.equal(fs.existsSync(right), false, "the PIN file is one-use");
  assert.ok(lines.includes("touch your YubiKey when it blinks"), lines.join("\n"));
  assert.doesNotMatch(lines.join("\n") + JSON.stringify(res), /271828/, "the PIN appears in no report or result");
  assert.equal(remoteRefs(w.repo, w.remote).get("refs/heads/main"), res.mergeCommit);
});

test("refuses before signing: a remote main rolled back to an older signed main, a forged main, a PR head with an invalid pin, and a PR head that moved", async () => {
  const signedNothing = (lines: string[]) => assert.ok(!lines.some((line) => line.startsWith("signing merge commit")), lines.join("\n"));

  // Rollback: main moved on (a key rotation, a security fix), then the remote serves the older main again,
  // with a PR built on it. Every commit is genuine; only the clone's own main shows what was dropped.
  {
    const w = world();
    const fix = w.commit({ "SECURITY.txt": "fixed\n" }, w.yubikey, "Security fix");
    gitIn(w.repo, ["push", "-q", w.remote, `${fix}:refs/heads/main`]);
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/old", w.root]);
    const prHead = w.commit({ "a.txt": "1\n" }, w.onepw, "Built on the old main");
    gitIn(w.repo, ["push", "-q", w.remote, `${prHead}:refs/pull/7/head`]);
    gitIn(w.repo, ["checkout", "-q", "main"]);
    gitIn(w.remote, ["update-ref", "refs/heads/main", w.root]);
    const lines: string[] = [];
    const res = await landPr({ repo: w.repo, url: w.remote, root: w.root, pr: 7, signingKey: w.yubikey.private, pinCheck: passing, report: (line) => lines.push(line) });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /refs\/heads\/main \(.+\) isn't in the history of .+ main would roll back or diverge, so nothing was signed/);
    signedNothing(lines);
    assert.equal(remoteRefs(w.repo, w.remote).get("refs/heads/main"), w.root);
  }

  // Forged main: a commit on the genuine root, signed with a day-to-day key, listing that key as the maintainer.
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "forged"]);
    const forged = w.commit({ ".allowed_signers": `${signersLine("blacksand-maintainer", w.onepw)}\n` }, w.onepw, "Forged main");
    const prHead = w.commit({ "a.txt": "1\n" }, w.onepw, "PR on the forged main");
    gitIn(w.repo, ["push", "-q", w.remote, `${forged}:refs/heads/main`, `${prHead}:refs/pull/8/head`]);
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const lines: string[] = [];
    const res = await landPr({ repo: w.repo, url: w.remote, root: w.root, pr: 8, signingKey: w.onepw.private, pinCheck: passing, report: (line) => lines.push(line) });
    assert.equal(res.landed, false);
    assert.match(res.problem ?? "", /isn't a verified main, so nothing was signed/);
    signedNothing(lines);
  }

  // A PR head whose pin.json isn't a valid pin.
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/bad-pin"]);
    w.commit({ [PIN_FILE]: "{}\n" }, w.onepw, "Break the pin");
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const lines: string[] = [];
    const res = await landPr({ repo: w.repo, root: w.root, branch: "feat/bad-pin", signingKey: w.yubikey.private, noPush: true, pinCheck: null, report: (line) => lines.push(line) });
    assert.match(res.problem ?? "", /isn't a valid pin/);
    signedNothing(lines);
  }

  // A PR head that moved after the caller checked it.
  {
    const w = world();
    gitIn(w.repo, ["checkout", "-q", "-b", "feat/moved"]);
    const checked = w.commit({ "a.txt": "1\n" }, w.onepw, "Checked");
    const moved = w.commit({ "a.txt": "2\n" }, w.onepw, "Pushed after the check");
    gitIn(w.repo, ["push", "-q", w.remote, `${moved}:refs/pull/9/head`]);
    gitIn(w.repo, ["checkout", "-q", "main"]);
    const lines: string[] = [];
    const res = await landPr({ repo: w.repo, url: w.remote, root: w.root, pr: 9, expectPrHead: checked, signingKey: w.yubikey.private, pinCheck: passing, report: (line) => lines.push(line) });
    assert.match(res.problem ?? "", /not .+ as checked; it moved/);
    signedNothing(lines);
  }
});

test("a temporary worktree that can't be removed loses only its own registration; an unrelated worktree with a missing folder keeps its", async () => {
  const w = world();
  const gone = path.join(w.dir, "gone");
  gitIn(w.repo, ["worktree", "add", "-q", "--detach", gone, w.root]);
  fs.rmSync(gone, { recursive: true, force: true });
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/stuck"]);
  w.commit({ "a.txt": "1\n" }, w.onepw, "Stuck");
  gitIn(w.repo, ["checkout", "-q", "main"]);

  // Once the merge is signed and checked, break the temporary worktree's .git file, so `git worktree remove`
  // refuses it (a missing folder wouldn't do: git removes that registration itself).
  const res = await landPr({
    repo: w.repo, root: w.root, branch: "feat/stuck", signingKey: w.yubikey.private, noPush: true, pinCheck: null,
    report: (line) => {
      if (!line.startsWith("signed and checked")) return;
      const temp = gitIn(w.repo, ["worktree", "list", "--porcelain"]).split("\n").find((entry) => entry.startsWith("worktree ") && entry.includes("blacksand-merge-"));
      assert.ok(temp, "the temporary worktree is registered while it's used");
      fs.writeFileSync(path.join(temp.slice("worktree ".length), ".git"), "gitdir: /nonexistent\n");
    },
  });
  assert.equal(res.problem, null);
  const listed = gitIn(w.repo, ["worktree", "list", "--porcelain"]);
  assert.ok(listed.split("\n").includes(`worktree ${gone}`), `the unrelated worktree is still registered:\n${listed}`);
  assert.ok(!listed.includes("blacksand-merge-"), `the temporary worktree isn't:\n${listed}`);
  assert.deepEqual(fs.readdirSync(path.join(w.repo, ".git", "worktrees")), ["gone"]);
});
