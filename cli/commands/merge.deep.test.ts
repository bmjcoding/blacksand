// End-to-end tests for `blacksand merge` branch cleanup on real signed git repos.
// Deep: generates SSH keys and signed git histories.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, key, scratch, signersLine, type Key } from "../../scripts/git-fixtures.ts";
import { remoteRefs } from "../../scripts/push-main.ts";
import { fakeClock } from "../../src/core/clock.ts";
import type { Context } from "../../src/core/command.ts";
import { runCli } from "../cli.ts";
import { cleanupMergedBranch } from "./merge.ts";

after(cleanup);

const PIN_FILE = "tooling/blacksand-t3/pin.json";
const PIN = `${JSON.stringify({ version: 1, channels: { nightly: { ref: "v0.1.17-nightly.20261212.6120", sha: "a".repeat(40), evaluatedAt: "2026-12-12T00:00:00.000Z", leftOut: [] } } }, null, 2)}\n`;
const AUTHOR = "Bailey <bailey@example.com>";

function gitIn(cwd: string, args: string[], who = AUTHOR) {
  const [name, email] = [who.slice(0, who.indexOf(" <")), who.slice(who.indexOf("<") + 1, -1)];
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    LANG: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
  const ran = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8", env });
  assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
}

function world() {
  const dir = scratch("cli-merge");
  const yubikey = key(dir, "yubikey");
  const recovery = key(dir, "recovery");
  const onepw = key(dir, "onepassword");
  const remote = path.join(dir, "remote.git");
  gitIn(dir, ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = path.join(dir, "work");
  gitIn(dir, ["init", "-q", "-b", "main", repo]);
  gitIn(repo, ["remote", "add", "origin", remote]);

  const commit = (files: Record<string, string>, by: Key, message: string) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    gitIn(repo, ["add", "-A"]);
    const msg = `${message}\n\nSigned-off-by: ${AUTHOR}`;
    gitIn(repo, ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${by.private}`, "commit", "-S", "-q", "--allow-empty", "-m", msg]);
    return gitIn(repo, ["rev-parse", "HEAD"]);
  };

  const root = commit({ ".allowed_signers": `${signersLine("blacksand-maintainer", yubikey)}\n${signersLine("blacksand-recovery", recovery)}\n`, [PIN_FILE]: PIN, "README.md": "hello\n" }, yubikey, "Genesis");
  gitIn(repo, ["push", "-q", "-u", "origin", "main"]);
  return { dir, yubikey, recovery, onepw, remote, repo, root, commit };
}

async function runMerge(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = (json: boolean): Context => ({
    json,
    io: { out: (text) => void out.push(text), err: (text) => void err.push(text) },
    clock: fakeClock(),
    run: () => ({ status: 0, signal: null }),
  });
  const exit = await runCli(["merge", ...argv], ctx);
  return { exit, out: out.join(""), err: err.join("") };
}

test("blacksand merge lands from a dirty checkout on another branch while main is checked out in another worktree, leaves the checkout alone, and deletes the merged branches", async () => {
  const w = world();
  // Create an unrelated branch that must stay intact.
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/unrelated"]);
  const unrelatedHead = w.commit({ "other.txt": "keep\n" }, w.onepw, "Unrelated");
  gitIn(w.repo, ["push", "-q", "origin", "feat/unrelated"]);

  // Create and push the branch we will merge.
  gitIn(w.repo, ["checkout", "-q", "main"]);
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/cleanup-demo"]);
  const prHead = w.commit({ "feature.txt": "ok\n" }, w.onepw, "Add feature");
  gitIn(w.repo, ["push", "-q", "-u", "origin", "feat/cleanup-demo"]);

  // The caller's checkout: on feat/unrelated with edits and an untracked file, and main
  // checked out in a second worktree (so git would refuse to check main out here).
  gitIn(w.repo, ["checkout", "-q", "feat/unrelated"]);
  const mainTree = path.join(w.dir, "main-tree");
  gitIn(w.repo, ["worktree", "add", "-q", mainTree, "main"]);
  fs.writeFileSync(path.join(w.repo, "other.txt"), "edited, not committed\n");
  fs.writeFileSync(path.join(w.repo, "scratch.txt"), "untracked\n");
  const statusBefore = gitIn(w.repo, ["status", "--porcelain", "--untracked-files=all"]);
  const worktreesBefore = gitIn(w.repo, ["worktree", "list", "--porcelain"]);

  const res = await runMerge(
    "feat/cleanup-demo",
    "--repo", w.repo,
    "--url", w.remote,
    "--root", w.root,
    "--signing-key", w.yubikey.private,
    "--ssh-program", "ssh-keygen",
    "--no-pin-check",
    "--json",
  );
  assert.equal(res.exit, 0, `${res.out}\n${res.err}`);
  const payload = JSON.parse(res.out);
  assert.equal(payload.ok, true);
  assert.equal(payload.landed, true);
  assert.equal(payload.pushed, true);
  assert.equal(payload.prHead, prHead);
  assert.deepEqual(payload.cleanup, { remoteDeleted: true, localDeleted: true, warnings: [] });
  const parents = gitIn(w.repo, ["rev-list", "--parents", "-n", "1", payload.mergeCommit]).split(" ").slice(1);
  assert.deepEqual(parents, [w.root, prHead]);

  // The caller's checkout, its edits, local main and the other worktree are exactly as they were;
  // the temporary worktree is gone.
  assert.equal(gitIn(w.repo, ["symbolic-ref", "--short", "HEAD"]), "feat/unrelated");
  assert.equal(gitIn(w.repo, ["rev-parse", "HEAD"]), unrelatedHead);
  assert.equal(gitIn(w.repo, ["status", "--porcelain", "--untracked-files=all"]), statusBefore);
  assert.equal(fs.readFileSync(path.join(w.repo, "other.txt"), "utf8"), "edited, not committed\n");
  assert.equal(gitIn(w.repo, ["rev-parse", "refs/heads/main"]), w.root, "local main isn't moved");
  assert.equal(gitIn(mainTree, ["rev-parse", "HEAD"]), w.root);
  assert.equal(gitIn(mainTree, ["status", "--porcelain", "--untracked-files=all"]), "");
  assert.equal(gitIn(w.repo, ["worktree", "list", "--porcelain"]), worktreesBefore);

  const localBranches = gitIn(w.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n");
  assert.ok(!localBranches.includes("feat/cleanup-demo"), `local branch still present: ${localBranches.join(", ")}`);
  assert.ok(localBranches.includes("feat/unrelated"));

  const remoteTracking = gitIn(w.repo, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]).split("\n");
  assert.ok(!remoteTracking.includes("origin/feat/cleanup-demo"), `remote-tracking ref still present: ${remoteTracking.join(", ")}`);

  // Remote mirror has main updated, feat/cleanup-demo deleted, and feat/unrelated untouched.
  const refs = Object.fromEntries(remoteRefs(w.repo, w.remote));
  assert.equal(refs["refs/heads/main"], payload.mergeCommit);
  assert.equal(refs["refs/heads/feat/cleanup-demo"], undefined);
  assert.equal(refs["refs/heads/feat/unrelated"], unrelatedHead);
});

test("blacksand merge run from the feature branch itself lands it and keeps the checked-out local branch with a warning", async () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/here"]);
  const prHead = w.commit({ "here.txt": "ok\n" }, w.onepw, "Land from here");
  gitIn(w.repo, ["push", "-q", "-u", "origin", "feat/here"]);

  const res = await runMerge("feat/here", "--repo", w.repo, "--url", w.remote, "--root", w.root, "--signing-key", w.yubikey.private, "--ssh-program", "ssh-keygen", "--no-pin-check", "--json");
  assert.equal(res.exit, 0, `${res.out}\n${res.err}`);
  const payload = JSON.parse(res.out);
  assert.equal(payload.pushed, true);
  assert.equal(payload.cleanup.remoteDeleted, true);
  assert.equal(payload.cleanup.localDeleted, false);
  assert.match(payload.cleanup.warnings.join("\n"), /kept local branch feat\/here: a worktree has it checked out/);
  assert.equal(gitIn(w.repo, ["symbolic-ref", "--short", "HEAD"]), "feat/here");
  assert.equal(gitIn(w.repo, ["rev-parse", "HEAD"]), prHead);
});

test("blacksand merge --no-push signs and verifies the merge without moving any ref", async () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/dry"]);
  const prHead = w.commit({ "dry.txt": "ok\n" }, w.onepw, "Dry run");
  const refsBefore = gitIn(w.repo, ["for-each-ref", "--format=%(refname) %(objectname)"]);

  const res = await runMerge("feat/dry", "--no-push", "--repo", w.repo, "--url", w.remote, "--root", w.root, "--signing-key", w.yubikey.private, "--ssh-program", "ssh-keygen", "--no-pin-check", "--json");
  assert.equal(res.exit, 0, `${res.out}\n${res.err}`);
  const payload = JSON.parse(res.out);
  assert.equal(payload.landed, true);
  assert.equal(payload.pushed, false);
  assert.deepEqual(gitIn(w.repo, ["rev-list", "--parents", "-n", "1", payload.mergeCommit]).split(" ").slice(1), [w.root, prHead]);
  assert.equal(gitIn(w.repo, ["for-each-ref", "--format=%(refname) %(objectname)"]), refsBefore, "no local ref moved");
  assert.equal(remoteRefs(w.repo, w.remote).get("refs/heads/main"), w.root, "nothing was pushed");
});

test("blacksand merge --keep-branch preserves both remote and local feature branches", async () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/keep-me"]);
  const prHead = w.commit({ "keep.txt": "yes\n" }, w.onepw, "Keep branch");
  gitIn(w.repo, ["push", "-q", "-u", "origin", "feat/keep-me"]);

  const res = await runMerge(
    "feat/keep-me",
    "--keep-branch",
    "--repo", w.repo,
    "--url", w.remote,
    "--root", w.root,
    "--signing-key", w.yubikey.private,
    "--ssh-program", "ssh-keygen",
    "--no-pin-check",
    "--json",
  );
  assert.equal(res.exit, 0, `${res.out}\n${res.err}`);
  const payload = JSON.parse(res.out);
  assert.deepEqual(payload.cleanup, { remoteDeleted: false, localDeleted: false, warnings: [] });

  const refs = Object.fromEntries(remoteRefs(w.repo, w.remote));
  assert.equal(refs["refs/heads/feat/keep-me"], prHead);
  const localBranches = gitIn(w.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n");
  assert.ok(localBranches.includes("feat/keep-me"));
});

test("cleanupMergedBranch refuses to delete a remote branch that moved past prHead and skips cross-repo PRs", () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/raced"]);
  const mergedHead = w.commit({ "a.txt": "1\n" }, w.onepw, "First");
  const newerHead = w.commit({ "b.txt": "2\n" }, w.onepw, "Concurrent push");
  gitIn(w.repo, ["push", "-q", "origin", "feat/raced"]);
  gitIn(w.repo, ["checkout", "-q", "main"]);

  // Remote moved ahead of mergedHead -> must keep remote branch and warn; safe `branch -d` also refuses unmerged local branch.
  const raced = cleanupMergedBranch({ repo: w.repo, url: w.remote, prHead: mergedHead, branchName: "feat/raced" });
  assert.equal(raced.remoteDeleted, false);
  assert.equal(raced.localDeleted, false);
  assert.ok(raced.warnings.some((msg) => msg.includes("kept remote branch feat/raced: moved to")));
  assert.equal(remoteRefs(w.repo, w.remote).get("refs/heads/feat/raced"), newerHead);

  // Cross-repo (fork) PR -> never touch branches in this repo.
  const cross = cleanupMergedBranch({ repo: w.repo, url: w.remote, prHead: newerHead, branchName: "feat/raced", isCrossRepository: true });
  assert.deepEqual(cross, { remoteDeleted: false, localDeleted: false, warnings: [] });
  assert.equal(remoteRefs(w.repo, w.remote).get("refs/heads/feat/raced"), newerHead);
});

test("cleanupMergedBranch prunes origin tracking ref and deletes local branch cleanly when remote was already deleted", async () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/already-deleted"]);
  const prHead = w.commit({ "already.txt": "ok\n" }, w.onepw, "Already deleted remotely");
  gitIn(w.repo, ["push", "-q", "-u", "origin", "feat/already-deleted"]);

  // Land with --keep-branch first, then simulate GitHub's delete_branch_on_merge deleting remote directly.
  const res = await runMerge(
    "feat/already-deleted",
    "--keep-branch",
    "--repo", w.repo,
    "--url", w.remote,
    "--root", w.root,
    "--signing-key", w.yubikey.private,
    "--ssh-program", "ssh-keygen",
    "--no-pin-check",
    "--json",
  );
  assert.equal(res.exit, 0, `${res.out}\n${res.err}`);
  gitIn(w.remote, ["update-ref", "-d", "refs/heads/feat/already-deleted"]);
  // Landing left the checkout on the feature branch; a checked-out branch is never deleted, so move off it.
  assert.equal(gitIn(w.repo, ["symbolic-ref", "--short", "HEAD"]), "feat/already-deleted");
  gitIn(w.repo, ["checkout", "-q", "main"]);

  const cleaned = cleanupMergedBranch({ repo: w.repo, url: w.remote, prHead, branchName: "feat/already-deleted" });
  assert.deepEqual(cleaned.warnings, []);
  assert.equal(cleaned.localDeleted, true);
  const tracking = gitIn(w.repo, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]).split("\n");
  assert.ok(!tracking.includes("origin/feat/already-deleted"), `stale tracking ref left behind: ${tracking.join(", ")}`);
});

function gitTry(cwd: string, args: string[]) {
  const env = { PATH: process.env.PATH, HOME: cwd, LANG: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Bailey", GIT_AUTHOR_EMAIL: "bailey@example.com", GIT_COMMITTER_NAME: "Bailey", GIT_COMMITTER_EMAIL: "bailey@example.com" };
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { encoding: "utf8", env });
}

test("cleanupMergedBranch keeps a local branch a paused rebase in another worktree uses, and deletes its tracking settings with it once it's free", () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/rebasing"]);
  const prHead = w.commit({ "r.txt": "1\n" }, w.onepw, "Rebasing");
  gitIn(w.repo, ["push", "-q", "-u", "origin", "feat/rebasing"]);
  gitIn(w.repo, ["checkout", "-q", "main"]);
  const other = path.join(w.dir, "other");
  gitIn(w.repo, ["worktree", "add", "-q", other, "feat/rebasing"]);
  // The rebase replays the commit, then its exec fails and it stops, with HEAD detached in that worktree.
  assert.notEqual(gitTry(other, ["rebase", "--force-rebase", "--exec", "false", w.root]).status, 0);
  assert.ok(!gitIn(w.repo, ["worktree", "list", "--porcelain"]).includes("branch refs/heads/feat/rebasing"), "the listing shows only a detached HEAD");

  const kept = cleanupMergedBranch({ repo: w.repo, url: w.remote, prHead, branchName: "feat/rebasing" });
  assert.equal(kept.localDeleted, false);
  assert.match(kept.warnings.join("\n"), /kept local branch feat\/rebasing: a paused rebase in a worktree uses it/);
  assert.equal(gitIn(w.repo, ["rev-parse", "refs/heads/feat/rebasing"]), prHead);

  gitIn(other, ["rebase", "--abort"]);
  gitIn(w.repo, ["worktree", "remove", other]);
  const freed = cleanupMergedBranch({ repo: w.repo, url: w.remote, prHead, branchName: "feat/rebasing" });
  assert.deepEqual(freed.warnings, []);
  assert.equal(freed.localDeleted, true);
  assert.equal(gitTry(w.repo, ["config", "--get-regexp", "^branch\\.feat/rebasing\\."]).stdout, "", "no tracking settings left behind");
});

test("cleanupMergedBranch deletes the tracking ref only if it's still what it was before the remote branch was deleted", () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/tracked"]);
  const prHead = w.commit({ "t.txt": "1\n" }, w.onepw, "Tracked");
  gitIn(w.repo, ["push", "-q", "-u", "origin", "feat/tracked"]);
  gitIn(w.repo, ["checkout", "-q", "main"]);
  const tracking = "refs/remotes/origin/feat/tracked";
  assert.equal(gitIn(w.repo, ["rev-parse", tracking]), prHead);

  // A fetch moves the tracking ref on just as the remote branch is deleted.
  const res = cleanupMergedBranch({
    repo: w.repo, url: w.remote, prHead, branchName: "feat/tracked",
    report: (line) => {
      if (line === "deleted remote branch feat/tracked") gitIn(w.repo, ["update-ref", tracking, w.root]);
    },
  });
  assert.equal(res.remoteDeleted, true);
  assert.equal(gitIn(w.repo, ["rev-parse", tracking]), w.root, "the moved tracking ref is kept");
});

test("blacksand merge --json prints the YubiKey touch notice on stderr before signing, keeps stdout one JSON document, and resolves relative --ssh-program and --pin-file paths", async () => {
  const w = world();
  gitIn(w.repo, ["checkout", "-q", "-b", "feat/json"]);
  const prHead = w.commit({ "j.txt": "1\n" }, w.onepw, "JSON landing");
  gitIn(w.repo, ["checkout", "-q", "main"]);
  // Stands in for ssh-keygen with a YubiKey: asks SSH_ASKPASS for the PIN with ssh-keygen's prompt, then signs with the test key.
  fs.writeFileSync(path.join(w.dir, "sk-ssh-keygen"), `#!/bin/sh
set -eu
pin=$("$SSH_ASKPASS" "Enter PIN for ED25519-SK key SHA256:test: ")
[ "$pin" = 271828 ] || { echo "wrong PIN" >&2; exit 1; }
exec ssh-keygen "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(w.dir, "pin"), "271828\n", { mode: 0o600 });

  const before = process.cwd();
  process.chdir(w.dir);
  let res;
  try {
    res = await runMerge("feat/json", "--no-push", "--json", "--repo", w.repo, "--url", w.remote, "--root", w.root, "--signing-key", w.yubikey.private, "--ssh-program", "./sk-ssh-keygen", "--pin-file", "./pin", "--no-pin-check");
  } finally {
    process.chdir(before);
  }
  assert.equal(res.exit, 0, `${res.out}\n${res.err}`);
  const payload = JSON.parse(res.out);
  assert.equal(payload.landed, true);
  assert.equal(payload.prHead, prHead);
  assert.equal(res.err, "touch your YubiKey when it blinks\n");
  assert.equal(fs.existsSync(path.join(w.dir, "pin")), false);
});
