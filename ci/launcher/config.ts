// A site's configuration: one JSON file per site, written from the operator's infrastructure outputs,
// never kept in this repository. Every value is required: nothing environment-specific has a default here.
// docs/ci/site-config.md describes each field.

import { PLATFORMS, SIZES, type Platform, type Size } from "./table.ts";

/** Where a key or secret is: a file on this machine, or an encrypted Parameter Store parameter. */
export type Location = { file: string } | { parameter: string };

// The types are what parseConfig returns: one place says what each field is (docs/ci/site-config.md says why).
export type Config = ReturnType<typeof parseConfig>;
export type Repository = Config["repositories"][number];
export type Tart = NonNullable<Config["tart"]>;
export type Ec2 = NonNullable<Config["ec2"]>;

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function fields(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`${where}: not an object`);
  const missing = keys.filter((key) => !(key in value));
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (missing.length || extra.length) throw new Error(`${where}: ${missing.length ? `missing ${missing.join(", ")}` : ""}${missing.length && extra.length ? "; " : ""}${extra.length ? `unknown ${extra.join(", ")}` : ""}`);
  return value;
}

function text(value: unknown, where: string, pattern = /^\S[^\0\n]*$/): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${where}: not an allowed string`);
  return value;
}

/** One to eight launch template names, each once and each `pattern`'s: one per zone, tried in order. */
function names(value: unknown, where: string, pattern: RegExp): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8 || new Set(value).size !== value.length) throw new Error(`${where}: one to eight launch template names, each once`);
  return value.map((item, i) => text(item, `${where}[${i}]`, pattern));
}

function count(value: unknown, where: string, low = 1, high = 1_000_000): number {
  if (!Number.isInteger(value) || (value as number) < low || (value as number) > high) throw new Error(`${where}: must be a whole number from ${low} to ${high}`);
  return value as number;
}

function location(value: unknown, where: string): Location {
  if (isObject(value) && "file" in value) return { file: text(fields(value, ["file"], where).file, where, /^\/[^\0\n]*$/) };
  return { parameter: text(fields(value, ["parameter"], where).parameter, where, /^[A-Za-z0-9_.\-/]{1,1011}$/) };
}

const optional = <T>(value: unknown, read: (value: unknown) => T): T | null => (value === null ? null : read(value));

function map<T>(value: unknown, where: string, keys: readonly string[] | RegExp, read: (value: unknown, where: string) => T): Record<string, T> {
  if (!isObject(value)) throw new Error(`${where}: not an object`);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (Array.isArray(keys) ? !keys.includes(key) : !(keys as RegExp).test(key)) throw new Error(`${where}: ${key} isn't allowed`);
      return [key, read(item, `${where}.${key}`)];
    }),
  );
}

function repository(value: unknown, where: string) {
  const v = fields(value, ["name", "url", "defaultBranch", "refs", "fetchKey", "knownHosts", "signers", "maxMinutes", "vars"], where);
  if (!Array.isArray(v.refs)) throw new Error(`${where}.refs: not a list`);
  return {
    name: text(v.name, `${where}.name`, NAME),
    url: text(v.url, `${where}.url`, /^(?:ssh:\/\/|https:\/\/|file:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)[^\s\0]+$/),
    defaultBranch: text(v.defaultBranch, `${where}.defaultBranch`, /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/),
    refs: v.refs.map((ref, i) => text(ref, `${where}.refs[${i}]`, /^refs\/[A-Za-z0-9._\-/]*\*?[A-Za-z0-9._\-/]*$/)),
    fetchKey: optional(v.fetchKey, (item) => location(item, `${where}.fetchKey`)),
    knownHosts: optional(v.knownHosts, (item) => location(item, `${where}.knownHosts`)),
    signers: optional(v.signers, (item) => text(item, `${where}.signers`, /^[^\0]+$/)),
    maxMinutes: count(v.maxMinutes, `${where}.maxMinutes`, 1, 720),
    vars: map(v.vars, `${where}.vars`, /^[A-Z][A-Z0-9_]{0,63}$/, (item, at) => text(item, at, /^[^\0\n]*$/)),
  };
}

/** The configuration in `json`, or an error naming the first thing wrong with it. */
export function parseConfig(json: string) {
  const v = fields(JSON.parse(json), ["version", "site", "region", "bucket", "stateDir", "pollSeconds", "outputMiB", "keepDays", "recordKey", "secrets", "repositories", "tart", "ec2", "signer", "healthcheck"], "the site configuration");
  if (v.version !== 1) throw new Error("the site configuration: version must be 1");
  if (!Array.isArray(v.repositories) || !v.repositories.length) throw new Error("repositories: at least one");
  const config = {
    site: text(v.site, "site", NAME),
    region: text(v.region, "region", /^[a-z]{2}(?:-[a-z]+)+-\d+$/),
    bucket: text(v.bucket, "bucket", /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    stateDir: text(v.stateDir, "stateDir", /^\/[^\0\n]*$/),
    pollSeconds: count(v.pollSeconds, "pollSeconds", 10, 3600),
    outputMiB: count(v.outputMiB, "outputMiB", 1, 65536),
    keepDays: count(v.keepDays, "keepDays", 1, 3650),
    recordKey: location(v.recordKey, "recordKey"),
    secrets: map(v.secrets, "secrets", NAME, location),
    repositories: v.repositories.map((item, i) => repository(item, `repositories[${i}]`)),
    tart: optional(v.tart, (item) => {
      const t = fields(item, ["images", "slots", "minFreeGiB", "heartbeatMinutes"], "tart");
      if (!Array.isArray(t.slots) || !t.slots.length) throw new Error("tart.slots: at least one");
      return {
        // Each base image by name, and the digest ci/images/*.sh printed for it: checked before a guest starts.
        images: map(t.images, "tart.images", ["linux-arm64", "macos-arm64"], (image, at) => {
          const i = fields(image, ["name", "digest"], at);
          return { name: text(i.name, `${at}.name`, /^[A-Za-z0-9._-]{1,100}$/), digest: text(i.digest, `${at}.digest`, /^sha256:[0-9a-f]{64}$/) };
        }),
        slots: t.slots.map((slot, i) => {
          const s = fields(slot, ["cpu", "memoryMiB", "sizes"], `tart.slots[${i}]`);
          if (!Array.isArray(s.sizes) || !s.sizes.length || s.sizes.some((size) => !SIZES.includes(size as Size))) throw new Error(`tart.slots[${i}].sizes: sizes are ${SIZES.join(", ")}`);
          return { cpu: count(s.cpu, `tart.slots[${i}].cpu`, 1, 64), memoryMiB: count(s.memoryMiB, `tart.slots[${i}].memoryMiB`, 1024, 262144), sizes: s.sizes as Size[] };
        }),
        minFreeGiB: count(t.minFreeGiB, "tart.minFreeGiB", 1, 100_000),
        heartbeatMinutes: count(t.heartbeatMinutes, "tart.heartbeatMinutes", 1, 60),
      };
    }),
    ec2: optional(v.ec2, (item) => {
      const e = fields(item, ["templates", "maxGuests", "guestRoleId", "group", "vouchedBy", "vouchedPlatforms", "staleMinutes", "idleMinutes", "maxHours"], "ec2");
      if (!Array.isArray(e.vouchedPlatforms) || e.vouchedPlatforms.some((platform) => !PLATFORMS.includes(platform as Platform))) throw new Error(`ec2.vouchedPlatforms: platforms are ${PLATFORMS.join(", ")}`);
      const name = /^[A-Za-z0-9()./_-]{3,128}$/;
      return {
        templates: map(e.templates, "ec2.templates", ["linux-x64", "linux-arm64"], (sizes, at) => map(sizes, at, SIZES, (list, where) => names(list, where, name))),
        maxGuests: count(e.maxGuests, "ec2.maxGuests", 1, 64),
        guestRoleId: text(e.guestRoleId, "ec2.guestRoleId", /^AROA[A-Z0-9]{8,124}$/),
        group: text(e.group, "ec2.group", /^[\w+=,.@/-]{1,255}$/),
        vouchedBy: text(e.vouchedBy, "ec2.vouchedBy", NAME),
        // The most a heartbeat may claim: what that site can serve, whatever its heartbeat says.
        vouchedPlatforms: e.vouchedPlatforms as Platform[],
        staleMinutes: count(e.staleMinutes, "ec2.staleMinutes", 1, 1440),
        idleMinutes: count(e.idleMinutes, "ec2.idleMinutes", 1, 720),
        maxHours: count(e.maxHours, "ec2.maxHours", 1, 48),
      };
    }),
    signer: optional(v.signer, (item) => {
      const s = fields(item, ["group", "repository", "job", "outcomesTo"], "signer");
      return { group: text(s.group, "signer.group", /^[\w+=,.@/-]{1,255}$/), repository: text(s.repository, "signer.repository", NAME), job: text(s.job, "signer.job", NAME), outcomesTo: text(s.outcomesTo, "signer.outcomesTo", NAME) };
    }),
    healthcheck: optional(v.healthcheck, (item) => location(item, "healthcheck")),
  };
  if ((config.tart === null) === (config.ec2 === null)) throw new Error("a site is either tart or ec2: set exactly one");
  if (new Set(config.repositories.map((repo) => repo.name)).size !== config.repositories.length) throw new Error("repositories: names must differ");
  return config;
}

/** The platforms a site can start guests on. */
export const platformsOf = (config: Pick<Config, "tart" | "ec2">): Platform[] =>
  PLATFORMS.filter((platform) => (config.tart ? platform in config.tart.images : Object.keys(config.ec2?.templates[platform] ?? {}).length > 0));
