// pin.json: the upstream release each channel builds, updated locally with
// `blacksand t3 upgrade` and committed with the owner's hardware key. Every
// machine builds this exact release so desktops and SSH hosts converge.

import * as fs from "node:fs";
import * as path from "node:path";

import { DEADLINES, UPSTREAM_URL, gitFailure, publicGit } from "./git.mjs";
import { compareVersions } from "./semver.mjs";
import { ROOT } from "./util.mjs";

export const PIN = path.join(ROOT, "pin.json");
export const PIN_FILE = "pin.json";

const CHANNELS = ["nightly", "preview", "stable"];
const NUM = "(0|[1-9]\\d*)";
const REF = new RegExp(`^v${NUM}\\.${NUM}\\.${NUM}(?:-(nightly|preview)\\.(\\d{4})(\\d{2})(\\d{2})\\.${NUM})?$`);
const SHA = /^[0-9a-f]{40}$/;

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

/** Throws unless `pin` is version 1 with canonical channels; returns it. */
export function validatePin(pin) {
  const fail = (why) => {
    throw new Error(`pin.json is invalid: ${why}`);
  };
  if (!pin || typeof pin !== "object" || Array.isArray(pin)) fail("not an object");
  const keys = Object.keys(pin).sort().join(",");
  if (keys !== "channels,version") fail(`unexpected keys ${keys}`);
  if (pin.version !== 1) fail("version must be 1");
  if (!pin.channels || typeof pin.channels !== "object" || Array.isArray(pin.channels)) fail("channels must be an object");
  for (const [channel, entry] of Object.entries(pin.channels)) {
    if (!CHANNELS.includes(channel)) fail(`unknown channel ${channel}`);
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).sort().join(",") !== "evaluatedAt,leftOut,ref,sha") fail(`${channel}: unexpected keys`);
    if (!isReleaseTag(entry.ref)) fail(`${channel}: ref ${entry.ref} isn't a release tag`);
    const refChannel = entry.ref.includes("-nightly.") ? "nightly" : entry.ref.includes("-preview.") ? "preview" : "stable";
    if (refChannel !== channel) fail(`${channel}: ref ${entry.ref} is a ${refChannel} release`);
    if (!SHA.test(entry.sha)) fail(`${channel}: sha must be a full commit id`);
    if (Number.isNaN(Date.parse(entry.evaluatedAt))) fail(`${channel}: evaluatedAt must be a date`);
    if (!Array.isArray(entry.leftOut) || entry.leftOut.some((name) => typeof name !== "string" || !/^[a-z][a-z0-9-]*$/.test(name))) fail(`${channel}: leftOut must list feature names`);
  }
  return pin;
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

export const emptyPin = () => ({ version: 1, channels: {} });

/** Negative, zero or positive as release `a` is older than, same as, or newer than `b`. */
export function compareRefs(a, b) {
  for (const ref of [a, b]) if (!isReleaseTag(ref)) throw new Error(`${ref} isn't a release tag`);
  const key = (ref) => ref.replace(/-(?:nightly|preview)\./, "-").slice(1);
  return compareVersions(key(a), key(b));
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

/** Why `next` pins something other than real upstream releases, or null. */
export function unreleasedPin(previous, next, url = UPSTREAM_URL) {
  for (const [channel, entry] of Object.entries(next.channels)) {
    const before = previous?.channels?.[channel];
    if (before && before.ref === entry.ref && before.sha === entry.sha) continue;
    const sha = upstreamTagCommit(entry.ref, url);
    if (sha !== entry.sha) return `pins ${channel} to ${entry.ref} at ${entry.sha.slice(0, 10)}, but upstream's ${entry.ref} is ${sha ? sha.slice(0, 10) : "missing"}`;
  }
  return null;
}
