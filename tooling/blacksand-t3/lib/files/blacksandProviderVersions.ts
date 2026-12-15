// @effect-diagnostics nodeBuiltinImport:off -- Read-only local file lookup, zero network I/O.
// Injected by blacksand (optional feature provider-update-advisories).
// Reads the 4h-gated provider CLI manifest written by `blacksand t3 update`
// so provider version advisories stay fresh with zero outbound network calls on boot.

import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

const SEMVER_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_MANIFEST_BYTES = 64 * 1024;

export interface LocalProviderVersionAdvisory {
  readonly latestVersion: string;
  readonly checkedAt: string;
}

function candidatePaths(): ReadonlyArray<string> {
  const paths: Array<string> = [];
  if (process.env.BLACKSAND_T3_PROVIDER_VERSIONS) {
    paths.push(process.env.BLACKSAND_T3_PROVIDER_VERSIONS);
  }
  const homeBase = process.env.BLACKSAND_T3_HOME ?? NodePath.join(NodeOs.homedir(), ".blacksand", "t3");
  paths.push(NodePath.join(homeBase, "provider-versions.json"));
  if (process.platform === "darwin") {
    paths.push("/Users/Shared/blacksand/provider-versions.json");
  }
  return paths;
}

function readManifestFile(filePath: string): {
  readonly checkedAt: string;
  readonly packages: Record<string, { readonly version?: unknown } | undefined>;
} | null {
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
    return {
      checkedAt: parsed.checkedAt,
      packages: parsed.packages as Record<string, { readonly version?: unknown } | undefined>,
    };
  } catch {
    return null;
  }
}

/**
 * Returns the locally verified (>= 4h old) version advisory for `packageName`
 * from blacksand-t3's local manifest, or null when absent/unreadable.
 */
export function readBlacksandProviderVersion(packageName: string | null | undefined): LocalProviderVersionAdvisory | null {
  if (!packageName) return null;
  let best: LocalProviderVersionAdvisory | null = null;
  let bestMs = -1;
  for (const filePath of candidatePaths()) {
    const manifest = readManifestFile(filePath);
    if (!manifest) continue;
    const entry = manifest.packages[packageName];
    if (!entry || typeof entry.version !== "string" || !SEMVER_VERSION.test(entry.version)) continue;
    const ms = Date.parse(manifest.checkedAt);
    if (ms > bestMs) {
      bestMs = ms;
      best = { latestVersion: entry.version, checkedAt: manifest.checkedAt };
    }
  }
  return best;
}
