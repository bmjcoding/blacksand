// pin.json's shape: the upstream release each channel builds.
// Every pin commit on main is signed by the owner's hardware key
// (.allowed_signers); there is no automated evaluator or device-tool/provider lock lane.

import { compareVersions } from "./semver.ts";

export const CHANNELS = ["nightly", "preview", "stable"] as const;
export type ChannelName = (typeof CHANNELS)[number];

export const PIN_FILE = "tooling/blacksand-t3/pin.json";

export interface ChannelPin {
  ref: string;
  sha: string;
  evaluatedAt: string;
  leftOut: string[];
}

export interface Pin {
  version: 1;
  channels: Partial<Record<ChannelName, ChannelPin>>;
}

// Canonical release tags only: no leading zeros, a real date, so two spellings
// can't name the same release (v0.1.6 and v00.1.6) and dodge the same-tag check.
const NUM = "(0|[1-9]\\d*)";
const REF = new RegExp(`^v${NUM}\\.${NUM}\\.${NUM}(?:-(nightly|preview)\\.(\\d{4})(\\d{2})(\\d{2})\\.${NUM})?$`);
const SHA = /^[0-9a-f]{40}$/;

/** Whether `ref` is a canonical upstream release tag, on `channel` when one is given. */
export function isReleaseTag(ref: unknown, channel: ChannelName | null = null): boolean {
  const match = REF.exec(String(ref ?? ""));
  if (!match) return false;
  const [, , , , kind, year, month, day] = match;
  if (kind) {
    const [y, m, d] = [Number(year), Number(month), Number(day)];
    const date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return false;
  }
  return !channel || (kind ?? "stable") === channel;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Throws unless `value` is exactly a pin's shape; returns it, typed. */
export function validatePin(value: unknown): Pin {
  const fail = (why: string): never => {
    throw new Error(`pin.json is invalid: ${why}`);
  };
  if (!isObject(value)) return fail("not an object");
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "channels,version") fail(`unexpected keys ${keys}`);
  if (value.version !== 1) fail("version must be 1");
  const channels = value.channels;
  if (!isObject(channels)) return fail("channels must be an object");
  for (const [channel, entry] of Object.entries(channels)) {
    if (!(CHANNELS as readonly string[]).includes(channel)) fail(`unknown channel ${channel}`);
    if (!isObject(entry) || Object.keys(entry).sort().join(",") !== "evaluatedAt,leftOut,ref,sha") fail(`${channel}: unexpected keys`);
    const { ref, sha, evaluatedAt, leftOut } = entry as Record<string, unknown>;
    if (!isReleaseTag(ref)) fail(`${channel}: ref ${String(ref)} isn't a release tag`);
    const tag = ref as string;
    const refChannel = tag.includes("-nightly.") ? "nightly" : tag.includes("-preview.") ? "preview" : "stable";
    if (refChannel !== channel) fail(`${channel}: ref ${tag} is a ${refChannel} release`);
    if (!SHA.test(String(sha))) fail(`${channel}: sha must be a full commit id`);
    if (Number.isNaN(Date.parse(String(evaluatedAt)))) fail(`${channel}: evaluatedAt must be a date`);
    if (!Array.isArray(leftOut) || leftOut.some((name) => typeof name !== "string" || !/^[a-z][a-z0-9-]*$/.test(name))) fail(`${channel}: leftOut must list feature names`);
  }
  return value as unknown as Pin;
}

/**
 * Negative, zero or positive as release `a` is older than, the same as, or newer
 * than `b`: by version, then a prerelease's date and build; a stable release sorts
 * after its prereleases. Only canonical tags compare, so zero means the same tag.
 */
export function compareRefs(a: string, b: string): number {
  for (const ref of [a, b]) if (!isReleaseTag(ref)) throw new Error(`${ref} isn't a release tag`);
  const key = (ref: string) => ref.replace(/-(?:nightly|preview)\./, "-").slice(1);
  return compareVersions(key(a), key(b));
}

/** The channels a pin names, with their entries. */
export const channelsOf = (pin: Pin) => Object.entries(pin.channels) as [ChannelName, ChannelPin][];
