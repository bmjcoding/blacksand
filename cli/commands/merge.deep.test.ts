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

test("blacksand merge deletes both the remote and local feature branch after pushing main, while leaving unrelated branches alone", async () => {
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

  // Run `merge` directly from the feature branch (passing explicit target + local mirror).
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

  // Local repo is on main and local + remote-tracking refs for feat/cleanup-demo are gone.
  assert.equal(gitIn(w.repo, ["symbolic-ref", "--short", "HEAD"]), "main");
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

  const cleaned = cleanupMergedBranch({ repo: w.repo, url: w.remote, prHead, branchName: "feat/already-deleted" });
  assert.deepEqual(cleaned.warnings, []);
  assert.equal(cleaned.localDeleted, true);
  const tracking = gitIn(w.repo, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]).split("\n");
  assert.ok(!tracking.includes("origin/feat/already-deleted"), `stale tracking ref left behind: ${tracking.join(", ")}`);
});
