// pin.json's shape: the signed channel policy each machine obeys.
// Every policy commit on main is signed by the owner's hardware key
// (.allowed_signers): version 1 pins exact releases per channel (ADR 0005),
// and version 2 adds explicit channel modes ("floating" with a signed floor,
// "pinned", "held", "disabled") per ADR 0006.

import { compareVersions } from "./semver.ts";

export const CHANNELS = ["nightly", "preview", "stable"] as const;
export type ChannelName = (typeof CHANNELS)[number];

export const CHANNEL_MODES = ["pinned", "floating", "held", "disabled"] as const;
export type ChannelMode = (typeof CHANNEL_MODES)[number];

export const PIN_FILE = "tooling/blacksand-t3/pin.json";

export interface ChannelPin {
  ref: string;
  sha: string;
  evaluatedAt: string;
  leftOut: string[];
}

export interface PinnedChannelPolicy extends ChannelPin {
  mode: "pinned";
}

export interface FloatingChannelPolicy {
  mode: "floating";
  floor: ChannelPin;
  soakHours?: number;
}

export interface HeldChannelPolicy {
  mode: "held";
  reason: string;
  floor?: ChannelPin;
}

export interface DisabledChannelPolicy {
  mode: "disabled";
  reason?: string;
}

export type ChannelPolicy = PinnedChannelPolicy | FloatingChannelPolicy | HeldChannelPolicy | DisabledChannelPolicy;

export interface PinV1 {
  version: 1;
  channels: Partial<Record<ChannelName, ChannelPin>>;
}

export interface PinV2 {
  version: 2;
  channels: Partial<Record<ChannelName, ChannelPolicy>>;
}

export type Pin = PinV1 | PinV2;

// Canonical release tags only: no leading zeros, a real date, so two spellings
// can't name the same release (v0.1.6 and v00.1.6) and dodge the same-tag check.
const NUM = "(0|[1-9]\\d*)";
const REF = new RegExp(`^v${NUM}\\.${NUM}\\.${NUM}(?:-(nightly|preview)\\.(\\d{4})(\\d{2})(\\d{2})\\.${NUM})?$`);
const SHA = /^[0-9a-f]{40}$/;
const FEATURE = /^[a-z][a-z0-9-]*$/;
const CONTROL = /[\x00-\x1f\x7f]/;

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

function validateReleaseFields(entry: Record<string, unknown>, channel: string, label: string, fail: (why: string) => never): void {
  const { ref, sha, evaluatedAt, leftOut } = entry;
  if (!isReleaseTag(ref)) fail(`${label}: ref ${String(ref)} isn't a release tag`);
  const tag = ref as string;
  const refChannel = tag.includes("-nightly.") ? "nightly" : tag.includes("-preview.") ? "preview" : "stable";
  if (refChannel !== channel) fail(`${label}: ref ${tag} is a ${refChannel} release`);
  if (!SHA.test(String(sha))) fail(`${label}: sha must be a full commit id`);
  if (Number.isNaN(Date.parse(String(evaluatedAt)))) fail(`${label}: evaluatedAt must be a date`);
  if (!Array.isArray(leftOut) || leftOut.some((name) => typeof name !== "string" || !FEATURE.test(name))) {
    fail(`${label}: leftOut must list feature names`);
  }
}

function validateFloor(floor: unknown, channel: string, fail: (why: string) => never): void {
  if (!isObject(floor) || Object.keys(floor).sort().join(",") !== "evaluatedAt,leftOut,ref,sha") {
    return fail(`${channel}.floor: unexpected keys`);
  }
  validateReleaseFields(floor, channel, `${channel}.floor`, fail);
}

function validateReason(reason: unknown, channel: string, fail: (why: string) => never): void {
  if (typeof reason !== "string" || !reason.trim() || reason.length > 200 || CONTROL.test(reason)) {
    return fail(`${channel}: reason must be a non-empty single-line string up to 200 characters`);
  }
}

function validateV2Channel(channel: string, entry: unknown, fail: (why: string) => never): void {
  if (!isObject(entry)) return fail(`${channel}: must be an object`);
  const mode = entry.mode;
  if (typeof mode !== "string" || !(CHANNEL_MODES as readonly string[]).includes(mode)) {
    return fail(`${channel}: mode must be one of ${CHANNEL_MODES.join(", ")}`);
  }
  const keys = Object.keys(entry).sort().join(",");
  if (mode === "pinned") {
    if (keys !== "evaluatedAt,leftOut,mode,ref,sha") return fail(`${channel}: unexpected keys`);
    validateReleaseFields(entry, channel, channel, fail);
    return;
  }
  if (mode === "floating") {
    if (keys !== "floor,mode" && keys !== "floor,mode,soakHours") return fail(`${channel}: unexpected keys`);
    validateFloor(entry.floor, channel, fail);
    if ("soakHours" in entry) {
      const hours = entry.soakHours;
      if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0 || hours > 720) {
        return fail(`${channel}: soakHours must be a number between 0 and 720`);
      }
    }
    return;
  }
  if (mode === "held") {
    if (keys !== "mode,reason" && keys !== "floor,mode,reason") return fail(`${channel}: unexpected keys`);
    validateReason(entry.reason, channel, fail);
    if ("floor" in entry) validateFloor(entry.floor, channel, fail);
    return;
  }
  if (keys !== "mode" && keys !== "mode,reason") return fail(`${channel}: unexpected keys`);
  if ("reason" in entry) validateReason(entry.reason, channel, fail);
}

/** Throws unless `value` is exactly a pin's shape (version 1 or 2); returns it, typed. */
export function validatePin(value: unknown): Pin {
  const fail = (why: string): never => {
    throw new Error(`pin.json is invalid: ${why}`);
  };
  if (!isObject(value)) return fail("not an object");
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "channels,version") return fail(`unexpected keys ${keys}`);
  if (value.version !== 1 && value.version !== 2) return fail("version must be 1 or 2");
  const channels = value.channels;
  if (!isObject(channels)) return fail("channels must be an object");
  for (const [channel, entry] of Object.entries(channels)) {
    if (!(CHANNELS as readonly string[]).includes(channel)) return fail(`unknown channel ${channel}`);
    if (value.version === 1) {
      if (!isObject(entry) || Object.keys(entry).sort().join(",") !== "evaluatedAt,leftOut,ref,sha") return fail(`${channel}: unexpected keys`);
      validateReleaseFields(entry, channel, channel, fail);
    } else {
      validateV2Channel(channel, entry, fail);
    }
  }
  return value as unknown as Pin;
}

/** Normalizes a channel entry from v1 or v2 into a ChannelPolicy, or null when absent. */
export function channelEntry(pin: Pin | null | undefined, channel: ChannelName): ChannelPolicy | null {
  const entry = pin?.channels?.[channel];
  if (!entry) return null;
  if (pin.version === 1) return { mode: "pinned", ...(entry as ChannelPin) };
  return entry as ChannelPolicy;
}

/** The signed release reference anchored by a channel policy (pin or floor), or null. */
export function pinReleaseOf(entry: ChannelPolicy | ChannelPin | null | undefined): ChannelPin | null {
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
 * Negative, zero or positive as release `a` is older than, the same as, or newer
 * than `b`: by version, then a prerelease's date and build; a stable release sorts
 * after its prereleases. Only canonical tags compare, so zero means the same tag.
 */
export function compareRefs(a: string, b: string): number {
  for (const ref of [a, b]) if (!isReleaseTag(ref)) throw new Error(`${ref} isn't a release tag`);
  const key = (ref: string) => ref.replace(/-(?:nightly|preview)\./, "-").slice(1);
  return compareVersions(key(a), key(b));
}

/** The channels a pin names, normalized to ChannelPolicy entries. */
export const channelsOf = (pin: Pin): [ChannelName, ChannelPolicy][] =>
  (Object.keys(pin.channels) as ChannelName[]).map((ch) => [ch, channelEntry(pin, ch)!]);
