// Local 4-hour-gated provider CLI advisory checker (ADR 0006):
// Checks npm-distributed provider CLIs and vendor channel manifests (Antigravity,
// Muse) during `blacksand t3 update` / online `poll`, enforces a 4h minimum
// release age (configurable via BLACKSAND_T3_PROVIDER_MIN_AGE_HOURS) plus
// artifact integrity and clock sanity checks, and writes a read-only local
// manifest (`provider-versions.json`) for the server to read offline with zero
// boot egress and zero pin.json commits.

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

export const TRACKED_CHANNELS = ["antigravity", "muse:muse-stable", "muse:muse-canary"];

export const ANTIGRAVITY_MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
export const MUSE_CHANNEL_BASE = "https://api.meta.ai/muse-code/channels";

export const PROVIDER_VERSIONS_FILE = "provider-versions.json";

const ANTIGRAVITY_VERSION = /^\d+\.\d+\.\d+$/;
const MUSE_VERSION = /^\d+\.\d+\.\d+-R\d+(?:\.\d+)?$/;
const HEX_SHA512 = /^[a-fA-F0-9]{128}$/;
const HEX_SHA256 = /^[a-fA-F0-9]{64}$/;
const CHANNEL_TIMEOUT_MS = 10_000;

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

const hexToSri = (alg, hex) => `${alg}-${Buffer.from(hex, "hex").toString("base64")}`;

const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Parses a strict HTTP Last-Modified (IMF-fixdate) or ISO-8601 timestamp into epoch ms, or null. */
export function parseHttpDate(value) {
  if (typeof value !== "string") return null;
  const iso = publishedTime(value);
  if (iso !== null) return iso;
  if (!IMF_FIXDATE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toUTCString() === value ? ms : null;
}

function detectLinuxMusl(platform, arch) {
  if (platform !== "linux") return false;
  const loader = arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1";
  try {
    return fs.existsSync(loader);
  } catch {
    return false;
  }
}

export function antigravityCliTarget(platform = process.platform, arch = process.arch, musl = detectLinuxMusl(platform, arch)) {
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) return null;
  const os = platform === "win32" ? "windows" : platform;
  return `${os}_${arch === "x64" ? "amd64" : arch}${platform === "linux" && musl ? "_musl" : ""}`;
}

export function validateAntigravityManifest(doc, { platform = process.platform, arch = process.arch, musl = detectLinuxMusl(platform, arch) } = {}) {
  const target = antigravityCliTarget(platform, arch, musl);
  if (!target || !doc || typeof doc !== "object") return null;
  const { version, url, sha512 } = doc;
  if (typeof version !== "string" || !ANTIGRAVITY_VERSION.test(version)) return null;
  if (typeof url !== "string" || typeof sha512 !== "string" || !HEX_SHA512.test(sha512)) return null;
  const os = platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "linux";
  const cpu = arch === "x64" ? "x64" : "arm64";
  const suffix = platform === "linux" && musl ? "_musl" : "";
  const extension = platform === "win32" ? "exe" : "tar.gz";
  const folder = `${platform === "win32" ? "windows" : platform}-${arch === "arm64" ? "arm" : "x64"}${suffix ? "-musl" : ""}`;
  const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`;
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length);
  if (!/^\d+\//.test(rest) || rest.replace(/^\d+\//, "") !== `${folder}/cli_${os}_${cpu}${suffix}.${extension}`) {
    return null;
  }
  return {
    version,
    url,
    target,
    integrity: hexToSri("sha512", sha512),
  };
}

export function museArtifactKey(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return "aarch64_macos";
  if (platform === "darwin" && arch === "x64") return "x86_macos";
  if (platform === "linux" && arch === "arm64") return "aarch64_linux";
  if (platform === "linux" && arch === "x64") return "x86_linux";
  return null;
}

export function compareMuseVersions(a, b) {
  const toComparable = (v) => v.replace(/-R(\d+)(?:\.(\d+))?$/, (_, major, minor) => `-release.${major}.${minor ?? "0"}`);
  const rev = /-R\d+(?:\.\d+)?$/;
  return rev.test(a) === rev.test(b)
    ? compareVersions(toComparable(a), toComparable(b))
    : compareVersions(a.replace(rev, ""), b.replace(rev, ""));
}

export function validateMuseChannel(doc, expectedChannel) {
  if (!doc || typeof doc !== "object") return null;
  const { version, manifest_url: manifestUrl, channel } = doc;
  if (typeof version !== "string" || !MUSE_VERSION.test(version)) return null;
  if (channel !== undefined && channel !== expectedChannel) return null;
  if (typeof manifestUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(manifestUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== "https://lookaside.facebook.com" || parsed.pathname !== "/lookaside/muse/download/") {
    return null;
  }
  return { version, manifestUrl: parsed.href };
}

export function validateMuseManifest(doc, expectedVersion, artifactKey) {
  if (!doc || typeof doc !== "object" || !artifactKey) return null;
  if (doc.version !== expectedVersion || doc.checksum_algorithm !== "sha256") return null;
  const artifact = doc.artifacts?.[artifactKey];
  if (!artifact || typeof artifact !== "object" || typeof artifact.checksum !== "string" || !HEX_SHA256.test(artifact.checksum)) {
    return null;
  }
  return {
    version: expectedVersion,
    integrity: hexToSri("sha256", artifact.checksum),
  };
}

async function defaultFetchJson(url) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(CHANNEL_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function defaultFetchHead(url) {
  const res = await fetch(url, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(CHANNEL_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return {
    lastModified: res.headers.get("last-modified"),
  };
}

function validPreviousChannel(entry, versionPattern, extraCheck = () => true) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.version !== "string" || !versionPattern.test(entry.version)) return null;
  if (typeof entry.integrity !== "string" || !/^sha(?:256|512)-[A-Za-z0-9+/=]+$/.test(entry.integrity)) return null;
  if (typeof entry.publishedAt !== "string" || publishedTime(entry.publishedAt) === null) return null;
  if (!extraCheck(entry)) return null;
  return entry;
}

/**
 * Evaluates a single-release vendor channel (Antigravity / Muse) under the 4h
 * release-age gate. Uses an authentic upstream timestamp (`publishedAtMs`) when
 * available, otherwise tracks local first-seen time in `previous.observed` so
 * brand-new releases still soak for `minHours` before becoming eligible.
 */
function evaluateChannelCandidate({
  key,
  version,
  integrity,
  publishedAtMs = null,
  extraFields = {},
  versionPattern,
  compare,
  minHours,
  now,
  previous,
  prevExtraCheck,
}) {
  const prevEntry = validPreviousChannel(previous?.channels?.[key], versionPattern, prevExtraCheck);
  // If an already-eligible entry matches the exact same (version, integrity), keep it eligible.
  if (prevEntry && prevEntry.version === version && prevEntry.integrity === integrity) {
    return {
      entry: { version, publishedAt: prevEntry.publishedAt, integrity, ...extraFields },
      observed: null,
    };
  }

  let effectiveMs = publishedAtMs;
  let observed = null;
  if (effectiveMs === null) {
    const prevObs = previous?.observed?.[key];
    const prevObsMs =
      prevObs &&
      prevObs.version === version &&
      prevObs.integrity === integrity &&
      typeof prevObs.firstSeenAt === "string"
        ? publishedTime(prevObs.firstSeenAt)
        : null;
    effectiveMs = prevObsMs !== null && prevObsMs <= now ? prevObsMs : now;
    observed = { version, integrity, firstSeenAt: new Date(effectiveMs).toISOString() };
  }

  const publishedAt = new Date(effectiveMs).toISOString();
  if (ageHours(effectiveMs, now) >= minHours) {
    return {
      entry: { version, publishedAt, integrity, ...extraFields },
      observed: null,
    };
  }

  const heldLatest = {
    version,
    publishedAt,
    notBefore: new Date(effectiveMs + minHours * 3_600_000).toISOString(),
  };
  if (prevEntry && compare(prevEntry.version, version) < 0) {
    return {
      entry: {
        version: prevEntry.version,
        publishedAt: prevEntry.publishedAt,
        integrity: prevEntry.integrity,
        ...extraFields,
        heldLatest,
      },
      observed,
    };
  }
  return { entry: null, observed };
}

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

async function checkVendorChannel(
  key,
  { minHours, now, previous, platform, arch, musl, fetchJson, fetchHead },
) {
  if (key === "antigravity") {
    const target = antigravityCliTarget(platform, arch, musl);
    if (!target) return { entry: null, observed: null };
    const doc = await fetchJson(`${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`);
    const validated = validateAntigravityManifest(doc, { platform, arch, musl });
    if (!validated) throw new Error("invalid Antigravity manifest");
    let publishedAtMs = null;
    try {
      const head = await fetchHead(validated.url);
      const parsed = head?.lastModified ? parseHttpDate(head.lastModified) : null;
      if (parsed !== null && parsed <= now) publishedAtMs = parsed;
    } catch {
      // Fall back to local first-seen soak tracking if HEAD fails or omits Last-Modified.
    }
    return evaluateChannelCandidate({
      key,
      version: validated.version,
      integrity: validated.integrity,
      publishedAtMs,
      extraFields: { target: validated.target },
      versionPattern: ANTIGRAVITY_VERSION,
      compare: compareVersions,
      minHours,
      now,
      previous,
      prevExtraCheck: (entry) => entry.target === validated.target,
    });
  }

  if (key.startsWith("muse:")) {
    const channelName = key.slice("muse:".length);
    if (channelName !== "muse-stable" && channelName !== "muse-canary") {
      return { entry: null, observed: null };
    }
    const artifactKey = museArtifactKey(platform, arch);
    if (!artifactKey) return { entry: null, observed: null };
    const channelDoc = await fetchJson(`${MUSE_CHANNEL_BASE}/${channelName}`);
    const validatedChannel = validateMuseChannel(channelDoc, channelName);
    if (!validatedChannel) throw new Error(`invalid Muse ${channelName} channel response`);
    const manifestDoc = await fetchJson(validatedChannel.manifestUrl);
    const validatedManifest = validateMuseManifest(manifestDoc, validatedChannel.version, artifactKey);
    if (!validatedManifest) throw new Error(`invalid Muse ${channelName} manifest`);
    return evaluateChannelCandidate({
      key,
      version: validatedManifest.version,
      integrity: validatedManifest.integrity,
      publishedAtMs: null,
      extraFields: {},
      versionPattern: MUSE_VERSION,
      compare: compareMuseVersions,
      minHours,
      now,
      previous,
    });
  }

  return { entry: null, observed: null };
}

/**
 * Queries npm and vendor release channels for tracked provider CLIs under the
 * provider release-age & integrity gate. Best-effort per source: one failing
 * lookup never discards the rest, and prior channel/observation entries are
 * preserved on transient errors so a soak timer isn't reset.
 */
export async function refreshProviderVersions({
  packages = TRACKED_PROVIDERS,
  channels,
  minHours = PROVIDER_MIN_AGE_HOURS,
  now = Date.now(),
  meta = npmMeta,
  clock = registryTime,
  checkClock = true,
  previous = null,
  platform = process.platform,
  arch = process.arch,
  musl = detectLinuxMusl(platform, arch),
  fetchJson = defaultFetchJson,
  fetchHead = defaultFetchHead,
  log = () => {},
} = {}) {
  hoursSetting(minHours);
  if (checkClock) {
    const skew = await clockProblem({ now, clock });
    if (skew) throw new Error(skew);
  }
  const effectiveChannels = channels ?? (meta === npmMeta ? TRACKED_CHANNELS : []);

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

  const channelResults = {};
  const observed = {};
  await pool(effectiveChannels, 4, async (key) => {
    try {
      const res = await checkVendorChannel(key, {
        minHours,
        now,
        previous,
        platform,
        arch,
        musl,
        fetchJson,
        fetchHead,
      });
      if (res.entry) channelResults[key] = res.entry;
      if (res.observed) observed[key] = res.observed;
    } catch (error) {
      log(`warning: provider channel check skipped for ${key} (${error.message})`);
      // Preserve prior verified channel entry and active soak observation on transient error.
      const prevEntry = previous?.channels?.[key];
      if (prevEntry && typeof prevEntry === "object" && typeof prevEntry.version === "string") {
        channelResults[key] = prevEntry;
      }
      const prevObs = previous?.observed?.[key];
      if (prevObs && typeof prevObs === "object" && typeof prevObs.firstSeenAt === "string") {
        observed[key] = prevObs;
      }
    }
  });

  return {
    version: 1,
    checkedAt: new Date(now).toISOString(),
    minAgeHours: minHours,
    packages: results,
    ...(Object.keys(channelResults).length ? { channels: channelResults } : {}),
    ...(Object.keys(observed).length ? { observed } : {}),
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
