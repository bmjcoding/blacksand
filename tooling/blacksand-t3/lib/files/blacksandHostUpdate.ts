// @effect-diagnostics nodeBuiltinImport:off - One stat and one exclusive create, outside any fiber.
// Injected by blacksand. "Update everything" for a host whose server runs
// without upstream's service, as every SSH host's does: a marker in the host's
// request folder asks its blacksand-t3 updater (the LaunchDaemon install.sh
// --role host sets up, watching the folder) to build and install the target
// release under its signed local policy. The server advertises this as the
// blacksandHostUpdate capability and surfaces read-only host-status.json.

import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

/** Matches UPDATE_REQUESTS in the CLI's lib/util.mjs. */
export const BLACKSAND_UPDATE_REQUESTS =
  process.env.BLACKSAND_T3_UPDATE_REQUESTS ??
  (process.platform === "darwin" ? "/Users/Shared/blacksand/update-requests" : "/var/tmp/blacksand-update-requests");

/** Read-only host updater status published by the LaunchDaemon beside UPDATE_REQUESTS (macOS only by default; never reads world-writable /var/tmp on Linux). */
export const BLACKSAND_HOST_STATUS: string | null =
  process.env.BLACKSAND_T3_HOST_STATUS ??
  (process.platform === "darwin" ? NodePath.join(NodePath.dirname(BLACKSAND_UPDATE_REQUESTS), "host-status.json") : null);

const CANONICAL_VERSION = /^\d+\.\d+\.\d+(?:-(?:nightly|preview)\.\d{8}\.\d+)?$/;
const SHA40 = /^[0-9a-f]{40}$/;
const DRIFT_ID = /^dr_[a-z2-7]{26}$/;
const NEEDS_VALUES = new Set(["ok", "staged", "fix", "wait", "retry", "owner", "maintainer"]);

export interface BlacksandHostStatus {
  readonly version: string | null;
  readonly sha: string | null;
  readonly policyHead: string | null;
  readonly needs: "ok" | "staged" | "fix" | "wait" | "retry" | "owner" | "maintainer";
  readonly driftId: string | null;
  readonly targetVersion: string | null;
  readonly updatedAt: string;
}

/** Whether this host has an updater to ask: its request folder exists and takes markers from this account. */
export function hasBlacksandUpdateAgent(requests: string = BLACKSAND_UPDATE_REQUESTS): boolean {
  try {
    if (!NodeFs.statSync(requests).isDirectory()) return false;
    NodeFs.accessSync(requests, NodeFs.constants.W_OK | NodeFs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drops a new marker; true once it exists. The folder is shared by every
 * account on the host, so the name is unguessable and the create exclusive
 * (O_EXCL): an entry someone planted, a symlink included, is never opened.
 * When `targetVersion` is a canonical release version, writes it as a hint so
 * the host converges to the same release (still enforcing every local gate).
 */
export function requestBlacksandHostUpdate(
  requests: string = BLACKSAND_UPDATE_REQUESTS,
  targetVersion?: string | null,
): boolean {
  const name = `${process.getuid?.() ?? 0}-${NodeCrypto.randomUUID()}`;
  const clean = typeof targetVersion === "string" ? targetVersion.trim().replace(/^v/, "") : "";
  const body = CANONICAL_VERSION.test(clean) ? `${JSON.stringify({ targetRef: `v${clean}` })}\n` : "";
  try {
    // 0644 inside a 1733 folder lets the updater (different uid) read the hint
    // while preventing other accounts from listing the unguessable filename.
    NodeFs.writeFileSync(NodePath.join(requests, name), body, { flag: "wx", mode: body ? 0o644 : 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Reads and validates the updater's read-only host-status.json, or null when absent/untrusted/invalid. */
export function readBlacksandHostStatus(filePath: string | null = BLACKSAND_HOST_STATUS): BlacksandHostStatus | null {
  if (!filePath) return null;
  try {
    const parentStat = NodeFs.lstatSync(NodePath.dirname(filePath));
    // Parent folder must not be group/world-writable (e.g. /var/tmp) so other local accounts cannot spoof host status.
    if (!parentStat.isDirectory() || (parentStat.mode & 0o022) !== 0) return null;
    const stat = NodeFs.lstatSync(filePath);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || stat.uid !== parentStat.uid || stat.size === 0 || stat.size > 4096) return null;
    const raw = JSON.parse(NodeFs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || raw.version !== 1) return null;
    const needs = typeof raw.needs === "string" && NEEDS_VALUES.has(raw.needs) ? (raw.needs as BlacksandHostStatus["needs"]) : null;
    if (!needs || typeof raw.updatedAt !== "string" || Number.isNaN(Date.parse(raw.updatedAt))) return null;
    const installedVersion = typeof raw.installedVersion === "string" && CANONICAL_VERSION.test(raw.installedVersion) ? raw.installedVersion : null;
    const sha = typeof raw.sha === "string" && SHA40.test(raw.sha) ? raw.sha : null;
    const policyHead = typeof raw.policyHead === "string" && SHA40.test(raw.policyHead) ? raw.policyHead : null;
    const driftId = typeof raw.driftId === "string" && DRIFT_ID.test(raw.driftId) ? raw.driftId : null;
    const targetVersion = typeof raw.targetVersion === "string" && CANONICAL_VERSION.test(raw.targetVersion) ? raw.targetVersion : null;
    return {
      version: installedVersion,
      sha,
      policyHead,
      needs,
      driftId,
      targetVersion,
      updatedAt: raw.updatedAt,
    };
  } catch {
    return null;
  }
}
