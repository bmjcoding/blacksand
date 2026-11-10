// The owner's approvals of red-flagged dependency versions
// (lib/dependency-approvals.json). A version that shows a red flag (lib/gates.mjs
// redFlags: another publisher, provenance dropped, another repository, a new
// install script) is held however old it is, until an entry here names that exact
// version and that flag. One entry clears one flag on one version; nothing else.
// A later version from the same new publisher passes without one only once the
// release it's measured against (the pin a machine already trusts) has a
// version from that publisher in it: an owner-signed pin change, or an
// evaluator pin a machine took after this approval.
//
// A repo file, so only a commit the repository owner signs can change it. An
// evaluator-signed commit may change pin.json and nothing else
// (src/trust/evaluator.ts), and every machine reads this file at the tip it
// verified (lib/pin-gates.mjs checkDependencies), so the evaluator's key can't
// approve anything. The evaluator and pin-check read this clone's copy, on main.

import * as fs from "node:fs";

import { parseVersion } from "./semver.mjs";

const FILE = new URL("./dependency-approvals.json", import.meta.url);
const NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9_][\w.~-]*$/i;

/** The red flags an approval can name, and what each means. */
export const RED_FLAGS = Object.freeze({
  "baseline-unavailable": "npm sends no readable manifest for a version the release already uses, so the comparison can't be made in full",
  "new-publisher": "published by an npm account that published none of the versions the release already uses",
  "provenance-dropped": "no npm provenance, though a version the release already uses had it",
  "repository-changed": "declares a repository none of the versions the release already uses did",
  "install-script-added": "adds an install script none of the versions the release already uses had",
  "new-package-install-script": "a package new to the release, with an install script",
});

/** A name@version with an exact registry version (no range, no "v"), or false. */
function isExact(pkg) {
  if (typeof pkg !== "string") return false;
  const at = pkg.lastIndexOf("@");
  const version = pkg.slice(at + 1);
  return at > 0 && NAME.test(pkg.slice(0, at)) && !version.startsWith("v") && parseVersion(version) !== null;
}

/** [{ package, flag, reason }] from this clone's lib/dependency-approvals.json; none when it isn't there. */
export const readDependencyApprovals = () => (fs.existsSync(FILE) ? parseDependencyApprovals(fs.readFileSync(FILE, "utf8")) : []);

/**
 * dependency-approvals.json's text (this clone's, or as committed at some
 * revision) as readDependencyApprovals returns it. Throws on anything but
 * entries of exactly { package: name@version, flag: a RED_FLAGS key, reason },
 * or the same version and flag twice: a file the gates can't read must hold
 * more back, not less.
 */
export function parseDependencyApprovals(text) {
  const parsed = JSON.parse(text);
  const approvals = parsed?.approvals;
  if (!Array.isArray(approvals)) throw new Error("lib/dependency-approvals.json: approvals isn't a list");
  const seen = new Set();
  for (const entry of approvals) {
    const keys = entry && typeof entry === "object" && !Array.isArray(entry) ? Object.keys(entry).sort().join(",") : "";
    if (keys !== "flag,package,reason" || !isExact(entry.package) || typeof entry.flag !== "string" || !Object.hasOwn(RED_FLAGS, entry.flag) || typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new Error(`lib/dependency-approvals.json: invalid entry ${JSON.stringify(entry)}; each is { "package": "name@version", "flag": one of ${Object.keys(RED_FLAGS).join(", ")}, "reason": "why" }`);
    }
    const key = `${entry.package} ${entry.flag}`;
    if (seen.has(key)) throw new Error(`lib/dependency-approvals.json: ${entry.package} ${entry.flag} is approved twice`);
    seen.add(key);
  }
  return approvals.map(({ package: pkg, flag, reason }) => ({ package: pkg, flag, reason }));
}
