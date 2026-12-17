// Which update channels a machine builds and under what signed policy
// (ADR 0006):
//   - pinned:   builds exactly the signed release in pin.json
//   - floating: tracks soaked canonical upstream releases >= floor, enforcing
//               local trust, dependency-age/integrity, host allowlist, scan,
//               and zero-egress gates on every candidate
//   - held:     emergency hold stopping advancement past floor (or completely)
//   - disabled: refuses updates on the channel
// When pin.json exists, unlisted channels are refused unless `--unpinned` is
// explicitly passed.

import { ageText } from "./gates.mjs";
import { channelEntry } from "./pin.mjs";

/** Why `channel` can't be built from `pin` (pin.json, or null), or null when it can. */
export function unpinnedProblem(pin, channel, { unpinned = false, soakHours }) {
  if (!pin || unpinned) return null;
  const entry = channelEntry(pin, channel);
  if (!entry) {
    const configured = Object.keys(pin.channels);
    return (
      `the ${channel} channel has no policy in pin.json, so blacksand-t3 won't build it; ` +
      `switch the update track to ${configured.join(" or ") || "a configured channel"}, or pass --unpinned to build its newest release ${soakHours}h old`
    );
  }
  if (entry.mode === "disabled") {
    return `the ${channel} channel is disabled by signed policy${entry.reason ? ` (${entry.reason})` : ""}`;
  }
  if (entry.mode === "held" && !entry.floor) {
    return `the ${channel} channel is held by signed policy: ${entry.reason}`;
  }
  return null;
}

/** What `channel` builds and which gates govern it, for `blacksand t3 status`. */
export function channelPolicy(pin, channel, { soakHours, minAgeDays }) {
  if (!pin) return `${channel}: no pin.json, so the newest release ${soakHours}h old, without signed policy`;
  const entry = channelEntry(pin, channel);
  if (!entry) {
    return `${channel}: not configured in pin.json, so updates are refused (configured: ${Object.keys(pin.channels).join(", ") || "none"}; --unpinned builds its newest release ${soakHours}h old)`;
  }
  if (entry.mode === "pinned") {
    return (
      `${channel}: pinned to ${entry.ref} (${entry.sha.slice(0, 10)}), evaluated ${entry.evaluatedAt}: new dependencies at least ` +
      `${ageText(minAgeDays)} old, verified by local build, host allowlist, artifact scan, and packaged zero-egress tripwire`
    );
  }
  if (entry.mode === "floating") {
    const soak = entry.soakHours ?? soakHours;
    return (
      `${channel}: floating automatically (signed floor ${entry.floor.ref} / ${entry.floor.sha.slice(0, 10)}, ${soak}h soak, ` +
      `new dependencies >= ${ageText(minAgeDays)} old, blocking host allowlist, artifact scan, zero-egress tripwire; ` +
      `individual upstream releases are not manually audited)`
    );
  }
  if (entry.mode === "held") {
    const floor = entry.floor ? ` (floor ${entry.floor.ref} / ${entry.floor.sha.slice(0, 10)})` : "";
    return `${channel}: held by signed policy${floor}: ${entry.reason}`;
  }
  return `${channel}: disabled by signed policy${entry.reason ? ` (${entry.reason})` : ""}`;
}

/** `check --floor`'s exit code when a signed floor fails the rules; 1 means one couldn't be checked (.githooks/pre-push). */
export const FLOOR_FAILS = 3;

/**
 * Runs `check(sha)` (bin/t3 runCheck: the rules, no build) at every signed
 * floor in `pin` (floating and held channels), or `channel`'s. A channel that
 * can't be checked doesn't stop the rest. Returns { reports, exitCode }:
 * FLOOR_FAILS when any floor fails, else 1 when one couldn't be checked, else 0.
 */
export async function checkFloors(pin, { channel = null, check }) {
  const reports = [];
  for (const name of channel ? [channel] : Object.keys(pin?.channels ?? {})) {
    const entry = channelEntry(pin, name);
    if ((entry?.mode !== "floating" && entry?.mode !== "held") || !entry.floor) continue;
    try {
      reports.push({ channel: name, entry, result: await check(entry.floor.sha) });
    } catch (error) {
      reports.push({ channel: name, entry, error });
    }
  }
  const exitCode = reports.some(({ result }) => result && !result.ok) ? FLOOR_FAILS : reports.some(({ error }) => error) ? 1 : 0;
  return { reports, exitCode };
}

/**
 * One floor check's line. Only a floating floor whose rules need a fix is the
 * fixer's to raise; a held channel and a security failure are a maintainer's.
 */
export function floorLine({ channel, entry, result, error }) {
  const at = `${channel} floor ${entry.floor.ref}`;
  if (error) return `${at}: couldn't be checked (${String(error.message).split("\n")[0]})`;
  if (result.ok) return `${at}: passes the rules`;
  const why = `${result.reasonClass ?? "drift"}${result.ruleIds?.length ? `: ${result.ruleIds.join(", ")}` : ""}`;
  if (entry.mode === "held") return `${at}: fails (${why}); the channel is held (${entry.reason}), so a maintainer decides what happens to it`;
  if (result.needs !== "fix") return `${at}: fails (${why}); this needs a maintainer: don't change the rules, allowlists or floor for it`;
  return `${at}: fails (${why}); raise it in the same PR: ./tooling/blacksand-t3/bin/t3 upgrade --channel ${channel} --ref <verified tag> --no-install`;
}

/** A single locked no-install verification may repair only its own broken floating floor. */
export function needsFloorRaise(reports, channel, sha) {
  const target = reports.find((report) => report.channel === channel);
  if (target?.entry.mode !== "floating") throw new Error("a floating floor is required for " + channel);
  for (const report of reports) {
    if (report.error) throw report.error;
    if (!report.result || report.result.sha !== report.entry.floor.sha) {
      throw Object.assign(new Error("floor result did not match its signed SHA"), { needs: "maintainer", reasonClass: "integrity_mismatch" });
    }
    if (report.result.ok === true) continue;
    if (report !== target || report.result.needs !== "fix" || report.result.ok !== false ||
        !["strict_rule_drift", "pnpm_pin_drift"].includes(report.result.reasonClass) || report.entry.floor.sha === sha) {
      throw Object.assign(new Error(floorLine(report)), {
        needs: report.result?.needs ?? "maintainer", reasonClass: report.result?.reasonClass ?? "build_error",
      });
    }
  }
  return !target.result.ok;
}
