// The build the app chose, checked by the CLI before it builds or installs one.
// The app's updater (lib/files/BlacksandUpdater.ts) passes the commit its check
// offered to `update --expect-sha`, and the build it announced as downloaded to
// `apply --expect-sha --expect-blacksand`, so neither a release that moved after
// the check nor a build staged meanwhile is built or installed in their place.

const SHA = /^[0-9a-f]{40}$/;

/** { sha, blacksand } from --expect-sha and --expect-blacksand, or null without them. Throws on a malformed one. */
export function expectedBuild(opts) {
  const sha = opts["expect-sha"];
  const blacksand = opts["expect-blacksand"];
  if (sha === undefined && blacksand === undefined) return null;
  if (!SHA.test(sha ?? "")) throw new Error(`--expect-sha needs a full upstream commit, not ${JSON.stringify(sha ?? "")}`);
  if (blacksand !== undefined && !SHA.test(blacksand)) throw new Error(`--expect-blacksand needs a full blacksand commit, not ${JSON.stringify(blacksand)}`);
  return { sha, blacksand: blacksand ?? null };
}

/** Whether `build` ({ sha, blacksand }) is the expected one; anything is, when nothing was expected. */
export const isExpectedBuild = (build, expected) =>
  !expected || (build?.sha === expected.sha && (!expected.blacksand || build.blacksand === expected.blacksand));

const short = (sha) => String(sha ?? "nothing").slice(0, 10);

/** Why a build differs from the expected one, for the app to show. */
export const unexpectedBuildMessage = (what, build, expected) =>
  `${what} is ${build?.version ?? build?.ref ?? "nothing"} (${short(build?.sha)}${expected.blacksand ? `, rules ${short(build?.blacksand)}` : ""}), ` +
  `not the ${short(expected.sha)}${expected.blacksand ? ` (rules ${short(expected.blacksand)})` : ""} this app chose`;

/**
 * What `poll` offers, decided as `update` would act: `target` ({ ref, sha }, the
 * release update builds; null without a mirror) when it isn't installed, else
 * the build staged since the last install. A staged build is offered as built
 * only when it is that release made with `rules` (this checkout's commit, which
 * update builds with): one made with other rules is offered as a download, which
 * rebuilds it, since the app installs whatever it was told is built.
 * Returns { ref, sha, staged, from: "target" | "pending" }, or null.
 */
export function pollOffer({ current, pending, target, rules }) {
  // A rebuild of the currently installed SHA can itself be superseded.
  const repaired = Boolean(current.installedAt && pending?.repairOf === current.installedAt && pending.sha === current.sha);
  if (target?.awaitingCheck) return null;
  if (pending?.repairOf && !repaired) pending = null;
  if (target?.held?.length && target.sha === current.sha) {
    if (!target.repair && !repaired) return null;
    if (target.held.some(h => h.sha === current.sha || h.reasonClass === "policy_held")) return null;
  }
  const built = (record, sha) => Boolean(rules) && record?.sha === sha && record.blacksand === rules;
  if (target?.repair && !repaired) return { ref: target.ref, sha: target.sha, staged: false, from: "target" };
  if (target && target.sha !== current.sha) return { ref: target.ref, sha: target.sha, staged: built(pending, target.sha), from: "target" };
  if (!pending || !(pending.stagedAt > (current.installedAt ?? "")) || (target && pending.sha !== target.sha)) return null;
  const staged = built(pending, pending.sha);
  // Stale, but what update would build is installed already.
  if (!staged && built(current, pending.sha)) return null;
  return { ref: pending.ref, sha: pending.sha, staged, from: "pending" };
}

/**
 * Why a staged build mustn't be installed now: it was built with other strip
 * rules than this checkout's (`rules`, its HEAD), e.g. after a self-update
 * whose rebuild failed. `update` rebuilds it; null when it's current.
 */
export const staleRulesProblem = (pending, rules) =>
  rules && pending?.blacksand !== rules
    ? `the staged build was made with blacksand-t3 ${pending?.blacksand?.slice(0, 12) ?? "(unknown)"}, not this checkout's ${rules.slice(0, 12)}; run \`blacksand t3 update\` to rebuild it`
    : null;

/**
 * The status line saying whether the installed build is this checkout's
 * (`head`, its HEAD): null when it is, or when nothing is installed. Otherwise
 * whether a build from it is staged for a restart, or not built yet (after a
 * self-update or a move to a new history whose build failed or hasn't run), so
 * a machine's state stays visible with nothing else recorded.
 */
export function buildStateLine({ current, pending, head }) {
  if (!current?.sha || !head || current.blacksand === head) return null;
  const from = current.blacksand ? `blacksand ${short(current.blacksand)}` : "an unrecorded blacksand commit";
  const next = pending?.blacksand === head ? "a build from it is staged for recheck on restart" : "it isn't built yet; blacksand t3 update builds it";
  return `this clone: at ${short(head)}, but the installed build is from ${from}: ${next}`;
}

/**
 * The status line saying whether this clone's HEAD is recorded as verified here
 * (`recorded`: the commit in the clone's verified record, src/trust/check.ts
 * verifiedHere, or null). A HEAD that isn't, after a checkout or a move to
 * another history that didn't finish its own checks, is checked again before
 * anything builds; status says so rather than implying it was.
 */
export function trustLine({ head, recorded }) {
  if (!head) return "trust:     this clone has no commit";
  if (recorded === head) return `trust:     HEAD (${short(head)}) is recorded as verified here`;
  return `trust:     HEAD (${short(head)}) isn't recorded as verified here${recorded ? ` (the record names ${short(recorded)})` : ""}; blacksand t3 update checks it before it builds, and ./blacksand verify checks it and its files now`;
}
