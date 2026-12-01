// The hourly watch's push message (docs/decisions/0003-update-pipeline.md, and 0004 for its sender): `report` is
// today's alerts job (ci/run runs its commands unchanged) with this added. It runs on the verified tip of main, runs
// no upstream code, and holds the pipeline's one secret. Each hour it:
//   - builds a fixed-text message: the night's digest once the nightly check has run (released; ready for the
//     owner's signature; held, for an approval, a fix or only time), new high or critical advisories against the pin,
//     and the tripwire (an evaluator-signed pin commit on main that the signer's records don't account for);
//   - posts each message, as one JSON envelope, to the configured Grok Bot webhook routine (`send`: one HTTPS POST, the routine's
//     bearer key from the secret's `messenger`), and pings the outside checks: "hourly" each run, "nightly" when the
//     night's digest is through;
//   - on a message the routine's webhook didn't accept (anything but a 200, a timeout, a redirect, no messenger),
//     pings the hourly check's /fail and keeps the message pending, so the next hour tries again. A 200 means the
//     routine's run started, not that a device showed it: it's recorded as "webhook accepted".
// Text from outside (package names, versions, hosts, advisory ids) is checked against its grammar, capped, and
// never linked; what fails a grammar is dropped and counted. Nothing reads a reply.
//
//   node ci/pipeline/report.mjs --secret FILE --check DIR --state DIR --advisories FILE --outcomes DIR --repo DIR --out DIR
//     with CI_NIGHTLY_HOUR and CI_CLEAN_NIGHT_LINE set.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { compareRefs } from "../../tooling/blacksand-t3/lib/pin.mjs";
import { compareVersions, parseVersion } from "../../tooling/blacksand-t3/lib/semver.mjs";
import { isEvaluator } from "../../src/trust/evaluator.ts";
import { localGit } from "../../src/trust/git.ts";
import { takeHistory } from "../../src/trust/history.ts";
import { actionable, keyTime, nightlyDue, nightlyHour, readJson } from "./decide.mjs";

const PIN = "tooling/blacksand-t3/pin.json";
const FLAGS = ["baseline-unavailable", "new-publisher", "provenance-dropped", "repository-changed", "install-script-added", "new-package-install-script"];
const MAX_ITEMS = 5;
const MAX_TEXT = 1000;

// The grammars outside text has to pass: an npm name@version, a release tag, an advisory id, a hostname.
const NPM = /^(?:@[a-z0-9][a-z0-9._~-]{0,100}\/)?[a-z0-9][a-z0-9._~-]{0,100}@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
/** An npm package name alone (a provider CLI's, the provider lane). */
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]{0,100}\/)?[a-z0-9][a-z0-9._~-]{0,100}$/;
const TAG = /^v\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:nightly|preview)\.\d{8}\.\d{1,8})?$/;
const ADVISORY = /^(?:GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}|CVE-\d{4}-\d{4,7}|MAL-\d{4}-\d{1,9}|[A-Z]{2,10}-\d{4}-[0-9A-Za-z]{1,20})$/;
const SEVERITY = ["HIGH", "CRITICAL", "UNKNOWN"];

/** Message inputs from the site's configuration: whether a clean night gets a line. */
export function settings(env = process.env) {
  if (!/^(?:true|false)$/.test(env.CI_CLEAN_NIGHT_LINE ?? "")) throw new Error(`CI_CLEAN_NIGHT_LINE must be true or false; it's ${JSON.stringify(env.CI_CLEAN_NIGHT_LINE ?? null)}`);
  return { cleanLine: env.CI_CLEAN_NIGHT_LINE === "true" };
}

/** `items` that pass `grammar`, at most MAX_ITEMS, and how many were dropped for failing it. */
function checked(items, grammar) {
  const good = [...new Set(items.map(String))].filter((item) => grammar.test(item));
  return { shown: good.slice(0, MAX_ITEMS), more: Math.max(0, good.length - MAX_ITEMS), dropped: new Set(items.map(String)).size - good.length };
}

const list = ({ shown, more }) => `${shown.join(", ")}${more ? `, and ${more} more` : ""}`;

/** How a check that didn't finish is said: fixed text for each status ci/run's check writes (ci/pipeline/decide.mjs STATUSES). */
const STATUS_TEXT = { "held-list-failed": "the held list couldn't be worked out", "evaluation-failed": "the evaluation failed", "pin-check-failed": "the checked pin failed pin-check" };
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * The night's digest, as lines of fixed text, from the three lists: `released` (pin moves on main: { from, to }),
 * `ready` (a checked T3 pin waiting for the owner's signature: its tag, or null) and `held` (the check's held.json,
 * already narrowed to releases still worth acting on). The provider lane rides along: a `released` entry with a
 * `provider` is a provider CLI's pinned version moving; `readyProviders` (name@version) are provider moves in a
 * checked pin waiting for a signature; `held.providers` are provider holds (ci/pipeline/held.mjs providerHolds), a
 * failure among them said only by the provider's name; `unpinnedProviders` (names) are providers the check found a
 * version for that neither main nor the checked pin holds (the evaluation didn't move them). `status`: how the
 * check ended; `coverage`: whether the
 * advisory check read every source. Empty when the night was clean and `cleanLine` is off.
 */
export function digest({ released, ready, readyProviders = [], unpinnedProviders = [], held, cleanLine, status = "checked", coverage = "complete" }) {
  const lines = [];
  let dropped = 0;
  if (status !== "checked") lines.push(`The night's check didn't finish: ${STATUS_TEXT[status] ?? "it failed"}. Nothing from it is announced as current.`);
  const t3Moves = released.filter((move) => !("provider" in move));
  const moved = t3Moves.filter((move) => TAG.test(move.to) && TAG.test(move.from));
  dropped += t3Moves.length - moved.length;
  if (moved.length) lines.push(`Released: T3 nightly ${moved.at(-1).to} (was ${moved[0].from}).`);
  // Provider CLIs: name@version, each under the npm grammar, with the version it was at.
  const providerMoved = released.filter((move) => "provider" in move && NPM.test(`${move.provider}@${move.to}`) && NPM.test(`${move.provider}@${move.from}`));
  dropped += released.length - t3Moves.length - providerMoved.length;
  const providersReleased = checked(providerMoved.map((move) => `${move.provider}@${move.to} (was ${move.from})`), /^\S+@\S+ \(was [0-9][0-9A-Za-z.-]*\)$/);
  if (providersReleased.shown.length) lines.push(`Released: provider CLI ${list(providersReleased)}.`);
  if (ready && TAG.test(ready)) lines.push(`Ready for your signature: T3 nightly ${ready}.`);
  else if (ready) dropped++;
  const readyCli = checked(readyProviders, NPM);
  dropped += readyCli.dropped;
  if (readyCli.shown.length) lines.push(`Ready for your signature: provider CLI ${list(readyCli)}.`);
  const releases = held?.releases ?? [];
  // The provider lane's holds ask for approvals and wait for time too (ci/pipeline/held.mjs providerHolds).
  const providers = held?.providers ?? [];
  const approvals = [...releases, ...providers].flatMap((r) => r.approval ?? []).filter((a) => FLAGS.includes(a.flag));
  const flags = checked(approvals.map((a) => a.package), NPM);
  const hosts = checked(releases.flatMap((r) => (r.hosts ?? []).map((h) => h.host)), HOST);
  const tools = checked(releases.flatMap((r) => r.tools ?? []), NPM);
  const sources = checked(releases.flatMap((r) => (r.sources ?? []).map((x) => x.key)), NPM);
  dropped += flags.dropped + hosts.dropped + tools.dropped + sources.dropped;
  const asks = [
    ...flags.shown.map((pkg) => `approve ${pkg} ${approvals.find((a) => a.package === pkg).flag}`),
    ...hosts.shown.map((host) => `list host ${host}`),
    ...tools.shown.map((tool) => `review device tool ${tool}`),
    ...sources.shown.map((key) => `list source ${key}`),
  ];
  const more = flags.more + hosts.more + tools.more + sources.more;
  if (asks.length) lines.push(`Needs you (${asks.length + more}): ${asks.join(", ")}${more ? `, and ${more} more` : ""}.`);
  const fixed = checked(releases.filter((r) => (r.fix ?? []).length || (r.rules ?? []).length).map((r) => r.ref), TAG);
  dropped += fixed.dropped;
  if (fixed.shown.length) lines.push(`Needs a fix: ${list(fixed)}${releases.some((r) => (r.rules ?? []).length) ? " (a strict rule no longer matches)" : ""}.`);
  // A provider the night couldn't judge (npm unreachable, metadata missing, a tarball unreadable): said by its
  // name alone, in fixed text; the error itself is outside text and stays out of the message.
  const unjudged = checked(providers.filter((p) => (p.fix ?? []).length).map((p) => p.name), NPM_NAME);
  dropped += unjudged.dropped;
  if (unjudged.shown.length) lines.push(`Needs a look: provider CLI ${list(unjudged)} couldn't be checked; it stays at its pinned version.`);
  // As for a T3 release that passed here but wasn't pinned: the evaluation didn't move a provider the check would.
  const unpinned = checked(unpinnedProviders, NPM_NAME);
  dropped += unpinned.dropped;
  if (unpinned.shown.length) lines.push(`Needs a fix: provider CLI ${list(unpinned)} has a version that passed every check here but wasn't pinned (the evaluation).`);
  const young = new Set([...releases, ...providers].flatMap((r) => (r.time ?? []).map((t) => t.pkg)));
  if (young.size) lines.push(`Waiting, no action: ${young.size} version${young.size === 1 ? "" : "s"} under 24 hours.`);
  const newest = releases[0];
  if (status === "checked" && newest && !newest.held && !moved.length && !ready && TAG.test(newest.ref)) lines.push(`Needs a fix: ${newest.ref} passed every check here but wasn't pinned (the build).`);
  if (coverage !== "complete") lines.push("Advisory coverage incomplete: the advisory check couldn't read every source.");
  if (dropped) lines.push(`(${dropped} name${dropped === 1 ? "" : "s"} failed a grammar and ${dropped === 1 ? "isn't" : "aren't"} shown.)`);
  if (asks.length || fixed.shown.length || unjudged.shown.length || unpinned.shown.length) lines.push("On the laptop: blacksand updates");
  if (!lines.length) return cleanLine ? ["All current: nothing released, ready or held."] : [];
  return lines;
}

/** New high, critical or unrated advisories in `advisories` (bin/t3 advisories' output) that `announced` (their ids) doesn't have. */
export function newAdvisories(advisories, announced) {
  const open = (advisories?.open ?? []).filter((a) => SEVERITY.includes(String(a.severity)) && ADVISORY.test(String(a.id)));
  return open.filter((a) => !announced.includes(a.id));
}

/**
 * The fixes upstream has for open high or critical advisories against the pin, on public evidence: a newer upstream
 * release (`candidates`: [{ ref, packages: name@version keys of its lockfile and device tools }]) carries the package at
 * a version the advisory names as fixed, and npm has published that version (`published(name, version)`).
 * Each is { id, pkg, release }; none, and the watch asks for no extra run.
 */
export function fixEvidence({ advisories, candidates, published }) {
  const found = [];
  for (const advisory of advisories?.open ?? []) {
    if (!["HIGH", "CRITICAL"].includes(String(advisory.severity)) || !ADVISORY.test(String(advisory.id))) continue;
    for (const p of advisory.packages ?? []) {
      const name = String(p.pkg).slice(0, String(p.pkg).lastIndexOf("@"));
      const fixed = (p.fixed ?? []).map(String).filter((v) => parseVersion(v) && !v.startsWith("v"));
      if (!name || !fixed.length) continue;
      // Only a version the advisory names as a fix counts. The advisory gives its fixed versions, not its affected
      // ranges, so a version between them can't be told apart from a still-affected branch (1.3.1, with fixes 1.2.5
      // and 1.3.2): it waits for the nightly run, which costs a few hours, never a wrong extra run.
      const isFixed = (v) => fixed.includes(v);
      for (const candidate of candidates) {
        const version = [...candidate.packages].map((key) => String(key).replace(/\(.*$/, "")).filter((key) => key.slice(0, key.lastIndexOf("@")) === name).map((key) => key.slice(key.lastIndexOf("@") + 1)).find((v) => parseVersion(v) && isFixed(v) && published(name, v));
        if (version) {
          found.push({ id: advisory.id, pkg: `${name}@${version}`, release: candidate.ref });
          break;
        }
      }
    }
  }
  return found;
}

export function advisoryLines(fresh) {
  if (!fresh.length) return [];
  const pkgs = checked(fresh.flatMap((a) => (a.packages ?? []).map((p) => p.pkg)), NPM);
  const ids = checked(fresh.map((a) => a.id), ADVISORY);
  return [`Security: ${fresh.length} new high or critical advisor${fresh.length === 1 ? "y" : "ies"} against the pin (${list(ids)}), in ${list(pkgs) || "a package whose name failed a grammar"}.`];
}

/**
 * Evaluator-signed commits to the pin in `range` (git rev-list's arguments) that no published signer outcome names:
 * the tripwire. Each commit's signer is judged as the trust check judges it (src/trust takeHistory): by the signer list
 * its first parent has, so a key removed later still names the commits it signed. A history that can't be taken
 * throws: the watch fails, and its checkpoint stays where it was.
 */
export function tripwire({ repo, range, outcomes }) {
  const published = new Set(outcomes.filter((o) => o?.result === "published" && /^[0-9a-f]{40}$/.test(String(o.commit))).map((o) => o.commit));
  const taken = takeHistory(localGit(repo), range);
  if ("problem" in taken) throw new Error(`the tripwire can't read main's history: ${taken.problem}`);
  return taken.commits.filter((c) => c.pinChanged && isEvaluator(c.principal)).map((c) => c.sha).filter((sha) => !published.has(sha));
}

/**
 * Pin moves on main between `from` and `to` (commits): the nightly ref before and after, when it moved, and each
 * provider CLI whose pinned version moved (the provider lane): { provider, from, to }.
 */
export function released({ repo, from, to }) {
  if (!from || from === to) return [];
  const pinAt = (sha) => {
    try {
      return JSON.parse(execFileSync("git", ["show", `${sha}:${PIN}`], { cwd: repo, encoding: "utf8" }));
    } catch {
      return null;
    }
  };
  const [before, after] = [pinAt(from), pinAt(to)];
  const moves = [];
  const [old, now] = [before?.channels?.nightly?.ref, after?.channels?.nightly?.ref];
  if (old && now && old !== now) moves.push({ from: old, to: now });
  return [...moves, ...providerMoves(before, after)];
}

/** Provider CLIs whose version `after` pins differently from `before` (both pin them): { provider, from, to }. */
export const providerMoves = (before, after) =>
  Object.entries(after?.providers ?? {}).flatMap(([provider, to]) => {
    const from = before?.providers?.[provider];
    return typeof from === "string" && typeof to === "string" && from !== to ? [{ provider, from, to }] : [];
  });

/**
 * Providers the check found an eligible version for (held.json `providers[].eligible`, its own derivation) that
 * neither `mainPin` nor `proposedPin` (the checked pin, waiting or published) pins at or above: names.
 */
export function unpinnedEligible(holds, mainPin, proposedPin) {
  const atLeast = (pin, name, version) => {
    const pinned = pin?.providers?.[name];
    return typeof pinned === "string" && parseVersion(pinned) !== null && compareVersions(pinned, version) >= 0;
  };
  return (holds ?? [])
    .filter((h) => typeof h?.eligible === "string" && parseVersion(h.eligible) && !atLeast(mainPin, h.name, h.eligible) && !atLeast(proposedPin, h.name, h.eligible))
    .map((h) => String(h.name));
}

/**
 * Evidence of a fix for a pinned provider CLI (the provider lane), whatever T3 releases do: for each provider
 * `pin` pins, the versions npm publishes on its default channel (at or below its latest tag), newer than the pin,
 * as fixEvidence's candidates. A young one counts too: the evaluation's security fast lane decides whether it can
 * take it (lib/fastlane.mjs providerFastLane). `metaOf(name)`: npm's metadata, already loaded.
 */
export function providerCandidates(pin, metaOf, now = Date.now()) {
  return Object.entries(pin?.providers ?? {}).flatMap(([name, pinned]) => {
    const meta = metaOf(name);
    const latest = meta?.["dist-tags"]?.latest;
    if (!parseVersion(latest) || !parseVersion(pinned)) return [];
    const versions = Object.keys(meta.versions ?? {}).filter((v) => {
      const published = Date.parse(meta.time?.[v] ?? "");
      return /^\d+\.\d+\.\d+$/.test(v) && compareVersions(v, pinned) > 0 && compareVersions(v, latest) <= 0 && Number.isFinite(published) && published <= now;
    });
    return versions.length ? [{ ref: `provider CLI ${name}`, packages: new Set(versions.map((v) => `${name}@${v}`)) }] : [];
  });
}


// The sender (docs/decisions/0004-morning-message-and-machine-reports.md): one HTTPS POST of one JSON envelope per
// message to the configured Grok Bot webhook routine, whose instruction is to post the message unchanged and call no tools.

/** The envelope's schema version. The routine posts a fixed notice for any other. */
export const ENVELOPE_SCHEMA = 1;
/** What a message is about: the night's digest, the tripwire, advisory coverage, new advisories. */
export const KINDS = ["digest", "tripwire", "coverage", "advisories"];
const TITLE = "Blacksand updates";
/** How long the routine's webhook has to answer. */
export const SEND_DEADLINE_MS = 10_000;
/** Requests a watch makes at most: one for each kind of message. Pending messages beyond it wait their turn. */
export const MAX_SENDS = KINDS.length;
/** The urgent kinds: one found this watch is sent before any older retry. */
const URGENT = ["tripwire", "coverage", "advisories"];
/** What a 200 means, and all it means: the routine's run started. */
export const ACCEPTED = "webhook accepted";
const BEARER = /^[A-Za-z0-9._~+/-]{8,4096}=*$/;
const EVENT_ID = /^[0-9a-f]{32}$/;

/** A message the webhook didn't accept. Its message is fixed text: never a URL, key or response body. */
export class NotAccepted extends Error {}

/**
 * The routine to send to, from the pipeline's secret: `messenger` is {"kind": "grok-routine", "url", "key"}, and
 * nothing else. Throws NotAccepted, saying which part is wrong but never what it holds, for a missing or malformed one.
 */
export function messenger(secret) {
  const m = secret?.messenger;
  const refuse = (why) => {
    throw new NotAccepted(`the secret's messenger ${why}`);
  };
  if (!m || typeof m !== "object" || Array.isArray(m)) refuse("is missing");
  if (Object.keys(m).sort().join(",") !== "key,kind,url") refuse("must hold exactly kind, url and key");
  if (m.kind !== "grok-routine") refuse("isn't of kind grok-routine");
  let url;
  try {
    url = new URL(String(m.url));
  } catch {
    refuse("url isn't a URL");
  }
  if (url.protocol !== "https:") refuse("url isn't HTTPS");
  if (url.username || url.password) refuse("url holds a user name or password");
  if (typeof m.key !== "string" || !BEARER.test(m.key)) refuse("key isn't a bearer token");
  return { url: url.href, key: m.key };
}

/** A pending envelope from report's own state, as `envelope` makes one; anything else is dropped. */
const isEnvelope = (e) =>
  e !== null && typeof e === "object" && Object.keys(e).join(",") === "schema,id,kind,time,title,message" && e.schema === ENVELOPE_SCHEMA && KINDS.includes(e.kind) &&
  typeof e.time === "string" && typeof e.message === "string" && e.id === eventId(e.kind, e.time, e.message) && e.title === TITLE;

/** A message's event id: from its kind, when it first occurred and its text, so a retry of the same message keeps it. */
export const eventId = (kind, time, message) => createHash("sha256").update(JSON.stringify([ENVELOPE_SCHEMA, kind, time, message])).digest("hex").slice(0, 32);

/** The one JSON object the routine receives for a message: fixed text, at most MAX_TEXT characters. */
export function envelope({ kind, time, message }) {
  if (!KINDS.includes(kind)) throw new Error(`a message's kind is one of ${KINDS.join(", ")}`);
  const text = String(message).slice(0, MAX_TEXT);
  return { schema: ENVELOPE_SCHEMA, id: eventId(kind, time, text), kind, time, title: TITLE, message: text };
}

/**
 * Posts `env` to the routine the secret names: HTTPS only, to that URL alone (a redirect isn't followed), with the
 * bearer key in a header and nowhere else, within SEND_DEADLINE_MS. One attempt. Resolves to ACCEPTED on a 200;
 * throws NotAccepted, with a fixed reason, on anything else. The response body is never read.
 */
export async function send(env, secret, { fetch: request = globalThis.fetch, deadlineMs = SEND_DEADLINE_MS } = {}) {
  const target = messenger(secret);
  let response;
  try {
    response = await request(target.url, {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${target.key}`, "content-type": "application/json" },
      body: JSON.stringify(env),
      signal: AbortSignal.timeout(deadlineMs),
    });
  } catch (error) {
    throw new NotAccepted(error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError" ? "no answer before the deadline" : "the request failed");
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 200) return ACCEPTED;
  throw new NotAccepted(response.status >= 300 && response.status < 400 ? `a redirect (${response.status}), not followed` : `status ${response.status}`);
}

/** A failure's reason as it's recorded: the sender's fixed text, or a fixed word for anything else. */
const reasonOf = (error) => (error instanceof NotAccepted ? error.message : "not accepted");

/** Pings an outside check (Healthchecks.io), or its /fail; a failed ping is said, never fatal. */
export async function ping(url, fail = false) {
  try {
    await fetch(`${url}${fail ? "/fail" : ""}`, { method: "POST", signal: AbortSignal.timeout(10_000) });
    return true;
  } catch {
    return false;
  }
}

/** How long a nightly run this watch started counts as in flight, waiting for its check: a night's evaluation and check, with room. */
export const NIGHT_IN_FLIGHT_MS = 4 * 3_600_000;

/**
 * One hour's watch. `secret`: { pings: { hourly, nightly }, messenger }; `state`: what the last run announced
 * ({ night, advisories, checkedTo, main, coverage, nightly }), and `pending`: the envelopes the webhook hasn't
 * accepted yet, each with its event ({ subject, envelope }), sent again every watch until it is, whatever later scans
 * build; `check`: the last check's
 * held.json, narrowed to what's still worth acting on; `advisories`: the watch's own advisory check, or null when it
 * failed; `fixes`: fixEvidence's answer; `key` and `hour`: this run's key and the nightly start; `head`: main now;
 * `now`: the clock. Each envelope is sent once, at most, in a watch, and a watch sends at most MAX_SENDS. A missing or
 * malformed messenger fails the hourly check every watch, even one with nothing to send.
 * Returns { built, sent, failed, results, state, watch }: the state keeps the old value wherever a message wasn't
 * accepted, and `results` says, for each message built, its envelope and what became of it.
 */
export async function watch({ secret, settings: s, state, check, ready, readyProviders = [], unpinnedProviders = [], advisories, fixes = [], outcomes, repo, head, key = null, hour = null, since = null, upstreamFailed = false, now = Date.now(), deps = { send, ping, tripwire, released } }) {
  const next = { night: state?.night ?? null, nightStatus: state?.nightStatus ?? null, advisories: state?.advisories ?? [], checkedTo: state?.checkedTo ?? since ?? head, main: state?.main ?? head, coverage: state?.coverage ?? "complete", nightly: state?.nightly ?? null };
  const messages = [];
  // The tripwire: from where the last run stopped; with no state (the first run, or state lost to an outage longer
  // than records are kept), from the owner's anchor (CI_TRIPWIRE_SINCE), git's lasting record, so no range is skipped.
  const from = state?.checkedTo ?? since;
  const tripped = from ? deps.tripwire({ repo, range: [`${from}..${head}`], outcomes }) : [];
  // Each message names its event (`subject`): what it's about, apart from its words. A pending envelope is the same
  // message again only for the same kind, event and words; a digest's event is its night.
  // `mark` is the checkpoint the message's own acceptance sets, kept with its envelope while it's pending.
  if (tripped.length) messages.push({ key: "tripwire", subject: tripped.join(","), mark: { from: next.checkedTo, checkedTo: head }, lines: [`Urgent: ${tripped.length} evaluator-signed pin commit${tripped.length === 1 ? "" : "s"} on main that the signer's records don't account for (${tripped.map((sha) => sha.slice(0, 10)).join(", ")}). Its key may have leaked: see keys-and-incidents.md.`] });
  // Coverage: a scan that failed, or one that couldn't read every source, is never a clean answer; said once when it changes.
  const coverage = advisories === null ? "failed" : Array.isArray(advisories.gaps) && advisories.gaps.length ? "incomplete" : "complete";
  if (coverage !== "complete" && next.coverage !== coverage) messages.push({ key: "coverage", subject: coverage, mark: { coverage }, lines: [coverage === "failed" ? "Advisory coverage incomplete: the advisory check failed this hour; it runs again next hour." : `Advisory coverage incomplete: ${advisories.gaps.length} source${advisories.gaps.length === 1 ? "" : "s"} couldn't be read.`] });
  const fresh = newAdvisories(advisories, next.advisories);
  if (fresh.length) messages.push({ key: "advisories", subject: fresh.map((a) => a.id).sort().join(","), mark: { advisories: fresh.map((a) => a.id) }, lines: advisoryLines(fresh) });
  // The night's digest, once its check has run (whatever its status: a failed check is said, not passed over); and
  // again, once, when a night announced as failed is checked after all (a repair or a requested run): the recovery.
  const night = check?.lastNightly ?? null;
  const status = check?.status ?? "checked";
  const nightDone = night !== null && (night !== next.night || (status === "checked" && next.nightStatus !== null && next.nightStatus !== "checked"));
  if (nightDone) {
    const lines = digest({ released: deps.released({ repo, from: next.main, to: head }), ready, readyProviders, unpinnedProviders, held: check, cleanLine: s.cleanLine, status, coverage });
    if (lines.length) messages.push({ key: "digest", subject: `${night} ${status}`, mark: { night, nightStatus: status, main: head }, lines });
  }
  // A nightly run this hour's evaluate will start, or one an earlier hour started that's still waiting for its check.
  let nightlyInFlight = false;
  const due = key && hour !== null ? nightlyDue(key, hour, night) : null;
  if (due !== null) {
    const at = keyTime(key);
    if (next.nightly?.due === due && at - next.nightly.startedAt < NIGHT_IN_FLIGHT_MS) nightlyInFlight = at > next.nightly.startedAt;
    else next.nightly = { due, startedAt: at };
  }
  // A broken messenger is a failed watch, whether or not there's anything to send.
  const misconfigured = (() => {
    try {
      messenger(secret);
      return false;
    } catch {
      return true;
    }
  })();
  // The queue: every envelope still pending from earlier hours, each with its event, then this hour's new ones. A
  // message built again with the same kind, event and words is the pending envelope, with its id and time: a retry
  // isn't a new event. Nothing leaves the queue but a 200, so it holds one envelope for each distinct event (and
  // wording) found while the routine wasn't accepting.
  const at = new Date(now).toISOString();
  const queue = (Array.isArray(state?.pending) ? state.pending : []).filter((p) => typeof p?.subject === "string" && isEnvelope(p.envelope));
  const found = new Set();
  const envelopes = messages.map((m) => {
    const text = m.lines.join("\n").slice(0, MAX_TEXT);
    let entry = queue.find((p) => p.envelope.kind === m.key && p.subject === m.subject && p.envelope.message === text);
    if (!entry) queue.push((entry = { subject: m.subject, mark: m.mark, envelope: envelope({ kind: m.key, time: at, message: text }) }));
    found.add(entry.envelope.id);
    return entry.envelope;
  });
  // The order of sending: an urgent message found this watch first, then older urgent retries, then digests; the
  // oldest first within each. At most MAX_SENDS requests; the rest wait their turn.
  const rank = (p) => (URGENT.includes(p.envelope.kind) ? (found.has(p.envelope.id) ? 0 : 1) : 2);
  const order = queue.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.p.envelope.time.localeCompare(b.p.envelope.time) || a.i - b.i).map(({ p }) => p);
  const results = [];
  const accepted = new Set();
  let failed = misconfigured;
  for (const [i, { envelope: env }] of order.entries()) {
    if (i >= MAX_SENDS) {
      results.push({ envelope: env, accepted: false, result: "waiting its turn", at });
      failed = true;
      continue;
    }
    try {
      await deps.send(env, secret);
      accepted.add(env.id);
      results.push({ envelope: env, accepted: true, result: ACCEPTED, at });
    } catch (error) {
      results.push({ envelope: env, accepted: false, result: reasonOf(error), at });
      failed = true;
    }
  }
  // A checkpoint moves only with its own envelope: the message this watch built of that kind (for a digest, of that
  // night), accepted.
  const sent = messages.filter((_, i) => accepted.has(envelopes[i].id));
  next.pending = queue.filter((p) => !accepted.has(p.envelope.id));
  // A retained envelope accepted apart from this watch's own messages announced its event too: its mark applies, only
  // forward, before this watch's own (newer) checkpoints below. Advisory ids join the set; the tripwire moves only
  // from where its message started; a night only to a later one, or from a failed check to a finished one; coverage
  // to what the owner was last told. `nightly` is pinged only for this watch's own night: an older one getting
  // through says nothing about the latest.
  for (const { mark, envelope: env } of queue) {
    if (!accepted.has(env.id) || found.has(env.id) || !mark || typeof mark !== "object") continue;
    if (env.kind === "advisories" && Array.isArray(mark.advisories)) next.advisories = [...new Set([...next.advisories, ...mark.advisories.map(String)])].slice(-1000);
    if (env.kind === "tripwire" && mark.from === next.checkedTo && /^[0-9a-f]{40}$/.test(String(mark.checkedTo))) next.checkedTo = mark.checkedTo;
    if (env.kind === "coverage" && ["failed", "incomplete"].includes(mark.coverage)) next.coverage = mark.coverage;
    if (env.kind === "digest" && typeof mark.night === "string" && /^[0-9a-f]{40}$/.test(String(mark.main))) {
      const later = next.night === null || mark.night > next.night;
      const finished = mark.night === next.night && next.nightStatus !== "checked" && mark.nightStatus === "checked";
      if (later || finished) [next.night, next.nightStatus, next.main] = [mark.night, mark.nightStatus, mark.main];
    }
  }
  const ok = (name) => sent.some((m) => m.key === name) || !messages.some((m) => m.key === name);
  if (ok("tripwire")) next.checkedTo = head;
  if (ok("coverage")) next.coverage = coverage;
  if (ok("advisories")) next.advisories = [...new Set([...next.advisories, ...fresh.map((a) => a.id)])].slice(-1000);
  if (nightDone && ok("digest")) [next.night, next.nightStatus, next.main] = [night, status, head];
  await deps.ping(secret.pings.hourly, failed || upstreamFailed || coverage !== "complete");
  // The nightly check is pinged only for a night whose check finished: a failed one leaves it to go late.
  if (nightDone && ok("digest") && status === "checked") await deps.ping(secret.pings.nightly);
  return { built: messages, sent, failed, results, state: next, watch: { fix: fixes.length > 0, fixes, nightlyInFlight } };
}

/** Each upstream release newer than `mainRef`, with the packages a build of it installs: its lockfile's and the device tools it pins. */
export async function candidatesFrom(git, mainRef, lockPackages) {
  const { DEVICE_TOOL_PINS, newer } = await import("./held.mjs");
  const candidates = [];
  for (const ref of newer(git.tags, "nightly", mainRef)) {
    try {
      const sha = git.revParse(ref);
      // Its lockfile's packages and the device tools it pins: a fix carried by a device tool counts too.
      const tools = Object.entries(JSON.parse(git.show(sha, DEVICE_TOOL_PINS) ?? "{}")).map(([name, version]) => `${name}@${version}`);
      candidates.push({ ref, packages: new Set([...lockPackages(git.show(sha, "pnpm-lock.yaml") ?? ""), ...tools]) });
    } catch {
      // A release whose lockfile can't be read carries no evidence.
    }
  }
  return candidates;
}

/** Newer upstream releases' packages, and whether npm has published a version: fixEvidence's public evidence. */
async function publicEvidence(mainRef) {
  const { upstreamGit } = await import("./held.mjs");
  const { lockPackages, npmMeta } = await import("../../tooling/blacksand-t3/lib/gates.mjs");
  const candidates = await candidatesFrom(await upstreamGit(), mainRef, lockPackages);
  const metas = new Map();
  const published = (name, version) => Boolean(metas.get(name)?.versions?.[version]);
  return { candidates, published, load: async (names) => { for (const name of names) metas.set(name, await npmMeta(name).catch(() => null)); } };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const opts = ["secret", "check", "state", "advisories", "outcomes", "repo", "out", "key", "nightly-hour", "since", "upstream-failed"];
  const { values } = parseArgs({ options: Object.fromEntries(opts.map((name) => [name, { type: "string" }])) });
  if (opts.some((name) => !values[name])) {
    console.error(`usage: report.mjs ${opts.map((name) => `--${name} …`).join(" ")}`);
    process.exit(2);
  }
  // The tripwire's anchor, an input (CI_TRIPWIRE_SINCE): the main commit it starts from when no state survives.
  if (!/^[0-9a-f]{40}$/.test(values.since)) throw new Error("CI_TRIPWIRE_SINCE must be the full commit the tripwire starts from");
  const secret = JSON.parse(fs.readFileSync(values.secret, "utf8"));
  // A missing or malformed messenger fails closed: every message stays pending, and the hourly check fails.
  try {
    messenger(secret);
  } catch (error) {
    console.error(`${reasonOf(error)}: every message stays pending, and the hourly check fails, until it's fixed`);
  }
  const outcomes = fs.existsSync(values.outcomes) ? fs.readdirSync(values.outcomes).filter((name) => name.endsWith(".json")).map((name) => readJson(values.outcomes, name)) : [];
  const proposedPin = readJson(path.join(values.check, "pin"), "pin.json") ?? readJson(path.join(values.check, "ready"), "pin.json");
  const proposed = proposedPin?.channels?.nightly?.ref ?? null;
  // A checked pin is ready for the owner's signature while it's newer than main's and the signer hasn't published it.
  const mainPin = readJson(path.join(values.repo, path.dirname(PIN)), "pin.json");
  const mainRef = mainPin?.channels?.nightly?.ref ?? null;
  // Its provider moves are ready while main doesn't pin them yet: a published move is main's pin, whatever the T3 tag.
  const readyProviders = providerMoves(mainPin, proposedPin)
    .filter(({ from, to }) => parseVersion(from) && parseVersion(to) && compareVersions(to, from) > 0)
    .map(({ provider, to }) => `${provider}@${to}`);
  const newer = (() => {
    try {
      return Boolean(proposed && mainRef && compareRefs(proposed, mainRef) > 0);
    } catch {
      return false;
    }
  })();
  const ready = newer && !outcomes.some((o) => o?.result === "published" && o.tag === proposed) ? proposed : null;
  // Holds on releases main's pin (or the checked pin waiting for a signature) is already past aren't asked about.
  const held = readJson(values.check, "held.json");
  const check = held && actionable(held, ready ?? mainRef);
  const unpinnedProviders = unpinnedEligible(held?.providers, mainPin, proposedPin);
  // The watch's own scan; a missing or unreadable file is a scan that failed.
  const advisories = (() => {
    try {
      return JSON.parse(fs.readFileSync(values.advisories, "utf8"));
    } catch {
      return null;
    }
  })();
  // An extra run for a fix only on public evidence that one is upstream (fixEvidence).
  let fixes = [];
  const wanted = (advisories?.open ?? []).filter((a) => ["HIGH", "CRITICAL"].includes(String(a.severity)) && (a.packages ?? []).some((p) => (p.fixed ?? []).length));
  if (wanted.length && mainRef) {
    const evidence = await publicEvidence(mainRef).catch(() => null);
    if (evidence) {
      await evidence.load([...new Set(wanted.flatMap((a) => a.packages.map((p) => String(p.pkg).slice(0, String(p.pkg).lastIndexOf("@")))))]);
      fixes = fixEvidence({ advisories, candidates: evidence.candidates, published: evidence.published });
    }
  }
  // A pinned provider CLI's fix needs no new T3 release: its own newer versions on npm are the candidates.
  if (wanted.length && mainPin?.providers) {
    const { npmMeta } = await import("../../tooling/blacksand-t3/lib/gates.mjs");
    const metas = new Map();
    for (const name of Object.keys(mainPin.providers)) metas.set(name, await npmMeta(name).catch(() => null));
    const published = (name, version) => Boolean(metas.get(name)?.versions?.[version]);
    fixes = [...fixes, ...fixEvidence({ advisories, candidates: providerCandidates(mainPin, (name) => metas.get(name)), published })];
  }
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: values.repo, encoding: "utf8" }).trim();
  const result = await watch({ secret, settings: settings(), state: readJson(values.state, "state.json"), check, ready, readyProviders, unpinnedProviders, advisories, fixes, outcomes, repo: values.repo, head, key: values.key, hour: nightlyHour(values["nightly-hour"]), since: values.since, upstreamFailed: values["upstream-failed"] === "true" });
  fs.writeFileSync(path.join(values.out, "state.json"), `${JSON.stringify(result.state, null, 2)}\n`);
  fs.writeFileSync(path.join(values.out, "watch.json"), `${JSON.stringify(result.watch)}\n`);
  // Each message's envelope and what became of it (a sanitised result: never a response body, URL or key); and, as
  // text, what the webhook accepted and what's pending (kept in the state too, and sent again next hour).
  fs.writeFileSync(path.join(values.out, "messages.json"), `${JSON.stringify(result.results, null, 2)}\n`);
  const text = (ms) => ms.map((m) => m.lines.join("\n")).join("\n\n");
  fs.writeFileSync(path.join(values.out, "accepted.txt"), text(result.sent));
  fs.writeFileSync(path.join(values.out, "pending.txt"), text(result.built.filter((m) => !result.sent.includes(m))));
  // A handled failure (a send, a scan, the alerts commands) is said through the hourly check's /fail, and the state
  // written above keeps everything not yet announced: the run passes, so the next hour starts from this state.
  // Counted from what happened: the envelopes accepted this watch, retries included, and what's left pending.
  const acceptedCount = result.results.filter((r) => r.accepted).length;
  const pendingCount = result.state.pending.length;
  const reasons = [...new Set(result.results.filter((r) => !r.accepted).map((r) => r.result))];
  console.log(`${acceptedCount} message(s) ${ACCEPTED} (Bot completion and phone delivery unconfirmed)${pendingCount ? `; ${pendingCount} pending, sent again next hour: ${reasons.join("; ")}` : ""}`);
}
