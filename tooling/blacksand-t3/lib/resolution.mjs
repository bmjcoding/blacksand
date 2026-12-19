// What a fresh dependency resolution may bring in: WORK's re-resolution under
// security overrides (lib/build.mjs) and the packager's staged production
// install (lib/stage-install.mjs). Resolved with scripts off, checked here
// against age/integrity/local-tree rules, then installed frozen.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { ageText, dependencyAgeGate, heldDependencies, lockIdentities, substitutions } from "./gates.mjs";
import { inTree, parseLockfile, splitPackage, withoutPeers } from "./lockfile.mjs";
import { applyOverrides, overrideFor, readOverrides } from "./overrides.mjs";

// The owner requires every replacement in the final inventory. Preserve any
// digest already locked upstream. New digests are verified during resolution.
export function expectedPackages(text, overrides = readOverrides()) {
  const locked = lockIdentities(text);
  if (!overrides.length) return locked;
  const packages = applyOverrides([...locked.keys()], overrides);
  return new Map(packages.map(pkg => [pkg, locked.get(pkg) ?? null]));
}

/**
 * Checks `resolvedText` against `baseText`: every package comes from the npm
 * registry or upstream's tree, no existing version changed integrity, no
 * overridden version survived, and every newly added version has registry
 * integrity and passes the same age and publisher checks.
 */
export async function checkResolution(baseText, resolvedText, { overrides = readOverrides(), what = "the lockfile", gate = dependencyAgeGate } = {}) {
  const lock = parseLockfile(resolvedText);
  const resolved = lockIdentities(lock);
  const packages = new Set(resolved.keys());
  if (!packages.size) throw new Error(`${what} lists no packages; refusing to install a resolution nothing checked`);
  const survived = [...packages].filter((pkg) => overrideFor(pkg, overrides));
  if (survived.length) throw new Error(`security overrides didn't take: ${survived.join(", ")} still in ${what}`);
  const base = lockIdentities(baseText);
  const swapped = substitutions(base, resolved);
  if (swapped.length) throw new Error(`${what} changed what an already checked version is, so nothing was installed: ${swapped.map(({ pkg, why }) => `${pkg} ${why}`).join(", ")}`);
  for (const { selector, version, integrity } of overrides) {
    if (!integrity) continue;
    const pkg = splitPackage(selector).name + "@" + version;
    if (resolved.get(pkg) !== integrity) throw new Error("Missing or substituted dependency repair: " + pkg);
  }
  const migrations = [];
  for (const { selector, version, parents } of overrides) {
    if (!parents) continue;
    const name = splitPackage(selector).name;
    const pkg = name + "@" + version;
    migrations.push({ source: selector, pkg });
    const seen = new Set();
    if (lock.constraints.has(pkg) || lock.patched.has(pkg) || lock.patched.has(name)) throw new Error("Unexpected migration target: " + pkg);
    for (const [key, edges] of lock.edges) {
      const parent = withoutPeers(key);
      for (const [field, child] of edges) {
        if (withoutPeers(child) !== pkg) continue;
        const p = parents[parent];
        if (!p || !field.endsWith(" " + name) || resolved.get(parent) !== p.integrity) throw new Error("Unreviewed consumer of " + pkg);
        const hash = p.patch ? createHash("sha256").update(fs.readFileSync(new URL("./files/migrations/" + p.patch, import.meta.url))).digest("hex") : p.existingPatch;
        if (lock.patched.get(parent) !== hash || (hash && !key.includes("(patch_hash=" + hash + ")"))) throw new Error("Unexpected consumer patch: " + parent);
        seen.add(parent);
      }
    }
    if (seen.size !== Object.keys(parents).length) throw new Error("Missing reviewed consumer of " + pkg);
  }
  const targets = new Set(overrides.map((o) => `${o.selector.slice(0, o.selector.lastIndexOf("@"))}@${o.version}`));
  const added = [...packages].filter((pkg) => !base.has(pkg) && !targets.has(pkg)).sort();
  if ([...packages].some((pkg) => !base.has(pkg))) {
    const result = await gate(baseText, resolvedText, { migrations });
    const held = heldDependencies(result);
    if (held.length) throw new Error(`${what} resolved versions it can't vouch for (under ${ageText()} old, undated, changed publisher or repository, or mismatched registry bytes), so nothing was installed: ${held.join(", ")}`);
  }
  return { packages, added };
}

/** What a parsed lockfile installs from the checkout instead of a registry. */
export function localSources(lock) {
  const sources = new Map();
  const add = (where, kind, what) => {
    if (!inTree(where)) throw new Error(`pnpm-lock.yaml: ${what} isn't a path in upstream's tree`);
    if (!sources.has(`${kind} ${where}`)) sources.set(`${kind} ${where}`, { where, kind, what });
  };
  for (const key of lock.importers.keys()) add(key.slice(key.indexOf("/") + 1), "link", `workspace project ${key.slice(key.indexOf("/") + 1)}`);
  for (const { importer, name, target } of lock.links) add(target, "link", `${importer}'s link ${name} (${target})`);
  for (const key of lock.packages) {
    const local = /^(file|link|workspace):(.*)$/.exec(splitPackage(key).version);
    if (!local) continue;
    const [, scheme, where] = local;
    const { directory, tarball } = lock.resolutions.get(key) ?? {};
    const kind = typeof directory === "string" ? (scheme === "file" ? "copy" : "link") : scheme === "file" && /^file:/.test(tarball ?? "") ? "tarball" : null;
    const from = kind === "tarball" ? tarball.slice("file:".length) : directory;
    if (!kind || from !== where || where === ".") throw new Error(`pnpm-lock.yaml: ${key} isn't resolved from the folder or file its version names`);
    add(where, kind, key);
  }
  return [...sources.values()];
}

/** `git ls-tree -r -t -z <commit>` output as Map path -> "dir", "file", "symlink" or "submodule". */
export function trackedTree(text) {
  const kinds = { "040000": "dir", "100644": "file", "100755": "file", "120000": "symlink", "160000": "submodule" };
  const tree = new Map();
  for (const entry of text.split("\0").filter(Boolean)) {
    const match = /^(\d{6}) [a-z]+ [0-9a-f]+\t(.+)$/s.exec(entry);
    if (!match || !Object.hasOwn(kinds, match[1])) throw new Error(`can't read git ls-tree's entry ${JSON.stringify(entry.slice(0, 120))}`);
    tree.set(match[2], kinds[match[1]]);
  }
  return tree;
}

/** Throws unless everything `lockText` installs from checkout `root` is tracked by `tree`. */
export function checkLinksInTree(lockText, root, tree) {
  if (!(tree instanceof Map) || !tree.size) throw new Error("checkLinksInTree needs the pinned commit's files (trackedTree)");
  const top = fs.realpathSync(root);
  for (const { where, kind, what } of localSources(parseLockfile(lockText))) {
    let real = null;
    try {
      real = fs.realpathSync(path.join(top, where));
    } catch {}
    if (real === null) throw new Error(`pnpm-lock.yaml: ${what} isn't in upstream's checkout`);
    if (real !== top && !real.startsWith(`${top}${path.sep}`)) throw new Error(`pnpm-lock.yaml: ${what} leads out of upstream's checkout, to ${real}`);
    const at = real === top ? "." : path.relative(top, real).split(path.sep).join("/");
    const want = kind === "tarball" ? "file" : "dir";
    const stat = fs.lstatSync(real);
    const tracked = at === "." ? kind === "link" : inTree(at) && tree.get(at) === want;
    if (!tracked || (want === "dir" ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error(`pnpm-lock.yaml: ${what} is ${at}, which isn't a ${want === "dir" ? "folder" : "file"} upstream's pinned commit has`);
    }
    if (kind === "copy") checkCopiedFolder(real, at, tree, what);
  }
}

function checkCopiedFolder(real, at, tree, what) {
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const inside = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`pnpm-lock.yaml: ${what} holds a symlink, ${inside}; pnpm would copy whatever it points at`);
      const kind = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other";
      if (tree.get(inside) !== kind) throw new Error(`pnpm-lock.yaml: ${what} holds ${inside}, which upstream's pinned commit doesn't`);
      if (kind === "dir") walk(path.join(dir, entry.name), inside);
    }
  };
  walk(real, at);
}
