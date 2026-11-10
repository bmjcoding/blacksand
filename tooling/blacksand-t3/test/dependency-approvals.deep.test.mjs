// node --test test/*.test.mjs: an owner's approval of a publisher change, over
// signed fixture histories (test/trust-fixtures.mjs). The approval names one
// exact version; what later versions are measured against is the pin a machine
// already trusts, so only the owner can move that baseline past the change.
import { test } from "node:test";
import assert from "node:assert/strict";

import { NIGHTLY, OLD_DEPS, ago, fixture, mockFetch, npmRoutes, pin, tarball } from "./trust-fixtures.mjs";

const [A, B, C] = ["rf-pub-a", "rf-pub-b", "rf-pub-c"].map((label) => tarball(label));
/** Releases 3904, 3917 and 3940 use rf-pub 1.0.0 (alice), 1.1.0 and 1.2.0 (both from GitHub Actions, npm trusted publishing). */
const LOCKS = [{ ...OLD_DEPS, "rf-pub@1.0.0": A }, { ...OLD_DEPS, "rf-pub@1.1.0": B }, { ...OLD_DEPS, "rf-pub@1.2.0": C }];
const ROUTES = npmRoutes({
  "rf-pub": {
    "1.0.0": { publishedAt: ago(30), integrity: A, user: "alice" },
    "1.1.0": { publishedAt: ago(10), integrity: B, user: "GitHub Actions" },
    "1.2.0": { publishedAt: ago(5), integrity: C, user: "GitHub Actions" },
  },
});
const APPROVED = `${JSON.stringify({ approvals: [{ package: "rf-pub@1.1.0", flag: "new-publisher", reason: "moved to npm trusted publishing" }] })}\n`;
const noAdvisories = async () => [];

test("an owner-signed pin of the approved release is every machine's new baseline: a fresh clone takes 1.2.0 from it", async () => {
  const f = fixture({ locks: LOCKS });
  f.commit(f.owner, { "lib/dependency-approvals.json": APPROVED, "pin.json": pin(NIGHTLY(3917), f.shas[1]) }, "Approve rf-pub's move to trusted publishing, and pin the release that has it");
  const tip = f.commit(f.bot, { "pin.json": pin(NIGHTLY(3940), f.shas[2]) }, "Pin nightly");
  mockFetch(ROUTES);
  const verified = await f.verify(f.fresh());
  assert.equal(verified.result, "verified", verified.message);
  assert.match(verified.message, new RegExp(`^${tip.slice(0, 10)} verified here`));
});

test("evaluator pins can't make themselves the baseline: a fresh clone measures 1.2.0 against the owner's 1.0.0, while a machine that took each pin moves on", async () => {
  const f = fixture({ locks: LOCKS });
  f.commit(f.owner, { "lib/dependency-approvals.json": APPROVED }, "Approve rf-pub's move to trusted publishing");
  f.commit(f.bot, { "pin.json": pin(NIGHTLY(3917), f.shas[1]) }, "Pin nightly");
  mockFetch(ROUTES);
  // A machine whose HEAD was verified here (its first build did that), then kept up to date: 3917 with the approval, then 3940 against 3917.
  assert.equal((await f.verify(f.clone)).result, "verified");
  assert.equal(await f.update({ advisories: noAdvisories }), "updated", f.logs.join("\n"));
  f.commit(f.bot, { "pin.json": pin(NIGHTLY(3940), f.shas[2]) }, "Pin nightly");
  assert.equal(await f.update({ advisories: noAdvisories }), "updated", f.logs.join("\n"));
  // A fresh clone trusts only the owner's pin of 3904: the evaluator's 3917 vouches for nothing.
  const held = await f.verify(f.fresh());
  assert.equal(held.result, "held");
  assert.match(held.message, /pins v0\.1\.6-nightly\.20261030\.3940, which adds dependencies with red flags over v0\.1\.6-nightly\.20261030\.3904; waiting for the owner's approval in lib\/dependency-approvals\.json: rf-pub@1\.2\.0: new-publisher \(before: published by alice; now: published by GitHub Actions\)$/);
});
