// The tripwire (ci/pipeline/report.mjs): an evaluator-signed pin commit on main that no published signer outcome
// names raises an urgent message; one the signer published, or one the owner signed, doesn't; and nothing before the
// first run counts. Deep: real signed commits.

import assert from "node:assert/strict";
import * as path from "node:path";
import { after, test } from "node:test";

import { cleanup, git, key, repository, scratch, signersLine } from "../test/fixtures.ts";
import { tripwire, watch } from "./report.mjs";

after(cleanup);

const PIN = "tooling/blacksand-t3/pin.json";
const pin = (build) => `${JSON.stringify({ version: 1, channels: { nightly: { ref: `v0.1.9-nightly.20261111.${build}`, sha: "a".repeat(40), evaluatedAt: "2026-11-11T00:00:00.000Z", leftOut: [] } }, deviceTools: [] })}\n`;

function world() {
  const dir = scratch("tripwire");
  const owner = key(dir, "owner");
  const evaluator = key(dir, "evaluator");
  const repo = repository(path.join(dir, "repo"));
  const start = repo.commit({ ".allowed_signers": `${signersLine("blacksand-owner", owner)}\n${signersLine("blacksand-evaluator", evaluator)}\n`, [PIN]: pin(4478) }, owner, "first");
  return { repo, owner, evaluator, start };
}

test("an evaluator-signed pin commit the signer didn't publish trips it; one it published, or the owner's, doesn't", () => {
  const w = world();
  const signed = w.repo.commit({ [PIN]: pin(4490) }, w.evaluator, "Pin nightly to v0.1.9-nightly.20261111.4490");
  const owners = w.repo.commit({ [PIN]: pin(4495) }, w.owner, "the owner's pin");
  const range = [`${w.start}..${w.repo.head()}`];
  assert.deepEqual(tripwire({ repo: w.repo.dir, range, outcomes: [] }), [signed]);
  assert.deepEqual(tripwire({ repo: w.repo.dir, range, outcomes: [{ result: "published", commit: signed }] }), []);
  assert.deepEqual(tripwire({ repo: w.repo.dir, range, outcomes: [{ result: "refused", commit: signed }] }), [signed], "only a published outcome accounts for it");
  assert.ok(!tripwire({ repo: w.repo.dir, range, outcomes: [] }).includes(owners));
});

test("the watch sends it as an urgent message, from where its last run stopped, and not for what came before its first", async () => {
  const w = world();
  const early = w.repo.commit({ [PIN]: pin(4480) }, w.evaluator, "before the watch ran");
  const sent = [];
  const deps = { send: async (m) => void sent.push(m), ping: async () => true, tripwire, released: () => [] };
  const base = { secret: { pings: { hourly: "h", nightly: "n" } }, settings: { cleanLine: false }, check: null, ready: null, advisories: { open: [] }, outcomes: [], repo: w.repo.dir, deps };
  const first = await watch({ ...base, state: null, head: w.repo.head() });
  assert.deepEqual(sent, [], "the first run starts the tripwire from now");
  assert.equal(first.state.checkedTo, early);
  const leaked = w.repo.commit({ [PIN]: pin(4490) }, w.evaluator, "a leaked key's pin");
  const second = await watch({ ...base, state: first.state, head: w.repo.head() });
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, new RegExp(`^Urgent: 1 evaluator-signed pin commit on main that the signer's records don't account for \\(${leaked.slice(0, 10)}\\)`));
  assert.equal(second.state.checkedTo, leaked);
  await watch({ ...base, state: second.state, head: w.repo.head() });
  assert.equal(sent.length, 1, "announced once");
  assert.ok(git(w.repo.dir, ["log", "--oneline"]).length > 0);
});

test("an evaluator key removed later still names the pin commits it signed: each is judged by the signer list it was made under", () => {
  const w = world();
  const unmatched = w.repo.commit({ [PIN]: pin(4490) }, w.evaluator, "Pin nightly to v0.1.9-nightly.20261111.4490");
  // The owner rotates: the evaluator's key is removed from the list.
  w.repo.commit({ ".allowed_signers": `${signersLine("blacksand-owner", w.owner)}\n` }, w.owner, "remove the evaluator key");
  const range = [`${w.start}..${w.repo.head()}`];
  assert.deepEqual(tripwire({ repo: w.repo.dir, range, outcomes: [] }), [unmatched], "still reported after the key is gone");
  assert.deepEqual(tripwire({ repo: w.repo.dir, range, outcomes: [{ result: "published", commit: unmatched }] }), [], "its published outcome accounts for it");
});
