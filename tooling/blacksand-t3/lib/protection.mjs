// The policy travels with the verified updater. Public advisory data can only
// add findings. It cannot authorize a package, a release or an exception.
import { blocks, repairable as canRepair } from "../../everblack/policy.mjs";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { compareVersions, parseVersion } from "./semver.mjs";
import { splitPackage } from "./lockfile.mjs";

const hasEvidence = r => ["age", "publisher"].includes(r.scope) || (typeof r.evidence === "string" && r.evidence.trim());

export function parsePolicy(text) {
  const rules = JSON.parse(text);
  const exact = (pkg) => {
    const { name, version } = splitPackage(pkg);
    return /^(?:@[\w.-]+\/)?[\w.~_-]+$/.test(name) && !version.startsWith("v") && parseVersion(version);
  };
  const digest = value => /^sha512-[A-Za-z0-9+/]{86}==$/.test(value);
  const migration = r => exact(r.source) && splitPackage(r.source).name === splitPackage(r.pkg).name &&
    compareVersions(splitPackage(r.source).version, splitPackage(r.pkg).version) < 0 &&
    digest(r.sourceIntegrity) && digest(r.integrity) && r.publisher.trim() && r.previousPublisher.trim() &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(r.repository) && /^[a-f0-9]{40}$/.test(r.commit) &&
    Object.keys(r.parents).length && Object.entries(r.parents).every(([pkg, p]) =>
      exact(pkg) && digest(p.integrity) && p.range.trim() &&
      (!p.patch || (!p.existingPatch && /^[a-z0-9-]+\.patch$/.test(p.patch))) &&
      (!p.existingPatch || /^[a-f0-9]{64}$/.test(p.existingPatch)));
  if (Object.keys(rules).sort().join() !== "reviews,revokedPackages,revokedReleases" ||
      !rules.revokedReleases.every(sha => /^[a-f0-9]{40}$/.test(sha)) ||
      !rules.revokedPackages.every(exact) ||
      !rules.reviews.every(r => exact(r.pkg) && /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(r.integrity) &&
        (r.scope === "migration" ? migration(r) : /^(age|publisher|GHSA-[a-z0-9-]+|CVE-\d+-\d+)$/.test(r.scope)) && r.reason.trim() &&
        hasEvidence(r) &&
        r.expires.endsWith("Z") && Number.isFinite(Date.parse(r.expires)))) throw new Error("Invalid protection.json");
  return rules;
}

export const policy = parsePolicy(readFileSync(new URL("./protection.json", import.meta.url)));
export const MAX_AGE = 4 * 3600_000;
export const fresh = (time, now = Date.now()) => Number.isSafeInteger(time) && time <= now && now - time < MAX_AGE;
export const hold = (reasonClass, message) => Object.assign(new Error(message), { needs: "maintainer", reasonClass });

export function reviewed(pkg, integrity, scope, { reviews } = policy, now = Date.now()) {
  return Boolean(integrity && reviews.some((r) => r.pkg === pkg && r.integrity === integrity &&
    r.scope === scope && hasEvidence(r) &&
    typeof r.reason === "string" && r.reason.trim() && Date.parse(r.expires) > now));
}

export function checkRelease(sha, rules = policy) {
  if (rules.revokedReleases.includes(sha)) throw hold("release_revoked", `Release ${sha} was revoked by signed policy`);
}

// OSV events form intervals, including prerelease versions. Keep exact
// versions as well as ranges. An unknown boundary requires review.
export function affected(version, versions = [], ranges = []) {
  if (versions.includes(version) || (!versions.length && !ranges.length)) return true;
  return ranges.some((events) => {
    if (!Array.isArray(events) || !events.some(e => e?.introduced)) return true;
    // OSV events can arrive out of order. The latest boundary reached by
    // this version decides membership. A last_affected bound is inclusive.
    let latest = null, inside = false;
    for (const event of events) {
      if (!event || Object.keys(event).length !== 1) return true;
      const [[kind, bound]] = Object.entries(event);
      if (kind === "limit" && bound === "*") continue;
      if (kind === "introduced" && bound === "0") { if (!latest) inside = true; continue; }
      if (!["introduced", "fixed", "limit", "last_affected"].includes(kind) || !parseVersion(bound)) return true;
      const order = compareVersions(version, bound);
      if (order < 0 || (kind === "last_affected" && !order)) continue;
      if (!latest || compareVersions(bound, latest) > 0 || (kind === "introduced" && !compareVersions(bound, latest))) {
        inside = kind === "introduced";
        latest = bound;
      }
    }
    return inside;
  });
}

export function matches(pkg, index) {
  const { name, version } = splitPackage(pkg);
  return (index.get(name) ?? []).filter(([, , versions, ranges]) => affected(version, versions, ranges));
}

export function assess(packages, index, rules = policy, now = Date.now()) {
  const blocked = [], notices = [], repairable = new Set();
  const revoked = new Set(rules.revokedPackages);
  for (const [pkg, integrity] of packages) {
    if (revoked.has(pkg)) blocked.push(pkg + " revoked");
    for (const [id, severity] of matches(pkg, index)) {
      const approved = reviewed(pkg, integrity, id, rules, now);
      if (!approved && canRepair(severity)) repairable.add(pkg);
      const stop = blocks(severity, approved);
      (stop ? blocked : notices).push(`${pkg} ${id} (${severity})`);
    }
  }
  return { blocked, notices, repairable };
}

export function requireSafe(packages, index, log = () => {}) {
  const { blocked, notices } = assess(packages, index);
  if (notices.length) log(`Dependency advisories (${notices.length}): ${notices.slice(0, 12).join(", ")}`);
  if (blocked.length) throw hold("dependency_risk", `Dependency review required: ${blocked.slice(0, 12).join(", ")}`);
}

export function decodeIndex(bytes) {
  return new Map(JSON.parse(gunzipSync(bytes, { maxOutputLength: 96 << 20 })));
}

// Age and publisher reviews are needed at build time. A staged build that
// outlives one must run those gates again. Live advisory reviews are rechecked
// against the index at activation.
export function reviewExpired(inventory, stagedAt, rules = policy, now = Date.now()) {
  if (!Number.isFinite(Date.parse(stagedAt))) return true;
  return rules.reviews.some(({ scope, pkg, integrity, expires }) =>
    (["age", "publisher", "migration"].includes(scope)) && Date.parse(expires) <= now &&
    Date.parse(expires) > Date.parse(stagedAt) && inventory.get(pkg) === integrity);
}
