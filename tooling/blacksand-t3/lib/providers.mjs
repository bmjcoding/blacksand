// Local 4-hour-gated provider CLI advisory checker (ADR 0006):
// Checks npm-distributed provider CLIs during `blacksand t3 update` / online
// `poll`, enforces a 4h minimum release age (configurable via
// BLACKSAND_T3_PROVIDER_MIN_AGE_HOURS) plus tarball integrity and clock sanity
// checks, and writes a read-only local manifest (`provider-versions.json`)
// for the server to read offline with zero boot egress and zero pin.json commits.

import * as fs from "node:fs";
import * as path from "node:path";

import { writeJsonAtomic } from "./atomic-file.mjs";
import { clockProblem, npmMeta, pool, publishedTime, registryIntegrity, registryTime } from "./gates.mjs";
import { compareVersions, parseVersion } from "./semver.mjs";

export const TRACKED_PROVIDERS = [
  "@anthropic-ai/claude-code",
  "@openai/codex",
  "opencode-ai",
  "@opencode/cli",
  "@earendil-works/pi-coding-agent",
];

export const PROVIDER_VERSIONS_FILE = "provider-versions.json";

function hoursSetting(value, what = "minimum age") {
  const hours = typeof value === "number" ? value : /^\d+(?:\.\d+)?$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isFinite(hours) || hours < 0) {
    throw new Error(`${what} must be a non-negative number of hours, not ${typeof value === "number" ? value : JSON.stringify(value)}`);
  }
  return hours;
}

/** Default minimum release age for provider CLI advisories, in hours (default: 4 h; T3 itself stays 24 h). */
export const PROVIDER_MIN_AGE_HOURS = hoursSetting(
  process.env.BLACKSAND_T3_PROVIDER_MIN_AGE_HOURS ?? 4,
  "BLACKSAND_T3_PROVIDER_MIN_AGE_HOURS",
);

const ageHours = (timeMs, nowMs) => (nowMs - timeMs) / 3_600_000;

/**
 * Selects the newest non-prerelease version of an npm package that is at least
 * `minHours` old, has a valid publish timestamp, and states a registry tarball
 * integrity digest. Also reports `heldLatest` when `dist-tags.latest` is newer
 * but still inside the cooldown window.
 */
export function selectEligibleProviderVersion(meta, { minHours = PROVIDER_MIN_AGE_HOURS, now = Date.now() } = {}) {
  hoursSetting(minHours);
  if (!meta || typeof meta !== "object" || !meta.versions || typeof meta.versions !== "object") return null;
  const distLatest = typeof meta["dist-tags"]?.latest === "string" ? meta["dist-tags"].latest : null;
  const latestParsed = distLatest ? parseVersion(distLatest) : null;
  const capAtLatest = Boolean(latestParsed && latestParsed.prerelease.length === 0);
  const candidates = Object.keys(meta.versions)
    .filter((ver) => {
      const parsed = parseVersion(ver);
      if (!parsed || parsed.prerelease.length !== 0) return false;
      // Never leapfrog dist-tags.latest with a stray higher semver release (Opus M7).
      if (capAtLatest && compareVersions(ver, distLatest) > 0) return false;
      return true;
    })
    .sort((a, b) => compareVersions(b, a));
  if (capAtLatest && !candidates.includes(distLatest)) {
    candidates.unshift(distLatest);
  }

  let heldLatest = null;
  if (distLatest && meta.versions[distLatest]) {
    const latestPublishedAt = meta.time?.[distLatest];
    const latestMs = publishedTime(latestPublishedAt);
    if (latestMs !== null && ageHours(latestMs, now) < minHours) {
      heldLatest = {
        version: distLatest,
        publishedAt: latestPublishedAt,
        notBefore: new Date(latestMs + minHours * 3_600_000).toISOString(),
      };
    }
  }

  for (const ver of candidates) {
    const info = meta.versions[ver];
    if (!info || typeof info !== "object" || info.deprecated) continue;
    const integrity = registryIntegrity(info.dist);
    if (!integrity) continue;
    const publishedAt = meta.time?.[ver];
    const ms = publishedTime(publishedAt);
    if (ms === null || ageHours(ms, now) < minHours) continue;
    return {
      version: ver,
      publishedAt,
      integrity,
      ...(heldLatest && compareVersions(heldLatest.version, ver) > 0 ? { heldLatest } : {}),
    };
  }
  return heldLatest ? { version: null, publishedAt: null, integrity: null, heldLatest } : null;
}

/**
 * Queries npm for tracked provider CLIs under the provider release-age & integrity gate.
 * Best-effort per package: one failing package never discards the rest.
 */
export async function refreshProviderVersions({
  packages = TRACKED_PROVIDERS,
  minHours = PROVIDER_MIN_AGE_HOURS,
  now = Date.now(),
  meta = npmMeta,
  clock = registryTime,
  checkClock = true,
  log = () => {},
} = {}) {
  hoursSetting(minHours);
  if (checkClock) {
    const skew = await clockProblem({ now, clock });
    if (skew) throw new Error(skew);
  }
  const results = {};
  await pool(packages, 4, async (pkg) => {
    try {
      const doc = await meta(pkg);
      const selected = selectEligibleProviderVersion(doc, { minHours, now });
      if (selected?.version) results[pkg] = selected;
    } catch (error) {
      log(`warning: provider version check skipped for ${pkg} (${error.message})`);
    }
  });
  return {
    version: 1,
    checkedAt: new Date(now).toISOString(),
    minAgeHours: minHours,
    packages: results,
  };
}

/** Writes the provider version manifest atomically to owner home and optionally shares it read-only with agent accounts. */
export function writeProviderVersions(manifest, { homeFile, share = null, log = () => {} }) {
  fs.mkdirSync(path.dirname(homeFile), { recursive: true });
  writeJsonAtomic(homeFile, manifest, { mode: 0o644 });
  if (share) {
    try {
      share(PROVIDER_VERSIONS_FILE, `${JSON.stringify(manifest, null, 2)}\n`);
    } catch (error) {
      log(`warning: provider versions not shared with agent accounts (${error.message})`);
    }
  }
}
