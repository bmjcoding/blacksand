#!/usr/bin/env node
// Read local scanner reports. The scanners own ecosystem-specific version
// matching. Never compare, for example, a Debian version using npm SemVer.
import { readFileSync } from "node:fs";
import { blocks, severityOf } from "./policy.mjs";

function required(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing package, version, ecosystem, target or advisory ID");
  return value;
}

function list(value) {
  if (!Array.isArray(value)) throw new Error("Invalid scan result list");
  return value;
}

export function evaluate(reports) {
  const inventory = new Map(), findings = new Map();
  let scanner, target;
  function record(ecosystem, name, version, finding) {
    const pkg = { ecosystem: required(ecosystem), name: required(name), version: required(version) };
    const key = JSON.stringify(pkg);
    if (!inventory.has(key)) inventory.set(key, { ...pkg, sources: new Set() });
    const source = scanner + ":" + target;
    inventory.get(key).sources.add(source);
    if (!finding) return;
    const { id, level, cwes } = finding;
    const severity = severityOf(required(id), level, cwes);
    const identity = JSON.stringify([key, id, severity]);
    if (!findings.has(identity)) findings.set(identity, { ...pkg, id, severity, blocked: blocks(severity), sources: new Set() });
    findings.get(identity).sources.add(source);
  }

  for (const report of reports) {
    if (Array.isArray(report.results) && !("Results" in report)) {
      scanner = "osv";
      if ("experimental_generic_findings" in report && list(report.experimental_generic_findings).length) throw new Error("Unsupported OSV generic findings");
      for (const result of report.results) {
        target = required(result.source.path);
        if (!list(result.packages).length) throw new Error("Empty OSV package list");
        for (const { package: pkg, vulnerabilities = [] } of result.packages) {
          const { ecosystem, name, version } = pkg;
          record(ecosystem, name, version);
          for (const v of list(vulnerabilities)) {
            record(ecosystem, name, version, { id: v.id, level: v.database_specific?.severity, cwes: v.database_specific?.cwe_ids });
          }
        }
      }
      if (!report.results.length) throw new Error("No OSV targets");
    } else if (report.SchemaVersion === 2 && !("results" in report)) {
      scanner = "trivy";
      if (!list(report.Results).length) throw new Error("No Trivy targets");
      for (const result of report.Results) {
        target = required(result.Target);
        if (!["os-pkgs", "lang-pkgs"].includes(result.Class) || !list(result.Packages).length) {
          throw new Error("Expected Trivy package inventory, use --scanners vuln --list-all-pkgs");
        }
        for (const pkg of result.Packages) record(result.Type, pkg.Name, pkg.Version);
        const { Vulnerabilities = [] } = result;
        for (const v of list(Vulnerabilities)) {
          record(result.Type, v.PkgName, v.InstalledVersion, { id: v.VulnerabilityID, level: v.Severity, cwes: v.CweIDs });
        }
      }
    } else throw new Error("Expected OSV-Scanner JSON or Trivy JSON schema 2");
  }
  if (!inventory.size) throw new Error("No package inventory");
  const rows = map => Array.from(map.values(), row => ({ ...row, sources: [...row.sources].sort() }));
  const matches = rows(findings);
  return { blocked: matches.some(m => m.blocked), inventory: rows(inventory), findings: matches };
}

if (import.meta.main) {
  try {
    const files = process.argv.slice(2);
    if (!files.length) throw new Error("Usage: node everblack.mjs report.json [report.json ...]");
    const result = evaluate(files.map(file => JSON.parse(readFileSync(file, "utf8"))));
    console.log(JSON.stringify(result));
    process.exitCode = result.blocked ? 1 : 0;
  } catch (error) {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 2;
  }
}
