// node --test: the provider lane on a device (lib/selfupdate.mjs, src/trust/check.ts, lib/pin-gates.mjs
// checkProviders), end to end, in throwaway repositories signed with throwaway SSH keys: an evaluator commit that
// moves a provider CLI's pinned version is taken only when this machine re-derives it with the same gate code the
// evaluator and the check use (lib/gates.mjs providerGate): newer, on npm's default channel, 24 hours old, and no
// red flag against the trusted version the owner hasn't approved. A provider's first pin, dropping one and moving
// one back are refused on the commit alone. npm is mocked; nothing here touches this clone or ~/.ssh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { DAY, NIGHTLY, ago, fixture, mockFetch, pin, run } from "./trust-fixtures.mjs";

const CODEX = "@openai/codex";

/** pin.json at the fixture's nightly 3904 (its trusted release), with `providers`. */
const withProviders = (providers, ref = NIGHTLY(3904), sha) => (f) => {
  const value = JSON.parse(pin(ref, sha ?? f.shas[0]));
  return `${JSON.stringify({ ...value, providers }, null, 2)}\n`;
};

/**
 * npm's metadata for CODEX, with a real tarball per version: { version: { publishedAt, user, repository,
 * attestations, scripts } }, and `latest` its dist-tag. Returns { meta, routes } (fetch handlers by URL).
 */
function codexOnNpm(versions, latest) {
  const meta = { name: CODEX, "dist-tags": { latest }, versions: {}, time: {} };
  const routes = {};
  for (const [version, { publishedAt, user = "openai-publisher", repository = "github:openai/codex", attestations = true, scripts = {} }] of Object.entries(versions)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-provider-tgz-"));
    fs.mkdirSync(path.join(tmp, "package"));
    fs.writeFileSync(path.join(tmp, "package", "package.json"), JSON.stringify({ name: CODEX, version, scripts }));
    assert.equal(spawnSync("tar", ["-czf", path.join(tmp, "p.tgz"), "-C", tmp, "package"]).status, 0);
    const bytes = fs.readFileSync(path.join(tmp, "p.tgz"));
    fs.rmSync(tmp, { recursive: true, force: true });
    const url = `https://registry.npmjs.org/${CODEX}/-/codex-${version}.tgz`;
    routes[url] = () => new Response(bytes, { status: 200 });
    meta.versions[version] = { name: CODEX, version, _npmUser: { name: user }, repository, dist: { tarball: url, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`, ...(attestations ? { attestations: { url: "https://registry.npmjs.org/-/npm/v1/attestations/x", provenance: { predicateType: "https://slsa.dev/provenance/v1" } } } : {}) } };
    meta.time[version] = publishedAt;
  }
  return { meta, routes };
}

/** A fixture whose main has the owner's first provider pin (CODEX 0.50.0), taken by this clone already. */
async function laneFixture(version = "0.50.0") {
  const f = fixture();
  f.commit(f.owner, { "pin.json": withProviders({ [CODEX]: version })(f) }, "the owner pins Codex");
  globalThis.fetch = async () => assert.fail("an owner's pin is taken on its signature alone");
  assert.equal(await f.update(), "updated");
  return f;
}

test("a device takes a provider move only once it re-derives it: a version under 24 hours old is held, and taken once it's old enough", async () => {
  const f = await laneFixture();
  const before = f.head();
  const tip = f.commit(f.bot, { "pin.json": withProviders({ [CODEX]: "0.51.0" })(f) }, "Pin provider CLIs: @openai/codex@0.51.0");
  const { meta, routes } = codexOnNpm({ "0.50.0": { publishedAt: ago(10) }, "0.51.0": { publishedAt: ago(1 / 24) } }, "0.51.0");
  mockFetch(routes);
  const providerMeta = async () => meta;
  assert.equal(await f.update({ providerMeta }), "held");
  assert.equal(f.head(), before, "nothing of the update is taken");
  assert.match(f.logs.at(-1), /self-update held: evaluator commit \w+ pins provider versions this machine can't re-derive .*@openai\/codex@0\.51\.0 \(published .*\) is under 24 hours old/);
  // A day on, the same pin passes the same gate, and its admission rests on the clock (checked against npm's).
  assert.equal(await f.update({ providerMeta, now: Date.now() + DAY }), "updated");
  assert.equal(f.head(), tip);
});

test("a red flag against the trusted version holds a provider move until the owner approves that exact version", async () => {
  const f = await laneFixture();
  const before = f.head();
  f.commit(f.bot, { "pin.json": withProviders({ [CODEX]: "0.51.0" })(f) }, "Pin provider CLIs: @openai/codex@0.51.0");
  const { meta, routes } = codexOnNpm({ "0.50.0": { publishedAt: ago(10) }, "0.51.0": { publishedAt: ago(2), user: "someone-else", attestations: false } }, "0.51.0");
  mockFetch(routes);
  const providerMeta = async () => meta;
  assert.equal(await f.update({ providerMeta }), "held");
  assert.equal(f.head(), before);
  assert.match(f.logs.at(-1), /@openai\/codex@0\.51\.0: new-publisher \(before: published by openai-publisher; now: published by someone-else\)/);
  assert.match(f.logs.at(-1), /@openai\/codex@0\.51\.0: provenance-dropped/);
  // The owner approves both flags on that version, in a signed commit of its own; the evaluator's pin is then taken.
  const approvals = { approvals: ["new-publisher", "provenance-dropped"].map((flag) => ({ package: `${CODEX}@0.51.0`, flag, reason: "the vendor moved its release account (synthetic)" })) };
  const tip = f.commit(f.owner, { "lib/dependency-approvals.json": `${JSON.stringify(approvals, null, 2)}\n` }, "approve Codex 0.51.0's red flags");
  assert.equal(await f.update({ providerMeta }), "updated");
  assert.equal(f.head(), tip);
  assert.ok(f.logs.some((line) => /owner approved @openai\/codex@0\.51\.0 new-publisher/.test(line)));
});

test("a provider version npm doesn't have, or above its latest tag, can't be re-derived: refused or held, never taken", async () => {
  const f = await laneFixture();
  const before = f.head();
  f.commit(f.bot, { "pin.json": withProviders({ [CODEX]: "0.52.0" })(f) }, "a version npm doesn't list");
  const { meta, routes } = codexOnNpm({ "0.50.0": { publishedAt: ago(10) }, "0.51.0": { publishedAt: ago(5) } }, "0.51.0");
  mockFetch(routes);
  assert.equal(await f.update({ providerMeta: async () => meta }), "refused");
  assert.equal(f.head(), before);
  assert.match(f.logs.at(-1), /self-update refused: evaluator commit \w+ pins a provider version this machine can't re-derive: @openai\/codex@0\.52\.0: npm has no manifest for it/);
  // On npm, but on another channel than its default (above the latest tag): held.
  run(f.origin, ["reset", "-q", "--hard", before]);
  f.commit(f.bot, { "pin.json": withProviders({ [CODEX]: "0.51.0" })(f) }, "a version above latest");
  const next = codexOnNpm({ "0.50.0": { publishedAt: ago(10) }, "0.51.0": { publishedAt: ago(5) } }, "0.50.0");
  mockFetch(next.routes);
  assert.equal(await f.update({ providerMeta: async () => next.meta }), "held");
  assert.match(f.logs.at(-1), /above npm's latest tag \(0\.50\.0\): not on the default channel/);
});

test("on the commit alone: a provider's first pin, a dropped one, one moved back, and an unknown provider are refused", async () => {
  const f = await laneFixture();
  const base = f.head();
  globalThis.fetch = async () => assert.fail("refused on the commit alone, before any network");
  const cases = [
    ["a first pin", { [CODEX]: "0.50.0", "opencode-ai": "1.4.2" }, /adds a provider pin for opencode-ai; a provider's first pin needs a commit you sign/],
    ["a dropped pin", {}, /drops the @openai\/codex provider pin/],
    ["a move back", { [CODEX]: "0.49.0" }, /moves @openai\/codex back from 0\.50\.0 to 0\.49\.0/],
    ["an unknown provider", { [CODEX]: "0.50.0", "left-pad": "1.0.0" }, /providers: left-pad isn't a provider CLI a pin may name/],
    ["a malformed version", { [CODEX]: "0.51.0-beta.1" }, /providers: @openai\/codex must be a plain version/],
  ];
  for (const [what, providers, why] of cases) {
    run(f.origin, ["reset", "-q", "--hard", base]);
    f.commit(f.bot, { "pin.json": withProviders(providers)(f) }, what);
    assert.equal(await f.update(), "refused", what);
    assert.equal(f.head(), base, what);
    assert.match(f.logs.at(-1), why, what);
  }
});

test("an evaluator commit that moves providers may change pin.json alone, like any evaluator commit", async () => {
  const f = await laneFixture();
  const base = f.head();
  globalThis.fetch = async () => assert.fail("refused on the commit alone");
  f.commit(f.bot, { "pin.json": withProviders({ [CODEX]: "0.51.0" })(f), "lib/rules.mjs": "evil\n" }, "providers and more");
  assert.equal(await f.update(), "refused");
  assert.equal(f.head(), base);
  assert.match(f.logs.at(-1), /not just pin\.json/);
});

test("before the owner's first provider pin, an evaluator commit that adds the providers section, even empty, is refused on the commit alone", async () => {
  const f = fixture();
  const base = f.head();
  globalThis.fetch = async () => assert.fail("refused on the commit alone, before any network");
  // The section alone, and the section beside a forward channel move.
  for (const [what, text] of [
    ["an empty section", withProviders({})(f)],
    ["an empty section beside a channel move", `${JSON.stringify({ ...JSON.parse(pin(NIGHTLY(3917), f.shas[1])), providers: {} }, null, 2)}\n`],
  ]) {
    run(f.origin, ["reset", "-q", "--hard", base]);
    f.commit(f.bot, { "pin.json": text }, what);
    assert.equal(await f.update(), "refused", what);
    assert.equal(f.head(), base, what);
    assert.match(f.logs.at(-1), /adds a providers section; its first version needs a commit you sign/, what);
  }
});

test("a device takes a provider security fix under 24 hours old through the security fast lane, and holds an ordinary or flagged young one", async () => {
  const { forgetNpmMeta } = await import("../lib/gates.mjs");
  // The same release line (1.0.x): the fast lane admits only a fix on the line it fixes.
  const ADVISORY = { id: "GHSA-2222-3333-4444", severity: "HIGH", packages: [{ pkg: `${CODEX}@1.0.0`, fixed: ["1.0.1"], curatedFixed: ["1.0.1"] }] };
  const run1 = async ({ user = "openai-publisher", open = [ADVISORY] } = {}) => {
    const f = await laneFixture("1.0.0");
    const before = f.head();
    const tip = f.commit(f.bot, { "pin.json": withProviders({ [CODEX]: "1.0.1" })(f) }, "Pin provider CLIs: @openai/codex@1.0.1");
    const { meta, routes } = codexOnNpm({ "1.0.0": { publishedAt: ago(10), attestations: false }, "1.0.1": { publishedAt: ago(1 / 24), attestations: false, user } }, "1.0.1");
    // publisherContinuity reads npm's metadata itself (lib/gates.mjs npmMeta).
    forgetNpmMeta();
    mockFetch({ ...routes, "https://registry.npmjs.org/@openai%2fcodex": () => new Response(JSON.stringify(meta), { status: 200 }) });
    const advisories = async (packages) => (packages.includes(`${CODEX}@1.0.0`) ? open : []);
    const result = await f.update({ providerMeta: async () => meta, advisories });
    return { f, before, tip, result };
  };
  try {
    const fixed = await run1();
    assert.equal(fixed.result, "updated", fixed.f.logs.at(-1));
    assert.equal(fixed.f.head(), fixed.tip);
    assert.ok(fixed.f.logs.some((line) => /fast lane: @openai\/codex@1\.0\.1: fixes GHSA-2222-3333-4444 \(publisher openai-publisher/.test(line)));
    // Nothing it fixes: an hour-old version is only too young.
    const ordinary = await run1({ open: [] });
    assert.equal(ordinary.result, "held");
    assert.equal(ordinary.f.head(), ordinary.before);
    assert.match(ordinary.f.logs.at(-1), /@openai\/codex@1\.0\.1 \(published .*\) is under 24 hours old/);
    // A fix from another publisher: red-flagged, and no continuity for the fast lane. Held.
    const swapped = await run1({ user: "someone-else" });
    assert.equal(swapped.result, "held");
    assert.match(swapped.f.logs.at(-1), /new-publisher/);
    assert.match(swapped.f.logs.at(-1), /under 24 hours old/);
  } finally {
    forgetNpmMeta();
  }
});
