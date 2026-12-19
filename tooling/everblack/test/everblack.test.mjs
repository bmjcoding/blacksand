import test from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../everblack.mjs";
import { blocks, severityOf } from "../policy.mjs";

const osv = (vulnerabilities, ecosystem = "npm") => ({
  results: [{ source: { path: "lock" }, packages: [{
    package: { name: "lib", version: "1.2.3", ecosystem }, vulnerabilities,
  }] }],
});
const trivy = (Vulnerabilities) => ({
  SchemaVersion: 2, Results: [{
    Target: "bundle", Class: "lang-pkgs", Type: "npm",
    Packages: [{ Name: "lib", Version: "1.2.3" }], Vulnerabilities,
  }],
});
const issue = { VulnerabilityID: "CVE-2026-12345", PkgName: "lib", InstalledVersion: "1.2.3", Severity: "HIGH" };

test("multiple scanners retain package coverage, provenance and conflicting risk levels", () => {
  const high = osv([{ id: issue.VulnerabilityID, database_specific: { severity: "high" } }]);
  const result = evaluate([high, trivy([issue, { ...issue, Severity: "CRITICAL" }]), osv([], "PyPI")]);
  assert.equal(result.blocked, true);
  assert.equal(result.inventory.length, 2);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.findings[0].sources, ["osv:lock", "trivy:bundle"]);
  assert.deepEqual(result.findings.map(f => f.blocked), [true, true]);
  assert.equal(evaluate([trivy(), osv()]).blocked, false);
});

test("unrated advisories require review and malware can never be waived", () => {
  for (const severity of [undefined, "unrecognized", "critical", "HIGH", "High"]) {
    assert.ok(evaluate([osv([{ id: "GHSA-test", database_specific: { severity } }])]).blocked);
  }
  assert.equal(severityOf("MAL-2026-1", "low"), "MALWARE");
  assert.equal(severityOf("CVE-2026-1", "low", ["CWE-506"]), "MALWARE");
  assert.equal(blocks("MALWARE", true), true);
  assert.equal(blocks("CRITICAL", true), false);
  assert.equal(blocks("UNKNOWN", true), true);
  assert.equal(blocks("HIGH", true), false);
});

test("an invalid second report, missing version, or absent inventory cannot silently pass", () => {
  const empty = trivy();
  empty.Results[0].Packages = [];
  for (const report of [{}, { results: [] }, empty, { SchemaVersion: 2, Results: [] },
    osv([{}]), osv(null), trivy([{}]), trivy([{ ...issue, InstalledVersion: "" }]),
    { ...osv(), experimental_generic_findings: [{}] }, { ...osv(), ...trivy() }]) {
    assert.throws(() => evaluate([osv(), report]));
  }
  assert.throws(() => evaluate([]));
});
