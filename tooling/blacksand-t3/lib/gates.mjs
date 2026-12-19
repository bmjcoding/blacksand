// Supply-chain gates for new dependency versions:
//   - Hard holds: 24-hour minimum release age, clock sanity vs npm registry
//     Date header, non-registry resolution refusal, and integrity substitution.
//   - Require review for changes in the publishing identity:
//     publisher change, dropped provenance, repository change.
// Lifecycle scripts are mechanically blocked by DESKTOP_BUILD_SCRIPTS in
// pnpm-workspace.yaml and lib/stage-install.mjs.

import { createHash } from "node:crypto";
import * as fs from "node:fs";

import { readPrivateJson, writeJsonAtomic } from "./atomic-file.mjs";
import { policy, reviewed } from "./protection.mjs";
import { request } from "./http.mjs";
import { inTree, parseLockfile, splitPackage } from "./lockfile.mjs";
import { compareVersions, parseVersion } from "./semver.mjs";

/** A minimum age in days: a finite, non-negative number, or throws. */
export function ageSetting(value, what = "minimum age") {
  const days = typeof value === "number" ? value : /^\d+(?:\.\d+)?$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isFinite(days) || days < 0) throw new Error(`${what} must be a non-negative number of days, not ${typeof value === "number" ? value : JSON.stringify(value)}`);
  return days;
}

/** The minimum age of every new dependency version, in days (default: 1 = 24 hours). */
export const MIN_AGE_DAYS = Math.max(1, ageSetting(process.env.BLACKSAND_T3_MIN_AGE_DAYS ?? 1, "BLACKSAND_T3_MIN_AGE_DAYS"));

/** A minimum age as messages say it: "24 hours" for 1 day, days when not whole hours. */
export const ageText = (days = MIN_AGE_DAYS) => (Number.isInteger(days * 24) ? `${days * 24} hour${days * 24 === 1 ? "" : "s"}` : `${days} days`);

const REGISTRY = "https://registry.npmjs.org";
const NPM_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9_][\w.~-]*$/i;
const CLOCK_SKEW_MS = 10 * 60_000;
const metaCache = new Map();

/** Forgets the npm metadata cached in this process (tests). */
export const forgetNpmMeta = () => metaCache.clear();

/** A package's npm metadata (packument with publish times), or null if absent. */
export function npmMeta(name) {
  if (!NPM_NAME.test(name)) throw new Error(`${name} isn't an npm package name`);
  if (!metaCache.has(name)) {
    metaCache.set(
      name,
      request(`${REGISTRY}/${name.replace("/", "%2f")}`, { headers: { accept: "application/json" }, notFound: "null", label: `npm registry (${name})` }).then((meta) => {
        if (meta !== null && (typeof meta !== "object" || Array.isArray(meta) || typeof (meta.versions ?? {}) !== "object")) throw new Error(`npm registry sent unreadable metadata for ${name}`);
        return meta;
      }),
    );
  }
  return metaCache.get(name);
}

/** The npm registry's clock in ms since epoch (HTTPS Date header). */
export async function registryTime() {
  let headers;
  try {
    ({ headers } = await request(`${REGISTRY}/`, { method: "HEAD", as: "text", withHeaders: true, attempts: 2, deadlineMs: 60_000, label: "npm registry" }));
  } catch (error) {
    if (!error.headers) throw error;
    headers = error.headers;
  }
  const at = Date.parse(headers.get("date") ?? "");
  if (!Number.isFinite(at)) throw new Error("npm registry sent no Date header");
  return at;
}

/** Why this machine's clock cannot be trusted for 24h release-age checks, or null. */
export async function clockProblem({ now = Date.now(), clock = registryTime, maxSkewMs = CLOCK_SKEW_MS } = {}) {
  const remote = await clock();
  const skew = now - remote;
  if (Math.abs(skew) > maxSkewMs) {
    const mins = Math.round(Math.abs(skew) / 60_000);
    return `this machine's clock is ${mins} minute(s) ${skew > 0 ? "ahead of" : "behind"} the npm registry; fix the clock before trusting dependency release ages`;
  }
  return null;
}

/** A package.json `repository` as https://github.com/owner/repo, lowercased; null when absent. */
export function repoOf(repository) {
  let url = String((repository && typeof repository === "object" ? repository.url : repository) ?? "").trim();
  if (!url) return null;
  url = url
    .replace(/^git\+/, "")
    .replace(/^github:/, "https://github.com/")
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/")
    .replace(/^git:\/\//, "https://");
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
  const github = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i.exec(url);
  return (github ? `https://github.com/${github[1]}/${github[2]}` : url.replace(/\.git$/, "")).toLowerCase();
}

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

/** Strict ISO publish time in ms, or null when missing/invalid. */
export function publishedTime(value) {
  const match = typeof value === "string" ? ISO_TIME.exec(value) : null;
  if (!match) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  const fields = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()];
  return fields.every((field, i) => field === Number(match[i + 1])) ? time : null;
}

const ageDays = (time, now) => (now - time) / 86_400_000;
const LOCAL = /^(?:link|file|workspace):/;
const INTEGRITY = /^(?:sha512|sha384|sha256|sha1)-[A-Za-z0-9+/]+={0,2}$/;
const KNOWN_RESOLUTIONS = new URL("./known-resolutions.txt", import.meta.url);

/** lib/known-resolutions.txt: lockfile packages allowed from outside the registry, as Map key -> integrity. */
export function knownResolutions(text = fs.existsSync(KNOWN_RESOLUTIONS) ? fs.readFileSync(KNOWN_RESOLUTIONS, "utf8") : "") {
  const known = new Map();
  for (const line of text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)) {
    const [key, integrity, extra] = line.split(/\s+/);
    if (extra !== undefined || !INTEGRITY.test(integrity ?? "")) throw new Error(`lib/known-resolutions.txt: "${line}" isn't "<lockfile package> <integrity>"`);
    known.set(key, integrity);
  }
  return known;
}

/** Where a lockfile package comes from: "registry", "local", or "known"; throws otherwise. */
export function resolutionKind(key, resolution, known = knownResolutions()) {
  const { version } = splitPackage(key);
  const fields = resolution && typeof resolution === "object" && !Array.isArray(resolution) ? Object.keys(resolution).sort().join(",") : "";
  if (LOCAL.test(version)) {
    const where = version.replace(LOCAL, "");
    const local = typeof resolution?.directory === "string" ? resolution.directory : /^file:/.test(resolution?.tarball ?? "") ? resolution.tarball.slice(5) : null;
    const plain = fields.split(",").every((field) => ["directory", "integrity", "tarball", "type"].includes(field)) && (resolution.type ?? "directory") === "directory";
    if (plain && local === where && where !== "." && inTree(where)) return "local";
    throw new Error(`pnpm-lock.yaml: ${key} isn't resolved inside upstream's tree (${JSON.stringify(resolution)})`);
  }
  if (known.has(key) && known.get(key) === resolution?.integrity) return "known";
  if (fields !== "integrity" || !INTEGRITY.test(resolution.integrity)) {
    const from = resolution?.tarball ?? resolution?.repo ?? JSON.stringify(resolution);
    throw new Error(`pnpm-lock.yaml: ${key} is resolved from ${from}, not the npm registry; list it in lib/known-resolutions.txt if it's meant to be`);
  }
  if (!parseVersion(version) || version.startsWith("v")) throw new Error(`pnpm-lock.yaml: ${key} isn't a registry version the gates can check`);
  return "registry";
}

/** A pnpm-lock.yaml's registry packages as Map name@version -> integrity. */
export function lockIdentities(text, known = knownResolutions()) {
  const lock = typeof text === "string" ? parseLockfile(text) : text;
  const out = new Map();
  for (const key of lock.packages) {
    if (resolutionKind(key, lock.resolutions.get(key), known) === "registry") out.set(key, lock.resolutions.get(key).integrity);
  }
  if (!out.size) throw new Error("pnpm-lock.yaml lists no registry packages");
  return out;
}

/** `name@version` for every registry package in a pnpm-lock.yaml. */
export const lockPackages = (text) => new Set(lockIdentities(text).keys());

/** The integrity npm's registry states for a version, or null. */
export function registryIntegrity(dist) {
  if (typeof dist?.integrity === "string" && INTEGRITY.test(dist.integrity)) return dist.integrity;
  return typeof dist?.shasum === "string" && /^[0-9a-f]{40}$/.test(dist.shasum) ? `sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}` : null;
}

/** Versions in both `base` and `next` whose integrity changed. */
export function substitutions(base, next) {
  return [...next]
    .filter(([pkg, integrity]) => base.has(pkg) && base.get(pkg) !== integrity)
    .map(([pkg, integrity]) => ({ pkg, why: `resolved to ${integrity}, not ${base.get(pkg)} as before` }))
    .sort((a, b) => a.pkg.localeCompare(b.pkg));
}

function inventory(lock) {
  if (typeof lock === "string") return lockIdentities(lock);
  if (lock instanceof Map) return lock;
  const out = new Map([...lock].map((pkg) => [pkg, null]));
  for (const pkg of out.keys()) {
    const at = typeof pkg === "string" ? pkg.lastIndexOf("@") : -1;
    if (at <= 0 || !NPM_NAME.test(pkg.slice(0, at)) || !parseVersion(pkg.slice(at + 1))) throw new Error(`${pkg} isn't name@version`);
  }
  return out;
}

/** Runs `worker` over `items`, `limit` at a time; returns results in order. */
export async function pool(items, limit, worker) {
  const results = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await worker(items[i]);
      }
    }),
  );
  return results;
}

const isManifest = (info) => Boolean(info) && typeof info === "object" && !Array.isArray(info);

/** Publishing identity changes relative to earlier locked versions. */
function advisoryNotes(version, earlier, meta) {
  const info = meta?.versions?.[version];
  if (!isManifest(info)) return [];
  const base = [...new Set(earlier)].filter((v) => v !== version && isManifest(meta.versions[v])).sort(compareVersions);
  if (!base.length) return [];
  const notes = [];
  const publisher = info._npmUser?.name ?? null;
  const usual = [...new Set(base.map((v) => meta.versions[v]._npmUser?.name).filter(Boolean))];
  if (usual.length && !usual.includes(publisher)) notes.push(`new publisher (${publisher ?? "unnamed"}, was ${usual.join(", ")})`);
  const proven = base.filter((v) => meta.versions[v].dist?.attestations);
  if (proven.length && !info.dist?.attestations) notes.push("npm provenance dropped");
  const repos = [...new Set(base.map((v) => repoOf(meta.versions[v].repository)).filter(Boolean))];
  const declared = repoOf(info.repository);
  if (repos.length && !repos.includes(declared)) notes.push(`repository changed (${declared ?? "none"}, was ${repos.join(", ")})`);
  return notes;
}

// Bridge the online poll and download. Bind advisory notes to the same baseline.
// Persist only verified registry facts, never raw manifests or a pass/fail verdict.
const METADATA_TTL = 5 * 60_000;
const METADATA_LIMIT = 1 << 20;
const checksum = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Checks package versions in `newLock` that `baseLock` doesn't have:
 *   - Hard holds: younger than `minDays`, missing/unreadable publish time, or
 *     integrity mismatch/substitution against `baseLock` or npm registry.
 *   - Require review for: publisher/provenance/repository changes (printed for review).
 */
export async function dependencyAgeGate(baseLock, newLock, {
  minDays = MIN_AGE_DAYS, now = Date.now(), meta: fetchMeta = npmMeta, cacheFile, onProgress, migrations = [],
} = {}) {
  ageSetting(minDays);
  if (!Number.isFinite(now)) throw new Error("dependencyAgeGate needs a time to measure ages from");
  const base = inventory(baseLock);
  const next = inventory(newLock);
  const added = [...next.keys()].filter((pkg) => !base.has(pkg)).sort();
  const substituted = substitutions(
    new Map([...base].filter(([, integrity]) => integrity !== null)),
    new Map([...next].filter(([, integrity]) => integrity !== null)),
  );
  const earlier = new Map();
  for (const pkg of base.keys()) {
    const at = pkg.lastIndexOf("@");
    earlier.set(pkg.slice(0, at), [...(earlier.get(pkg.slice(0, at)) ?? []), pkg.slice(at + 1)]);
  }
  const young = [];
  const unknown = [];
  const advisories = [];
  const baseline = cacheFile && typeof baseLock === "string" ? checksum(baseLock) : null;
  const record = baseline ? readPrivateJson(cacheFile, METADATA_LIMIT) : null;
  let previous = {};
  try {
    if (record?.baseline === baseline && record?.facts && record.checksum === checksum([baseline, record.facts])) {
      previous = record.facts;
    }
  } catch { /* unreadable cache */ }
  const facts = {};
  let completed = 0, cached = 0;
  const report = () => onProgress?.({ completed, total: added.length, cached });
  report();
  await pool(added, 12, async (pkg) => {
    const locked = next.get(pkg);
    // A publisher transition belongs only to a planned, reviewed migration.
    // Cached notes don't bind the source commit or the publishing identity.
    const migration = migrations.find(m => m.pkg === pkg);
    let fact = !migration && previous[pkg];
    if (locked && fact?.integrity === locked && Number.isSafeInteger(fact.checkedAt) &&
        fact.checkedAt <= now && now - fact.checkedAt < METADATA_TTL && publishedTime(fact.publishedAt) !== null &&
        Array.isArray(fact.notes) && fact.notes.every((note) => typeof note === "string")) {
      cached++;
    } else {
      const at = pkg.lastIndexOf("@");
      const name = pkg.slice(0, at);
      const version = pkg.slice(at + 1);
      const meta = await fetchMeta(name);
      const info = meta?.versions?.[version];
      fact = {
        checkedAt: now, publishedAt: info ? meta.time?.[version] : null,
        integrity: registryIntegrity(info?.dist), notes: advisoryNotes(version, earlier.get(name) ?? [], meta),
      };
      if (migration) {
        const r = policy.reviews.find(r => r.scope === "migration" && r.source === migration.source && r.pkg === pkg);
        const before = r && meta?.versions?.[splitPackage(r.source).version];
        const attestation = info?.dist?.attestations;
        if (!r || Date.parse(r.expires) <= now || locked !== r.integrity || base.get(r.source) !== r.sourceIntegrity ||
            registryIntegrity(before?.dist) !== r.sourceIntegrity || before?._npmUser?.name !== r.previousPublisher ||
            info?._npmUser?.name !== r.publisher || info?.gitHead !== r.commit ||
            repoOf(before.repository) !== r.repository || repoOf(info.repository) !== r.repository ||
            attestation?.url !== REGISTRY + "/-/npm/v1/attestations/" + pkg ||
            attestation.provenance?.predicateType !== "https://slsa.dev/provenance/v1") {
          substituted.push({ pkg, why: "migration review expired or provenance changed" });
        } else {
          fact.notes = fact.notes.filter(note => !note.startsWith("new publisher ("));
        }
      }
      if (info && locked !== null && fact.integrity !== locked) {
        substituted.push({ pkg, why: `locked as ${locked}, but the registry's tarball is ${fact.integrity ?? "unstated"}` });
      }
    }
    const { publishedAt, notes } = fact;
    const time = publishedTime(publishedAt);
    const days = earlier.has(splitPackage(pkg).name) ? minDays : Math.max(3, minDays);
    if (time === null || time > now) unknown.push(pkg);
    else if (ageDays(time, now) < days && !reviewed(pkg, locked, "age", undefined, now)) young.push({ pkg, publishedAt, days });
    else if (!migration && baseline && locked && locked === fact.integrity) facts[pkg] = fact;
    if (notes.length && !reviewed(pkg, locked, "publisher", undefined, now)) advisories.push({ pkg, notes });
    completed++;
    report();
  });
  if (baseline && cached < added.length && Object.keys(facts).length) {
    try {
      const data = { baseline, facts, checksum: checksum([baseline, facts]) };
      if (Buffer.byteLength(JSON.stringify(data, null, 2)) < METADATA_LIMIT) writeJsonAtomic(cacheFile, data);
    } catch { /* cache availability never determines the gate */ }
  }
  young.sort((a, b) => a.pkg.localeCompare(b.pkg));
  substituted.sort((a, b) => a.pkg.localeCompare(b.pkg));
  advisories.sort((a, b) => a.pkg.localeCompare(b.pkg));
  unknown.sort();
  const ok = !advisories.length && young.length === 0 && unknown.length === 0 && substituted.length === 0;
  return { ok, added: added.length, young, unknown, substituted, advisories };
}

/** Human-readable lines for every hard-held dependency from dependencyAgeGate. */
export function heldDependencies({ young = [], unknown = [], substituted = [], advisories = [] }) {
  return [
    ...substituted.map(({ pkg, why }) => `${pkg} (${why})`),
    ...advisories.map(({ pkg, notes }) => `${pkg} (${notes.join(", ")})`),
    ...young.map(({ pkg, publishedAt, days }) => `${pkg} (published ${publishedAt}, requires ${ageText(days)})`),
    ...unknown.map((pkg) => `${pkg} (publish time unknown)`),
  ];
}

// A build account may report extra registry packages from the production
// install. It cannot omit or change an expected dependency.
export function validateInventory(rows, expected = [], repairs = [], prunable = new Set()) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 50_000) throw new Error("Missing or oversized dependency inventory");
  const found = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" ||
        typeof row[1] !== "string" || row[1].length > 256 || !INTEGRITY.test(row[1])) throw new Error("Malformed dependency inventory");
    const [pkg, integrity] = row;
    const { name, version } = splitPackage(pkg);
    if (pkg.length > 512 || !NPM_NAME.test(name) || !parseVersion(version) || found.has(pkg)) throw new Error("Invalid dependency identity");
    found.set(pkg, integrity);
  }
  for (const { selector } of repairs) if (found.has(selector)) throw new Error("Repaired dependency reappeared: " + selector);
  for (const [pkg, integrity] of expected) {
    if (!found.has(pkg) && prunable.has(pkg)) continue;
    if (!found.has(pkg) || (integrity && found.get(pkg) !== integrity)) throw new Error("Dependency inventory mismatch for " + pkg);
  }
  return found;
}
