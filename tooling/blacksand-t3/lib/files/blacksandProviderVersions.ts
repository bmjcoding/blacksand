// @effect-diagnostics nodeBuiltinImport:off -- Read-only local file lookup, zero network I/O.
// Injected by blacksand (optional feature provider-update-advisories).
// Reads the 4h-gated provider CLI manifest written by `blacksand t3 update`
// so provider version advisories stay fresh with zero outbound network calls on boot.

import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

const SEMVER_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const CORE_SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const MAX_MANIFEST_BYTES = 64 * 1024;

export interface LocalProviderVersionAdvisory {
  readonly latestVersion: string;
  readonly checkedAt: string;
}

interface ParsedManifest {
  readonly checkedAt: string;
  readonly packages: Record<string, { readonly version?: unknown } | undefined>;
  readonly channels: Record<string, { readonly version?: unknown } | undefined>;
}

function candidatePaths(): ReadonlyArray<string> {
  if (process.env.BLACKSAND_T3_PROVIDER_VERSIONS) {
    return [process.env.BLACKSAND_T3_PROVIDER_VERSIONS];
  }
  const paths: Array<string> = [];
  const homeBase = process.env.BLACKSAND_T3_HOME ?? NodePath.join(NodeOs.homedir(), ".blacksand", "t3");
  paths.push(NodePath.join(homeBase, "provider-versions.json"));
  if (process.platform === "darwin") {
    paths.push("/Users/Shared/blacksand/provider-versions.json");
  }
  return paths;
}

function readManifestFile(filePath: string): ParsedManifest | null {
  try {
    const stat = NodeFs.lstatSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_MANIFEST_BYTES) return null;
    const parsed = JSON.parse(NodeFs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.checkedAt !== "string" ||
      Number.isNaN(Date.parse(parsed.checkedAt)) ||
      !parsed.packages ||
      typeof parsed.packages !== "object" ||
      Array.isArray(parsed.packages)
    ) {
      return null;
    }
    const rawChannels = parsed.channels;
    const channels =
      rawChannels && typeof rawChannels === "object" && !Array.isArray(rawChannels)
        ? (rawChannels as Record<string, { readonly version?: unknown } | undefined>)
        : {};
    return {
      checkedAt: parsed.checkedAt,
      packages: parsed.packages as Record<string, { readonly version?: unknown } | undefined>,
      channels,
    };
  } catch {
    return null;
  }
}

function readSectionEntry(section: "packages" | "channels", key: string | null | undefined): LocalProviderVersionAdvisory | null {
  if (!key) return null;
  let best: LocalProviderVersionAdvisory | null = null;
  let bestMs = -1;
  for (const filePath of candidatePaths()) {
    const manifest = readManifestFile(filePath);
    if (!manifest) continue;
    const entry = manifest[section][key];
    if (!entry || typeof entry.version !== "string" || !SEMVER_VERSION.test(entry.version)) continue;
    const ms = Date.parse(manifest.checkedAt);
    if (ms > bestMs) {
      bestMs = ms;
      best = { latestVersion: entry.version, checkedAt: manifest.checkedAt };
    }
  }
  return best;
}

/**
 * Returns the locally verified (>= 4h old) npm version advisory for `packageName`
 * from blacksand-t3's local manifest, or null when absent/unreadable.
 */
export function readBlacksandProviderVersion(packageName: string | null | undefined): LocalProviderVersionAdvisory | null {
  return readSectionEntry("packages", packageName);
}

/**
 * Returns the locally verified (>= 4h old) vendor channel version advisory
 * (e.g. "antigravity", "muse:muse-stable") from blacksand-t3's local manifest.
 */
export function readBlacksandProviderChannel(channelKey: string | null | undefined): LocalProviderVersionAdvisory | null {
  return readSectionEntry("channels", channelKey);
}

/** Returns true when `candidate` is strictly newer than `current` for X.Y.Z semver strings. */
export function isBlacksandVersionNewer(current: string | null | undefined, candidate: string | null | undefined): boolean {
  if (!current || !candidate) return false;
  const a = CORE_SEMVER.exec(current);
  const b = CORE_SEMVER.exec(candidate);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(b[i]) - Number(a[i]);
    if (diff !== 0) return diff > 0;
  }
  return false;
}
