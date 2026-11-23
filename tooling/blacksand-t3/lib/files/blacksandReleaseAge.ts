// Injected by blacksand as @t3tools/provider-core/server/blacksandReleaseAge.
//
// The provider lane (docs/updates/provider-updates.md): the version a provider
// CLI updates to is the one this build's pin.json pins for it
// (pinnedProviderVersion, from blacksandProviderPins.ts, which the build writes
// from pin.json's `providers`), never a registry lookup. The evaluator proposes
// it nightly, under the one rule for waiting (24 hours, and no red flag the
// owner hasn't approved, lib/gates.mjs providerGate), and each machine re-derives
// it before it takes the commit. resolveLatestProviderVersion, the only caller of
// every version lookup (all of them upstream's), returns the pin (rule
// provider/pinned-versions), so the server asks no registry or channel.
//
// Installs still take only releases at least MIN_RELEASE_AGE (24 hours) old for
// what they pull in: npm's --before, pnpm's minimum release age, uv's
// --exclude-newer for ACP Registry agents (releaseAgeCutoff), the age the build
// pipeline requires of every dependency.
//
// newestSettledVersion below is what `npm install <name>@latest --before=<cutoff>` would
// take. The server no longer calls it (since the provider lane nothing asks a registry);
// test/stripped's tests use it to stand for the version the evaluator would pin.
//
// Every update T3 runs by itself, or with Update now, installs exactly the
// pinned version (exactUpdateAction, and maintenanceResolver.ts for npm and pnpm),
// or nothing; an updater that can't isn't run that way, and Settings says why
// (onlyExactUpdates). Native Grok's builds aren't npm's, so no pin names them, and
// even its exact update would yield to a minimum Grok's own config requires, which
// is why T3 never runs that update by itself (docs/updates/provider-updates.md).
// Update to latest is the user's exception: it runs the vendor's own update to its
// newest release, with no age gate (latestUpdate).

import { BLACKSAND_PROVIDER_PINS, BLACKSAND_PROVIDER_PUBLISHED } from "./blacksandProviderPins.ts";
import type { ProviderMaintenanceCapabilities, ProviderMaintenanceCommandAction } from "./maintenance.ts";

// For the tests in upstream's checkout, which import this module by its package path.
export { BLACKSAND_PROVIDER_PINS, BLACKSAND_PROVIDER_PUBLISHED };

/** The one rule for waiting, as every dependency follows it (lib/gates.mjs MIN_AGE_DAYS): 24 hours. */
export const MIN_RELEASE_AGE_HOURS = 24;
/** The same, as messages say it. */
export const MIN_RELEASE_AGE = "24 hours";
/** For pnpm's minimum-release-age, which is in minutes. */
export const MIN_RELEASE_AGE_MINUTES = MIN_RELEASE_AGE_HOURS * 60;

/** The newest publish time an install accepts (npm --before, uv --exclude-newer): RFC 3339, whole seconds. */
export function releaseAgeCutoff(now: number = Date.now()): string {
  return new Date(now - MIN_RELEASE_AGE_HOURS * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ---------------------------------------------------------------------------
// SemVer as npm's semver package reads it (strict mode, https://semver.org):
// hyphens inside prerelease identifiers, build metadata (ignored in
// precedence), an optional leading "v", 256 characters at most. Its patterns
// are node-semver's own, with the same repetition bounds.

const bounded = (source: string) =>
  source
    .replaceAll("\\s*", "\\s{0,1}")
    .replaceAll("\\s+", "\\s{1,1}")
    .replaceAll("\\d*", "\\d{0,256}")
    .replaceAll("\\d+", "\\d{1,256}")
    .replaceAll("[a-zA-Z0-9-]*", "[a-zA-Z0-9-]{0,250}")
    .replaceAll("[a-zA-Z0-9-]+", "[a-zA-Z0-9-]{1,250}");
const pattern = (source: string, flags?: string) => new RegExp(bounded(source), flags);

const NUM = "0|[1-9]\\d*";
const NUM_LOOSE = "\\d+";
const WORD = "\\d*[a-zA-Z-][a-zA-Z0-9-]*";
const PRE_ID = `(?:${WORD}|${NUM})`;
const PRE_ID_LOOSE = `(?:${WORD}|${NUM_LOOSE})`;
const PRERELEASE = `(?:-(${PRE_ID}(?:\\.${PRE_ID})*))`;
const PRERELEASE_LOOSE = `(?:-?(${PRE_ID_LOOSE}(?:\\.${PRE_ID_LOOSE})*))`;
const BUILD = "(?:\\+([a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*))";
const FULL_PLAIN = `v?(${NUM})\\.(${NUM})\\.(${NUM})${PRERELEASE}?${BUILD}?`;
const LOOSE_PLAIN = `[v=\\s]*(${NUM_LOOSE})\\.(${NUM_LOOSE})\\.(${NUM_LOOSE})${PRERELEASE_LOOSE}?${BUILD}?`;
const GTLT = "((?:<|>)?=?)";
const X_ID = `${NUM}|x|X|\\*`;
const X_PLAIN = `[v=\\s]*(${X_ID})(?:\\.(${X_ID})(?:\\.(${X_ID})(?:${PRERELEASE})?${BUILD}?)?)?`;

const FULL = pattern(`^${FULL_PLAIN}$`);
const COMPARATOR = pattern(`^${GTLT}\\s*(${FULL_PLAIN})$|^$`);
const BUILD_ALL = pattern(BUILD, "g");
const BUILD_FIRST = pattern(BUILD);
const HYPHEN_RANGE = pattern(`^\\s*(${X_PLAIN})\\s+-\\s+(${X_PLAIN})\\s*$`);
const COMPARATOR_TRIM = pattern(`(\\s*)${GTLT}\\s*(${LOOSE_PLAIN}|${X_PLAIN})`, "g");
const TILDE_TRIM = pattern("(\\s*)(?:~>?)\\s+", "g");
const CARET_TRIM = pattern("(\\s*)(?:\\^)\\s+", "g");
const TILDE = pattern(`^(?:~>?)${X_PLAIN}$`);
const CARET = pattern(`^(?:\\^)${X_PLAIN}$`);
const X_RANGE = pattern(`^${GTLT}\\s*${X_PLAIN}$`);
const STAR = pattern("(<|>)?=?\\s*\\*");
const GTE0_PRE = pattern("^\\s*>=\\s*0\\.0\\.0-0\\s*$");

export type SemVer = {
  readonly main: readonly [number, number, number];
  readonly prerelease: ReadonlyArray<string>;
};

/** A version npm's semver accepts (build metadata dropped), or null. */
export function parseVersion(text: unknown): SemVer | null {
  if (typeof text !== "string" || text.length > 256) return null;
  const match = FULL.exec(text.trim());
  if (!match) return null;
  const main = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (main.some((part) => part > Number.MAX_SAFE_INTEGER)) return null;
  return { main, prerelease: match[4] ? match[4].split(".") : [] };
}

/** A version to put in an install spec: one npm accepts, written plainly (no "v", no spaces). */
export const isExactVersion = (version: string): boolean =>
  /^\d/.test(version) && version.trim() === version && parseVersion(version) !== null;

const isNumeric = (id: string) => /^\d+$/.test(id);
// Strict identifiers have no leading zeros, so a longer number is a bigger one.
const compareIdentifiers = (a: string, b: string): number =>
  isNumeric(a) && isNumeric(b)
    ? a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)
    : isNumeric(a) !== isNumeric(b)
      ? isNumeric(a)
        ? -1
        : 1
      : a < b
        ? -1
        : a > b
          ? 1
          : 0;

/** SemVer precedence: negative, zero or positive. */
export function compareVersions(a: SemVer, b: SemVer): number {
  for (let i = 0; i < 3; i++) if (a.main[i] !== b.main[i]) return a.main[i]! < b.main[i]! ? -1 : 1;
  if (!a.prerelease.length || !b.prerelease.length) return Math.sign(b.prerelease.length - a.prerelease.length);
  for (let i = 0; ; i++) {
    const [x, y] = [a.prerelease[i], b.prerelease[i]];
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? -1 : 1;
    const order = compareIdentifiers(x, y);
    if (order !== 0) return order;
  }
}

const format = (v: SemVer) => `${v.main.join(".")}${v.prerelease.length ? `-${v.prerelease.join(".")}` : ""}`;
const isX = (id: string | undefined) => !id || id.toLowerCase() === "x" || id === "*";

type Comparator = { readonly operator: "" | "<" | "<=" | ">" | ">="; readonly version: SemVer | null; readonly value: string };

// node-semver's desugaring (classes/range.js), with includePrerelease, as npm checks engines.
const caret = (comp: string) =>
  comp.replace(CARET, (_, M: string, m: string, p: string, pr: string | undefined) => {
    if (isX(M)) return "";
    if (isX(m)) return `>=${M}.0.0-0 <${+M + 1}.0.0-0`;
    if (isX(p)) return M === "0" ? `>=${M}.${m}.0-0 <${M}.${+m + 1}.0-0` : `>=${M}.${m}.0-0 <${+M + 1}.0.0-0`;
    const low = `>=${M}.${m}.${p}${pr ? `-${pr}` : ""}`;
    if (M !== "0") return `${low} <${+M + 1}.0.0-0`;
    return m === "0" ? `${low} <${M}.${m}.${+p + 1}-0` : `${low} <${M}.${+m + 1}.0-0`;
  });
const tilde = (comp: string) =>
  comp.replace(TILDE, (_, M: string, m: string, p: string, pr: string | undefined) => {
    if (isX(M)) return "";
    if (isX(m)) return `>=${M}.0.0 <${+M + 1}.0.0-0`;
    if (isX(p)) return `>=${M}.${m}.0 <${M}.${+m + 1}.0-0`;
    return `>=${M}.${m}.${p}${pr ? `-${pr}` : ""} <${M}.${+m + 1}.0-0`;
  });
const xRange = (comp: string) =>
  comp.trim().replace(X_RANGE, (whole: string, gtlt: string, M: string, m: string, p: string) => {
    if ((isX(M) && !isX(m)) || (isX(m) && p && !isX(p))) return comp.trim();
    const xm = isX(M) || isX(m);
    const anyX = xm || isX(p);
    if (gtlt === "=" && anyX) gtlt = "";
    if (isX(M)) return gtlt === ">" || gtlt === "<" ? "<0.0.0-0" : "*";
    if (gtlt && anyX) {
      let [major, minor] = [+M, xm ? 0 : +m];
      if (gtlt === ">") [gtlt, major, minor] = xm ? [">=", major + 1, 0] : [">=", major, minor + 1];
      else if (gtlt === "<=") [gtlt, major, minor] = xm ? ["<", major + 1, minor] : ["<", major, minor + 1];
      return `${gtlt}${major}.${minor}.0-0`;
    }
    if (xm) return `>=${M}.0.0-0 <${+M + 1}.0.0-0`;
    if (anyX) return `>=${M}.${m}.0-0 <${M}.${+m + 1}.0-0`;
    return whole;
  });
const hyphen = (
  _: string,
  from: string, fM: string, fm: string, fp: string, fpr: string | undefined, _fb: string | undefined,
  to: string, tM: string, tm: string, tp: string, tpr: string | undefined,
) => {
  const low = isX(fM) ? "" : isX(fm) ? `>=${fM}.0.0-0` : isX(fp) ? `>=${fM}.${fm}.0-0` : fpr ? `>=${from}` : `>=${from}-0`;
  const high = isX(tM) ? "" : isX(tm) ? `<${+tM + 1}.0.0-0` : isX(tp) ? `<${tM}.${+tm + 1}.0-0` : tpr ? `<=${tM}.${tm}.${tp}-${tpr}` : `<${tM}.${tm}.${+tp + 1}-0`;
  return `${low} ${high}`.trim();
};

function comparator(text: string): Comparator | null {
  const match = COMPARATOR.exec(text.trim().split(/\s+/).join(" "));
  if (!match) return null;
  const operator = (match[1] === "=" ? "" : (match[1] ?? "")) as Comparator["operator"];
  if (!match[2]) return { operator, version: null, value: "" };
  const version = parseVersion(match[2]);
  return version && { operator, version, value: `${operator}${format(version)}` };
}

/** One `||` alternative: its comparators, or null when node-semver would throw. */
function comparatorSet(text: string): ReadonlyArray<Comparator> | null {
  const range = text
    .replace(BUILD_ALL, "")
    .replace(HYPHEN_RANGE, hyphen as (...args: Array<string>) => string)
    .replace(COMPARATOR_TRIM, "$1$2$3")
    .replace(TILDE_TRIM, "$1~")
    .replace(CARET_TRIM, "$1^");
  const tokens = range
    .split(" ")
    .map((token) => {
      const desugared = (step: (c: string) => string, c: string) => c.trim().split(/\s+/).map(step).join(" ");
      let comp = token.replace(BUILD_FIRST, "");
      comp = desugared(caret, comp);
      comp = desugared(tilde, comp);
      comp = comp.split(/\s+/).map(xRange).join(" ");
      return comp.trim().replace(STAR, "");
    })
    .join(" ")
    .split(/\s+/)
    .map((comp) => comp.trim().replace(GTE0_PRE, ""));
  const byValue = new Map<string, Comparator>();
  for (const token of tokens) {
    const parsed = comparator(token);
    if (!parsed) return null;
    if (parsed.value === "<0.0.0-0") return [parsed];
    byValue.set(parsed.value, parsed);
  }
  if (byValue.size > 1) byValue.delete("");
  return [...byValue.values()];
}

/**
 * Whether `version` satisfies npm range `range` with prereleases included, as
 * npm checks a manifest's `engines` (npm-install-checks). Anything node-semver
 * can't read is false.
 */
export function satisfiesEngine(version: string, range: unknown): boolean {
  if (typeof range !== "string") return false;
  const sets: Array<ReadonlyArray<Comparator>> = [];
  for (const alternative of range.trim().replace(/\s+/g, " ").split("||")) {
    const set = comparatorSet(alternative.trim());
    if (!set) return false;
    sets.push(set);
  }
  const parsed = parseVersion(version);
  if (!parsed) return false;
  return sets.some((set) =>
    set.every(({ operator, version: bound }) => {
      if (!bound) return true;
      const order = compareVersions(parsed, bound);
      return { "": order === 0, "<": order < 0, "<=": order <= 0, ">": order > 0, ">=": order >= 0 }[operator];
    }),
  );
}

// ---------------------------------------------------------------------------

type Engines = { readonly node: string | null; readonly npm: string | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** npm-install-checks' checkEngine: a manifest's engines.node and engines.npm, where known. */
function engineOk(manifest: Record<string, unknown>, engines: Engines): boolean {
  const required = manifest.engines;
  if (!required) return true;
  const field = (name: string) => (typeof required === "object" ? (required as Record<string, unknown>)[name] : undefined);
  const nodeFails = engines.node && field("node") && !satisfiesEngine(engines.node, field("node"));
  const npmFails = engines.npm && field("npm") && !satisfiesEngine(engines.npm, field("npm"));
  return !(nodeFails || npmFails);
}

const sameRelease = (a: SemVer, b: SemVer) => a.main.every((part, i) => part === b.main[i]);

/**
 * What `npm install <name>@latest --before=<cutoff>` installs, read from the
 * registry's full document ({ dist-tags, versions, time }), as npm-pick-manifest
 * picks it: the latest tag once it is old enough (deprecated or not); otherwise
 * the best version before the cutoff in `<=latest` (prereleases only of the
 * tag's own release), preferring live and engine-compatible, then
 * engine-compatible, then live, then the highest. Null when nothing qualifies
 * or the document is malformed.
 *
 * `engines`: the Node and npm versions npm checks engines against. The server's
 * Node stands in for the one the provider's npm runs under; npm's own version is
 * unknown here, so engines.npm isn't checked. Unlike npm, a version with no
 * valid publish time is never taken (npm treats a missing one as old enough),
 * and a version key that isn't strict SemVer is skipped (the registry only
 * publishes strict ones).
 */
export function newestSettledVersion(
  document: unknown,
  now: number = Date.now(),
  engines: Engines = { node: typeof process === "undefined" ? null : process.version, npm: null },
): string | null {
  if (!isRecord(document)) return null;
  const { "dist-tags": tags, versions, time } = document;
  if (!isRecord(tags) || !isRecord(versions) || !isRecord(time)) return null;
  const latest = tags.latest;
  const tagged = parseVersion(latest);
  if (typeof latest !== "string" || !tagged) return null;
  const cutoff = Date.parse(releaseAgeCutoff(now));
  const settled = (version: string) => {
    const published = time[version];
    return typeof published === "string" && Date.parse(published) <= cutoff;
  };
  // npm reads a tag with no publish time as old enough. This offers nothing then, or when the time can't be read.
  const published = time[latest];
  if (typeof published !== "string" || Number.isNaN(Date.parse(published))) return null;
  if (settled(latest)) return isRecord(versions[latest]) ? latest : null;
  const candidates = Object.keys(versions).flatMap((version) => {
    const manifest = versions[version];
    const parsed = parseVersion(version);
    if (!isRecord(manifest) || !parsed || !settled(version) || compareVersions(parsed, tagged) > 0) return [];
    if (parsed.prerelease.length > 0 && !(tagged.prerelease.length > 0 && sameRelease(parsed, tagged))) return [];
    return [{ version, parsed, live: !manifest.deprecated, fits: engineOk(manifest, engines) }];
  });
  // A stable sort, like npm's: equal precedence (build metadata) keeps the document's order.
  candidates.sort(
    (a, b) =>
      Number(b.live && b.fits) - Number(a.live && a.fits) ||
      Number(b.fits) - Number(a.fits) ||
      Number(b.live) - Number(a.live) ||
      compareVersions(b.parsed, a.parsed),
  );
  return candidates[0]?.version ?? null;
}

// ---------------------------------------------------------------------------
// Gated updates: the ones T3 runs by itself, and Update now / Update all. npm and
// pnpm install exactly the pinned version, as an exact package spec, and hold the
// whole install to the minimum age as well (--before, minimum-release-age;
// maintenanceResolver.ts). Each native updater in EXACT_UPDATES installs an exact
// version too. For Claude Code, Codex and OpenCode that's the pinned npm version,
// because the vendor builds its native and npm releases from the same release,
// under the same version number, which each entry's source shows. Native Grok's
// builds aren't npm's, so no pin names them (pinnedProviderVersion): its entry
// stays so that Update now can say why it runs nothing. Any other updater gets no
// gated update (onlyExactUpdates): one that takes
// no version, such as Homebrew's `brew upgrade`, Pi's `pi update --self` or
// Muse's launcher, and any upstream adds. Every updater, gated or not, keeps
// Update to latest (latestUpdate). None of these commands writes the vendor's own
// auto-update setting (docs/updates/provider-updates.md says what each one leaves).

type UpdateAction = ProviderMaintenanceCommandAction;

type ExactUpdate = {
  /** Upstream's arguments for the updater, as each release that ships it writes them. */
  readonly args: ReadonlyArray<string>;
  /** Its command for exactly one version. */
  readonly pin: (update: UpdateAction, version: string) => UpdateAction;
  /** The vendor's builds aren't npm's: no pin names them, and no lookup gives this updater a version. */
  readonly firstSeen?: true;
};

/** By lock key: each native updater blacksand can make install an exact version. */
const EXACT_UPDATES = new Map<string, ExactUpdate>([
  // `claude install <version>`, never `claude update` (the newest build, however young).
  ["claudeAgent-native", { args: ["update"], pin: (update, version) => ({ ...update, args: ["install", version], command: `${update.command.slice(0, -"update".length)}install ${version}` }) }],
  // `codex update` reruns Codex's installer (install.sh, install.ps1), which installs CODEX_RELEASE when it's set.
  ["codex-native", { args: ["update"], pin: (update, version) => ({ ...update, env: { ...update.env, CODEX_RELEASE: version }, command: `CODEX_RELEASE=${version} ${update.command}` }) }],
  // `opencode upgrade <version>`, in both generations, with its background updater off
  // like every other OpenCode process T3 starts (provider/opencode-autoupdate-off). Since
  // 0.1.11-nightly.20261117.4838 upstream names the curl installer (`--method curl`); it stays after the version.
  [
    "opencode-native",
    {
      args: ["upgrade", "upgrade --method curl"],
      pin: (update, version) => ({
        ...update,
        args: ["upgrade", version, ...update.args.slice(1)],
        env: { ...update.env, OPENCODE_DISABLE_AUTOUPDATE: "1" },
        command: `${update.command.slice(0, -update.args.join(" ").length)}upgrade ${version}${update.args.length > 1 ? ` ${update.args.slice(1).join(" ")}` : ""}`,
      }),
    },
  ],
  // `grok update` with Grok's own version range set to exactly <version>
  // (GROK_MINIMUM_VERSION, GROK_MAXIMUM_VERSION; xai-grok-shell config/resolve/version.rs,
  // where the environment can only narrow it). Grok clamps the channel's version to that
  // range: it installs <version>, or nothing when the channel is now below it (xai-grok-update
  // auto_update.rs, run_update and plan_for), unless Grok's config or environment requires a
  // higher minimum, which wins (clamp_version). So T3 never runs it by itself, only when the
  // user presses Update now (blacksandProviderAutoUpdates.ts, runsByItself). Never `--version <version>`: that branch also
  // writes cli.auto_update=false to the user's Grok config. GROK_INSTALLER=internal makes the
  // installer the one that downloads Grok's own build grok-<version>-<platform> (from Grok's
  // own release host or its storage mirror), whatever installer Grok's config names (rule
  // provider/grok-native-updates). Its own background updater stays off meanwhile.
  ["grok-native", { args: ["update"], firstSeen: true, pin: (update, version) => ({ ...update, env: { ...update.env, GROK_INSTALLER: "internal", GROK_MINIMUM_VERSION: version, GROK_MAXIMUM_VERSION: version, GROK_DISABLE_AUTOUPDATER: "1" }, command: `GROK_INSTALLER=internal GROK_MINIMUM_VERSION=${version} GROK_MAXIMUM_VERSION=${version} ${update.command}` }) }],
]);

const isPackageManager = (lockKey: string) => /^(?:npm-global:|pnpm-global$)/.test(lockKey);
const keepsMinimumAge = (lockKey: string) => isPackageManager(lockKey) || EXACT_UPDATES.has(lockKey);

/**
 * The version this build installs for a provider (the provider lane): the one
 * pin.json pins for its npm package, for an install whose updater installs that
 * exact version (npm, pnpm, and the native installers of Claude Code, Codex and
 * OpenCode, which share npm's version numbers). Null for anything else, native
 * Grok included (its channel's builds aren't npm's): those get Update to latest
 * only. A pinned version older than the installed one is never offered: the
 * version check reads "current" then, so nothing moves back.
 */
/**
 * The install of exactly the pinned version, when the security fast lane took it under 24 hours old (the publish
 * time the build carries is later than the 24-hour cutoff; every machine re-derived the fast lane before taking
 * the pin). The exception covers that one version and nothing it pulls in:
 * - pnpm excludes exactly `name@version` from its minimum release age (minimumReleaseAgeExclude); strict mode and
 *   the 24 hours stay for every dependency.
 * - npm's --before applies to the whole install, and can't exempt one version without letting young dependencies
 *   in too, so the install is held (null: nothing runs) until the version is 24 hours old. The cutoff never moves.
 * Anything else is returned as it is: a version old enough, one that isn't the pin, a native installer (no age
 * flag), or no publish time carried (the install then keeps the 24-hour rule, and waits if it must).
 */
export function pinnedInstallAction(
  capabilities: ProviderMaintenanceCapabilities,
  version: string | null,
  action: ProviderMaintenanceCommandAction | null,
  now: number = Date.now(),
): ProviderMaintenanceCommandAction | null {
  const name = capabilities.packageName;
  if (action === null || version === null || !name) return action;
  if (!Object.hasOwn(BLACKSAND_PROVIDER_PINS, name) || BLACKSAND_PROVIDER_PINS[name] !== version) return action;
  const published = Object.hasOwn(BLACKSAND_PROVIDER_PUBLISHED, name) ? Date.parse(BLACKSAND_PROVIDER_PUBLISHED[name] ?? "") : Number.NaN;
  if (!Number.isFinite(published) || published <= now - MIN_RELEASE_AGE_HOURS * 3_600_000) return action;
  if (action.lockKey.startsWith("npm-global:")) return null;
  if (action.lockKey !== "pnpm-global") return action;
  const strict = "--config.minimum-release-age-strict=true";
  // Only an install that keeps the age rule strictly gets the one exclusion; anything else is held.
  if (!action.args.includes(strict)) return null;
  const exclude = `--config.minimum-release-age-exclude[]=${name}@${version}`;
  const args = action.args.flatMap((arg) => (arg === strict ? [arg, exclude] : [arg]));
  const words = action.command.split(" ");
  const command = words.includes(strict) ? words.flatMap((word) => (word === strict ? [word, exclude] : [word])).join(" ") : `${action.command} ${exclude}`;
  return { ...action, args, command };
}

export function pinnedProviderVersion(capabilities: ProviderMaintenanceCapabilities): string | null {
  const update = capabilities.update;
  const name = capabilities.packageName;
  if (update === null || !name || update.lockKey === "grok-native" || !keepsMinimumAge(update.lockKey)) return null;
  return Object.hasOwn(BLACKSAND_PROVIDER_PINS, name) ? (BLACKSAND_PROVIDER_PINS[name] ?? null) : null;
}

/**
 * Update to latest: the vendor's own update to its newest release, skipping the
 * MIN_RELEASE_AGE wait. That's upstream's command, and for npm and pnpm the
 * same install without the age flags this file adds (`<package>@latest`).
 */
export function latestUpdate(update: UpdateAction): UpdateAction {
  const aged = (word: string) => word.startsWith("--before=") || word.startsWith("--config.minimum-release-age");
  if (!isPackageManager(update.lockKey) || !update.args.some(aged)) return update;
  return { ...update, args: update.args.filter((arg) => !aged(arg)), command: update.command.split(" ").filter((word) => !aged(word)).join(" ") };
}

/**
 * A native updater's command for exactly `version`, the version the check
 * offered. Null without one, for a version that isn't plain x.y.z, an updater
 * not in EXACT_UPDATES, or one whose arguments upstream changed.
 */
export function exactUpdateAction(update: UpdateAction, version: string | null): UpdateAction | null {
  if (version === null) return null;
  const exact = EXACT_UPDATES.get(update.lockKey);
  if (!exact || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  const args = update.args.join(" ");
  if (!exact.args.includes(args) || !update.command.endsWith(` ${args}`)) return null;
  return exact.pin(update, version);
}

/**
 * `capabilities`, unless its updater can't install an exact version: then no
 * gated update, its command shown, and why. Its version check is dropped with it.
 * An updater whose vendor's builds aren't npm's (native Grok) has no version:
 * never npm's or upstream's. Every updater keeps Update to latest (latestUpdate).
 */
export function onlyExactUpdates(capabilities: ProviderMaintenanceCapabilities): ProviderMaintenanceCapabilities {
  const update = capabilities.update;
  if (update === null) return capabilities;
  const latest = { latestUpdate: latestUpdate(update) };
  if (EXACT_UPDATES.get(update.lockKey)?.firstSeen) {
    const { lookupLatestVersion: _lookup, latestVersionCacheKey: _key, ...rest } = capabilities;
    return { ...rest, latestVersion: null, ...latest };
  }
  // Codex's and OpenCode's lookups of their own are dropped. Native Claude Code's stays on
  // the capabilities, as upstream made it; since the provider lane nothing calls it
  // (provider/pinned-versions), and its version is the pin.
  if (EXACT_UPDATES.has(update.lockKey) && update.lockKey !== "claudeAgent-native") {
    const { lookupLatestVersion: _lookup, latestVersionCacheKey: _key, latestVersion: _version, ...rest } = capabilities;
    return { ...rest, ...latest };
  }
  if (keepsMinimumAge(update.lockKey)) return { ...capabilities, ...latest };
  return {
    provider: capabilities.provider,
    packageName: capabilities.packageName,
    update: null,
    ...(capabilities.compareVersions ? { compareVersions: capabilities.compareVersions } : {}),
    manualCommand: update.command,
    manualReason:
      `T3 Code (blacksand) doesn't run \`${update.command}\` by itself: it can't install a specific version, so it can't install the version pin.json pins. Use Update to latest to run it now.` +
      (capabilities.packageName ? " To have it updated to the pinned version automatically, install it with npm or pnpm instead." : ""),
    ...latest,
  };
}
