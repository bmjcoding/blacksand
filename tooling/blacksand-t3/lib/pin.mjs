// pin.json: the signed channel policy each machine obeys.
// Version 1 pins exact upstream releases per channel (ADR 0005).
// Version 2 supports explicit channel modes ("floating" with a hardware-signed
// floor, "pinned", "held", "disabled") per ADR 0006.

import * as fs from "node:fs";
import * as path from "node:path";

import { DEADLINES, UPSTREAM_URL, gitFailure, publicGit } from "./git.mjs";
import { compareVersions } from "./semver.mjs";
import { ROOT } from "./util.mjs";

export const PIN = path.join(ROOT, "pin.json");
export const PIN_FILE = "pin.json";

export const CHANNELS = ["nightly", "preview", "stable"];
export const CHANNEL_MODES = ["pinned", "floating", "held", "disabled"];

const NUM = "(0|[1-9]\\d*)";
const REF = new RegExp(`^v${NUM}\\.${NUM}\\.${NUM}(?:-(nightly|preview)\\.(\\d{4})(\\d{2})(\\d{2})\\.${NUM})?$`);
const SHA = /^[0-9a-f]{40}$/;
const FEATURE = /^[a-z][a-z0-9-]*$/;
const CONTROL = /[\x00-\x1f\x7f]/;

/** Whether `ref` is a canonical upstream release tag, on `channel` when one is given. */
export function isReleaseTag(ref, channel = null) {
  const match = REF.exec(String(ref ?? ""));
  if (!match) return false;
  const [, , , , kind, year, month, day] = match;
  if (kind) {
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return false;
  }
  return !channel || (kind ?? "stable") === channel;
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function validateReleaseFields(entry, channel, label, fail) {
  if (!isReleaseTag(entry.ref)) fail(`${label}: ref ${entry.ref} isn't a release tag`);
  const refChannel = entry.ref.includes("-nightly.") ? "nightly" : entry.ref.includes("-preview.") ? "preview" : "stable";
  if (refChannel !== channel) fail(`${label}: ref ${entry.ref} is a ${refChannel} release`);
  if (!SHA.test(String(entry.sha))) fail(`${label}: sha must be a full commit id`);
  if (Number.isNaN(Date.parse(String(entry.evaluatedAt)))) fail(`${label}: evaluatedAt must be a date`);
  if (!Array.isArray(entry.leftOut) || entry.leftOut.some((name) => typeof name !== "string" || !FEATURE.test(name))) {
    fail(`${label}: leftOut must list feature names`);
  }
}

function validateFloor(floor, channel, fail) {
  if (!isObject(floor) || Object.keys(floor).sort().join(",") !== "evaluatedAt,leftOut,ref,sha") {
    fail(`${channel}.floor: unexpected keys`);
  }
  validateReleaseFields(floor, channel, `${channel}.floor`, fail);
}

function validateReason(reason, channel, fail) {
  if (typeof reason !== "string" || !reason.trim() || reason.length > 200 || CONTROL.test(reason)) {
    fail(`${channel}: reason must be a non-empty single-line string up to 200 characters`);
  }
}

function validateV2Channel(channel, entry, fail) {
  if (!isObject(entry)) fail(`${channel}: must be an object`);
  if (!CHANNEL_MODES.includes(entry.mode)) fail(`${channel}: mode must be one of ${CHANNEL_MODES.join(", ")}`);
  const keys = Object.keys(entry).sort().join(",");
  if (entry.mode === "pinned") {
    if (keys !== "evaluatedAt,leftOut,mode,ref,sha") fail(`${channel}: unexpected keys`);
    validateReleaseFields(entry, channel, channel, fail);
    return;
  }
  if (entry.mode === "floating") {
    if (keys !== "floor,mode" && keys !== "floor,mode,soakHours") fail(`${channel}: unexpected keys`);
    validateFloor(entry.floor, channel, fail);
    if ("soakHours" in entry) {
      if (typeof entry.soakHours !== "number" || !Number.isFinite(entry.soakHours) || entry.soakHours < 0 || entry.soakHours > 720) {
        fail(`${channel}: soakHours must be a number between 0 and 720`);
      }
    }
    return;
  }
  if (entry.mode === "held") {
    if (keys !== "mode,reason" && keys !== "floor,mode,reason") fail(`${channel}: unexpected keys`);
    validateReason(entry.reason, channel, fail);
    if ("floor" in entry) validateFloor(entry.floor, channel, fail);
    return;
  }
  if (keys !== "mode" && keys !== "mode,reason") fail(`${channel}: unexpected keys`);
  if ("reason" in entry) validateReason(entry.reason, channel, fail);
}

/** Throws unless `pin` is version 1 or 2 with canonical channels; returns it. */
export function validatePin(pin) {
  const fail = (why) => {
    throw new Error(`pin.json is invalid: ${why}`);
  };
  if (!isObject(pin)) fail("not an object");
  const keys = Object.keys(pin).sort().join(",");
  if (keys !== "channels,version") fail(`unexpected keys ${keys}`);
  if (pin.version !== 1 && pin.version !== 2) fail("version must be 1 or 2");
  if (!isObject(pin.channels)) fail("channels must be an object");
  for (const [channel, entry] of Object.entries(pin.channels)) {
    if (!CHANNELS.includes(channel)) fail(`unknown channel ${channel}`);
    if (pin.version === 1) {
      if (!isObject(entry) || Object.keys(entry).sort().join(",") !== "evaluatedAt,leftOut,ref,sha") fail(`${channel}: unexpected keys`);
      validateReleaseFields(entry, channel, channel, fail);
    } else {
      validateV2Channel(channel, entry, fail);
    }
  }
  return pin;
}

/** Normalizes a channel entry from v1 or v2 into `{ mode, ... }`, or null when absent. */
export function channelEntry(pin, channel) {
  const entry = pin?.channels?.[channel];
  if (!entry) return null;
  if (pin.version === 1) return { mode: "pinned", ...entry };
  return entry;
}

/** The signed release reference anchored by a channel policy (pin or floor), or null. */
export function pinReleaseOf(entry) {
  if (!entry) return null;
  if (!("mode" in entry)) return entry;
  if (entry.mode === "pinned") {
    const { ref, sha, evaluatedAt, leftOut } = entry;
    return { ref, sha, evaluatedAt, leftOut };
  }
  if (entry.mode === "floating") return entry.floor;
  if (entry.mode === "held") return entry.floor ?? null;
  return null;
}

/**
 * The pin in this clone, validated, or null when absent. Anything at pin.json
 * but a readable regular file throws.
 */
export function readPin(file = PIN) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile()) throw new Error(`pin.json is invalid: ${file} isn't a regular file`);
  return validatePin(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function writePin(pin, file = PIN) {
  validatePin(pin);
  fs.writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
}

export const emptyPin = (version = 2) => ({ version, channels: {} });

/** Negative, zero or positive as release `a` is older than, same as, or newer than `b`. */
export function compareRefs(a, b) {
  for (const ref of [a, b]) if (!isReleaseTag(ref)) throw new Error(`${ref} isn't a release tag`);
  const key = (ref) => ref.replace(/-(?:nightly|preview)\./, "-").slice(1);
  return compareVersions(key(a), key(b));
}

/**
 * Why `upgrade` mustn't move `channel`'s policy `prev` to release `ref`, or null:
 * a hold is a maintainer's, changed only when `--channel` names it (`named`),
 * and a floor moves back only with `--allow-downgrade`.
 */
export function upgradeProblem(channel, prev, ref, { named = false, allowDowngrade = false } = {}) {
  if (prev?.mode === "held" && !named) return `${channel} is held by signed policy (${prev.reason}); name it with --channel to raise its floor`;
  const floor = prev?.mode === "floating" || prev?.mode === "held" ? prev.floor : null;
  if (floor && !allowDowngrade && compareRefs(ref, floor.ref) < 0) {
    return `${ref} is older than ${channel}'s signed floor ${floor.ref}; pass --allow-downgrade to lower the floor`;
  }
  return null;
}

/** A channel's next pin.json v2 entry once `upgrade` verified `record`: a floating or held floor moves, keeping its soakHours or reason; anything else is pinned. */
export function upgradedEntry(prev, record) {
  if (prev?.mode === "floating") return { mode: "floating", floor: record, ...(prev.soakHours !== undefined ? { soakHours: prev.soakHours } : {}) };
  if (prev?.mode === "held") return { mode: "held", reason: prev.reason, floor: record };
  return { mode: "pinned", ...record };
}

/**
 * The commit upstream's release tag `ref` names, from `git ls-remote` (an
 * annotated tag peeled to its commit), or null when upstream has no such tag.
 */
export function upstreamTagCommit(ref, url = UPSTREAM_URL) {
  if (!isReleaseTag(ref)) throw new Error(`${ref} isn't a release tag`);
  const name = `refs/tags/${ref}`;
  const listing = publicGit(["ls-remote", "--tags", "--", url, name, `${name}^{}`], { url, timeout: DEADLINES.list });
  if (listing.status !== 0) throw new Error(`couldn't list upstream tag ${ref}: ${gitFailure(listing, DEADLINES.list)}`);
  const refs = new Map(listing.stdout.split("\n").filter(Boolean).map((line) => line.split("\t").reverse()));
  const sha = refs.get(`${name}^{}`) ?? refs.get(name) ?? null;
  if (sha !== null && !SHA.test(sha)) throw new Error(`upstream listed ${ref} as ${sha}`);
  return sha;
}

/** Why `next` anchors something other than real upstream releases (pins or floors), or null. */
export function unreleasedPin(previous, next, url = UPSTREAM_URL) {
  for (const channel of Object.keys(next.channels)) {
    const entry = channelEntry(next, channel);
    const release = pinReleaseOf(entry);
    if (!release) continue;
    const before = pinReleaseOf(channelEntry(previous, channel));
    if (before && before.ref === release.ref && before.sha === release.sha) continue;
    const sha = upstreamTagCommit(release.ref, url);
    if (sha !== release.sha) {
      const kind = entry?.mode === "floating" || entry?.mode === "held" ? "sets floor for" : "pins";
      return `${kind} ${channel} to ${release.ref} at ${release.sha.slice(0, 10)}, but upstream's ${release.ref} is ${sha ? sha.slice(0, 10) : "missing"}`;
    }
  }
  return null;
}
