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
