// pnpm readPackage hook for the packager's fresh production resolution.
// Prefer the workspace's choice for the same parent. Otherwise use the
// newest compatible verified version. A range we can't prove stays pnpm's.
import { readFileSync } from "node:fs";
import { lockPackages } from "./gates.mjs";
import { parseLockfile, splitPackage, withoutPeers } from "./lockfile.mjs";
import { compareVersions, satisfies } from "./semver.mjs";

export function preferVerified(text) {
  const lock = parseLockfile(text);
  const versions = new Map(), choices = new Map();
  for (const pkg of lockPackages(lock)) {
    const { name, version } = splitPackage(pkg);
    if (!versions.has(name)) versions.set(name, []);
    versions.get(name).push(version);
  }
  for (const list of versions.values()) list.sort((a, b) => compareVersions(b, a));
  for (const [parent, edges] of lock.edges) {
    for (const [field, target] of edges) {
      const key = withoutPeers(parent) + " " + field;
      const pkg = withoutPeers(target);
      // Peer variants may disagree. Never let file order pick a winner.
      choices.set(key, choices.has(key) && choices.get(key) !== pkg ? null : pkg);
    }
  }
  return (pkg) => {
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [name, range] of Object.entries(pkg[field] ?? {})) {
        const candidates = versions.get(name);
        if (!candidates) continue;
        const edge = choices.get(pkg.name + "@" + pkg.version + " " + field + " " + name);
        const preferred = edge && splitPackage(edge);
        try {
          const version = preferred?.name === name && candidates.includes(preferred.version) && satisfies(preferred.version, range)
            ? preferred.version : candidates.find(v => satisfies(v, range));
          if (version) pkg[field][name] = version;
        } catch { /* Tags, aliases, git URLs and unsupported ranges go through the usual checks. */ }
      }
    }
    return pkg;
  };
}

let prefer;
export const hooks = {
  readPackage(pkg) {
    prefer ??= preferVerified(readFileSync(process.env.BLACKSAND_T3_VERIFIED_LOCK, "utf8"));
    return prefer(pkg);
  },
};
