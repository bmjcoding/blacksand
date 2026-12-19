// node --test test/*.test.mjs: the app installs only the build it chose (lib/expect.mjs).
// A download names the checked commit, never the mutable tag; a staged build counts as
// built only if this checkout's strip rules made it, since `update` would rebuild one
// made with other rules, so `poll` offers that one as a download instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as vm from "node:vm";

import { DRIFT_SCHEMA, uiEvaluationProjection } from "../lib/capsule.mjs";
import { expectedBuild, isExpectedBuild, pollOffer, staleRulesProblem, unexpectedBuildMessage } from "../lib/expect.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const OTHER_RULES = "c".repeat(40);
const OLD_RULES = "1".repeat(40);
const RULES = "2".repeat(40);

test("no expectation accepts any build, as the hourly updater and launch need", () => {
  assert.equal(expectedBuild({}), null);
  assert.equal(isExpectedBuild({ sha: A, blacksand: OTHER_RULES }, null), true);
});

test("an expected commit must be a full SHA", () => {
  assert.deepEqual(expectedBuild({ "expect-sha": A }), { sha: A, blacksand: null });
  assert.deepEqual(expectedBuild({ "expect-sha": A, "expect-blacksand": OTHER_RULES }), { sha: A, blacksand: OTHER_RULES });
  for (const opts of [{ "expect-sha": "v0.1.6-nightly.20261030.3917" }, { "expect-sha": A.slice(0, 10) }, { "expect-blacksand": OTHER_RULES }, { "expect-sha": A, "expect-blacksand": "main" }]) {
    assert.throws(() => expectedBuild(opts));
  }
});

test("a moved release or a different staged build is refused", () => {
  const expected = expectedBuild({ "expect-sha": A, "expect-blacksand": OTHER_RULES });
  assert.equal(isExpectedBuild({ sha: A, blacksand: OTHER_RULES }, expected), true);
  assert.equal(isExpectedBuild({ sha: B, blacksand: OTHER_RULES }, expected), false, "the hourly updater staged another release");
  assert.equal(isExpectedBuild({ sha: A, blacksand: B }, expected), false, "the same release rebuilt with other rules");
  assert.equal(isExpectedBuild(null, expected), false);
  assert.equal(isExpectedBuild({ sha: A, blacksand: B }, expectedBuild({ "expect-sha": A })), true, "a download names only the commit");
  assert.match(unexpectedBuildMessage("the staged build", { version: "0.1.7", sha: B, blacksand: OTHER_RULES }, expected), /0\.1\.7 \(bbbbbbbbbb, rules cccccccccc\), not the aaaaaaaaaa \(rules cccccccccc\)/);
});

test("the app's updater passes what it chose to the CLI", () => {
  const updater = fs.readFileSync(new URL("../lib/files/BlacksandUpdater.ts", import.meta.url), "utf8");
  assert.match(updater, /"--expect-sha",\n\s+target\.sha,/, "download names the checked commit");
  assert.doesNotMatch(updater, /"--ref", target\.ref/, "download never names the mutable tag");
  assert.match(updater, /\["--expect-sha", build\.sha, \.\.\.\(build\.blacksand \? \["--expect-blacksand", build\.blacksand\] : \[\]\)\]/);
  const cli = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
  assert.match(cli, /"expect-sha": \{ type: "string" \}/);
  assert.match(cli, /applyPending\(expectedBuild\(opts\), true\)/);
  assert.match(cli, /emit\(\{ type: "staged", ref, sha, version, blacksand \}\)/);
});

test("a build staged with other strip rules isn't installed", () => {
  assert.equal(staleRulesProblem({ sha: "a", blacksand: RULES }, RULES), null);
  assert.match(staleRulesProblem({ sha: "a", blacksand: OLD_RULES }, RULES), /made with blacksand-t3 111111111111, not this checkout's 222222222222/);
  assert.match(staleRulesProblem({ sha: "a" }, RULES), /\(unknown\)/);
  // No checkout identity (not a git clone): nothing to compare against.
  assert.equal(staleRulesProblem({ sha: "a", blacksand: OLD_RULES }, null), null);
});

// ------------------------------------------------------------------ poll --

const installed = { sha: B, ref: "v0.1.6", blacksand: OLD_RULES, installedAt: "2026-10-30T10:00:00.000Z" };
const staged = (sha, blacksand) => ({ sha, ref: sha === A ? "v0.1.7" : "v0.1.6", version: sha === A ? "0.1.7" : "0.1.6", blacksand, stagedAt: "2026-10-30T12:00:00.000Z" });
const newer = { ref: "v0.1.7", sha: A };
const same = { ref: "v0.1.6", sha: B };

test("poll offers a newer release as built only if this checkout's rules made it", () => {
  assert.deepEqual(pollOffer({ current: installed, pending: staged(A, RULES), target: newer, rules: RULES }), { ref: "v0.1.7", sha: A, staged: true, from: "target" });
  // Staged with older rules, then the repo self-updated to these: offered to build again.
  assert.deepEqual(pollOffer({ current: installed, pending: staged(A, OLD_RULES), target: newer, rules: RULES }), { ref: "v0.1.7", sha: A, staged: false, from: "target" });
  assert.equal(pollOffer({ current: installed, pending: staged(A, RULES), target: newer, rules: null }).staged, false, "no rules commit, nothing counts as built");
  // Without a mirror the staged build still needs this checkout's rules.
  assert.equal(pollOffer({ current: installed, pending: staged(A, RULES), target: null, rules: RULES }).staged, true);
  assert.deepEqual(pollOffer({ current: installed, pending: staged(A, OLD_RULES), target: null, rules: RULES }), { ref: "v0.1.7", sha: A, staged: false, from: "pending" });
});

test("poll: the installed release rebuilt with these rules waits for a restart; with older rules it's built again", () => {
  assert.deepEqual(pollOffer({ current: installed, pending: staged(B, RULES), target: same, rules: RULES }), { ref: "v0.1.6", sha: B, staged: true, from: "pending" });
  assert.deepEqual(pollOffer({ current: { ...installed, blacksand: "0".repeat(40) }, pending: staged(B, OLD_RULES), target: same, rules: RULES }), { ref: "v0.1.6", sha: B, staged: false, from: "pending" });
});

test("poll never offers a build of another release than update's, one staged before the install, or the one installed", () => {
  // The newer release is held now (its rules fail), so update stays on what's installed.
  assert.equal(pollOffer({ current: installed, pending: staged(A, RULES), target: same, rules: RULES }), null);
  assert.equal(pollOffer({ current: installed, pending: staged(A, OLD_RULES), target: same, rules: RULES }), null);
  assert.equal(pollOffer({ current: { ...installed, installedAt: "2026-10-30T13:00:00.000Z" }, pending: staged(B, RULES), target: same, rules: RULES }), null);
  assert.equal(pollOffer({ current: { ...installed, blacksand: RULES }, pending: staged(B, OLD_RULES), target: same, rules: RULES }), null);
  assert.equal(pollOffer({ current: installed, pending: null, target: same, rules: RULES }), null);
});

/** cmdPoll from bin/t3, run against stubbed records. */
function runPoll({ pending, target, rules, policy = "p".repeat(64), current = installed, needs = null, offline = true }) {
  const source = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
  const start = source.indexOf("async function cmdPoll(opts)");
  const end = source.indexOf("\nconst waitFor =", start);
  assert.ok(start !== -1 && end !== -1, "bin/t3's cmdPoll moved; update this test");
  const events = [];
  const context = vm.createContext({
    CURRENT: "current",
    installConfig: { role: "ui" },
    console: { log: () => {} },
    process: { env: {} },
    readJson: () => current,
    readPending: () => pending,
    hasMirror: () => target !== null,
    chooseTarget: async () => ({ held: [], verdict: null, ...target }),
    pollOffer,
    blacksandCommit: () => rules,
    blacksandDigest: () => rules,
    policyDigest: () => policy,
    versionOf: (ref) => ref.replace(/^v/, ""),
    notesFor: () => [],
    heldLine: () => "held",
    cliChannel: (channel) => channel,
    appChannel: () => "nightly",
    tryLock: () => null, offline,
    stagedProblem: () => null, installedRisk: () => null, readNeedsState: () => needs,
    uiEvaluationProjection,
    evaluationRepoRoot: () => null,
    clearNeedsState: () => {},
    emit: (event) => events.push(event),
  });
  return vm.runInContext(`${source.slice(start, end)}\ncmdPoll({ offline, json: true })`, context).then(() => events);
}

test("a held target stays visible on restart and prevents an intermediate restart offer", async () => {
  const current = { ...installed, ref: "v0.1.17-nightly.20261215.6288" };
  const needs = {
    schema: DRIFT_SCHEMA, needs: "maintainer", reasonClass: "unfamiliar_host", channel: "nightly",
    toRef: "v0.1.17-nightly.20261216.6316", toSha: A, blacksandDigest: RULES,
  };
  const poll = async (options) => (await runPoll({ current, target: { ...current, held: [needs] }, rules: RULES, needs, ...options }))[0];
  const restart = await poll();
  assert.equal(restart.update, null);
  assert.equal(restart.evaluation.toRef, needs.toRef);
  assert.equal((await poll({ offline: false })).evaluation.toRef, needs.toRef);
  for (const commit of [B, OTHER_RULES]) {
    const held = await poll({ pending: staged(commit, RULES), needs: { ...needs, needs: "fix", reasonClass: "strict_rule_drift" } });
    assert.equal(held.update, null);
    assert.equal(held.evaluation.needs, "fix");
  }
  for (const change of [{ needs: "owner" }, { reasonClass: "policy_held" }, { toRef: current.ref }, { toRef: null }]) {
    assert.ok((await poll({ needs: { ...needs, ...change } })).evaluation);
  }
});

test("the CLI's poll announces a build made with older rules or stale policyDigest as a download, which update rebuilds", async () => {
  const [stale] = await runPoll({ pending: staged(A, OLD_RULES), target: newer, rules: RULES });
  assert.deepEqual(JSON.parse(JSON.stringify(stale)), { type: "poll", update: { ref: "v0.1.7", sha: A, version: "0.1.7", staged: false, blacksand: null, releaseNotes: [] } });
  const [stalePolicy] = await runPoll({ pending: { ...staged(A, RULES), policyDigest: "0".repeat(64) }, target: newer, rules: RULES, policy: "1".repeat(64) });
  assert.equal(stalePolicy.update.staged, false, "staged build under a different policyDigest is offered to rebuild");
  const [built] = await runPoll({ pending: { ...staged(A, RULES), policyDigest: "1".repeat(64) }, target: newer, rules: RULES, policy: "1".repeat(64) });
  assert.equal(built.update.staged, true);
  assert.equal(built.update.blacksand, RULES, "apply is told the rules it was built with");
  const [fallback] = await runPoll({ pending: staged(B, OLD_RULES), target: same, rules: RULES });
  assert.deepEqual(JSON.parse(JSON.stringify(fallback.update)), { ref: "v0.1.6", sha: B, version: "0.1.6", staged: false, blacksand: null, releaseNotes: [] });
});

test("status says when the installed build isn't this clone's, and whether a build from it is staged", async () => {
  const { buildStateLine } = await import("../lib/expect.mjs");
  const current = { ref: "v1", sha: A, blacksand: OLD_RULES };
  assert.equal(buildStateLine({ current: { ...current, blacksand: RULES }, pending: null, head: RULES }), null, "the installed build is this clone's");
  assert.equal(buildStateLine({ current: {}, pending: null, head: RULES }), null, "nothing installed");
  assert.equal(buildStateLine({ current, pending: null, head: null }), null, "no HEAD to compare");
  assert.equal(buildStateLine({ current, pending: null, head: RULES }), "this clone: at 2222222222, but the installed build is from blacksand 1111111111: it isn't built yet; blacksand t3 update builds it");
  assert.equal(buildStateLine({ current, pending: { sha: B, blacksand: RULES }, head: RULES }), "this clone: at 2222222222, but the installed build is from blacksand 1111111111: a build from it is staged for recheck on restart");
  assert.equal(buildStateLine({ current, pending: { sha: B, blacksand: OTHER_RULES }, head: RULES }), "this clone: at 2222222222, but the installed build is from blacksand 1111111111: it isn't built yet; blacksand t3 update builds it");
  assert.match(buildStateLine({ current: { sha: A }, pending: null, head: RULES }), /from an unrecorded blacksand commit/);
  // bin/t3's status prints it, keyed by blacksandDigest() (content digest of bin/ + lib/).
  const source = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
  assert.match(source.slice(source.indexOf("function cmdStatus()")), /const digest = blacksandDigest\(\);[\s\S]*buildStateLine\(\{ current, pending, head: digest \}\)/);
});

test("status says whether HEAD is recorded as verified here, and never implies it when it isn't", async () => {
  const { trustLine } = await import("../lib/expect.mjs");
  assert.equal(trustLine({ head: RULES, recorded: RULES }), "trust:     HEAD (2222222222) is recorded as verified here");
  assert.equal(trustLine({ head: RULES, recorded: null }), "trust:     HEAD (2222222222) isn't recorded as verified here; blacksand t3 update checks it before it builds, and ./blacksand verify checks it and its files now");
  assert.match(trustLine({ head: RULES, recorded: OLD_RULES }), /isn't recorded as verified here \(the record names 1111111111\)/);
  assert.equal(trustLine({ head: null, recorded: null }), "trust:     this clone has no commit");
  const source = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
  assert.match(source.slice(source.indexOf("function cmdStatus()")), /const head = repoHeadCommit\(\);[\s\S]*console\.log\(trustLine\(\{ head, recorded: verifiedHere\(localGit\(path\.resolve\(ROOT, "\.\.", "\.\."\)\), RECORD, Date\.now\(\)\) \}\)\);/);
});
