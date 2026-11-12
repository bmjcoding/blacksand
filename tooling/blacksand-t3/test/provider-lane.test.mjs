// node --test: the provider lane's rules, offline (docs/updates/provider-updates.md). pin.json's `providers` section
// as both verifiers read it (src/trust/pin.ts and lib/pin.mjs, the same rules) and as an evaluator commit may change
// it (src/trust/evaluator.ts); the one gate every step shares (lib/gates.mjs providerGate, newestProviderVersion);
// what the evaluator proposes (lib/evaluate.mjs proposeProviders); and what the check re-derives (lib/pincheck.mjs).
// npm's metadata is synthetic, and install hooks are given, so nothing is downloaded. The device's side, through
// self-update in signed repositories, is test/provider-lane.deep.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as trustPin from "../../../src/trust/pin.ts";
import { evaluatorShape } from "../../../src/trust/evaluator.ts";
import { REGULAR } from "../../../src/trust/git.ts";
import * as libPin from "../lib/pin.mjs";
import { newestProviderVersion, providerGate } from "../lib/gates.mjs";
import { proposeProviders } from "../lib/evaluate.mjs";
import { verifyCandidate } from "../lib/pincheck.mjs";

const NOW = Date.parse("2026-11-11T12:00:00Z");
const HOUR = 3_600_000;
const at = (hoursAgo) => new Date(NOW - hoursAgo * HOUR).toISOString();
const CODEX = "@openai/codex";
const BASE = { version: 1, channels: { nightly: { ref: "v0.1.9-nightly.20261110.4478", sha: "a".repeat(40), evaluatedAt: "2026-11-10T22:06:37.755Z", leftOut: [] } }, deviceTools: [] };
const withProviders = (providers) => ({ ...BASE, providers });

/** npm's metadata: { version: { hours (old), user, attestations, repository } }, `latest` its dist-tag. */
function npm(versions, latest) {
  const meta = { "dist-tags": { latest }, versions: {}, time: {} };
  for (const [version, { hours, user = "vendor", attestations = true, repository = "github:openai/codex" }] of Object.entries(versions)) {
    meta.versions[version] = { name: CODEX, version, _npmUser: { name: user }, repository, dist: { tarball: `https://registry.npmjs.org/x/-/x-${version}.tgz`, integrity: "sha512-AAAA", ...(attestations ? { attestations: {} } : {}) } };
    meta.time[version] = at(hours);
  }
  return meta;
}
/** Install hooks by version (none unless named), as packageHooks would read them from each tarball. */
const hooksOf = (byVersion = {}) => async (_name, version) => byVersion[version] ?? [];

// ------------------------------------------------------------------ the pin --

test("both verifiers accept a valid providers section and a pin without one, and refuse an unknown provider and a malformed version", () => {
  for (const [where, { validatePin }] of [["src/trust/pin.ts", trustPin], ["lib/pin.mjs", libPin]]) {
    assert.deepEqual(validatePin(BASE), BASE, `${where}: a pin without the section stays valid`);
    const valid = withProviders({ [CODEX]: "0.50.0", "@anthropic-ai/claude-code": "2.1.316", "opencode-ai": "1.4.2" });
    assert.deepEqual(validatePin(valid), valid, where);
    assert.deepEqual(validatePin(withProviders({})), withProviders({}), `${where}: an empty section`);
    for (const [providers, why] of [
      [{ "left-pad": "1.0.0" }, /providers: left-pad isn't a provider CLI a pin may name/],
      [{ toString: "1.0.0" }, /providers: toString isn't a provider CLI/],
      [{ [CODEX]: "0.50.0-beta.1" }, /must be a plain version/],
      [{ [CODEX]: "v0.50.0" }, /must be a plain version/],
      [{ [CODEX]: "00.50.0" }, /must be a plain version/],
      [{ [CODEX]: "0.50" }, /must be a plain version/],
      [{ [CODEX]: 50 }, /must be a plain version/],
      [{ [CODEX]: "0.50.0\n" }, /must be a plain version/],
      [["0.50.0"], /providers must be an object/],
      [null, /providers must be an object/],
    ]) {
      assert.throws(() => validatePin(withProviders(providers)), why, `${where}: ${JSON.stringify(providers)}`);
    }
    assert.deepEqual([...trustPin.PROVIDER_PACKAGES], [...libPin.PROVIDER_PACKAGES], "the same list in both");
  }
});

test("both verifiers refuse a provider moved back or dropped, and take one held or moved forward", () => {
  for (const [where, { backwardMove }] of [["src/trust/pin.ts", trustPin], ["lib/pin.mjs", libPin]]) {
    const before = withProviders({ [CODEX]: "0.50.0" });
    assert.equal(backwardMove(before, withProviders({ [CODEX]: "0.50.0" })), null, where);
    assert.equal(backwardMove(before, withProviders({ [CODEX]: "0.51.0" })), null, where);
    assert.equal(backwardMove(before, withProviders({ [CODEX]: "1.0.0", "opencode-ai": "1.4.2" })), null, `${where}: adding one is the shape check's to refuse`);
    assert.match(backwardMove(before, withProviders({ [CODEX]: "0.49.9" })) ?? "", /moves @openai\/codex back from 0\.50\.0 to 0\.49\.9/, where);
    assert.match(backwardMove(before, withProviders({ [CODEX]: "0.9.0" })) ?? "", /moves @openai\/codex back/, `${where}: by SemVer, not by text`);
    assert.match(backwardMove(before, withProviders({})) ?? "", /drops the @openai\/codex provider pin/, where);
    assert.match(backwardMove(before, BASE) ?? "", /drops the providers section/, `${where}: the whole section`);
    assert.match(backwardMove(withProviders({}), BASE) ?? "", /drops the providers section/, `${where}: even an empty one`);
    assert.equal(backwardMove(BASE, withProviders({ [CODEX]: "0.50.0" })), null, `${where}: no section before`);
  }
});

test("an evaluator commit changing providers passes the commit-trust rule; one changing any other file, or writing a first pin, doesn't", () => {
  const commit = (before, after, files = ["tooling/blacksand-t3/pin.json"]) =>
    evaluatorShape({ parents: 1, files, pinFile: "tooling/blacksand-t3/pin.json", before: `${JSON.stringify(before)}\n`, after: `${JSON.stringify(after)}\n`, beforeMode: REGULAR, afterMode: REGULAR });
  const before = withProviders({ [CODEX]: "0.50.0" });
  assert.equal(commit(before, withProviders({ [CODEX]: "0.51.0" })), null, "a provider moving forward alone, the channel where it was");
  assert.match(commit(before, withProviders({ [CODEX]: "0.51.0" }), ["tooling/blacksand-t3/pin.json", "tooling/blacksand-t3/lib/rules.mjs"]) ?? "", /not just tooling\/blacksand-t3\/pin\.json/);
  assert.match(commit(before, withProviders({ [CODEX]: "0.51.0" }), ["tooling/blacksand-t3/lib/dependency-approvals.json"]) ?? "", /not just/);
  assert.match(commit(before, withProviders({ [CODEX]: "0.51.0", "opencode-ai": "1.4.2" })) ?? "", /adds a provider pin for opencode-ai; a provider's first pin needs a commit you sign/);
  assert.match(commit(BASE, withProviders({ [CODEX]: "0.50.0" })) ?? "", /adds a providers section; its first version needs a commit you sign/, "the section's first pin too");
  assert.match(commit(before, withProviders({ [CODEX]: "0.49.0" })) ?? "", /moves @openai\/codex back/);
});

// ----------------------------------------------------------------- the gate --

test("a provider version under 24 hours old isn't proposed; the newest one that's old enough is, and only on the default channel", async () => {
  const meta = npm({ "0.50.0": { hours: 240 }, "0.50.1": { hours: 48 }, "0.51.0": { hours: 30 }, "0.52.0": { hours: 23 }, "0.53.0-alpha.1": { hours: 100 }, "0.54.0": { hours: 72 } }, "0.52.0");
  const found = await newestProviderVersion(CODEX, "0.50.0", { meta, now: NOW, hooks: hooksOf() });
  assert.equal(found.version, "0.51.0", "0.52.0 is 23 hours old; 0.54.0 is above the latest tag; no prerelease");
  assert.deepEqual(found.held.map((h) => h.version), ["0.52.0"]);
  assert.match(found.held[0].reasons[0], /under 24 hours old/);
  // Exactly 24 hours is old enough; a second younger isn't.
  const edge = npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 24 } }, "0.51.0");
  assert.equal((await newestProviderVersion(CODEX, "0.50.0", { meta: edge, now: NOW, hooks: hooksOf() })).version, "0.51.0");
  assert.equal((await newestProviderVersion(CODEX, "0.50.0", { meta: edge, now: NOW - 1000, hooks: hooksOf() })).version, null);
  const gate = await providerGate(CODEX, "0.52.0", "0.50.0", { meta, now: NOW, hooks: hooksOf() });
  assert.equal(gate.ok, false);
  assert.equal(gate.final, false, "time settles it");
  // Nothing newer: the pin stays.
  assert.equal((await newestProviderVersion(CODEX, "0.51.0", { meta: edge, now: NOW, hooks: hooksOf() })).version, null);
});

test("a provider version with an unapproved red flag against the pinned one isn't proposed; an approved flag lets it through", async () => {
  const meta = npm({ "0.50.0": { hours: 240 }, "0.50.1": { hours: 100 }, "0.51.0": { hours: 48, user: "someone-else" } }, "0.51.0");
  const held = await newestProviderVersion(CODEX, "0.50.0", { meta, now: NOW, hooks: hooksOf() });
  assert.equal(held.version, "0.50.1", "the newest without an open flag, measured against 0.50.0");
  assert.match(held.held[0].reasons.join("\n"), /@openai\/codex@0\.51\.0: new-publisher \(before: published by vendor; now: published by someone-else\)/);
  const approvals = [{ package: `${CODEX}@0.51.0`, flag: "new-publisher", reason: "moved to trusted publishing (synthetic)" }];
  const approved = await newestProviderVersion(CODEX, "0.50.0", { meta, now: NOW, approvals, hooks: hooksOf() });
  assert.equal(approved.version, "0.51.0");
  assert.deepEqual(approved.gate.approved, [{ pkg: `${CODEX}@0.51.0`, flag: "new-publisher", reason: "moved to trusted publishing (synthetic)" }]);
  // An approval names one exact version and flag: another flag on it still holds it.
  const both = npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 48, user: "someone-else", attestations: false, repository: "github:elsewhere/codex" } }, "0.51.0");
  const gate = await providerGate(CODEX, "0.51.0", "0.50.0", { meta: both, now: NOW, approvals, hooks: hooksOf() });
  assert.deepEqual(gate.flagged[0].flags.map((f) => f.flag), ["provenance-dropped", "repository-changed"]);
  // An added install hook is a red flag too; one the pinned version had isn't.
  const hooks = hooksOf({ "0.51.0": [{ hook: "postinstall", command: "node fetch.js" }] });
  assert.match((await providerGate(CODEX, "0.51.0", "0.50.0", { meta: npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 48 } }, "0.51.0"), now: NOW, hooks })).reasons.join(), /install-script-added/);
  const kept = hooksOf({ "0.50.0": [{ hook: "postinstall", command: "node fetch.js" }], "0.51.0": [{ hook: "postinstall", command: "node fetch.js" }] });
  assert.equal((await providerGate(CODEX, "0.51.0", "0.50.0", { meta: npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 48 } }, "0.51.0"), now: NOW, hooks: kept })).ok, true);
  // A tarball that can't be read holds it, never passes it.
  const broken = async () => {
    throw new Error("the tarball doesn't match the registry's integrity hash");
  };
  const unjudged = await providerGate(CODEX, "0.51.0", "0.50.0", { meta: npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 48 } }, "0.51.0"), now: NOW, hooks: broken });
  assert.equal(unjudged.ok, false);
  assert.match(unjudged.reasons[0], /red flags couldn't be judged/);
});

test("the gate refuses outright what no time or approval changes: not newer, not plain, not on npm", async () => {
  const meta = npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 48 } }, "0.51.0");
  for (const [version, why] of [["0.50.0", /isn't newer/], ["0.49.0", /isn't newer/], ["0.51.0-rc.1", /plain versions/], ["0.60.0", /npm has no manifest/]]) {
    const gate = await providerGate(CODEX, version, "0.50.0", { meta, now: NOW, hooks: hooksOf() });
    assert.equal(gate.ok, false, version);
    assert.equal(gate.final, true, version);
    assert.match(gate.reasons[0], why, version);
  }
});

// ------------------------------------------------------------- the proposal --

test("the evaluator moves each pinned provider to its newest eligible version, whatever the channel does, and adds none", async () => {
  const metas = {
    [CODEX]: npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 48 }, "0.52.0": { hours: 2 } }, "0.52.0"),
    "opencode-ai": npm({ "1.4.2": { hours: 240 }, "1.4.3": { hours: 30, user: "someone-else" } }, "1.4.3"),
  };
  const io = { npmMeta: async (name) => metas[name], dependencyApprovals: [], hooks: hooksOf() };
  const now = () => new Date(NOW);
  const lane = await proposeProviders({ pin: withProviders({ [CODEX]: "0.50.0", "opencode-ai": "1.4.2" }), now }, io);
  assert.deepEqual(lane.providers, { [CODEX]: "0.51.0", "opencode-ai": "1.4.2" });
  const report = lane.report.join("\n");
  assert.match(report, /@openai\/codex: 0\.50\.0 to \*\*0\.51\.0\*\*/);
  assert.match(report, /opencode-ai: stays at 1\.4\.2; held: 1\.4\.3: opencode-ai@1\.4\.3: new-publisher/);
  assert.match(report, /`\{"package":"opencode-ai@1\.4\.3","flag":"new-publisher","reason":"<why you accept it>"\}`/, "the exact entry the owner would add");
  // Nothing moves: no proposal. No section: nothing to do (the owner writes a provider's first pin).
  assert.equal((await proposeProviders({ pin: withProviders({ [CODEX]: "0.51.0", "opencode-ai": "1.4.2" }), now }, io)).providers, null);
  assert.deepEqual(await proposeProviders({ pin: BASE, now }, io), { providers: null, report: [], held: [] });
  // A provider npm can't be asked about stays where it is; the others still move.
  const flaky = { ...io, npmMeta: async (name) => (name === "opencode-ai" ? Promise.reject(new Error("npm registry: 503")) : metas[name]) };
  const partial = await proposeProviders({ pin: withProviders({ [CODEX]: "0.50.0", "opencode-ai": "1.4.2" }), now }, flaky);
  assert.deepEqual(partial.providers, { [CODEX]: "0.51.0", "opencode-ai": "1.4.2" });
  assert.match(partial.report.join("\n"), /opencode-ai: stays at 1\.4\.2; it couldn't be evaluated: npm registry: 503/);
});

// ---------------------------------------------------------------- the check --

const checkIo = (metas, approvals = []) => ({ npmMeta: async (name) => metas[name], dependencyApprovals: approvals, hooks: hooksOf(), now: () => NOW, log: () => {} });

test("the check re-derives each provider move: a night that moves only providers is a change; a young or flagged one is refused", async () => {
  const metas = { [CODEX]: npm({ "0.50.0": { hours: 240 }, "0.51.0": { hours: 48 }, "0.52.0": { hours: 2 }, "0.53.0": { hours: 48, user: "someone-else" } }, "0.53.0") };
  const current = withProviders({ [CODEX]: "0.50.0" });
  const check = (candidate, approvals) => verifyCandidate({ current, candidate, channel: "nightly" }, checkIo(metas, approvals));
  assert.equal(await check(withProviders({ [CODEX]: "0.51.0" })), "changed");
  await assert.rejects(check(withProviders({ [CODEX]: "0.52.0" })), /refusing a pin that moves provider @openai\/codex to 0\.52\.0: .*under 24 hours old/);
  await assert.rejects(check(withProviders({ [CODEX]: "0.53.0" })), /moves provider @openai\/codex to 0\.53\.0: .*new-publisher/);
  assert.equal(await check(withProviders({ [CODEX]: "0.53.0" }), [{ package: `${CODEX}@0.53.0`, flag: "new-publisher", reason: "synthetic" }]), "changed");
  await assert.rejects(check(withProviders({ [CODEX]: "0.51.0", "opencode-ai": "1.4.2" })), /adds a provider pin for opencode-ai; a provider's first pin needs a commit you sign/);
  await assert.rejects(check(withProviders({ [CODEX]: "0.49.0" })), /moves @openai\/codex back/);
  // With the channel where it was, nothing but providers may change.
  await assert.rejects(check({ ...withProviders({ [CODEX]: "0.51.0" }), deviceTools: ["agent-device@0.21.31"] }), /changes more than its providers without moving nightly/);
  // The same data in another key order is the same pin.
  const reordered = { providers: { [CODEX]: "0.51.0" }, deviceTools: [], channels: BASE.channels, version: 1 };
  assert.equal(await check(reordered), "changed");
  assert.equal(await verifyCandidate({ current, candidate: current, channel: "nightly" }, checkIo(metas)), "unchanged");
});

test("an evaluator can't add the providers section, even empty: the shared shape rule and the check both refuse it", async () => {
  // A synthetic pin with no providers section (never the repository's own, which the owner's first provider pin changes).
  const pin = BASE;
  assert.equal("providers" in pin, false);
  const text = (value) => `${JSON.stringify(value)}\n`;
  const shape = (after) => evaluatorShape({ parents: 1, files: ["tooling/blacksand-t3/pin.json"], pinFile: "tooling/blacksand-t3/pin.json", before: text(pin), after: text(after), beforeMode: REGULAR, afterMode: REGULAR });
  assert.match(shape({ ...pin, providers: {} }) ?? "", /adds a providers section; its first version needs a commit you sign/);
  // Beside a channel move too (both sides synthetic): the signer's check-pin.ts runs this same rule.
  const moved = { ...pin, channels: { nightly: { ...pin.channels.nightly, ref: "v0.1.9-nightly.20261111.4490", sha: "b".repeat(40) } }, providers: {} };
  assert.match(shape(moved) ?? "", /adds a providers section/);
  assert.equal(shape({ ...moved, providers: undefined }), null, "the same channel move without the section is in bounds");
  const io = { npmMeta: async () => assert.fail("refused before npm is asked"), dependencyApprovals: [], now: () => NOW, log: () => {} };
  await assert.rejects(verifyCandidate({ current: pin, candidate: { ...pin, providers: {} }, channel: "nightly" }, io), /refusing a pin that adds a providers section/);
  // The owner may add it: an owner commit isn't an evaluator commit, and once there it stays.
  assert.equal(shape(pin), null, "an evaluator pin with no section still follows one with none");
});

test("no setting shortens the provider lane's 24 hours: BLACKSAND_T3_MIN_AGE_DAYS at 0 or 0.5 still holds a version an hour old", async () => {
  const { spawnSync } = await import("node:child_process");
  // MIN_AGE_DAYS is read when lib/gates.mjs loads, so each setting gets a process of its own.
  const probe = `
    const { firstProviderVersion, newestProviderVersion, providerGate } = await import(${JSON.stringify(new URL("../lib/gates.mjs", import.meta.url).href)});
    const NOW = ${NOW};
    const at = (h) => new Date(NOW - h * 3_600_000).toISOString();
    const meta = { "dist-tags": { latest: "0.51.0" }, versions: { "0.50.0": { _npmUser: { name: "v" }, repository: "github:o/c", dist: { attestations: {} } }, "0.51.0": { _npmUser: { name: "v" }, repository: "github:o/c", dist: { attestations: {} } } }, time: { "0.50.0": at(240), "0.51.0": at(1) } };
    const hooks = async () => [];
    const gate = await providerGate("@openai/codex", "0.51.0", "0.50.0", { meta, now: NOW, hooks });
    const newest = await newestProviderVersion("@openai/codex", "0.50.0", { meta, now: NOW, hooks });
    const edge = { ...meta, time: { ...meta.time, "0.51.0": at(24) } };
    const second = { ...meta, time: { ...meta.time, "0.51.0": new Date(NOW - 24 * 3_600_000 + 1000).toISOString() } };
    console.log(JSON.stringify({
      gate: gate.ok, newest: newest.version, first: firstProviderVersion(meta, { now: NOW }),
      edge: (await providerGate("@openai/codex", "0.51.0", "0.50.0", { meta: edge, now: NOW, hooks })).ok,
      second: (await providerGate("@openai/codex", "0.51.0", "0.50.0", { meta: second, now: NOW, hooks })).ok,
      firstEdge: firstProviderVersion(edge, { now: NOW }),
      explicit: (await providerGate("@openai/codex", "0.51.0", "0.50.0", { meta, now: NOW, hooks, minDays: 0 })).ok,
    }));`;
  for (const days of ["0", "0.5", "1"]) {
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8", env: { ...process.env, BLACKSAND_T3_MIN_AGE_DAYS: days }, timeout: 60_000 });
    assert.equal(ran.status, 0, ran.stderr);
    // An hour old: held in selection, checking and the owner's first pin alike, even when asked for 0 days.
    // Exactly 24 hours: taken; a second younger: held.
    assert.deepEqual(JSON.parse(ran.stdout), { gate: false, newest: null, first: "0.50.0", edge: true, second: false, firstEdge: "0.51.0", explicit: false }, `BLACKSAND_T3_MIN_AGE_DAYS=${days}`);
  }
  // Longer is fine: 2 days holds the 24-hour version too.
  const longer = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8", env: { ...process.env, BLACKSAND_T3_MIN_AGE_DAYS: "2" }, timeout: 60_000 });
  assert.equal(JSON.parse(longer.stdout).edge, false);
});

test("an eligible provider version is found however many newer ones are held: eleven candidates, ten held for a publisher change", async () => {
  const versions = { "1.0.0": { hours: 1000 }, "1.0.1": { hours: 900 } };
  for (let patch = 2; patch <= 11; patch++) versions[`1.0.${patch}`] = { hours: 800 - patch, user: "someone-else" };
  const meta = npm(versions, "1.0.11");
  const found = await newestProviderVersion(CODEX, "1.0.0", { meta, now: NOW, hooks: hooksOf() });
  assert.equal(found.version, "1.0.1");
  assert.deepEqual(found.held.map((h) => h.version), ["1.0.11", "1.0.10", "1.0.9", "1.0.8", "1.0.7", "1.0.6", "1.0.5", "1.0.4", "1.0.3", "1.0.2"]);
  assert.ok(found.held.every((h) => h.flagged[0].flags[0].flag === "new-publisher"));
  // With none eligible, every one is judged and held: none is skipped as if it didn't exist.
  const none = await newestProviderVersion(CODEX, "1.0.1", { meta, now: NOW, hooks: hooksOf() });
  assert.equal(none.version, null);
  assert.equal(none.held.length, 10);
});

// ---------------------------------------------------------- the security fast lane --

test("a provider security fix under 24 hours old takes the security fast lane through proposal and check; ordinary or flagged young versions stay held", async () => {
  const { makeFastLane } = await import("../lib/fastlane.mjs");
  // Codex 1.0.0, pinned and old; 1.0.1, an hour old, from the same publisher and repository; a curated HIGH
  // advisory against 1.0.0 that 1.0.1 fixes. No provenance on either, so continuity reads npm's metadata alone.
  const meta = npm({ "1.0.0": { hours: 240, attestations: false }, "1.0.1": { hours: 1, attestations: false } }, "1.0.1");
  const ADVISORY = { id: "GHSA-2222-3333-4444", severity: "HIGH", packages: [{ pkg: `${CODEX}@1.0.0`, fixed: ["1.0.1"], curatedFixed: ["1.0.1"] }] };
  const realFetch = globalThis.fetch;
  // publisherContinuity reads npm's metadata through lib/gates.mjs npmMeta.
  globalThis.fetch = async (url) => (String(url) === "https://registry.npmjs.org/@openai%2fcodex" ? new Response(JSON.stringify(meta), { status: 200 }) : new Response("not found", { status: 404 }));
  try {
    const io = (open, { approvals = [], metaOf = () => meta } = {}) => ({
      npmMeta: async () => metaOf(),
      dependencyApprovals: approvals,
      hooks: hooksOf(),
      now: () => NOW,
      log: () => {},
      // What's open against the pinned versions, and whether the fix itself is still flagged: the same source.
      openAdvisories: async (packages) => (packages.includes(`${CODEX}@1.0.0`) ? open : []),
      makeFastLane,
    });
    const pin = withProviders({ [CODEX]: "1.0.0" });
    const lane = await proposeProviders({ pin, now: () => new Date(NOW) }, io([ADVISORY]));
    assert.deepEqual(lane.providers, { [CODEX]: "1.0.1" });
    assert.match(lane.report.join("\n"), /@openai\/codex: 1\.0\.0 to \*\*1\.0\.1\*\* \(security fast lane: fixes GHSA-2222-3333-4444 \(publisher vendor, no provenance \(none before either\)\)\)/);
    assert.equal(await verifyCandidate({ current: pin, candidate: withProviders({ [CODEX]: "1.0.1" }), channel: "nightly" }, io([ADVISORY])), "changed");
    // An ordinary young release, with nothing it fixes: held by its age, in both.
    assert.equal((await proposeProviders({ pin, now: () => new Date(NOW) }, io([]))).providers, null);
    await assert.rejects(verifyCandidate({ current: pin, candidate: withProviders({ [CODEX]: "1.0.1" }), channel: "nightly" }, io([])), /under 24 hours old/);
    // A fix only the package's own repository claims (no curated source states it): held.
    const uncurated = { ...ADVISORY, packages: [{ ...ADVISORY.packages[0], curatedFixed: [] }], sources: ["github-repository"] };
    assert.equal((await proposeProviders({ pin, now: () => new Date(NOW) }, io([uncurated]))).providers, null);
    // A fix from another publisher: a red flag (new-publisher) and no publisher continuity. Held; and approving the
    // flag doesn't open the fast lane, which still wants the usual publisher.
    const other = npm({ "1.0.0": { hours: 240, attestations: false }, "1.0.1": { hours: 1, attestations: false, user: "someone-else" } }, "1.0.1");
    const swapped = io([ADVISORY], { metaOf: () => other });
    const held = await newestProviderVersion(CODEX, "1.0.0", { meta: other, now: NOW, hooks: hooksOf(), waive: async () => null });
    assert.equal(held.version, null);
    globalThis.fetch = async (url) => (String(url) === "https://registry.npmjs.org/@openai%2fcodex" ? new Response(JSON.stringify(other), { status: 200 }) : new Response("not found", { status: 404 }));
    const { forgetNpmMeta } = await import("../lib/gates.mjs");
    forgetNpmMeta();
    await assert.rejects(verifyCandidate({ current: pin, candidate: withProviders({ [CODEX]: "1.0.1" }), channel: "nightly" }, swapped), /new-publisher/);
    const approved = io([ADVISORY], { metaOf: () => other, approvals: [{ package: `${CODEX}@1.0.1`, flag: "new-publisher", reason: "synthetic" }] });
    await assert.rejects(verifyCandidate({ current: pin, candidate: withProviders({ [CODEX]: "1.0.1" }), channel: "nightly" }, approved), /under 24 hours old/);
  } finally {
    globalThis.fetch = realFetch;
    (await import("../lib/gates.mjs")).forgetNpmMeta();
  }
});
