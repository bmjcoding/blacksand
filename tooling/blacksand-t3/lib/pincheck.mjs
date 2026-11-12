// The evaluator's check job (bin/t3 pin-check, .github/workflows/
// evaluate.yml): a fresh runner with no signing key, upstream or npm execution.
// Only the separate inline commit job receives keys. The evaluate job built upstream, so
// its pin.json and resolved lockfiles are only a proposal: everything that can be
// decided from git, npm and the advisory sources (OSV, GitHub's) without running
// upstream code is decided again here before the pin is signed.
//
// This job is advisory too. It can't know that the evaluate job's build really
// compiled, scanned clean and passed the smoke test; an evaluator key could also be stolen.
// Each Mac is the authority: it re-derives the gates a pin's commit claims to
// pass before taking it (lib/selfupdate.mjs: tags, device tools, dependency age
// against the pin it already trusts) and builds, scans and smoke-tests the
// release itself before installing anything (lib/build.mjs). A forged verdict
// can make an update be held or fail there, never install unchecked code.
//
// A candidate may move only the channel that was evaluated, strictly forward, to
// a tag that names that commit upstream, and may add device tool approvals only
// for versions a build of that release installs (its pins, raised by the owner's
// device tool overrides, lib/overrides.json) and that pass review, each with the
// dependency lockfile every machine installs it from. Its new dependencies must
// pass the age gate (with the same fast lane) and show no red flag the owner
// hasn't approved (lib/dependency-approvals.json, main's), its resolved lockfile must fit
// upstream's, and the strip rules must still apply (applying them reads upstream
// source; it runs none of it).
//
// Provider CLIs (pin.json `providers`, the provider lane) move nightly whether or
// not the channel does: each version a candidate moves to passes providerGate
// again here (lib/gates.mjs: newer, on npm's default channel, 24 hours old, no
// red flag against the pinned version the owner hasn't approved). A provider's
// first pin, and dropping one, are the owner's. A candidate that leaves the
// channel where it was may change its providers and nothing else.

import { baseExposure, resolvedLockProblems } from "./evaluate.mjs";
import { featureByName } from "./features.mjs";
import { readDependencyApprovals } from "./dependency-approvals.mjs";
import { ageText, flagLines, npmMeta, providerGate } from "./gates.mjs";
import { providerFastLane } from "./fastlane.mjs";
import { DEVICE_TOOL_PINS, deviceToolsInUse, toolNames } from "./inventory.mjs";
import { readToolOverrides } from "./overrides.mjs";
import { addedProviders, backwardMove, compareRefs, movedProviders, validatePin } from "./pin.mjs";

const sameEntry = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** `value` as JSON with every object's keys sorted: the same data in any key order is the same text. */
const canonical = (value) => JSON.stringify(value ?? null, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));

/**
 * Throws unless every provider version `candidate` moves to over `current` passes
 * providerGate (the same code every device runs, lib/pin-gates.mjs checkProviders).
 */
async function checkProviderMoves(current, candidate, io) {
  // The section itself, even empty, is the owner's to add (src/trust/evaluator.ts, the same rule).
  if (!("providers" in current) && "providers" in candidate) throw new Error("refusing a pin that adds a providers section; its first version needs a commit you sign");
  const added = addedProviders(current, candidate);
  if (added.length) throw new Error(`refusing a pin that adds a provider pin for ${added.join(", ")}; a provider's first pin needs a commit you sign`);
  const approvals = io.dependencyApprovals ?? readDependencyApprovals();
  const meta = io.npmMeta ?? npmMeta;
  const now = io.now?.() ?? Date.now();
  // The same security fast lane the evaluator had, from main's pinned versions.
  const waive = providerFastLane(current.providers, { openAdvisories: io.openAdvisories, now, make: io.makeFastLane });
  for (const { name, from, to } of movedProviders(current, candidate)) {
    const gate = await providerGate(name, to, from, { meta: await meta(name), now, approvals, hooks: io.hooks ?? null, waive });
    if (gate.waived) io.log(`fast lane: ${name}@${to}: ${gate.waived}`);
    if (!gate.ok) throw new Error(`refusing a pin that moves provider ${name} to ${to}: ${gate.reasons.join("; ")}`);
    for (const { pkg, flag, reason } of gate.approved) io.log(`owner approved ${pkg} ${flag}: ${reason}`);
  }
}

/**
 * Checks `candidate` (the evaluate job's pin.json for `channel`) against
 * `current` (main's): resolves "unchanged" or "changed", throws why not otherwise.
 * `io`: the evaluator's (lib/evaluate.mjs networkIo, show, knownDeviceTools,
 * checkRules, log) plus unreleasedPin(previous, next) and resolvedLock(sha).
 */
export async function verifyCandidate({ current, candidate, channel }, io) {
  validatePin(candidate);
  if (!current) throw new Error("main has no pin.json; the first pin needs a commit you sign");
  if (sameEntry(current, candidate)) return "unchanged";
  const backward = backwardMove(current, candidate);
  if (backward) throw new Error(`refusing a pin that ${backward}`);
  for (const name of new Set([...Object.keys(current.channels), ...Object.keys(candidate.channels)])) {
    if (name === channel) continue;
    if (!sameEntry(current.channels[name], candidate.channels[name])) throw new Error(`refusing a pin that changes ${name}; this run evaluated ${channel}`);
  }
  const before = current.channels[channel];
  const after = candidate.channels[channel];
  if (!before) throw new Error(`refusing a pin that adds a ${channel} pin; a channel's first pin needs a commit you sign`);
  await checkProviderMoves(current, candidate, io);
  // A night where the channel stays put may still move providers, and nothing else.
  if (sameEntry(before, after)) {
    const rest = (pin) => canonical({ ...pin, providers: undefined });
    if (rest(current) !== rest(candidate)) throw new Error(`refusing a pin that changes more than its providers without moving ${channel}`);
    return "changed";
  }
  if (compareRefs(after.ref, before.ref) <= 0) throw new Error(`refusing a pin that doesn't move ${channel} forward from ${before.ref} (to ${after.ref})`);
  const notReleased = io.unreleasedPin(current, candidate);
  if (notReleased) throw new Error(`refusing a pin that ${notReleased}`);

  // Device tools: only versions a build of this release installs (its pins, the
  // owner's device tool overrides applied), each reviewed here.
  const toolOverrides = io.toolOverrides ?? readToolOverrides();
  const inUse = deviceToolsInUse(io.show(after.sha, DEVICE_TOOL_PINS), toolOverrides);
  const added = candidate.deviceTools.filter((tool) => !current.deviceTools.includes(tool));
  const unused = added.filter((tool) => !inUse.includes(tool));
  if (unused.length) throw new Error(`refusing a pin that approves device tools ${after.ref} doesn't pin: ${unused.join(", ")}`);
  // Their dependency lockfiles (deviceToolLocks): a new one only for a tool this
  // release pins, each verified against npm and reviewed against the last one.
  const locks = candidate.deviceToolLocks ?? {};
  const previousLocks = current.deviceToolLocks ?? {};
  const newLocks = Object.keys(locks).filter((tool) => !sameEntry(locks[tool], previousLocks[tool]));
  const stray = newLocks.filter((tool) => !inUse.includes(tool));
  if (stray.length) throw new Error(`refusing a pin that keeps dependency lockfiles for device tools ${after.ref} doesn't pin: ${stray.join(", ")}`);
  const known = io.knownDeviceTools();
  // The owner's approvals as main has them: an evaluator commit can't change the file.
  const approvals = io.dependencyApprovals ?? readDependencyApprovals();
  for (const review of await io.reviewAddedDeviceTools(current.deviceTools, candidate.deviceTools, known, { locks, previousLocks, approvals })) {
    if (!review.ok) throw new Error(`refusing a pin that approves ${review.tool}: ${review.reasons.join("; ")}`);
  }
  const approved = new Set([...known, ...candidate.deviceTools]);
  const unreviewed = inUse.filter((tool) => !approved.has(tool));
  if (unreviewed.length) throw new Error(`refusing a pin to ${after.ref}, which pins unreviewed device tools ${unreviewed.join(", ")}`);
  const unlocked = inUse.filter((tool) => !locks[tool]);
  if (unlocked.length) throw new Error(`refusing a pin to ${after.ref} with no dependency lockfile for device tools it pins: ${unlocked.join(", ")}`);

  // Dependencies new since the pinned release, with the fast lane the evaluator had.
  const baseLock = io.show(before.sha, "pnpm-lock.yaml");
  const lock = io.show(after.sha, "pnpm-lock.yaml");
  if (!baseLock || !lock) throw new Error(`no pnpm-lock.yaml at ${baseLock ? after.ref : before.ref}`);
  const exposure = await baseExposure({ sha: before.sha, upstreamLock: baseLock, deviceToolsText: io.show(before.sha, DEVICE_TOOL_PINS), toolOverrides }, io);
  if (exposure.problem) io.log(`no fast lane: ${exposure.problem}`);
  const waive = exposure.packages ? io.makeFastLane({ basePackages: exposure.packages, openAdvisories: exposure.open, watch: toolNames(exposure.tools) }) : null;
  const gate = await io.dependencyAgeGate(baseLock, lock, { waive, approvals });
  const young = [...gate.young.map(({ pkg, publishedAt }) => `${pkg} (published ${publishedAt})`), ...gate.unknown.map((pkg) => `${pkg} (no publish time)`)];
  if (young.length) throw new Error(`refusing a pin to ${after.ref}: dependencies under ${ageText()} old: ${young.join(", ")}`);
  const flagged = (gate.flagged ?? []).flatMap(flagLines);
  if (flagged.length) throw new Error(`refusing a pin to ${after.ref}: dependencies with red flags the owner hasn't approved in lib/dependency-approvals.json: ${flagged.join(", ")}`);
  const unjudged = (gate.unjudged ?? []).map(({ pkg, why }) => `${pkg} (${why})`);
  if (unjudged.length) throw new Error(`refusing a pin to ${after.ref}: dependencies whose red flags couldn't be judged: ${unjudged.join(", ")}`);
  const swapped = (gate.substituted ?? []).map(({ pkg, why }) => `${pkg} ${why}`);
  if (swapped.length) throw new Error(`refusing a pin to ${after.ref}: dependencies whose bytes changed or aren't the registry's: ${swapped.join(", ")}`);
  for (const { pkg, reason } of gate.waived) io.log(`fast lane: ${pkg}: ${reason}`);

  // What a build of it installs, as the evaluate job resolved it.
  const resolvedLock = io.resolvedLock(after.sha);
  if (resolvedLock == null) throw new Error(`no resolved lockfile for ${after.ref} from the evaluate job`);
  const problems = await resolvedLockProblems({ upstreamLock: lock, resolvedLock, approvals }, io);
  if (problems.length) throw new Error(`refusing a pin to ${after.ref}: ${problems.join("; ")}`);

  // The strip rules, applied to upstream's source (nothing of it runs).
  const check = io.checkRules(after.ref, after.sha, { baseline: before.sha, approvals: added, locks });
  if (!check.ok) throw new Error(`refusing a pin to ${after.ref}: ${String(check.message ?? "the strict rules don't apply").split("\n")[0]}`);
  // A build can leave out more (a feature that doesn't compile); never less.
  const missing = check.skipped.filter((name) => !after.leftOut.includes(name));
  if (missing.length) throw new Error(`refusing a pin to ${after.ref} that doesn't list features its rules leave out: ${missing.sort().join(", ")}`);
  const unknown = after.leftOut.filter((name) => !featureByName(name));
  if (unknown.length) throw new Error(`refusing a pin that leaves out features that don't exist: ${unknown.join(", ")}`);
  return "changed";
}
