// The job table is read only from a default tip that passes Blacksand's
// commit-trust check, from a first commit an owner key in the site's
// configuration signed (repo.ts). A branch's own table is never read. When the
// tip doesn't pass, the last verified table stays and nothing counts as
// verified (so no job gets a secret). A repository whose history isn't signed
// is read as it is, and its table may name no secret. Deep: signed histories.

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { cleanup, key, repository, scratch, signersLine } from "../test/fixtures.ts";
import type { Repository } from "./config.ts";
import { exec } from "./exec.ts";
import { changedSince, fetchMirror, view } from "./repo.ts";

after(cleanup);

const table = (jobs: Record<string, unknown>) => `${JSON.stringify({ version: 1, jobs })}\n`;
const CHECKS = { checks: { trigger: { push: { refs: ["refs/heads/*"] } }, platform: "linux-x64", size: "small", minutes: 10 } };
const WITH_SECRET = { ...CHECKS, alerts: { platform: "linux-x64", size: "small", minutes: 10, secret: "issues-token" } };

function setup({ signed = true } = {}) {
  const dir = scratch("repo");
  const owner = key(dir, "owner");
  const origin = repository(`${dir}/origin`);
  const by = signed ? owner : null;
  origin.commit({ ".allowed_signers": `${signersLine("blacksand-owner", owner)}\n`, "ci/jobs.json": table(signed ? WITH_SECRET : CHECKS), "lib/a.mjs": "1\n" }, by, "first");
  const config: Repository = { name: "fixture", url: `file://${origin.dir}`, defaultBranch: "main", refs: ["refs/heads/*"], fetchKey: null, knownHosts: null, signers: signed ? signersLine("blacksand-owner", owner) : null, maxMinutes: 60, vars: {} };
  const mirror = `${dir}/mirror.git`;
  const look = async () => {
    await fetchMirror(exec, config, mirror, { key: null, knownHosts: null });
    return view(config, mirror);
  };
  return { dir, owner, origin, config, mirror, look };
}

test("a signed default tip is verified, and its table is the one read", async () => {
  const f = setup();
  const seen = await f.look();
  assert.deepEqual(seen.problems, []);
  assert.equal(seen.verified, true);
  assert.equal(seen.tableCommit, f.origin.head());
  assert.deepEqual([...(seen.table?.keys() ?? [])], ["checks", "alerts"]);
  assert.match(seen.tableDigest ?? "", /^sha256:[0-9a-f]{64}$/);
});

test("a branch can't change which jobs run, on what, or with which secret: its table is never read", async () => {
  const f = setup();
  const main = f.origin.head();
  f.origin.branch("topic");
  const hostile = { checks: { trigger: { push: { refs: ["refs/heads/*"] } }, platform: "macos-arm64", size: "large", minutes: 720, secret: "issues-token" } };
  const topic = f.origin.commit({ "ci/jobs.json": table(hostile) }, null, "unsigned branch");
  const seen = await f.look();
  assert.equal(seen.verified, true);
  assert.equal(seen.tableCommit, main);
  assert.equal(seen.refs.get("refs/heads/topic"), topic);
  const checks = seen.table?.get("checks");
  assert.deepEqual([checks?.platform, checks?.size, checks?.minutes, checks?.secret], ["linux-x64", "small", 10, null]);
});

test("a default tip that doesn't pass keeps the last verified table, and nothing is verified", async () => {
  const f = setup();
  const good = f.origin.head();
  assert.equal((await f.look()).verified, true);
  f.origin.commit({ "ci/jobs.json": table({ ...CHECKS, checks: { ...CHECKS.checks, platform: "linux-arm64" } }) }, null, "pushed without the owner's key");
  const seen = await f.look();
  assert.equal(seen.verified, false);
  assert.equal(seen.tableCommit, good);
  assert.equal(seen.table?.get("checks")?.platform, "linux-x64");
  assert.match(seen.problems.join("\n"), /isn't verified .*isn't signed.*no job gets a secret/);
});

test("a history whose first commit another key signed isn't verified, even when its own list names that key", async () => {
  const f = setup();
  const stranger = key(f.dir, "stranger");
  const fake = repository(`${f.dir}/fake`);
  fake.commit({ ".allowed_signers": `${signersLine("blacksand-owner", stranger)}\n`, "ci/jobs.json": table(WITH_SECRET) }, stranger, "a lookalike");
  const seen = await (async () => {
    await fetchMirror(exec, { ...f.config, url: `file://${fake.dir}` }, `${f.dir}/fake-mirror.git`, { key: null, knownHosts: null });
    return view(f.config, `${f.dir}/fake-mirror.git`);
  })();
  assert.equal(seen.verified, false);
  assert.equal(seen.table, null, "no table was ever verified here");
  assert.match(seen.problems.join("\n"), /isn't signed by an owner key in the site's configuration/);
});

test("a repository whose history isn't signed is read as it is, and its table may name no secret", async () => {
  const f = setup({ signed: false });
  const seen = await f.look();
  assert.equal(seen.verified, false);
  assert.equal(seen.tableCommit, f.origin.head());
  assert.deepEqual([...(seen.table?.keys() ?? [])], ["checks"]);
  f.origin.commit({ "ci/jobs.json": table(WITH_SECRET) }, null, "asks for a secret");
  const asking = await f.look();
  // The table that names a secret is never used; the last one that could be stays.
  assert.deepEqual([...(asking.table?.keys() ?? [])], ["checks"]);
  assert.equal(asking.tableCommit, seen.tableCommit);
  assert.match(asking.problems.join("\n"), /names a secret, and this repository's history isn't signed.*the last good one stays/);
});

test("what changed: since the nearest recorded commit on the default branch, and since the fork point on another", async () => {
  const f = setup();
  const first = f.origin.head();
  f.origin.commit({ "README.md": "x\n" }, f.owner);
  const tip = f.origin.commit({ "lib/a.mjs": "2\n" }, f.owner);
  await f.look();
  const opts = { tip, ref: "refs/heads/main", defaultRef: "refs/heads/main", defaultTip: tip };
  assert.deepEqual(changedSince(f.mirror, { ...opts, recorded: (sha) => sha === first }), { base: first, files: ["README.md", "lib/a.mjs"] });
  assert.deepEqual(changedSince(f.mirror, { ...opts, recorded: () => false }), { base: null, files: null });
  f.origin.branch("topic");
  const topic = f.origin.commit({ "docs/x.md": "y\n" }, null);
  await f.look();
  assert.deepEqual(changedSince(f.mirror, { tip: topic, ref: "refs/heads/topic", defaultRef: "refs/heads/main", defaultTip: tip, recorded: () => false }), { base: tip, files: ["docs/x.md"] });
});

test("a malformed table on a verified tip keeps the last good table, and after a restart too", async () => {
  const f = setup();
  const good = f.origin.head();
  assert.equal((await f.look()).tableCommit, good);
  const bad = f.origin.commit({ "ci/jobs.json": "{ not json\n" }, f.owner, "owner-signed, but malformed");
  const seen = await f.look();
  assert.equal(seen.verified, true);
  assert.equal(seen.tip, bad);
  assert.equal(seen.tableCommit, good);
  assert.deepEqual([...(seen.table?.keys() ?? [])], ["checks", "alerts"]);
  assert.match(seen.problems.join("\n"), new RegExp(`job table at ${bad.slice(0, 10)} can't be used .*the last good one stays`));
  // A new launcher reads the same mirror: the last good table is kept there.
  assert.equal(view(f.config, f.mirror).tableCommit, good);
  // A fixed table is used again.
  const fixed = f.origin.commit({ "ci/jobs.json": table(CHECKS) }, f.owner, "fixed");
  assert.equal((await f.look()).tableCommit, fixed);
});
