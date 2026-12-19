import assert from "node:assert/strict";
import { test } from "node:test";
import { planRepairs, improvesInstalled } from "../lib/repairs.mjs";
import { checkResolution } from "../lib/resolution.mjs";
import { dependencyAgeGate, validateInventory } from "../lib/gates.mjs";
import { parsePolicy, assess } from "../lib/protection.mjs";
import { pollOffer } from "../lib/expect.mjs";
import { lockfile } from "./stage-fixtures.mjs";

const now = Date.UTC(2026, 11, 16);
const old = "sha512-AAAA", fixed = "sha512-BBBB", id = "GHSA-aaaa-bbbb-cccc";
const pkg = "demo@1.0.0";
const base = lockfile([pkg]).replace("specifier: 1.0.0", "specifier: ^1.0.0");
const feed = (level = "HIGH") => new Map([["demo", [[id, level, ["1.0.0"]]]]]);
function registry(changes = {}, date = now - 86400000) {
  const info = { _npmUser: { name: "alice" }, repository: "github:example/demo", dist: { integrity: old } };
  const pack = { versions: { "1.0.0": info, "1.0.1": { ...info, dist: { integrity: fixed }, ...changes } },
    time: { "1.0.1": new Date(date).toISOString() } };
  return name => name === "demo" ? pack : { versions: { "2.0.0": { ...info, dependencies: { demo: name === "strict" ? "1.0.0" : "^1" } } } };
}

test("repairs high, critical and moderate, binds verified bytes and rechecks resolution", async () => {
  for (const level of ["HIGH", "CRITICAL", "MEDIUM", "MODERATE"]) {
    const meta = registry();
    const { repairs, expected } = await planRepairs(base, feed(level), { meta, now });
    assert.deepEqual(repairs, [{ selector: pkg, version: "1.0.1", integrity: fixed }]);
    assert.deepEqual([...expected], [["demo@1.0.1", fixed]]);
    const improves = pkg => improvesInstalled(new Set([pkg]), { repairs, expected }, new Map([["demo@1.0.0", old]]));
    assert.ok(improves("demo@1.0.0"));
    assert.ok(!improves("demo@1.0.1"));
    assert.ok(!improves("demo@1.0.2"));
    assert.ok(improvesInstalled(new Set(["demo@1.0.1"]), { expected: new Map([["demo@1.0.2", fixed]]), repairs: [{ selector: pkg, version: "1.0.2" }] }, new Map([[pkg, old]])));
    assert.throws(() => validateInventory([...expected, [pkg, old]], expected, repairs), /reappeared/);
    const options = { overrides: repairs, gate: (a, b) => dependencyAgeGate(a, b, { meta, now }) };
    const lock = lockfile(["demo@1.0.1"]);
    await checkResolution(base, lock.replace(old, fixed), options);
    await assert.rejects(checkResolution(base, lock, options), /substituted/);
    await assert.rejects(checkResolution(base, base, options), /didn't take/);
    assert.throws(() => validateInventory([["demo@1.0.1", old]], expected), /mismatch/);
  }
});

test("an unresolved high blocks, moderate stays visible, malware and unknown never auto-resolve", async () => {
  const unavailable = [registry({}, now - 86399999), registry({ deprecated: "retired" }),
    registry({ _npmUser: { name: "bob" } }), registry({ repository: "github:other/demo" }),
    registry({ dist: {} }), registry({ peerDependencies: { extra: "^2" } }),
    registry({ scripts: { postinstall: "new" } })];
  for (const meta of unavailable) {
    await assert.rejects(planRepairs(base, feed(), { meta, now }), { reasonClass: "dependency_risk" });
    assert.equal((await planRepairs(base, feed("MODERATE"), { meta, now })).repairs.length, 0);
  }
  let calls = 0;
  const meta = () => { calls++; };
  for (const level of ["MALWARE", "UNKNOWN"]) {
    await assert.rejects(planRepairs(base, feed(level), { meta }), { reasonClass: "dependency_risk" });
  }
  for (const index of [new Map(), feed("LOW")]) assert.equal((await planRepairs(base, index, { meta })).repairs.length, 0);
  assert.equal(calls, 0);
  const duringBuild = await planRepairs(base, feed("LOW"), { now, meta: registry(), opportunistic: true });
  assert.equal(duringBuild.repairs.length, 1);
});

test("checks every parent in a diamond and reports a chain to the blocked version", async () => {
  const lock = lockfile(["parent@2.0.0", "strict@2.0.0", pkg])
    .replace("      demo:\n        specifier: 1.0.0\n        version: 1.0.0\n", "")
    .replaceAll("@2.0.0: {}", "@2.0.0:\n    dependencies:\n      demo: 1.0.0");
  const opts = { now, meta: registry() };
  await assert.rejects(planRepairs(lock, feed(), opts), /parent@2.0.0 → demo@1.0.0/);
  assert.equal((await planRepairs(lock.replaceAll("strict", "other"), feed(), opts)).repairs.length, 1);
  for (const range of ["latest", "1.0.0", "<1.0.1", "catalog:", "file:x"]) {
    await assert.rejects(planRepairs(base.replace("^1.0.0", JSON.stringify(range)), feed(), opts), /No verified compatible fix/);
  }
  const stillBad = feed();
  stillBad.get("demo").push(["GHSA-new", "CRITICAL", ["1.0.1"]]);
  await assert.rejects(planRepairs(base, stillBad, opts), /No verified compatible fix/);
});

test("a high exception requires evidence, scope, version, bytes and a live expiry", () => {
  const review = { pkg, integrity: old, scope: id, reason: "not applicable", expires: new Date(now + 1000).toISOString() };
  const parse = r => parsePolicy(JSON.stringify({ reviews: [r], revokedPackages: [], revokedReleases: [] }));
  assert.throws(() => parse(review), /Invalid/);
  const policy = parse({ ...review, evidence: "Review of the affected platform and locked target" });
  assert.equal(assess([[pkg, old]], feed(), policy, now).blocked.length, 0);
  assert.equal(assess([[pkg, fixed]], feed(), policy, now).blocked.length, 1);
  assert.equal(assess([[pkg, old]], feed(), policy, now + 1000).blocked.length, 1);
});

test("a repair of the installed SHA stays available under a newer hold only for its original install", () => {
  const current = { ref: "v1", sha: "same", installedAt: "a", blacksand: "rules" };
  const target = { ...current, held: [{ ref: "v2" }] };
  const pending = { ...current, stagedAt: "b", repairOf: "a" };
  const poll = overrides => pollOffer({ current, target, rules: "rules", ...overrides });
  assert.equal(poll({ target: { ...target, repair: true } }).staged, false);
  assert.equal(poll({ pending }).staged, true);
  assert.equal(poll({ pending, current: { ...current, installedAt: "c" } }), null);
  assert.equal(poll({ pending, target: { ...target, awaitingCheck: true } }), null);
});
