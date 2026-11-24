// The evaluator's gates beyond the strip rules (bin/t3 evaluate): new
// dependency versions must have been public for a while and show no red flag
// the owner hasn't approved, and a new device tool version must be old enough,
// show no such red flag either (dropped provenance among them), and reach no
// network host or analytics library its predecessor didn't.
//
// Hijacked npm packages are usually caught and pulled within a day, so holding
// back only what's new keeps builds close to upstream without taking that risk.
// A release from a stolen token often looks different from the ones before it
// (another publisher, no provenance, a new install script); those wait for the
// owner however old they are (redFlags, lib/dependency-approvals.mjs).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { writeJsonAtomic } from "./atomic-file.mjs";
import { request } from "./http.mjs";
import { UNISOLATED_ENV, readInstallConfig } from "./install-config.mjs";
import { inTree, parseLockfile, splitPackage } from "./lockfile.mjs";
import { compareVersions, parseVersion } from "./semver.mjs";
import { hostsIn } from "./strip-engine.mjs";
import { nativeScanText } from "./native-scan-contexts.mjs";
import { BUILDER_USER, IS_BUILDER, STATE, USE_BUILDER } from "./util.mjs";

/** A minimum age in days: a finite, non-negative number, or this throws (an unreadable setting must not turn a gate off). */
export function ageSetting(value, what = "minimum age") {
  const days = typeof value === "number" ? value : /^\d+(?:\.\d+)?$/.test(String(value)) ? Number(value) : NaN;
  // Finite after conversion too: 400 digits of "9" is a numeric string, and Infinity.
  if (!Number.isFinite(days) || days < 0) throw new Error(`${what} must be a non-negative number of days, not ${typeof value === "number" ? value : JSON.stringify(value)}`);
  return days;
}

/** The minimum age of every new dependency version the gates measure, in days (24 hours): the one place it's set. */
export const MIN_AGE_DAYS = ageSetting(process.env.BLACKSAND_T3_MIN_AGE_DAYS ?? 1, "BLACKSAND_T3_MIN_AGE_DAYS");

/** A minimum age as messages say it: "24 hours" for 1 day, in days only when that isn't whole hours. */
export const ageText = (days = MIN_AGE_DAYS) => (Number.isInteger(days * 24) ? `${days * 24} hour${days * 24 === 1 ? "" : "s"}` : `${days} days`);

const REGISTRY = "https://registry.npmjs.org";
const NPM_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9_][\w.~-]*$/i;
const metaCache = new Map();
/** Forgets the npm metadata read so far in this process (tests). */
export const forgetNpmMeta = () => metaCache.clear();

/** A package's npm metadata (the full packument, which has publish times), or null when npm has no such package. */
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

/**
 * The registry's clock, in milliseconds since the epoch: the Date header of its
 * HTTPS answer (any status), so this machine's clock, which every age here is measured
 * by, can be checked against one it doesn't set (lib/selfupdate.mjs clockProblem).
 */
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

/** A package.json `repository` (object or string, any of npm's spellings) as https://github.com/owner/repo, lowercased; null when absent. */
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

/**
 * A registry publish time in ms, or null when it's missing or not a real ISO
 * timestamp (counted as unknown, never as old). Date.parse would roll
 * 2026-02-30 over to March 2, so every field must survive the round trip.
 */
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

/** Versions that live in upstream's own tree (workspace packages, vendored tarballs), not on a registry. */
const LOCAL = /^(?:link|file|workspace):/;
const INTEGRITY = /^(?:sha512|sha384|sha256|sha1)-[A-Za-z0-9+/]+={0,2}$/;

const KNOWN_RESOLUTIONS = new URL("./known-resolutions.txt", import.meta.url);

/** lib/known-resolutions.txt: lockfile packages the owner allows from outside the registry, as Map key -> integrity. */
export function knownResolutions(text = fs.existsSync(KNOWN_RESOLUTIONS) ? fs.readFileSync(KNOWN_RESOLUTIONS, "utf8") : "") {
  const known = new Map();
  for (const line of text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)) {
    const [key, integrity, extra] = line.split(/\s+/);
    if (extra !== undefined || !INTEGRITY.test(integrity ?? "")) throw new Error(`lib/known-resolutions.txt: "${line}" isn't "<lockfile package> <integrity>"`);
    known.set(key, integrity);
  }
  return known;
}

/**
 * Where a lockfile package comes from: "registry" (an exact npm version whose
 * resolution is only its integrity, so pnpm fetches it from the registry and the
 * registry's own tarball must match), "local" (upstream's own tree, which the
 * pinned commit fixes), or "known" (lib/known-resolutions.txt lists it with this
 * integrity). Anything else, a tarball URL, git or a changed form, throws: the
 * gates couldn't vouch for its contents.
 */
export function resolutionKind(key, resolution, known = knownResolutions()) {
  const { version } = splitPackage(key);
  const fields = resolution && typeof resolution === "object" && !Array.isArray(resolution) ? Object.keys(resolution).sort().join(",") : "";
  if (LOCAL.test(version)) {
    // pnpm writes file: paths from the lockfile's directory, and links only for
    // importers (lib/lockfile.mjs); a link here is held to the same rule. The
    // build checks each is in the pinned commit (lib/resolution.mjs checkLinksInTree).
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

/**
 * A pnpm-lock.yaml's registry packages as Map name@version -> integrity: what a
 * package is includes where it comes from and its exact bytes, so the same
 * version resolved anew is a substitution, not "nothing new". Every document is
 * read (pnpm puts its own toolchain in a first one), structurally
 * (lib/lockfile.mjs); upstream's own packages and owner-listed ones are left out
 * (resolutionKind). Anything else, or no registry packages at all, throws.
 */
export function lockIdentities(text, known = knownResolutions()) {
  const lock = typeof text === "string" ? parseLockfile(text) : text;
  const out = new Map();
  for (const key of lock.packages) {
    if (resolutionKind(key, lock.resolutions.get(key), known) === "registry") out.set(key, lock.resolutions.get(key).integrity);
  }
  if (!out.size) throw new Error("pnpm-lock.yaml lists no registry packages");
  return out;
}

/** `name@version` for every registry package in a pnpm-lock.yaml (lockIdentities). */
export const lockPackages = (text) => new Set(lockIdentities(text).keys());

/** The integrity npm's registry states for a version (sha1 from its shasum when it states nothing stronger), or null. */
export function registryIntegrity(dist) {
  if (typeof dist?.integrity === "string" && INTEGRITY.test(dist.integrity)) return dist.integrity;
  return typeof dist?.shasum === "string" && /^[0-9a-f]{40}$/.test(dist.shasum) ? `sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}` : null;
}

/**
 * Versions in both `base` and `next` (Maps name@version -> integrity) whose
 * integrity changed: [{ pkg, why }].
 */
export function substitutions(base, next) {
  return [...next]
    .filter(([pkg, integrity]) => base.has(pkg) && base.get(pkg) !== integrity)
    .map(([pkg, integrity]) => ({ pkg, why: `resolved to ${integrity}, not ${base.get(pkg)} as before` }))
    .sort((a, b) => a.pkg.localeCompare(b.pkg));
}

/** A lockfile's text, or name@version entries, as Map name@version -> integrity (null: not stated). */
function inventory(lock) {
  if (typeof lock === "string") return lockIdentities(lock);
  const out = new Map([...lock].map((pkg) => [pkg, null]));
  for (const pkg of out.keys()) {
    const at = typeof pkg === "string" ? pkg.lastIndexOf("@") : -1;
    if (at <= 0 || !NPM_NAME.test(pkg.slice(0, at)) || !parseVersion(pkg.slice(at + 1))) throw new Error(`${pkg} isn't name@version`);
  }
  return out;
}

/** Runs `worker` over `items`, `limit` at a time; its results, in order. */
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

/** The npm lifecycle hooks that run when a package is installed. */
const INSTALL_HOOKS = ["preinstall", "install", "postinstall"];

/**
 * What installing a package runs, from its own package.json and files, as
 * [{ hook, command }]: a preinstall, install or postinstall script (any value
 * but an empty one counts); a binding.gyp with neither an install nor a
 * preinstall script ("gyp": node-gyp rebuild, whatever `gypfile` says); and a
 * .hooks folder, which pnpm counts as a build too.
 */
export function hooksOf(manifest, { bindingGyp = false, hooksFolder = false } = {}) {
  const scripts = manifest?.scripts && typeof manifest.scripts === "object" && !Array.isArray(manifest.scripts) ? manifest.scripts : {};
  const set = (value) => value !== undefined && value !== null && value !== "" && value !== false;
  const found = INSTALL_HOOKS.filter((hook) => set(scripts[hook])).map((hook) => ({ hook, command: typeof scripts[hook] === "string" ? scripts[hook] : JSON.stringify(scripts[hook]) }));
  if (bindingGyp && !set(scripts.install) && !set(scripts.preinstall)) found.push({ hook: "gyp", command: "node-gyp rebuild (binding.gyp)" });
  if (hooksFolder) found.push({ hook: ".hooks", command: "files in .hooks/" });
  return found;
}

/**
 * hooksOf a package tarball's bytes (`pkg` names it in errors). Only its listing
 * and its package.json are read; nothing is unpacked or run. It must be one
 * package folder with exactly one package.json at its root, as pnpm, which
 * strips each entry's first folder, would install it; anything else throws.
 */
export function tarballHooks(bytes, pkg) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-hooks-"));
  try {
    const file = path.join(work, "package.tgz");
    fs.writeFileSync(file, bytes);
    const listed = spawnSync("tar", ["-tzf", file], { encoding: "utf8", maxBuffer: 64 << 20 });
    if (listed.status !== 0) throw new Error(`couldn't list ${pkg}'s tarball: ${String(listed.stderr ?? listed.error).trim()}`);
    const entries = listed.stdout.split("\n").filter(Boolean);
    const clean = entries.map((entry) => path.posix.normalize(entry.replace(/^\.\//, "")).replace(/\/+$/, ""));
    if (clean.some((entry) => entry.startsWith("/") || entry === ".." || entry.startsWith("../"))) throw new Error(`${pkg}'s tarball has entries outside its folder`);
    const tops = new Set(clean.filter((entry) => entry !== ".").map((entry) => entry.split("/")[0]));
    if (tops.size !== 1) throw new Error(`${pkg}'s tarball doesn't have one package folder (${[...tops].slice(0, 5).join(", ") || "it's empty"})`);
    const [top] = tops;
    const named = (rel) => entries.filter((_, i) => clean[i] === `${top}/${rel}`);
    const manifests = named("package.json");
    // tar takes the name it extracts as a pattern: one with pattern characters could match another entry.
    if (manifests.length !== 1 || /[*?[\\]/.test(manifests[0])) throw new Error(`${pkg}'s tarball has ${manifests.length === 1 ? "an unreadable" : manifests.length} package.json at its root`);
    const read = spawnSync("tar", ["-xzOf", file, manifests[0]], { maxBuffer: 16 << 20 });
    if (read.status !== 0) throw new Error(`couldn't read ${pkg}'s package.json: ${String(read.stderr ?? read.error).trim()}`);
    let manifest;
    try {
      manifest = JSON.parse(read.stdout.toString("utf8"));
    } catch {
      throw new Error(`${pkg}'s package.json isn't JSON`);
    }
    return hooksOf(manifest, { bindingGyp: named("binding.gyp").length > 0, hooksFolder: clean.some((entry) => entry.startsWith(`${top}/.hooks/`)) });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Where a tarball's hooks summary (hooksOf) may be kept between runs, per tarball. */
const HOOK_CACHE_FILE = "tarball-hooks.json";
/** How many tarballs the cache remembers; the oldest go first. */
const HOOK_CACHE_MAX = 5000;
const HOOK_NAMES = new Set([...INSTALL_HOOKS, "gyp", ".hooks"]);
const STRONG = /^sha(?:512|384|256)-[A-Za-z0-9+/]+={0,2}$/;

/**
 * The file that keeps tarballs' hooks summaries between runs, or null to keep
 * them for this process only. Only an install whose upstream builds run as its
 * build account (install.json without unisolatedBuild, the account set up) keeps
 * one, in the clone's own state/, which that account and the upstream scripts it
 * runs can't write. Never as the build account itself, nor where upstream builds
 * as you (--unisolated-build, BLACKSAND_T3_UNISOLATED_BUILD=1 in CI, a checkout
 * that isn't an install): there upstream's scripts could write the file.
 */
export function hookCachePath({ isBuilder = IS_BUILDER || os.userInfo().username === BUILDER_USER, useBuilder = USE_BUILDER, config = savedInstallConfig(), env = process.env, state = STATE } = {}) {
  if (isBuilder || !useBuilder) return null;
  if (!config || config.unisolatedBuild === true || env[UNISOLATED_ENV] === "1") return null;
  return path.join(state, HOOK_CACHE_FILE);
}

/** The saved install config, or null when there's none or it can't be read (then nothing is kept). */
function savedInstallConfig() {
  try {
    return readInstallConfig();
  } catch {
    return null;
  }
}

/** A hooks summary as the cache keeps it, or null when it isn't one (then the tarball is read again). */
const cachedHooks = (value) =>
  Array.isArray(value) && value.every((h) => h && typeof h === "object" && HOOK_NAMES.has(h.hook) && typeof h.command === "string" && Object.keys(h).length === 2) ? value : null;

const hookFiles = new Map();

/**
 * The hooks cache in `file` as Map integrity -> hooks, read once per process.
 * A file that's missing, unreadable or malformed counts as empty, and a
 * malformed entry as absent: either way the tarball is fetched again.
 */
function hookFile(file) {
  if (!hookFiles.has(file)) {
    const entries = new Map();
    try {
      const { v, hooks } = JSON.parse(fs.readFileSync(file, "utf8"));
      if (v === 1 && hooks && typeof hooks === "object" && !Array.isArray(hooks)) {
        for (const [integrity, value] of Object.entries(hooks)) if (STRONG.test(integrity) && cachedHooks(value)) entries.set(integrity, value);
      }
    } catch {
      // Missing or unreadable: start empty.
    }
    hookFiles.set(file, entries);
  }
  return hookFiles.get(file);
}

/** Keeps `hooks` for `integrity` in `file`, the oldest dropped past HOOK_CACHE_MAX; a failed write keeps nothing. */
function keepHooks(file, integrity, hooks) {
  const entries = hookFile(file);
  entries.delete(integrity);
  entries.set(integrity, hooks);
  for (const oldest of entries.keys()) {
    if (entries.size <= HOOK_CACHE_MAX) break;
    entries.delete(oldest);
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, { v: 1, hooks: Object.fromEntries(entries) });
  } catch {
    // Only a cache: the next run reads the tarball again.
  }
}

const hookCache = new Map();

/**
 * What installing `name@version` runs (hooksOf), read from its registry tarball,
 * checked against the integrity npm states for it: never from npm's metadata,
 * which a publisher writes apart from the tarball while pnpm runs what the
 * tarball says. Throws when the tarball can't be fetched or read, or doesn't
 * match. `meta` reads npm's metadata.
 *
 * Kept per version and integrity for this process, and, for a sha256 or
 * stronger integrity, in `cache` (hookCachePath) between runs, so an hourly
 * check of a held pin doesn't download again. That file can't be poisoned
 * into hiding a hook: its key is the integrity the bytes were verified
 * against (any other tarball has another key), its value is what those bytes
 * said, and only the owner's account, which runs no upstream code, can write it.
 */
export async function packageHooks(name, version, { meta = npmMeta, cache = defaultHookCache() } = {}) {
  const pkg = `${name}@${version}`;
  const dist = (await meta(name))?.versions?.[version]?.dist;
  const integrity = registryIntegrity(dist);
  if (!integrity || typeof dist?.tarball !== "string") throw new Error(`npm states no tarball and integrity for ${pkg}`);
  if (!/^https:\/\//.test(dist.tarball)) throw new Error(`${pkg}'s tarball isn't served over https`);
  const key = `${pkg} ${integrity}`;
  if (!hookCache.has(key)) {
    const kept = cache && STRONG.test(integrity) ? hookFile(cache).get(integrity) : undefined;
    hookCache.set(
      key,
      kept
        ? Promise.resolve(kept)
        : request(dist.tarball, { as: "bytes", label: `${pkg} tarball` }).then((bytes) => {
            const cut = integrity.indexOf("-");
            if (createHash(integrity.slice(0, cut)).update(bytes).digest("base64") !== integrity.slice(cut + 1)) throw new Error(`${pkg}'s tarball doesn't match the registry's integrity hash`);
            const hooks = tarballHooks(bytes, pkg);
            if (cache && STRONG.test(integrity)) keepHooks(cache, integrity, hooks);
            return hooks;
          }),
    );
  }
  return hookCache.get(key);
}

let hookCacheFile;
/** hookCachePath, worked out once per process. */
const defaultHookCache = () => (hookCacheFile === undefined ? (hookCacheFile = hookCachePath()) : hookCacheFile);

const scriptText = (scripts) => scripts.map(({ hook, command }) => `${hook}: ${command}`).join("; ");
const isManifest = (info) => Boolean(info) && typeof info === "object" && !Array.isArray(info);

/**
 * The red flags on `name@version`, whose npm metadata is `meta`, against
 * `earlier`: the versions of it the trusted release uses (none: it never had
 * the package). Each is { flag, before, now, scripts? }, `before` and `now` the
 * evidence as plain text:
 *   - "baseline-unavailable": npm sends no readable manifest for one of them, so
 *     the comparison can't be made in full; held, never narrowed to the rest;
 *   - "new-publisher": an npm account that published none of them published it;
 *   - "provenance-dropped": one of them carried npm provenance and it doesn't;
 *   - "repository-changed": it declares a repository none of them did;
 *   - "install-script-added": it has an install hook none of them had;
 *   - "new-package-install-script": no earlier version, and it has an install hook.
 * Install hooks come from tarballs (packageHooks; `hooks` replaces it, for
 * tests): this version's, and the earlier ones' only when it has any. A package new to the release without
 * install hooks has none. [] when npm has no manifest for this version itself
 * (the age gate fails it as unknown).
 */
export async function redFlags(name, version, earlier, { meta, hooks = null } = {}) {
  const hooksAt = hooks ?? ((n, v) => packageHooks(n, v, { meta: async () => meta }));
  const info = meta?.versions?.[version];
  if (!isManifest(info)) return [];
  const flags = [];
  const trusted = [...new Set(earlier)].filter((v) => v !== version).sort(compareVersions);
  const missing = trusted.filter((v) => !isManifest(meta.versions[v]));
  const base = trusted.filter((v) => isManifest(meta.versions[v]));
  if (missing.length) flags.push({ flag: "baseline-unavailable", before: `${missing.join(", ")} in the trusted release`, now: `npm sends no readable manifest for ${missing.length === 1 ? "it" : "them"}, so it can't be compared` });
  const publisher = info._npmUser?.name ?? null;
  const usual = [...new Set(base.map((v) => meta.versions[v]._npmUser?.name).filter(Boolean))];
  if (usual.length && !usual.includes(publisher)) flags.push({ flag: "new-publisher", before: `published by ${usual.join(", ")}`, now: `published by ${publisher ?? "an unnamed account"}` });
  const proven = base.filter((v) => meta.versions[v].dist?.attestations);
  if (proven.length && !info.dist?.attestations) flags.push({ flag: "provenance-dropped", before: `npm provenance on ${proven.join(", ")}`, now: "no npm provenance" });
  const repos = [...new Set(base.map((v) => repoOf(meta.versions[v].repository)).filter(Boolean))];
  const declared = repoOf(info.repository);
  if (repos.length && !repos.includes(declared)) flags.push({ flag: "repository-changed", before: `repository ${repos.join(", ")}`, now: `repository ${declared ?? "none"}` });
  const scripts = await hooksAt(name, version);
  if (scripts.length && !trusted.length) flags.push({ flag: "new-package-install-script", before: "no earlier version in the release", now: scriptText(scripts), scripts });
  else if (scripts.length) {
    const had = new Set();
    for (const v of base) for (const { hook } of await hooksAt(name, v)) had.add(hook);
    const added = scripts.filter(({ hook }) => !had.has(hook));
    if (added.length) flags.push({ flag: "install-script-added", before: had.size ? `install hooks ${[...had].join(", ")}` : base.length ? "no install hooks" : "no readable earlier version", now: scriptText(added), scripts: added });
  }
  return flags;
}

/**
 * redFlags on `pkg` (name@version) against `earlier`, sorted into those
 * `approvals` (lib/dependency-approvals.mjs) accept and those still open: {
 * open, approved: [{ pkg, flag, reason }] }. Only an entry naming this exact
 * version and flag clears one. The dependency gate and the device tool reviews
 * (lib/device-tools.mjs) share it. `meta`: npm's metadata for its name.
 */
export async function judgeFlags(pkg, earlier, { meta, approvals = [], hooks = null }) {
  const at = pkg.lastIndexOf("@");
  const open = [];
  const approved = [];
  for (const flag of await redFlags(pkg.slice(0, at), pkg.slice(at + 1), earlier, { meta, hooks })) {
    const approval = approvals.find((a) => a.package === pkg && a.flag === flag.flag);
    if (approval) approved.push({ pkg, flag: flag.flag, reason: approval.reason });
    else open.push(flag);
  }
  return { open, approved };
}

/** The approval entry (lib/dependency-approvals.json) that would accept `flag` on `pkg`, for the report to quote. */
export const approvalEntry = (pkg, flag) => ({ package: pkg, flag, reason: "<why you accept it>" });

/**
 * Package versions in `newLock` that `baseLock` doesn't have and that were published
 * less than `minDays` ago, or show a red flag (redFlags, against the versions of
 * the same package `baseLock` has) that `approvals` doesn't accept: { ok, added,
 * young: [{ pkg, publishedAt }], waived: [{ pkg, publishedAt, reason }], unknown,
 * substituted: [{ pkg, why }], flagged: [{ pkg, publishedAt, flags }], approved:
 * [{ pkg, flag, reason }], newPackages }. Each side is a pnpm-lock.yaml's text or
 * name@version entries. A version without a readable publish time is unknown,
 * which fails the gate too. Where lockfiles state integrity, a version both have
 * must keep its integrity and a new one must have the registry's (else
 * substituted, which fails). `waive(pkg, { publishedAt })` (lib/fastlane.mjs)
 * may let a young version through with a reason: a security fix; it never
 * clears a red flag. `approvals` (lib/dependency-approvals.mjs, owner-signed;
 * none unless given) clears one flag on one version each, by exact match
 * (judgeFlags). A version whose red flags can't be judged (its tarball
 * unreadable: packageHooks) is held as `unjudged`: [{ pkg, why }].
 * `hooks` replaces packageHooks, for tests. `newPackages`: names with no version
 * in `baseLock`, for the report.
 */
export async function dependencyAgeGate(baseLock, newLock, { minDays = MIN_AGE_DAYS, now = Date.now(), waive = null, approvals = [], hooks = null } = {}) {
  ageSetting(minDays);
  if (!Number.isFinite(now)) throw new Error("dependencyAgeGate needs a time to measure ages from");
  const base = inventory(baseLock);
  const next = inventory(newLock);
  const added = [...next.keys()].filter((pkg) => !base.has(pkg)).sort();
  const substituted = substitutions(
    new Map([...base].filter(([, integrity]) => integrity !== null)),
    new Map([...next].filter(([, integrity]) => integrity !== null)),
  );
  // The versions of each package the trusted side already uses: what a red flag is measured against.
  const earlier = new Map();
  for (const pkg of base.keys()) {
    const at = pkg.lastIndexOf("@");
    earlier.set(pkg.slice(0, at), [...(earlier.get(pkg.slice(0, at)) ?? []), pkg.slice(at + 1)]);
  }
  const young = [];
  const waived = [];
  const unknown = [];
  const flagged = [];
  const approved = [];
  const unjudged = [];
  await pool(added, 8, async (pkg) => {
    const at = pkg.lastIndexOf("@");
    const name = pkg.slice(0, at);
    const meta = await npmMeta(name);
    const info = meta?.versions?.[pkg.slice(at + 1)];
    const publishedAt = meta?.time?.[pkg.slice(at + 1)];
    const time = info ? publishedTime(publishedAt) : null;
    const locked = next.get(pkg);
    const swapped = info && locked !== null && registryIntegrity(info.dist) !== locked;
    if (swapped) substituted.push({ pkg, why: `locked as ${locked}, but the registry's tarball is ${registryIntegrity(info.dist) ?? "unstated"}` });
    if (time === null) unknown.push(pkg);
    else if (ageDays(time, now) < minDays) {
      const reason = waive ? await waive(pkg, { publishedAt }) : null;
      if (reason) waived.push({ pkg, publishedAt, reason });
      else young.push({ pkg, publishedAt });
    }
    // A version npm doesn't have or dates, or whose bytes aren't the lock's, fails already: its tarball isn't one to judge.
    if (!info || swapped || time === null) return;
    let judged;
    try {
      judged = await judgeFlags(pkg, earlier.get(name) ?? [], { meta, approvals, hooks });
    } catch (error) {
      // Not judged is held, never passed.
      unjudged.push({ pkg, why: String(error?.message ?? error).split("\n")[0] });
      return;
    }
    approved.push(...judged.approved);
    if (judged.open.length) flagged.push({ pkg, publishedAt: publishedAt ?? null, flags: judged.open });
  });
  for (const list of [young, waived, substituted, flagged, unjudged]) list.sort((a, b) => a.pkg.localeCompare(b.pkg));
  approved.sort((a, b) => a.pkg.localeCompare(b.pkg) || a.flag.localeCompare(b.flag));
  unknown.sort();
  const newPackages = [...new Set(added.map((pkg) => pkg.slice(0, pkg.lastIndexOf("@"))))].filter((name) => !earlier.has(name)).sort();
  const ok = young.length === 0 && unknown.length === 0 && substituted.length === 0 && flagged.length === 0 && unjudged.length === 0;
  return { ok, added: added.length, young, waived, unknown, substituted, flagged, approved, unjudged, newPackages };
}

// ---------------------------------------------------------------------------
// The provider lane (pin.json `providers`): each provider CLI the server installs
// is pinned to an exact version, under the one rule for waiting every dependency
// follows. The evaluator proposes it (newestProviderVersion), the check and every
// device re-derive it (providerGate), all with this code.

/** A provider version a pin may hold: plain major.minor.patch (src/trust/pin.ts PROVIDER_VERSION). */
const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Whether provider CLI `name` may move from `previous` (the version the pin it's
 * measured against holds) to `version`, on npm's metadata `meta`: a plain version
 * strictly newer than `previous`, on the package's default channel (at or below
 * its `latest` tag), published at least `minDays` ago by npm's own time, and with
 * no red flag against `previous` (redFlags: a new publisher, dropped provenance, a
 * changed repository, an added install hook) that `approvals` doesn't accept.
 * Provenance never shortens the wait, and nothing waives it: there's no fast
 * lane here, but the security fast lane's (`waive`, lib/fastlane.mjs providerFastLane), which may pass a
 * young version that fixes an advisory open against the pinned one, from the usual publisher; it never clears a
 * red flag. { ok, reasons, waived (the fast lane's reason, when it passed the age), final (a reason no later time or approval changes:
 * not a plain version, not newer, or not on npm), publishedAt, flagged: [{ pkg,
 * publishedAt, flags }], approved: [{ pkg, flag, reason }], unjudged }.
 */
export async function providerGate(name, version, previous, { meta, minDays = MIN_AGE_DAYS, now = Date.now(), approvals = [], hooks = null, waive = null }) {
  minDays = providerWait(minDays);
  if (!Number.isFinite(now)) throw new Error("providerGate needs a time to measure ages from");
  const pkg = `${name}@${version}`;
  const result = { ok: false, reasons: [], final: false, publishedAt: null, flagged: [], approved: [], unjudged: [] };
  const say = (reason) => (result.reasons.push(reason), result);
  const never = (reason) => ((result.final = true), say(reason));
  if (!PLAIN_VERSION.test(String(version)) || !PLAIN_VERSION.test(String(previous))) return never(`${pkg}: a provider moves only between plain versions (from ${previous})`);
  if (compareVersions(version, previous) <= 0) return never(`${pkg} isn't newer than the pinned ${previous}`);
  const info = meta?.versions?.[version];
  if (!isManifest(info)) return never(`${pkg}: npm has no manifest for it`);
  const latest = meta["dist-tags"]?.latest;
  if (!parseVersion(latest) || compareVersions(version, latest) > 0) return say(`${pkg} is above npm's latest tag (${latest ?? "none"}): not on the default channel`);
  result.publishedAt = meta.time?.[version] ?? null;
  const time = publishedTime(result.publishedAt);
  if (time === null) say(`${pkg}: npm states no publish time for it`);
  else if (ageDays(time, now) < minDays) {
    // The security fast lane alone waives the age: a curated fix, from the usual publisher (lib/fastlane.mjs).
    const reason = waive ? await waive(pkg, { publishedAt: result.publishedAt }) : null;
    if (reason) result.waived = reason;
    else say(`${pkg} (published ${result.publishedAt}) is under ${ageText(minDays)} old`);
  }
  try {
    const judged = await judgeFlags(pkg, [previous], { meta, approvals, hooks });
    result.approved = judged.approved;
    if (judged.open.length) {
      result.flagged.push({ pkg, publishedAt: result.publishedAt, flags: judged.open });
      result.reasons.push(...flagLines({ pkg, flags: judged.open }));
    }
  } catch (error) {
    // Not judged is held, never passed.
    const why = String(error?.message ?? error).split("\n")[0];
    result.unjudged.push({ pkg, why });
    say(`${pkg}: its red flags couldn't be judged: ${why}`);
  }
  result.ok = result.reasons.length === 0;
  return result;
}

/**
 * The publish time npm states for each provider version `providers` pins: { name: ISO time }, those it can read.
 * A build carries them (rule provider/pinned-versions-file), so an npm install of exactly a pinned version the
 * security fast lane took under 24 hours old is excepted alone (blacksandReleaseAge.ts pinnedInstallAction:
 * pnpm excludes that one version; npm holds it); one it can't read keeps the 24-hour rule, and that install waits.
 */
export async function providerPublishTimes(providers, { meta = npmMeta } = {}) {
  const times = {};
  for (const [name, version] of Object.entries(providers ?? {})) {
    try {
      const at = (await meta(name))?.time?.[version];
      if (publishedTime(at) !== null) times[name] = at;
    } catch {
      // Unread: the install keeps the 24-hour cutoff.
    }
  }
  return times;
}

/**
 * The provider lane's one rule for waiting: at least 24 hours, whatever BLACKSAND_T3_MIN_AGE_DAYS says. That
 * setting can lengthen the wait, never shorten it here: a provider has no fast lane, and only an explicit Update
 * to latest skips the wait (docs/decisions/0003-update-pipeline.md).
 */
export const PROVIDER_MIN_AGE_DAYS = 1;
const providerWait = (minDays) => Math.max(ageSetting(minDays, "the provider lane's minimum age"), PROVIDER_MIN_AGE_DAYS);

/**
 * The owner's first pin of provider CLI `name` (bin/t3 provider-pin): the newest plain version on npm's default
 * channel (at or below its latest tag) at least the provider lane's minimum age old, or null. `meta`: npm's metadata.
 */
export function firstProviderVersion(meta, { minDays = MIN_AGE_DAYS, now = Date.now() } = {}) {
  const wait = providerWait(minDays);
  const latest = meta?.["dist-tags"]?.latest;
  if (!parseVersion(latest)) return null;
  return (
    Object.keys(meta.versions ?? {})
      .filter((v) => PLAIN_VERSION.test(v) && compareVersions(v, latest) <= 0 && isManifest(meta.versions[v]))
      .filter((v) => {
        const time = publishedTime(meta.time?.[v]);
        return time !== null && ageDays(time, now) >= wait;
      })
      .sort((a, b) => compareVersions(b, a))[0] ?? null
  );
}

/**
 * The version the provider lane proposes for `name` after `previous`: the newest
 * plain version on npm's default channel, newer than `previous`, that passes
 * providerGate. Versions too young are passed over without downloading anything;
 * the rest are judged newest first until one passes: every one, however many newer
 * ones are held, so an eligible version is never hidden behind held ones. { version (null when
 * none passes: the pin stays), held: [{ version, publishedAt, reasons, flagged? }], gate (the passing
 * version's providerGate result, or null) }.
 */
export async function newestProviderVersion(name, previous, { meta, minDays = MIN_AGE_DAYS, now = Date.now(), approvals = [], hooks = null, waive = null }) {
  minDays = providerWait(minDays);
  const latest = meta?.["dist-tags"]?.latest;
  const held = [];
  if (!parseVersion(latest)) return { version: null, held: [{ version: null, reasons: [`npm states no latest tag for ${name}`] }], gate: null };
  const candidates = Object.keys(meta.versions ?? {})
    .filter((v) => PLAIN_VERSION.test(v) && compareVersions(v, previous) > 0 && compareVersions(v, latest) <= 0)
    .sort((a, b) => compareVersions(b, a));
  for (const version of candidates) {
    const time = publishedTime(meta.time?.[version]);
    // A young version is judged only when the fast lane takes it; otherwise nothing is downloaded for it.
    let lane = waive;
    if (time !== null && ageDays(time, now) < minDays) {
      const reason = waive ? await waive(`${name}@${version}`, { publishedAt: meta.time[version] }) : null;
      if (!reason) {
        held.push({ version, publishedAt: meta.time[version], reasons: [`published ${meta.time[version]}, under ${ageText(minDays)} old`] });
        continue;
      }
      lane = async () => reason;
    }
    const gate = await providerGate(name, version, previous, { meta, minDays, now, approvals, hooks, waive: lane });
    if (gate.ok) return { version, held, gate };
    held.push({ version, publishedAt: gate.publishedAt, reasons: gate.reasons, flagged: gate.flagged });
  }
  return { version: null, held, gate: null };
}

/** One line per red flag a dependencyAgeGate result holds `pkg` on: what it is and the evidence. */
export const flagLines = ({ pkg, flags }) => flags.map(({ flag, before, now }) => `${pkg}: ${flag} (before: ${before}; now: ${now})`);

/** One line per version a dependencyAgeGate result holds back: young, unknown, substituted and red-flagged without the owner's approval. */
export const heldDependencies = (gate) => [
  ...gate.young.map(({ pkg, publishedAt }) => `${pkg} (published ${publishedAt}, under the minimum age)`),
  ...gate.unknown.map((pkg) => `${pkg} (no publish time on npm)`),
  ...(gate.substituted ?? []).map(({ pkg, why }) => `${pkg} (${why})`),
  ...(gate.flagged ?? []).flatMap(flagLines),
  ...(gate.unjudged ?? []).map(({ pkg, why }) => `${pkg} (its red flags couldn't be judged: ${why})`),
];

const ANALYTICS = ["posthog", "sentry", "segment.io", "segment.com", "amplitude", "mixpanel", "datadog", "bugsnag", "rollbar", "statsig", "launchdarkly"];

/** Hosts and analytics in shipped code; exact native contexts require fetchPackage's verified identity. */
export function scanPackage(dir, identity = null) {
  const hosts = new Set();
  const analytics = new Set();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (/\.(m?js|cjs|json|node)$/.test(entry.name) && !/\.map$/.test(entry.name)) {
        const bytes = fs.readFileSync(full);
        // Recorded benign contexts are masked only in the exact verified file they were read in (lib/native-scan-contexts.json).
        const text = nativeScanText(bytes, path.relative(dir, full).split(path.sep).join("/"), identity);
        for (const { host } of hostsIn(text)) hosts.add(host);
        const lower = text.toLowerCase();
        for (const name of ANALYTICS) if (lower.includes(name)) analytics.add(name);
      }
    }
  };
  walk(dir);
  return { hosts, analytics };
}

/** Downloads and integrity-checks `name@version`: { dir, meta, publishedAt, identity (verified registry bytes) }. */
export async function fetchPackage(name, version, into) {
  const meta = await npmMeta(name);
  const dist = meta?.versions?.[version]?.dist;
  if (!dist?.tarball) throw new Error(`npm has no ${name}@${version}`);
  if (!/^https:\/\//.test(dist.tarball)) throw new Error(`${name}@${version}'s tarball isn't served over https`);
  const bytes = await request(dist.tarball, { as: "bytes", label: `${name}@${version} tarball` });
  const [algorithm, expected] = String(dist.integrity ?? "").split("-");
  if (!["sha512", "sha384", "sha256"].includes(algorithm) || createHash(algorithm).update(bytes).digest("base64") !== expected) {
    throw new Error(`${name}@${version} doesn't match the registry's integrity hash`);
  }
  fs.mkdirSync(into, { recursive: true });
  const tarball = path.join(into, "package.tgz");
  fs.writeFileSync(tarball, bytes);
  const result = spawnSync("tar", ["-xzf", tarball, "-C", into], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`couldn't unpack ${name}@${version}: ${result.stderr.trim()}`);
  // npm tarballs have one top folder; @types packages need not call it package.
  const tops = fs.readdirSync(into, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (tops.length !== 1) throw new Error(`${name}@${version}'s tarball doesn't have one package folder`);
  return { dir: path.join(into, tops[0].name), meta: meta.versions[version], publishedAt: meta.time?.[version], identity: Object.freeze({ name, version, integrity: dist.integrity }) };
}

/**
 * Reviews `pin` (name@version) against `previous` (the last reviewed version of the
 * same tool): { ok, pin, reasons, notes }. `isKnownHost` says whether a host is
 * already accounted for (lib/known-hosts.txt, reserved names). A version under
 * `minDays` old is held unless `waive` (lib/device-tools.mjs toolFastLane) takes
 * it as a security fix, and one with a red flag against `previous` (judgeFlags)
 * unless `approvals` accept it; those are also in `flagged` ([{ pkg,
 * publishedAt, flags }]) and `approved`, for the evaluator's report.
 */
export async function reviewDeviceTool(pin, previous, { isKnownHost, minDays = MIN_AGE_DAYS, now = Date.now(), waive = null, approvals = [], hooks = null }) {
  ageSetting(minDays);
  if (typeof isKnownHost !== "function") throw new Error("reviewDeviceTool needs isKnownHost");
  const at = pin.lastIndexOf("@");
  const name = pin.slice(0, at);
  const version = pin.slice(at + 1);
  const reasons = [];
  const notes = [];
  if (!previous) return { ok: false, pin, reasons: [`${name} has no reviewed version to compare against; review it by hand (lib/known-device-tools.txt)`], notes };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-tool-"));
  try {
    const next = await fetchPackage(name, version, path.join(work, "next"));
    const prev = await fetchPackage(name, previous.slice(previous.lastIndexOf("@") + 1), path.join(work, "prev"));
    const published = publishedTime(next.publishedAt);
    if (published === null || !(ageDays(published, now) >= minDays)) {
      const lane = published !== null && waive ? await waive(pin) : null;
      if (lane?.reason) notes.push(`fast lane: ${pin}: ${lane.reason}`);
      else reasons.push(`published ${next.publishedAt ?? "at an unknown time"}, under ${ageText(minDays)} ago${lane?.why ? `; no security fast lane: ${lane.why}` : ""}`);
    }
    // Dropped provenance is a red flag (judgeFlags), so the owner's exact approval can clear it.
    let judged;
    try {
      judged = await judgeFlags(pin, [previous.slice(previous.lastIndexOf("@") + 1)], { meta: await npmMeta(name), approvals, hooks });
    } catch (error) {
      // Not judged is held, never passed.
      judged = { open: [], approved: [] };
      reasons.push(`its red flags couldn't be judged: ${String(error?.message ?? error).split("\n")[0]}`);
    }
    for (const f of judged.open) reasons.push(`red flag ${f.flag} (before: ${f.before}; now: ${f.now}); held for the owner's approval`);
    for (const a of judged.approved) notes.push(`owner approved ${a.pkg} ${a.flag}: ${a.reason}`);
    const before = scanPackage(prev.dir, prev.identity);
    const after = scanPackage(next.dir, next.identity);
    const newHosts = [...after.hosts].filter((host) => !before.hosts.has(host) && !isKnownHost(host)).sort();
    const newAnalytics = [...after.analytics].filter((tag) => !before.analytics.has(tag)).sort();
    if (newHosts.length) reasons.push(`new network hosts: ${newHosts.join(", ")}`);
    if (newAnalytics.length) reasons.push(`new analytics names: ${newAnalytics.join(", ")}`);
    notes.push(`compared with ${previous}; ${after.hosts.size} hosts, provenance ${next.meta?.dist?.attestations ? "yes" : "no"}`);
    const flagged = judged.open.length ? [{ pkg: pin, publishedAt: next.publishedAt ?? null, flags: judged.open }] : [];
    return { ok: reasons.length === 0, pin, reasons, notes, flagged, approved: judged.approved };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** The newest reviewed version of each tool in `reviewed` (name@version entries), by npm's publish order (then version). */
export async function latestReviewed(name, reviewed) {
  const versions = [...reviewed].filter((pin) => pin.slice(0, pin.lastIndexOf("@")) === name).map((pin) => pin.slice(pin.lastIndexOf("@") + 1));
  if (!versions.length) return null;
  const meta = await npmMeta(name);
  const time = (version) => publishedTime(meta?.time?.[version]) ?? -Infinity;
  return `${name}@${versions.sort((a, b) => time(b) - time(a) || compareVersions(b, a))[0]}`;
}

/**
 * Reviews each device tool version `nextTools` approves that neither `previousTools`
 * nor lib/known-device-tools.txt (`knownDeviceTools`) did, against the newest
 * version approved before: its own code (reviewDeviceTool) and its npm dependency
 * closure (lib/device-tools.mjs reviewToolClosure; `closure` replaces it, for
 * tests), a young version or dependency held unless the tool's security fast
 * lane (toolFastLane, against that version and its kept lock; `advisories`
 * reads the advisory sources, `toolOverrides` are the owner's device tool
 * overrides, this clone's unless given) takes it. Red flags (judgeFlags) on the
 * tool against that version, and on its closure against that version's kept
 * lock, hold it unless `approvals` (the owner's, lib/dependency-approvals.mjs)
 * accept them. Returns [{ tool, ok, reasons, notes, lock, flagged, approved }].
 * The evaluator's check job and every machine's self-update run it on
 * a bot-signed pin, so the evaluator's key alone can't approve a tool.
 *
 * `locks` / `previousLocks`: the pins' deviceToolLocks ({ "name@version":
 * { sha256, lock } }). Given `locks`, the closures reviewed are exactly those
 * kept bytes (nothing is resolved): an added tool without one fails, and a lock
 * new to this pin for a tool reviewed before has its closure reviewed too.
 * Without `locks` (the evaluate job proposing a pin) each closure is resolved
 * and the result's `lock` is the one to keep.
 */
export async function reviewAddedDeviceTools(previousTools, nextTools, { knownDeviceTools = [], isKnownHost, minDays = MIN_AGE_DAYS, now = Date.now(), closure, review = reviewDeviceTool, latest = latestReviewed, locks, previousLocks = {}, advisories, toolOverrides, approvals = [] }) {
  // Loaded here, not at the top: lib/device-tools.mjs builds on this module.
  const tools = await import("./device-tools.mjs");
  const reviewClosure = closure ?? tools.reviewToolClosure;
  const reviewed = new Set([...knownDeviceTools, ...previousTools]);
  const added = [...new Set(nextTools)].filter((t) => !reviewed.has(t));
  const sameLock = (a, b) => a?.sha256 === b?.sha256 && a?.lock === b?.lock;
  const relocked = locks ? Object.keys(locks).filter((t) => !added.includes(t) && !sameLock(locks[t], previousLocks[t])) : [];
  const results = [];
  for (const tool of [...added, ...relocked].sort()) {
    const name = tool.slice(0, tool.lastIndexOf("@"));
    const previous = await latest(name, [...reviewed].filter((t) => t !== tool));
    // The baseline is only a lock kept before this pin: one added alongside proves nothing.
    const previousLock = (previous && previousLocks[previous]) || null;
    const waive = tools.toolFastLane(tool, { previous, previousLock, now, minDays, ...(advisories ? { advisories } : {}), ...(toolOverrides ? { toolOverrides } : {}) });
    const own = added.includes(tool) ? await review(tool, previous, { isKnownHost, minDays, now, waive, approvals }) : { ok: true, reasons: [] };
    let deps = { ok: true, reasons: [], lock: null };
    if (own.ok && locks && !locks[tool]) deps = { ok: false, reasons: [`pin.json keeps no reviewed dependency lockfile for ${tool}`], lock: null };
    else if (own.ok) deps = await reviewClosure(tool, previous, { isKnownHost, minDays, now, waive, previousLock, approvals, ...(locks ? { lock: locks[tool] } : {}) });
    results.push({
      tool,
      ok: own.ok && deps.ok,
      reasons: [...own.reasons, ...deps.reasons],
      notes: [...(own.notes ?? []), ...(deps.notes ?? [])],
      lock: deps.lock ?? null,
      flagged: [...(own.flagged ?? []), ...(deps.flagged ?? [])],
      approved: [...(own.approved ?? []), ...(deps.approved ?? [])],
    });
  }
  return results;
}
