// What's due (due.ts), from refs, the clock and records alone: a push job for
// a tip with no record, a timed job once for its latest missed time, a request,
// a job waiting for the record of one it needs, and nothing that's recorded or
// running. A launcher that died mid-job left no record, so that job is due again.

import assert from "node:assert/strict";
import { test } from "node:test";

import { dueWork, runId, timerKey, type DueInput, type Records } from "./due.ts";
import { latestTime, parseTable, type Platform } from "./table.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const NOW = Date.parse("2026-11-10T22:30:00Z");
const HOUR = 3_600_000;
const TABLE = parseTable(
  JSON.stringify({
    version: 1,
    jobs: {
      checks: { trigger: { push: { refs: ["refs/heads/main", "refs/pull/*/head"] } }, platform: "linux-x64", size: "large", minutes: 30 },
      build: { trigger: { push: { refs: ["refs/heads/main"], paths: ["lib/**"] } }, platform: "linux-x64", size: "large", minutes: 30 },
      evaluate: { trigger: { schedule: "23 * * * *" }, platform: "linux-x64", size: "large", minutes: 120, needs: ["evaluate"] },
      check: { platform: "linux-x64", size: "small", minutes: 30, needs: ["evaluate"] },
      mac: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "macos-arm64", size: "small", minutes: 30 },
      manual: { platform: "linux-arm64", size: "small", minutes: 5 },
    },
  }),
  { signed: true },
);

const records = (entries: [string, string, { commit?: string; ended?: number }?][]): Records => {
  const held: Records = new Map();
  for (const [job, key, info] of entries) {
    if (!held.has(job)) held.set(job, new Map());
    held.get(job)!.set(key, { commit: info?.commit ?? A, ref: "refs/heads/main", ended: info?.ended ?? NOW - 60_000 });
  }
  return held;
};

const due = (over: Partial<DueInput> = {}) =>
  dueWork({
    table: TABLE,
    defaultRef: "refs/heads/main",
    tableCommit: A,
    verifiedTip: A,
    refs: new Map([["refs/heads/main", A]]),
    now: NOW,
    records: new Map(),
    running: new Set(),
    requests: [],
    platforms: new Set<Platform>(["linux-x64", "linux-arm64", "macos-arm64"]),
    changed: () => ({ base: null, files: null }),
    ...over,
  })
    .map((each) => `${each.job.name}@${each.key === A ? "A" : each.key === B ? "B" : each.key} on ${each.commit === A ? "A" : each.commit === B ? "B" : each.commit}`)
    .sort();

const LATEST = timerKey(Date.parse("2026-11-10T22:23:00Z"));

test("with nothing recorded: each push job for the tip, and the timed job for its latest time", () => {
  assert.deepEqual(due(), ["build@A on A", "checks@A on A", `evaluate@${LATEST} on A`, "mac@A on A"]);
});

test("a push job is due for each watched tip without a record, once per commit", () => {
  const refs = new Map([["refs/heads/main", A], ["refs/pull/7/head", B], ["refs/pull/8/head", B], ["refs/heads/other", B]]);
  const held = records([["checks", A], ["build", A], ["evaluate", LATEST], ["check", LATEST], ["mac", A]]);
  assert.deepEqual(due({ refs, records: held }), ["checks@B on B"]);
});

test("a recorded or running job isn't run again", () => {
  const held = records([["checks", A], ["build", A], ["mac", A]]);
  assert.deepEqual(due({ records: held, running: new Set([runId("evaluate", LATEST)]) }), []);
});

test("a launcher killed mid-job left no record, so the next launcher finds the job due again", () => {
  const first = due({ running: new Set([runId("checks", A)]) });
  assert.ok(!first.includes("checks@A on A"));
  // A new launcher holds no runs: only the records, and there's none for checks.
  assert.ok(due({ running: new Set() }).includes("checks@A on A"));
});

test("a push job with paths runs only when one of them changed", () => {
  const held = records([["checks", A], ["evaluate", LATEST], ["check", LATEST], ["mac", A]]);
  assert.deepEqual(due({ records: held, changed: () => ({ base: B, files: ["README.md"] }) }), []);
  assert.deepEqual(due({ records: held, changed: () => ({ base: B, files: ["lib/rules.mjs"] }) }), ["build@A on A"]);
  // A change that can't be measured runs.
  assert.deepEqual(due({ records: held, changed: () => ({ base: null, files: null }) }), ["build@A on A"]);
});

test("a timed job is due once, for its latest missed time, however many it missed", () => {
  const missed = timerKey(NOW - 5 * HOUR);
  const held = records([["checks", A], ["build", A], ["mac", A], ["evaluate", missed], ["check", missed]]);
  assert.deepEqual(due({ records: held }), [`evaluate@${LATEST} on A`]);
  const done = records([["checks", A], ["build", A], ["mac", A], ["evaluate", LATEST], ["check", LATEST]]);
  assert.deepEqual(due({ records: done, now: NOW + 50 * 60_000 }), []);
  assert.deepEqual(due({ records: done, now: NOW + 55 * 60_000 }), [`evaluate@${timerKey(Date.parse("2026-11-10T23:23:00Z"))} on A`]);
});

test("one timed run of a job at a time", () => {
  const held = records([["checks", A], ["build", A], ["mac", A]]);
  assert.deepEqual(due({ records: held, running: new Set([runId("evaluate", timerKey(NOW - HOUR))]) }), []);
});

test("a job that needs another waits for its record, then runs under the same key on the commit it ran", () => {
  const held = records([["checks", A], ["build", A], ["mac", A]]);
  assert.deepEqual(due({ records: held, running: new Set([runId("evaluate", LATEST)]) }), []);
  const ran = records([["checks", A], ["build", A], ["mac", A], ["evaluate", LATEST, { commit: B }]]);
  assert.deepEqual(due({ records: ran }), [`check@${LATEST} on B`]);
  // Every record this site still keeps starts what needs it, however old (keepDays bounds them, not a day): after an
  // outage, the check for an evaluation a day and more back is still due, until it has its own record.
  const old = records([["checks", A], ["build", A], ["mac", A], ["evaluate", LATEST], ["check", LATEST], ["evaluate", "t20261101T0023Z", { ended: NOW - 30 * HOUR }]]);
  assert.deepEqual(due({ records: old }), ["check@t20261101T0023Z on A"]);
  const checked = records([["checks", A], ["build", A], ["mac", A], ["evaluate", LATEST], ["check", LATEST], ["evaluate", "t20261101T0023Z", { ended: NOW - 30 * HOUR }], ["check", "t20261101T0023Z"]]);
  assert.deepEqual(due({ records: checked }), []);
});

test("a dependent of a push job stays due past a day while its prerequisite's record is kept, and not once it has its own", () => {
  const push = parseTable(JSON.stringify({ version: 1, jobs: { build: { trigger: { push: { refs: ["refs/heads/main"] } }, platform: "linux-x64", size: "large", minutes: 30 }, verify: { platform: "linux-x64", size: "small", minutes: 10, needs: ["build"] } } }), { signed: true });
  const run = (held: Records) => due({ table: push, refs: new Map([["refs/heads/main", B]]), records: held, now: NOW + 25 * HOUR });
  // main has moved on to B since; build ran on A 25 hours ago and verify never did.
  const built: [string, string, { commit: string; ended: number }][] = [["build", A, { commit: A, ended: NOW }], ["build", B, { commit: B, ended: NOW }]];
  assert.deepEqual(run(records(built)), ["verify@A on A", "verify@B on B"]);
  assert.deepEqual(run(records([...built, ["verify", A], ["verify", B]])), []);
  // Once A's build record is gone (expired), nothing asks for A's verify.
  assert.deepEqual(run(records([built[1]!])), ["verify@B on B"]);
});

test("a leap-day timer is due for its latest leap day, once, between leap days", () => {
  const leap = parseTable(JSON.stringify({ version: 1, jobs: { leap: { trigger: { schedule: "0 0 29 2 *" }, platform: "linux-x64", size: "small", minutes: 10 } } }), { signed: true });
  const latest = Date.parse("2024-02-29T00:00:00Z");
  for (const at of ["2026-11-10T22:30:00Z", "2024-03-01T00:00:00Z", "2027-12-31T12:00:00Z"]) assert.equal(latestTime("0 0 29 2 *", Date.parse(at)), latest, at);
  assert.equal(latestTime("0 0 29 2 *", Date.parse("2028-02-29T00:00:00Z")), Date.parse("2028-02-29T00:00:00Z"));
  assert.deepEqual(due({ table: leap }), [`leap@${timerKey(latest)} on A`]);
  assert.deepEqual(due({ table: leap, records: records([["leap", timerKey(latest)]]) }), []);
});

test("a request makes a job due on the ref it names, and what it needs first", () => {
  const held = records([["checks", A], ["build", A], ["mac", A], ["evaluate", LATEST], ["check", LATEST]]);
  const refs = new Map([["refs/heads/main", A], ["refs/heads/topic", B]]);
  assert.deepEqual(due({ records: held, refs, requests: [{ id: "one", job: "manual", ref: "refs/heads/topic" }] }), ["manual@r-one on B"]);
  assert.deepEqual(due({ records: held, requests: [{ id: "two", job: "check", ref: null }] }), ["evaluate@r-two on A"]);
  assert.deepEqual(due({ records: held, requests: [{ id: "three", job: "nope", ref: null }, { id: "four", job: "manual", ref: "refs/heads/gone" }] }), []);
  const asked = records([["checks", A], ["build", A], ["mac", A], ["evaluate", LATEST], ["check", LATEST], ["manual", "r-one"]]);
  assert.deepEqual(due({ records: asked, refs, requests: [{ id: "one", job: "manual", ref: "refs/heads/topic" }] }), []);
});

test("only jobs on the platforms this site may run now", () => {
  assert.deepEqual(due({ platforms: new Set<Platform>(["macos-arm64"]) }), ["mac@A on A"]);
  assert.deepEqual(due({ platforms: new Set<Platform>() }), []);
});

test("after the evaluation ran on A and main moved to B, the check runs on A and alerts on B, both under the evaluation's key", () => {
  const evaluation = parseTable(
    JSON.stringify({
      version: 1,
      jobs: {
        evaluate: { trigger: { schedule: "23 * * * *" }, platform: "linux-x64", size: "large", minutes: 120 },
        check: { platform: "linux-x64", size: "small", minutes: 30, needs: ["evaluate"] },
        alerts: { platform: "linux-x64", size: "small", minutes: 20, needs: ["evaluate"], secret: "issues-token" },
      },
    }),
    { signed: true },
  );
  const held = records([["evaluate", LATEST, { commit: A }]]);
  const work = dueWork({ table: evaluation, defaultRef: "refs/heads/main", tableCommit: B, verifiedTip: B, refs: new Map([["refs/heads/main", B]]), now: NOW, records: held, running: new Set(), requests: [], platforms: new Set<Platform>(["linux-x64"]), changed: () => ({ base: null, files: null }) });
  assert.deepEqual(work.map((each) => `${each.job.name}@${each.key} on ${each.commit === A ? "A" : "B"}`).sort(), [`alerts@${LATEST} on B`, `check@${LATEST} on A`]);
});

test("when main's newest table can't be used, alerts still run the verified tip, not the commit the table came from", () => {
  const evaluation = parseTable(JSON.stringify({ version: 1, jobs: { evaluate: { trigger: { schedule: "23 * * * *" }, platform: "linux-x64", size: "large", minutes: 120 }, alerts: { platform: "linux-x64", size: "small", minutes: 20, needs: ["evaluate"], secret: "issues-token" } } }), { signed: true });
  const held = records([["evaluate", LATEST, { commit: A }]]);
  // B is verified, but its table is malformed, so the table (and timers) come from A.
  const on = (verifiedTip: string | null) => dueWork({ table: evaluation, defaultRef: "refs/heads/main", tableCommit: A, verifiedTip, refs: new Map([["refs/heads/main", B]]), now: NOW, records: held, running: new Set(), requests: [], platforms: new Set<Platform>(["linux-x64"]), changed: () => ({ base: null, files: null }) });
  assert.deepEqual(on(B).map((each) => `${each.job.name}@${each.key} on ${each.commit === B ? "B" : "A"}`), [`alerts@${LATEST} on B`]);
  // An unverified B: alerts run on the last verified commit, where the launcher grants no secret.
  assert.deepEqual(on(null).map((each) => `${each.job.name} on ${each.commit === B ? "B" : "A"}`), ["alerts on A"]);
});

test("a need on another job's last outputs (<job>@last) never waits, and never makes that job due", () => {
  const chained = parseTable(JSON.stringify({ version: 1, jobs: { watch: { trigger: { schedule: "13 * * * *" }, platform: "linux-x64", size: "small", minutes: 10, needs: ["watch", "check@last"] }, run: { platform: "linux-x64", size: "small", minutes: 10, needs: ["watch", "check@last"] }, check: { platform: "linux-x64", size: "small", minutes: 10, needs: ["run"] } } }), { signed: true });
  const key = timerKey(Date.parse("2026-11-10T22:13:00Z"));
  assert.deepEqual(due({ table: chained }), [`watch@${key} on A`], "no check record anywhere, and the watch still runs");
  assert.deepEqual(due({ table: chained, records: records([["watch", key]]) }), [`run@${key} on A`]);
  assert.deepEqual(due({ table: chained, records: records([["watch", key], ["run", key]]) }), [`check@${key} on A`]);
});
