import assert from "node:assert/strict";
import { test } from "node:test";

import { runCli } from "../cli.ts";
import type { Context } from "../../../src/core/command.ts";
import { fakeClock } from "../../../src/core/clock.ts";
import {
  defaultPushKey,
  defaultSigningKey,
  defaultSshProgram,
  expandHome,
  normalizePushUrl,
  shellQuote,
  withPushKeyEnv,
} from "./git-defaults.ts";
import { deletableBranchName, parseTarget } from "./merge.ts";

async function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = (json: boolean): Context => ({
    json,
    io: { out: (text) => void out.push(text), err: (text) => void err.push(text) },
    clock: fakeClock(),
    run: () => ({ status: 0, signal: null }),
  });
  const exit = await runCli(argv, ctx);
  return { exit, out: out.join(""), err: err.join("") };
}

test("parseTarget treats digits or #digits as a PR number and anything else as a branch ref", () => {
  assert.deepEqual(parseTarget("42"), { pr: 42, branch: null });
  assert.deepEqual(parseTarget("#42"), { pr: 42, branch: null });
  assert.deepEqual(parseTarget(" 7 "), { pr: 7, branch: null });
  assert.deepEqual(parseTarget("feat/branding-and-cli"), { pr: null, branch: "feat/branding-and-cli" });
  assert.deepEqual(parseTarget("pr-42"), { pr: null, branch: "pr-42" });
});

test("deletableBranchName strips refs/heads and origin/ prefixes and refuses main, HEAD, and raw SHAs", () => {
  assert.equal(deletableBranchName("feat/branding-and-cli"), "feat/branding-and-cli");
  assert.equal(deletableBranchName("origin/feat/branding-and-cli"), "feat/branding-and-cli");
  assert.equal(deletableBranchName("refs/heads/feat/foo"), "feat/foo");
  assert.equal(deletableBranchName("main"), null);
  assert.equal(deletableBranchName("origin/main"), null);
  assert.equal(deletableBranchName("refs/heads/main"), null);
  assert.equal(deletableBranchName("HEAD"), null);
  assert.equal(deletableBranchName("a".repeat(40)), null);
  assert.equal(deletableBranchName(null), null);
});

test("normalizePushUrl converts GitHub HTTPS and SSH URLs to canonical git@github.com SSH URLs and preserves absolute mirrors", () => {
  assert.equal(normalizePushUrl("https://github.com/owner/blacksand.git"), "git@github.com:owner/blacksand.git");
  assert.equal(normalizePushUrl("https://github.com/owner/blacksand"), "git@github.com:owner/blacksand.git");
  assert.equal(normalizePushUrl("https://github.com/owner/blacksand/"), "git@github.com:owner/blacksand.git");
  assert.equal(normalizePushUrl("git@github.com:owner/blacksand.git"), "git@github.com:owner/blacksand.git");
  assert.equal(normalizePushUrl("git@github.com:owner/blacksand"), "git@github.com:owner/blacksand.git");
  assert.equal(normalizePushUrl("ssh://git@github.com/owner/blacksand.git"), "git@github.com:owner/blacksand.git");
  assert.equal(normalizePushUrl("/tmp/blacksand-mirror.git"), "/tmp/blacksand-mirror.git");
  assert.equal(normalizePushUrl("https://example.com/owner/repo.git"), null);
  assert.equal(normalizePushUrl(""), null);
});

test("default key/program helpers honor environment overrides and fall back to expected local paths", () => {
  assert.equal(expandHome("~/foo", "/Users/alice"), "/Users/alice/foo");
  assert.equal(expandHome("~", "/Users/alice"), "/Users/alice");
  assert.equal(expandHome("/abs/path", "/Users/alice"), "/abs/path");

  assert.equal(defaultSigningKey({ BLACKSAND_MAINTAINER_KEY: "~/custom-key" }, "/Users/alice", () => false), "/Users/alice/custom-key");
  assert.equal(defaultSigningKey({}, "/Users/alice", (f) => f === "/Users/alice/.ssh/blacksand-maintainer"), "/Users/alice/.ssh/blacksand-maintainer");
  assert.equal(defaultSigningKey({}, "/Users/alice", () => false), null);

  assert.equal(defaultPushKey({ BLACKSAND_PUSH_KEY: "~/deploy.pub" }, "/Users/alice", () => false), "/Users/alice/deploy.pub");
  assert.equal(defaultPushKey({}, "/Users/alice", (f) => f === "/Users/alice/.ssh/blacksand-release-push.pub"), "/Users/alice/.ssh/blacksand-release-push.pub");
  assert.equal(defaultPushKey({}, "/Users/alice", () => false), null);

  assert.equal(defaultSshProgram({ BLACKSAND_SSH_PROGRAM: "/custom/ssh-keygen" }, "darwin", () => true), "/custom/ssh-keygen");
  assert.equal(defaultSshProgram({}, "darwin", (f) => f === "/opt/homebrew/bin/ssh-keygen"), "/opt/homebrew/bin/ssh-keygen");
  assert.equal(defaultSshProgram({}, "darwin", () => false), "ssh-keygen");
  assert.equal(defaultSshProgram({}, "linux", () => true), "ssh-keygen");
});

test("withPushKeyEnv sets GIT_SSH_COMMAND for the duration of the call and restores it afterward", async () => {
  const env: NodeJS.ProcessEnv = {};
  assert.equal(shellQuote("/tmp/it's a key.pub"), "'/tmp/it'\\''s a key.pub'");
  let seen: string | undefined;
  await withPushKeyEnv(
    "/Users/alice/.ssh/blacksand-release-push.pub",
    async () => {
      seen = env.GIT_SSH_COMMAND;
    },
    env,
    () => true,
  );
  assert.equal(seen, "ssh -i '/Users/alice/.ssh/blacksand-release-push.pub' -o IdentitiesOnly=yes");
  assert.equal(env.GIT_SSH_COMMAND, undefined);

  // Never clobbers an explicit GIT_SSH_COMMAND.
  const preset: NodeJS.ProcessEnv = { GIT_SSH_COMMAND: "ssh -i /other" };
  await withPushKeyEnv(
    "/Users/alice/.ssh/blacksand-release-push.pub",
    async () => {
      assert.equal(preset.GIT_SSH_COMMAND, "ssh -i /other");
    },
    preset,
    () => true,
  );
  assert.equal(preset.GIT_SSH_COMMAND, "ssh -i /other");
});

test("merge and push validate CLI arguments before touching git", async () => {
  for (const argv of [
    ["merge", "1", "2"],
    ["merge", "--pr", "1", "--branch", "feat/x"],
    ["merge", "1", "--pr", "1"],
    ["merge", "--pr", "not-a-number"],
    ["merge", "1", "--root", "short"],
    ["merge", "--unknown-flag"],
    ["push", "--tag", "../bad"],
    ["push", "--tag-object", "short"],
    ["push", "--root", "short"],
    ["push", "--github-id", "abc"],
    ["push", "--unknown-flag"],
  ]) {
    const r = await run(...argv);
    assert.equal(r.exit, 2, argv.join(" "));
    assert.match(r.err + r.out, /blacksand:|usage/, argv.join(" "));
  }
});
