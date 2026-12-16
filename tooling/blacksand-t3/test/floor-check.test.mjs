// node --test test/: `check --floor` and the floor `upgrade` writes (lib/channels.mjs, lib/pin.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";

import { FLOOR_FAILS, checkFloors, floorLine } from "../lib/channels.mjs";
import { upgradeProblem, upgradedEntry, validatePin } from "../lib/pin.mjs";

const floor = (n, sha, kind = "nightly") => ({ ref: `v0.1.17-${kind}.20261214.${n}`, sha: sha.repeat(40), evaluatedAt: "2026-12-15T00:00:00.000Z", leftOut: [] });
const pin = {
  version: 2,
  channels: {
    nightly: { mode: "floating", floor: floor(6235, "a") },
    preview: { mode: "held", reason: "investigating a regression", floor: floor(6100, "b", "preview") },
    stable: { mode: "pinned", ref: "v0.1.16", sha: "c".repeat(40), evaluatedAt: "2026-12-15T00:00:00.000Z", leftOut: [] },
  },
};
const failing = { ok: false, needs: "fix", reasonClass: "strict_rule_drift", ruleIds: ["desktop/updater-enabled"] };

test("check --floor checks every floor even when one throws, and a failure wins either way round", async () => {
  const run = (bySha) => checkFloors(pin, { check: async (sha) => bySha[sha[0]]() });
  const throws = () => {
    throw new Error("another process is using the build account");
  };
  for (const bySha of [{ a: throws, b: () => failing }, { a: () => failing, b: throws }]) {
    const { reports, exitCode } = await run(bySha);
    assert.deepEqual(reports.map((r) => r.channel), ["nightly", "preview"], "pinned channels have no floor");
    assert.equal(exitCode, FLOOR_FAILS);
  }
  assert.equal((await run({ a: throws, b: () => ({ ok: true }) })).exitCode, 1, "couldn't check, none failed");
  assert.equal((await run({ a: () => ({ ok: true }), b: () => ({ ok: true }) })).exitCode, 0);
  const one = await checkFloors(pin, { channel: "preview", check: async () => ({ ok: true }) });
  assert.deepEqual(one.reports.map((r) => r.channel), ["preview"]);
});

test("only a floating floor that needs a rule fix is told to raise it", () => {
  const nightly = { channel: "nightly", entry: pin.channels.nightly };
  const preview = { channel: "preview", entry: pin.channels.preview };
  assert.match(floorLine({ ...nightly, result: failing }), /upgrade --channel nightly --ref <verified tag> --no-install/);
  assert.doesNotMatch(floorLine({ ...preview, result: failing }), /upgrade/);
  assert.match(floorLine({ ...preview, result: failing }), /held \(investigating a regression\), so a maintainer decides/);
  const security = floorLine({ ...nightly, result: { ok: false, needs: "maintainer", reasonClass: "unfamiliar_host", ruleIds: [] } });
  assert.doesNotMatch(security, /upgrade/);
  assert.match(security, /needs a maintainer/);
  assert.match(floorLine({ ...nightly, error: new Error("offline\nmore") }), /couldn't be checked \(offline\)$/);
  assert.match(floorLine({ ...nightly, result: { ok: true } }), /passes the rules/);
});

test("upgrade keeps a hold, touches it only when named, and doesn't lower a floor unasked", () => {
  const next = floor(6300, "d");
  const held = upgradedEntry(pin.channels.preview, floor(6300, "d", "preview"));
  assert.deepEqual(held, { mode: "held", reason: "investigating a regression", floor: floor(6300, "d", "preview") });
  validatePin({ version: 2, channels: { preview: held } });
  assert.deepEqual(upgradedEntry({ mode: "floating", floor: floor(6235, "a"), soakHours: 12 }, next), { mode: "floating", floor: next, soakHours: 12 });
  assert.deepEqual(upgradedEntry({ mode: "pinned", ...floor(6000, "c") }, next), { mode: "pinned", ...next });

  assert.match(upgradeProblem("preview", pin.channels.preview, "v0.1.17-preview.20261214.6300"), /held by signed policy .*name it with --channel/);
  assert.equal(upgradeProblem("preview", pin.channels.preview, "v0.1.17-preview.20261214.6300", { named: true }), null);
  assert.match(upgradeProblem("preview", pin.channels.preview, "v0.1.17-preview.20261214.6000", { named: true }), /older than preview's signed floor/, "a held floor doesn't move back either");
  assert.match(upgradeProblem("nightly", pin.channels.nightly, floor(6183, "e").ref, { named: true }), /older than nightly's signed floor .*6235; pass --allow-downgrade/);
  assert.equal(upgradeProblem("nightly", pin.channels.nightly, floor(6183, "e").ref, { allowDowngrade: true }), null);
  assert.equal(upgradeProblem("nightly", pin.channels.nightly, floor(6235, "a").ref), null, "the same release isn't a downgrade");
  assert.equal(upgradeProblem("nightly", pin.channels.nightly, next.ref), null);
});
