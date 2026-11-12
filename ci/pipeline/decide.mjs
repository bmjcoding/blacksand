// Whether this hour's `evaluate` makes a full run, or ends within a minute (docs/decisions/0003-update-pipeline.md).
// It reads only: the run's key and the nightly start (inputs from the launcher and the site's configuration), the
// hourly watch's outputs (report, this hour), the last check's outputs (evaluate-check@last) and git. Never an
// `evaluate` output: hostile code wrote those. A full run when:
//   - the key is a push to main (the job table's paths: an approval file or a rule changed) or a request by hand;
//   - the nightly start has passed since the last nightly run (missed nights collapse into one run);
//   - the watch found a fix upstream for a high or critical advisory open against the pin;
//   - the last run left something held, and main has changed since it ran.
//
//   node ci/pipeline/decide.mjs --key KEY --nightly-hour H --report DIR --check DIR --head SHA --out FILE

import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { compareRefs } from "../../tooling/blacksand-t3/lib/pin.mjs";

/** How a check ended, in fixed words (ci/run evaluate-check): only "checked" is a completed night. */
export const STATUSES = ["checked", "held-list-failed", "evaluation-failed", "pin-check-failed"];

/** The held releases still worth acting on: those newer than `target` (main's pin now, or a checked pin waiting for its signature). */
export function actionable(held, target) {
  const newer = (ref) => {
    try {
      return !target || compareRefs(ref, target) > 0;
    } catch {
      return false;
    }
  };
  return { ...held, releases: (held?.releases ?? []).filter((release) => newer(release.ref)) };
}

const HOUR = 3_600_000;

/** When a timer key (tYYYYMMDDTHHMMZ, ci/launcher/due.ts) names, in ms; null for any other key. */
export function keyTime(key) {
  const m = /^t(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/.exec(key);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
}

/** The latest nightly start (`hour`:00 UTC) at or before `at`. */
export function latestNightly(at, hour) {
  const day = new Date(at);
  const start = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour);
  return start <= at ? start : start - 24 * HOUR;
}

/** The nightly start this timed run makes up, or null: the latest one, when the last nightly run was before it. */
export function nightlyDue(key, hour, lastNightly) {
  const at = keyTime(key);
  if (at === null) return null;
  const due = latestNightly(at, hour);
  return lastNightly === null || Date.parse(lastNightly) < due ? due : null;
}

/** The nightly start, an input: a whole UTC hour. */
export function nightlyHour(value) {
  if (!/^(?:[01]?\d|2[0-3])$/.test(String(value ?? ""))) throw new Error(`the nightly start (CI_NIGHTLY_HOUR) must be a UTC hour, 0 to 23; it's ${JSON.stringify(value ?? null)}`);
  return Number(value);
}

/**
 * { run, reason }. `check`: the last check's held.json (null when there's none): { commit, lastNightly, releases };
 * `watch`: this hour's watch.json from report (null when there's none): { fix }; `head`: main's commit now.
 */
export function decide({ key, hour, check, watch, head, pinned = null }) {
  if (/^[0-9a-f]{40}$/.test(key)) return { run: true, reason: "a push to main changed an approval file or a rule" };
  if (key.startsWith("r-")) return { run: true, reason: "asked for by hand" };
  const due = nightlyDue(key, hour, check?.lastNightly ?? null);
  // A nightly run an earlier hour started, and whose check hasn't finished, is in flight: the watch says so (its own
  // state, trusted), and it isn't started twice. The watch drops that once it's older than a night's run can last.
  if (due !== null && watch?.nightlyInFlight !== true) return { run: true, reason: `the nightly run of ${new Date(due).toISOString()}` };
  check = check && actionable(check, pinned);
  if (watch?.fix === true) return { run: true, reason: "a fix upstream for a high or critical advisory open against the pin" };
  if (check?.releases?.some((release) => release.held) && check.commit !== head) return { run: true, reason: "the last run left something held, and main has changed since" };
  return { run: false, reason: "nothing new since the last run" };
}

/** A JSON file in `dir`, or null when it's missing or unreadable. */
export function readJson(dir, name) {
  try {
    return dir ? JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) : null;
  } catch {
    return null;
  }
}

/** The check's held list, with the nightly run it made up (if any) as its lastNightly; else the last check's. */
export function markNight({ key, hour, previous, held, status }) {
  if (!STATUSES.includes(status)) throw new Error(`a check's status is one of ${STATUSES.join(", ")}`);
  const due = nightlyDue(key, hour, previous?.lastNightly ?? null);
  return { ...held, status, lastNightly: due !== null ? new Date(due).toISOString() : (previous?.lastNightly ?? null) };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const { values } = parseArgs({ options: { key: { type: "string" }, "nightly-hour": { type: "string" }, report: { type: "string" }, check: { type: "string" }, head: { type: "string" }, out: { type: "string" }, mark: { type: "string" }, status: { type: "string" } } });
  // The check job: `--mark HELD` records which nightly run this one made up.
  if (values.mark && values.key) {
    const marked = markNight({ key: values.key, hour: nightlyHour(values["nightly-hour"]), previous: readJson(values.check, "held.json"), held: JSON.parse(fs.readFileSync(values.mark, "utf8")), status: values.status });
    fs.writeFileSync(values.mark, `${JSON.stringify(marked, null, 2)}\n`);
    process.exit(0);
  }
  if (!values.key || !values.head || !values.out) {
    console.error("usage: decide.mjs --key KEY --nightly-hour H --report DIR --check DIR --head SHA --out FILE");
    process.exit(2);
  }
  // main's pin, from this checkout (git, trusted): holds on releases it's already past aren't a reason to run.
  const pinned = readJson("tooling/blacksand-t3", "pin.json")?.channels?.nightly?.ref ?? null;
  const decision = decide({ key: values.key, hour: nightlyHour(values["nightly-hour"]), check: readJson(values.check, "held.json"), watch: readJson(values.report, "watch.json"), head: values.head, pinned });
  fs.writeFileSync(values.out, `${JSON.stringify(decision)}\n`);
  console.log(`${decision.run ? "full run" : "no run"}: ${decision.reason}`);
}
