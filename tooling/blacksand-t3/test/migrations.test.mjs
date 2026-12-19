import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dependencyAgeGate, validateInventory } from "../lib/gates.mjs";
import { addOverrides, overrideFor, raiseCatalog } from "../lib/overrides.mjs";
import { policy, reviewExpired } from "../lib/protection.mjs";
import { planRepairs } from "../lib/repairs.mjs";
import { checkResolution } from "../lib/resolution.mjs";

const review = policy.reviews.find(r => r.source === "tar@7.5.22");
const now = Date.parse("2026-12-19T00:00:00Z");
const parent = "node-gyp@12.4.0";
const p = review.parents[parent];
const hash = createHash("sha256").update(readFileSync(new URL("../lib/files/migrations/" + p.patch, import.meta.url))).digest("hex");
const index = new Map([["tar", [["GHSA-test", "HIGH", ["7.5.22"]]]]]);
const source = { repository: review.repository, _npmUser: { name: "isaacs" }, dist: { integrity: review.sourceIntegrity } };
const target = { repository: review.repository, _npmUser: { name: "GitHub Actions" }, gitHead: review.commit,
  dist: { integrity: review.integrity, attestations: { url: "https://registry.npmjs.org/-/npm/v1/attestations/tar@8.1.9",
    provenance: { predicateType: "https://slsa.dev/provenance/v1" } } } };
const meta = name => name === "tar"
  ? { time: { "8.1.9": "2026-12-15T17:45:00Z" }, versions: { "7.5.22": source, "8.1.9": target } }
  : { versions: { "12.4.0": { dist: { integrity: p.integrity }, dependencies: { tar: "^7.5.4" } } } };

function lock(resolved = false) {
  const version = resolved ? "8.1.9" : "7.5.22";
  const suffix = resolved ? "(patch_hash=" + hash + ")" : "";
  return `lockfileVersion: '9.0'
${resolved ? "patchedDependencies:\n  node-gyp@12.4.0: " + hash : ""}
importers:
  .:
    dependencies:
      node-gyp: 12.4.0${suffix}
packages:
  node-gyp@12.4.0:
    resolution: {integrity: ${p.integrity}}
  tar@${version}:
    resolution: {integrity: ${resolved ? review.integrity : review.sourceIntegrity}}
  old-child@1.0.0:
    resolution: {integrity: sha512-AAAA}
snapshots:
  node-gyp@12.4.0${suffix}:
    dependencies:
      tar: ${version}
  tar@${version}:
    dependencies:
      old-child: 1.0.0
  old-child@1.0.0: {}
`;
}

test("migration applies only to reviewed consumers and validates the effective patch before install", async () => {
  const { repairs, expected, prunable } = await planRepairs(lock(), index, { meta, now });
  assert.deepEqual(repairs, [{ selector: review.source, version: "8.1.9", integrity: review.integrity, parents: { [parent]: p } }]);
  const settings = addOverrides("\noverrides:\n", repairs);
  assert.match(settings, /"node-gyp@12.4.0>tar": 8.1.9/);
  assert.match(settings, /patches\/blacksand-node-gyp-tar8.patch/);
  assert.equal(overrideFor("tar@8.0.0", repairs), null);
  assert.equal(raiseCatalog("catalog:\n  tar: ^7.5.22", repairs), "catalog:\n  tar: ^7.5.22");
  const options = { overrides: repairs, gate: (a, b, opts) => dependencyAgeGate(a, b, { ...opts, meta, now }) };
  await checkResolution(lock(), lock(true), options);
  await assert.rejects(checkResolution(lock(), lock(true).replaceAll(hash, "bad"), options), /consumer patch/);
  await assert.rejects(checkResolution(lock(), lock(true).replaceAll("node-gyp", "other"), options), /Unreviewed consumer/);
  const validate = rows => validateInventory(rows, expected, repairs, prunable);
  const required = [[parent, p.integrity], [review.pkg, review.integrity]];
  validate(required);
  assert.throws(() => validate(required.slice(1)), /mismatch/);
  assert.throws(() => validate([...required, ["old-child@1.0.0", "sha512-BBBB"]]), /mismatch/);
  const shared = lock().replace("      node-gyp:", "      old-child: 1.0.0\n      node-gyp:");
  assert.equal((await planRepairs(shared, index, { meta, now })).prunable.size, 0);
});

test("a migration never authorizes arbitrary publishers, new consumers, changed constraints or revoked safety", async () => {
  const reject = (text, extra = {}, findings = index) =>
    assert.rejects(planRepairs(text, findings, { meta, now, ...extra }), { reasonClass: "dependency_risk" });
  await reject(lock().replaceAll("node-gyp", "other"));
  await reject(lock().replace(p.integrity, "sha512-AAAA"));
  await reject(lock().replace("      node-gyp:", "      tar: 7.5.22\n      node-gyp:"));
  await reject(lock(), { now: Date.parse(review.expires) });
  await reject(lock(), {}, new Map([["tar", [...index.get("tar"), ["GHSA-new", "HIGH", ["8.1.9"]]]]]));
  for (const change of [{ gitHead: "a".repeat(40) }, { _npmUser: { name: "other" } }, { repository: "github:other/tar" },
    { dist: { integrity: review.integrity } }, { dist: { ...target.dist, integrity: "sha512-AAAA" } }]) {
    await reject(lock(), { meta: name => {
      const pack = meta(name);
      if (name === "tar") pack.versions["8.1.9"] = { ...target, ...change };
      return pack;
    } });
  }
  const installed = new Map([[review.pkg, review.integrity]]);
  assert.ok(reviewExpired(installed, new Date(now).toISOString(), policy, Date.parse(review.expires)));
  assert.equal((await dependencyAgeGate(lock(), lock(true), { meta, now })).ok, false);
  assert.equal((await planRepairs(lock(true), index, { meta, now })).repairs.length, 0);
});
