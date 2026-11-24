// What's held on a channel, and why, worked out from git and the registries alone: no upstream code runs. For each
// release newer than the pin (newest first), the dependency gate every machine applies (lib/gates.mjs
// dependencyAgeGate, against the pinned release's lockfile, with the owner's approvals) sorts what holds it into:
//   approval: a red flag the owner may accept, with the exact entry lib/dependency-approvals.json takes;
//   hosts:    a host upstream's stripped source newly names (lib/known-hosts.txt), with where it first appears;
//   tools:    a device tool version upstream pins that nobody has reviewed (lib/known-device-tools.txt);
//   sources:  a lockfile package from somewhere other than the registry (lib/known-resolutions.txt, with its integrity);
//   rules:    a strict rule that no longer matches: a fix a builder drafts in lib/rules.mjs;
//   fix:      what no entry clears (a version npm doesn't date or whose bytes differ, or flags that couldn't be judged);
//   time:     a version under the minimum age, which only waiting settles.
// The rules, hosts and tools come from the build's own pre-build check on the newest release's source, as text
// (`blacksand t3 check --ref`, whose stop message classifyStop sorts), so only for the newest: it's a checkout each.
// The CI check job writes it (held.json) for the report; `blacksand updates` works it out again on the approving machine, so an
// approval rests on this machine's derivation, never on CI's word.
//
//   node ci/pipeline/held.mjs --channel nightly --out FILE   (in a clone: fetches upstream, reads main's pin)

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { dependencyAgeGate, newestProviderVersion, npmMeta } from "../../tooling/blacksand-t3/lib/gates.mjs";
import { providerFastLane } from "../../tooling/blacksand-t3/lib/fastlane.mjs";
import { readDependencyApprovals } from "../../tooling/blacksand-t3/lib/dependency-approvals.mjs";
import { compareRefs, isReleaseTag, readPin } from "../../tooling/blacksand-t3/lib/pin.mjs";

/** How many releases newer than the pin are looked at, newest first: the evaluator's own look-back (lib/evaluate.mjs MAX_LOOKBACK). */
export const LOOKBACK = 40;
/** Where upstream pins its device tools (lib/inventory.mjs DEVICE_TOOL_PINS), and the folders the host scan reads (lib/build.mjs HOST_SCAN_DIRS). */
export const DEVICE_TOOL_PINS = "apps/server/src/device/deviceToolVersions.json";
export const HOST_SCAN_DIRS = ["apps/desktop", "apps/server", "apps/web", "packages"];
const NOT_REGISTRY = /^pnpm-lock\.yaml: (\S+) is resolved from (.+), not the npm registry/;
/** What may go into a list file as one entry: an npm name@version (a lockfile key, a device tool), and an integrity. */
export const ENTRY = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@[0-9A-Za-z][0-9A-Za-z.+-]*$/;
export const INTEGRITY = /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/;

/**
 * A build's stop message (lib/build.mjs stopMessage, as `blacksand t3 check --ref` prints it), sorted: the strict rules
 * that no longer match (the header's count of "  - " lines, first), new hosts ("  - new host H (where)"), unreviewed
 * device tools ("  - device tool T"), and anything else.
 */
export function classifyStop(message) {
  const text = String(message ?? "");
  const items = text.split("\n").filter((line) => /^\s+- /.test(line)).map((line) => line.replace(/^\s+- /, "").trim());
  const strict = Number(/(\d+) strict rule\(s\) no longer match upstream/.exec(text)?.[1] ?? 0);
  const rest = items.slice(strict);
  const hosts = rest.flatMap((line) => {
    const m = /^new host (\S+) \((.*)\)$/.exec(line);
    return m ? [{ host: m[1], where: m[2] }] : [];
  });
  const tools = rest.flatMap((line) => /^device tool (\S+)$/.exec(line)?.[1] ?? []);
  const other = rest.filter((line) => !/^new host |^device tool /.test(line));
  if (!items.length && text.trim()) other.push(text.trim().split("\n")[0]);
  return { rules: items.slice(0, strict), hosts, tools, other };
}

/** Release tags on `channel` newer than `pinned`, newest first. */
export const newer = (tags, channel, pinned) =>
  tags.filter((tag) => isReleaseTag(tag, channel) && compareRefs(tag, pinned) > 0).sort((a, b) => compareRefs(b, a)).slice(0, LOOKBACK);

/**
 * The held list for `channel`: { channel, pinned, at, releases: [{ ref, sha, held, approval: [{ package, flag, before,
 * now }], fix: [line], time: [{ pkg, publishedAt }] }] }. `tags`, `revParse(ref)` and `show(sha, file)` read upstream's
 * git; `gate` is lib/gates.mjs dependencyAgeGate (tests give their own).
 */
export async function deriveHeld({ channel, pin, approvals, tags, revParse, show, gate = dependencyAgeGate, reviewedTools = new Set(), isKnownHost = () => false, strip = null, integrityOf = () => null, now = Date.now(), providerMeta = npmMeta, providerHooks = null, providerAdvisories = null }) {
  const pinned = pin.channels?.[channel];
  if (!pinned) throw new Error(`there's no ${channel} pin to measure against`);
  const baseLock = show(pinned.sha, "pnpm-lock.yaml");
  const releases = [];
  for (const ref of newer(tags, channel, pinned.ref)) {
    const sha = revParse(ref);
    const lock = show(sha, "pnpm-lock.yaml");
    const release = { ref, sha, held: false, approval: [], hosts: [], tools: [], sources: [], rules: [], fix: [], time: [] };
    if (!lock || !baseLock) release.fix.push(`no pnpm-lock.yaml at ${lock ? pinned.ref : ref}`);
    else {
      try {
        const g = await gate(baseLock, lock, { approvals, now });
        release.approval = g.flagged.flatMap(({ pkg, flags }) => flags.map(({ flag, before, now: shown }) => ({ package: pkg, flag, before: String(before), now: String(shown) })));
        release.fix = [...g.unknown.map((pkg) => `${pkg} has no publish time on npm`), ...(g.substituted ?? []).map(({ pkg, why }) => `${pkg} ${why}`), ...(g.unjudged ?? []).map(({ pkg, why }) => `${pkg}: its red flags couldn't be judged (${why})`)];
        release.time = g.young.map(({ pkg, publishedAt }) => ({ pkg, publishedAt: String(publishedAt) }));
      } catch (error) {
        // The gate refuses a lockfile with a package from outside the registry: listing its exact bytes settles that.
        const message = String(error?.message ?? error);
        const [, key, from] = NOT_REGISTRY.exec(message) ?? [];
        const integrity = key ? integrityOf(lock, key) : null;
        if (key && ENTRY.test(key) && INTEGRITY.test(String(integrity ?? ""))) release.sources.push({ key, from, integrity });
        else release.fix.push(key ? `${ENTRY.test(key) ? key : "a lockfile package"} is resolved from outside the registry without an integrity that can be listed` : message.split("\n")[0]);
      }
    }
    // Device tools upstream pins that no one has reviewed: the owner reads each, then lists it.
    try {
      const tools = JSON.parse(show(sha, DEVICE_TOOL_PINS) ?? "{}");
      const pinned = Object.entries(tools).map(([name, version]) => `${name}@${version}`);
      // Only a well-formed name@version is an entry the owner can list; anything else is a fix.
      release.tools = pinned.filter((tool) => ENTRY.test(tool) && !reviewedTools.has(tool)).sort();
      if (pinned.some((tool) => !ENTRY.test(tool))) release.fix.push(`${DEVICE_TOOL_PINS} pins a device tool that isn't a plain name@version`);
    } catch {
      release.fix.push(`${DEVICE_TOOL_PINS} can't be read`);
    }
    if (strip && !releases.length) {
      // The newest release through the build's own pre-build check: strict rules, new hosts and unreviewed tools.
      const stripped = await strip(ref, sha);
      if (!stripped.ok) {
        const stop = classifyStop(stripped.message);
        release.rules = stop.rules.slice(0, 20);
        release.hosts = stop.hosts.filter(({ host }) => !isKnownHost(host));
        release.tools = [...new Set([...release.tools, ...stop.tools.filter((tool) => ENTRY.test(tool))])].sort();
        release.fix.push(...stop.other.slice(0, 20));
      }
    }
    release.held = ["approval", "hosts", "tools", "sources", "rules", "fix", "time"].some((kind) => release[kind].length);
    releases.push(release);
  }
  const waive = providerAdvisories ? providerFastLane(pin.providers, { openAdvisories: providerAdvisories, now }) : null;
  const providers = await providerHolds({ pin, approvals, now, meta: providerMeta, hooks: providerHooks, waive });
  return { channel, pinned: pinned.ref, at: new Date(now).toISOString(), releases, providers };
}

/**
 * The provider lane's holds (pin.json `providers`): for each pinned provider CLI, the versions newer than the
 * one the evaluator would propose that wait for an approval (a red flag against the pinned version, as the
 * dependency gate reports it) or only for time; with the same gate code (lib/gates.mjs newestProviderVersion).
 * A provider whose versions can't be read is a fix. `eligible`: the version this derivation finds the provider
 * can move to (the security fast lane, `waive`, included), or null: the report checks it against what main and the
 * checked pin hold, so a provider the evaluation failed to move is said, not lost. [{ name, pinned, eligible,
 * approval, time, fix }], only those held or with an eligible version.
 */
export async function providerHolds({ pin, approvals, now = Date.now(), meta = npmMeta, hooks = null, waive = null }) {
  const holds = [];
  for (const [name, pinned] of Object.entries(pin.providers ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const hold = { name, pinned, eligible: null, approval: [], time: [], fix: [] };
    try {
      const found = await newestProviderVersion(name, pinned, { meta: await meta(name), now, approvals, hooks, waive });
      hold.eligible = found.version;
      for (const h of found.held) {
        const flags = (h.flagged ?? []).flatMap(({ pkg, flags: open }) => open.map(({ flag, before, now: shown }) => ({ package: pkg, flag, before: String(before), now: String(shown) })));
        if (flags.length) hold.approval.push(...flags);
        else if (h.version && h.reasons.every((reason) => /under \d+ hours? old/.test(reason))) hold.time.push({ pkg: `${name}@${h.version}`, publishedAt: String(h.publishedAt) });
        else hold.fix.push(...h.reasons);
      }
    } catch (error) {
      hold.fix.push(`${name}'s versions couldn't be read: ${String(error?.message ?? error).split("\n")[0]}`);
    }
    if (hold.eligible || hold.approval.length || hold.time.length || hold.fix.length) holds.push(hold);
  }
  return holds;
}

/** Every distinct approval the held list asks for, as the entries lib/dependency-approvals.json takes (reason left to the owner). */
export const approvalsAsked = (held) => [...new Map([...held.releases, ...(held.providers ?? [])].flatMap((r) => r.approval).map((a) => [`${a.package} ${a.flag}`, a])).values()];
/** The distinct hosts, device tools and sources it asks the owner to list. */
export const hostsAsked = (held) => [...new Map(held.releases.flatMap((r) => r.hosts ?? []).map((h) => [h.host, h])).values()];
export const toolsAsked = (held) => [...new Set(held.releases.flatMap((r) => r.tools ?? []))];
export const sourcesAsked = (held) => [...new Map(held.releases.flatMap((r) => r.sources ?? []).map((s) => [s.key, s])).values()];

/**
 * Upstream's git, through a blobless mirror of this pipeline's own (tooling/blacksand-t3/state/pipeline-upstream.git,
 * owned by whoever runs this; never the build account's mirror, which only that account may read files from), over
 * HTTPS only with lib/git.mjs's rules; and the build's own pre-build check, through `blacksand t3 check --ref`, the
 * existing bounded operation (it runs as the build account where the install has one). `execGit` and `runCheck`
 * stand in for git and that command, for tests.
 */
export async function upstreamGit({ root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", ".."), execGit = null, runCheck = null } = {}) {
  const { DEADLINES, UPSTREAM_URL, publicGit, publicGitOrThrow } = await import("../../tooling/blacksand-t3/lib/git.mjs");
  const { isKnownHost, knownDeviceTools } = await import("../../tooling/blacksand-t3/lib/build.mjs");
  const { parseLockfile } = await import("../../tooling/blacksand-t3/lib/lockfile.mjs");
  const dir = path.join(root, "tooling", "blacksand-t3", "state", "pipeline-upstream.git");
  const opts = { url: UPSTREAM_URL, ...(execGit ? { execGit } : {}) };
  if (!fs.existsSync(path.join(dir, "HEAD"))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    publicGitOrThrow(["clone", "--quiet", "--bare", "--filter=blob:none", "--", UPSTREAM_URL, dir], { ...opts, timeout: DEADLINES.clone }, "cloning upstream's history");
  } else {
    publicGitOrThrow(["fetch", "--quiet", "--tags", "--force", "origin"], { ...opts, repo: dir, remote: "origin", timeout: DEADLINES.fetch }, "fetching upstream");
  }
  const git = (args) => publicGit(args, { ...opts, repo: dir, remote: "origin", timeout: DEADLINES.read, maxBuffer: 256 << 20 });
  const tags = String(git(["for-each-ref", "--format=%(refname:strip=2)", "refs/tags"]).stdout ?? "").split("\n").filter(Boolean);
  const revParse = (ref) => {
    const sha = String(git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).stdout ?? "").trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`upstream didn't resolve ${ref} to a commit`);
    return sha;
  };
  const show = (sha, file) => {
    const result = git(["show", `${sha}:${file}`]);
    return result.status === 0 ? String(result.stdout) : null;
  };
  const check = runCheck ?? ((sha) => spawnSync(process.execPath, [path.join(root, "tooling", "blacksand-t3", "bin", "t3"), "check", "--ref", sha], { encoding: "utf8", timeout: 1_800_000, maxBuffer: 64 << 20 }));
  const strip = (ref, sha) => {
    const ran = check(sha);
    return ran.status === 0 ? { ok: true } : { ok: false, message: `${ran.stdout ?? ""}\n${ran.stderr ?? ""}` };
  };
  const integrityOf = (lock, key) => parseLockfile(lock).resolutions.get(key)?.integrity ?? null;
  const reviewedTools = new Set([...knownDeviceTools(), ...(readPin()?.deviceTools ?? [])]);
  return { tags, revParse, show, strip, isKnownHost, integrityOf, reviewedTools };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const { values } = parseArgs({ options: { channel: { type: "string" }, out: { type: "string" } } });
  if (!values.channel || !values.out) {
    console.error("usage: held.mjs --channel C --out FILE");
    process.exit(2);
  }
  // The providers' security fast lane reads their advisories as the evaluator does (lib/evaluate.mjs openAdvisories).
  const { openAdvisories } = await import("../../tooling/blacksand-t3/lib/evaluate.mjs");
  const held = await deriveHeld({ channel: values.channel, pin: readPin(), approvals: readDependencyApprovals(), providerAdvisories: openAdvisories, ...(await upstreamGit()) });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  fs.writeFileSync(values.out, `${JSON.stringify({ ...held, commit }, null, 2)}\n`);
  console.log(`${held.releases.filter((r) => r.held).length} of ${held.releases.length} newer ${values.channel} release(s) held`);
}
