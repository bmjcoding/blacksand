// The owner chooses exact registry bytes. The isolated builder still checks
// pnpm's actual resolution before installation, including any new dependencies.
import { dependencyAgeGate, lockIdentities, npmMeta, pool, registryIntegrity } from "./gates.mjs";
import { parseLockfile, reachablePackages, splitPackage, withoutPeers } from "./lockfile.mjs";
import { assess, matches, policy, requireSafe } from "./protection.mjs";
import { expectedPackages } from "./resolution.mjs";
import { compareVersions, lineOf, parseVersion, satisfies } from "./semver.mjs";

// Preserve one shortest path for reporting, but check every incoming edge.
function graph(lock) {
  const paths = new Map(), parents = new Map();
  for (const [root, deps] of lock.importers) {
    for (const key of deps.values()) if (key && !paths.has(key)) paths.set(key, root.slice(root.indexOf("/") + 1));
  }
  for (const [key, path] of paths) {
    for (const dep of lock.deps.get(key)) if (!paths.has(dep)) paths.set(dep, path + " → " + withoutPeers(key));
  }
  const chains = new Map();
  for (const [parent, deps] of lock.edges) {
    const pkg = withoutPeers(parent);
    if (paths.has(parent) && !chains.has(pkg)) chains.set(pkg, paths.get(parent) + " → " + pkg);
    for (const [field, value] of deps) {
      const target = withoutPeers(value);
      if (!parents.has(target)) parents.set(target, []);
      parents.get(target).push([pkg, field.slice(field.indexOf(" ") + 1)]);
    }
  }
  return { chains, parents };
}

const stable = version => /^\d+\.\d+\.\d+$/.test(version) && parseVersion(version);
const accepts = (range, version) => {
  try { return typeof range === "string" && Boolean(range.trim()) && satisfies(version, range); }
  catch { return false; }
};

// A later advisory can affect a previous repair, absent from the original lock.
export function improvesInstalled(flagged, { expected, repairs }, locked) {
  return [...flagged].some(pkg => {
    if (expected.has(pkg)) return false;
    const { name, version } = splitPackage(pkg);
    return locked.has(pkg) || repairs.some(fix => splitPackage(fix.selector).name === name &&
      lineOf(fix.version) === lineOf(version) && compareVersions(fix.version, version) > 0);
  });
}

export async function planRepairs(text, index, { meta = npmMeta, now = Date.now(), log = () => {}, opportunistic = false, only = null } = {}) {
  const lock = parseLockfile(text);
  const locked = lockIdentities(lock);
  const expected = expectedPackages(lock);
  const { repairable, blocked } = assess(expected, index, policy, now);
  if (opportunistic) {
    for (const pkg of expected.keys()) {
      if (matches(pkg, index).some(([, level]) => ["LOW", "NEGLIGIBLE"].includes(level))) repairable.add(pkg);
    }
  }
  if (!repairable.size && !blocked.length) return { repairs: [], expected };
  const { chains, parents } = graph(lock);
  const targets = [...repairable].filter(pkg => (!only || only.has(pkg)) && locked.has(pkg) && !policy.revokedPackages.includes(pkg) &&
    !matches(pkg, index).some(([, level]) => ["MALWARE", "UNKNOWN"].includes(level)));

  const versions = new Map();
  for (const pkg of locked.keys()) {
    const { name, version } = splitPackage(pkg);
    if (!versions.has(name)) versions.set(name, []);
    versions.get(name).push(version);
  }
  const proposals = await pool(targets, 6, async selector => {
    const { name, version: old } = splitPackage(selector);
    if (!stable(old) || !chains.has(selector) || old.startsWith("0.0.") || lock.patched.has(selector) || lock.patched.has(name)) return;
    const ranges = [...(lock.constraints.get(selector) ?? [])];
    if (ranges.some(range => range === old || range === "=" + old)) return;
    const incoming = parents.get(selector) ?? [];
    const manifest = async pkg => {
      const { name, version } = splitPackage(pkg);
      if (!locked.has(pkg)) return;
      const info = (await meta(name))?.versions?.[version];
      if (info && registryIntegrity(info.dist) === locked.get(pkg)) return info;
    };
    try {
      const original = await manifest(selector);
      if (!original?._npmUser?.name || !original.repository) return;
      const pack = await meta(name);
      const findings = matches(selector, index);
      const required = findings.some(([, level]) => level === "HIGH" || level === "CRITICAL");
      const previous = new Set(findings.map(([id]) => id));
      // A reviewed major is a last resort for a specific transitive edge set.
      // It never overrides a workspace constraint, peer or patched source.
      const review = !only && !ranges.length && policy.reviews.find(r => r.scope === "migration" &&
        r.source === selector && r.sourceIntegrity === locked.get(selector) && Date.parse(r.expires) > now);
      const migration = review && splitPackage(review.pkg).version;
      const candidates = Object.keys(pack.versions).filter(v => stable(v) && (lineOf(v) === lineOf(old) || v === migration) &&
        compareVersions(v, old) > 0 && !pack.versions[v].deprecated && ranges.every(range => accepts(range, v)) &&
        !policy.revokedPackages.includes(name + "@" + v) &&
        matches(name + "@" + v, index).every(([id, level]) => ["LOW", "NEGLIGIBLE"].includes(level) &&
          !previous.has(id)));
      if (!candidates.length) return;
      const parents = {};
      for (const [parent, field] of incoming) {
        if (field !== name) return;
        const info = await manifest(parent);
        const constraints = [info?.optionalDependencies?.[name] ?? info?.dependencies?.[name], info?.peerDependencies?.[name]].filter(Boolean);
        if (!constraints.length) return;
        const approved = review && review.parents[parent];
        if (approved && locked.get(parent) === approved.integrity && constraints.length === 1 &&
            info.dependencies?.[name] === approved.range && !info.peerDependencies?.[name] &&
            !lock.patched.has(splitPackage(parent).name) && lock.patched.get(parent) === approved.existingPatch) {
          parents[parent] = approved;
        }
        ranges.push(...constraints);
      }
      if (!ranges.length) return;
      for (const version of candidates.sort(compareVersions)) {
        const migrating = version === migration;
        if (migrating ? !incoming.every(([parent]) => parents[parent]) : !ranges.every(range => accepts(range, version))) continue;
        const pkg = name + "@" + version;
        const fix = pack.versions[version];
        // An optional fix must not require an unrelated dependency upgrade.
        if (!required && Object.entries({ ...fix.dependencies, ...fix.optionalDependencies }).some(([dep, range]) =>
          !versions.get(dep)?.some(v => accepts(range, v)))) continue;
        if (Object.entries(fix.peerDependencies ?? {}).some(([peer, range]) =>
          original.peerDependencies?.[peer] !== range || (original.peerDependenciesMeta?.[peer]?.optional &&
            !fix.peerDependenciesMeta?.[peer]?.optional))) continue;
        if (["preinstall", "install", "postinstall"].some(hook => fix.scripts?.[hook] && !original.scripts?.[hook])) continue;
        const integrity = registryIntegrity(fix.dist);
        if (!/^sha(256|384|512)-/.test(integrity) || (locked.has(pkg) && locked.get(pkg) !== integrity)) continue;
        if (migrating && (locked.has(pkg) || integrity !== review.integrity)) continue;
        const gate = await dependencyAgeGate(new Map([[selector, locked.get(selector)]]), new Map([[pkg, integrity]]),
          { meta, now, migrations: migrating ? [review] : [] });
        if (gate.ok) return { selector, version, integrity, ...(migrating && { parents }) };
      }
    } catch (error) {
      log("Could not verify a replacement for " + selector + ": " + error.message);
    }
  });

  const repairs = [];
  for (const fix of proposals) {
    if (!fix) continue;
    const { name } = splitPackage(fix.selector);
    const target = name + "@" + fix.version;
    expected.delete(fix.selector);
    expected.set(target, fix.integrity);
    repairs.push(fix);
    log("Proposed dependency repair: " + chains.get(fix.selector) + " → " + target);
  }
  try {
    requireSafe(expected, index);
  } catch (error) {
    const paths = targets.filter(pkg => expected.has(pkg) && matches(pkg, index).some(([, level]) => ["HIGH", "CRITICAL"].includes(level)));
    const why = paths.map(pkg => chains.get(pkg) ?? pkg).slice(0, 10).join("; ");
    if (why) error.message = "No verified compatible fix for " + why + ". " + error.message;
    error.gates = { dependencies: "failed" };
    throw error;
  }
  // Only descendants exclusively below replaced nodes may disappear. Any
  // survivor must still match its original bytes, including shared children.
  const prunable = new Set();
  if (repairs.length) {
    const replaced = new Set(repairs.map(r => r.selector));
    const required = reachablePackages(lock, pkg => replaced.has(pkg));
    for (const fix of repairs) required.add(splitPackage(fix.selector).name + "@" + fix.version);
    for (const pkg of reachablePackages(lock)) if (!required.has(pkg) && !replaced.has(pkg)) prunable.add(pkg);
  }
  return { repairs, expected, prunable };
}
