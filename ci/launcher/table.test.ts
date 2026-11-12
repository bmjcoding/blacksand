// The job table's vocabulary (table.ts): what it accepts and refuses, how a
// timer's latest time and a pattern are read, and that ci/jobs.json and ci/run
// name the same jobs.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { keepNeeded, latestTime, matches, parseTable } from "./table.ts";

const CI = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const table = (jobs: unknown, signed = true) => parseTable(JSON.stringify({ version: 1, jobs }), { signed });
const base = { platform: "linux-x64", size: "small", minutes: 10 };

test("ci/jobs.json parses, and ci/run has a case for exactly its jobs", () => {
  const jobs = parseTable(fs.readFileSync(path.join(CI, "jobs.json"), "utf8"), { signed: true });
  const run = fs.readFileSync(path.join(CI, "run"), "utf8");
  const cases = /^ {2}([a-z| -]+)\) "\$job" ;;$/m.exec(run)?.[1]?.split("|").map((name) => name.trim()) ?? [];
  assert.deepEqual([...cases].sort(), [...jobs.keys()].sort());
  for (const name of jobs.keys()) assert.match(run, new RegExp(`^${name}\\(\\) \\{$`, "m"), name);
  // The update pipeline's rows (docs/decisions/0003-update-pipeline.md): the hourly watch, then evaluate (a full run
  // only when ci/pipeline/decide.mjs says so, or on a push that changes an approval file or a rule), then the check.
  // The daily trust sweep and the weekly code scan keep their timers.
  assert.equal(jobs.get("report")?.schedule, "13 * * * *");
  assert.deepEqual(jobs.get("report")?.needs, ["report", "evaluate-check@last", "evaluate@last"]);
  assert.equal(jobs.get("report")?.secret, "pipeline");
  assert.equal(jobs.get("evaluate")?.schedule, null);
  assert.deepEqual(jobs.get("evaluate")?.needs, ["report", "evaluate-check@last", "evaluate"]);
  assert.deepEqual(jobs.get("evaluate")?.push?.refs, ["refs/heads/main"]);
  assert.ok(jobs.get("evaluate")?.push?.paths?.includes("tooling/blacksand-t3/lib/dependency-approvals.json"));
  assert.deepEqual(jobs.get("evaluate-check")?.needs, ["evaluate", "evaluate-check"]);
  assert.equal(jobs.get("trust-sweep")?.schedule, "23 7 * * *");
  assert.equal(jobs.get("codeql")?.schedule, "41 5 * * 1");
  for (const job of jobs.values()) if (job.name !== "report" && job.name !== "codeql") assert.equal(job.secret, null, job.name);
});

test("anything outside the vocabulary is refused", () => {
  assert.throws(() => table({ a: { ...base, run: "rm -rf /" } }), /unknown run/);
  assert.throws(() => table({ a: { ...base, platform: "windows-x64" } }), /platform/);
  assert.throws(() => table({ a: { ...base, size: "huge" } }), /size/);
  assert.throws(() => table({ a: { ...base, minutes: 721 } }), /minutes/);
  assert.throws(() => table({ A: base }), /isn't allowed/);
  assert.throws(() => table({ a: { ...base, secret: ["one", "two"] } }), /one name/);
  assert.throws(() => table({ a: { ...base, needs: ["b"] } }), /isn't a job/);
  assert.throws(() => table({ a: { ...base, needs: ["b"] }, b: { ...base, needs: ["a"] } }), /cycle/);
  assert.throws(() => table({ a: { ...base, outputs: ["../escape"] } }), /allowed strings/);
  assert.throws(() => table({ a: { ...base, trigger: { schedule: "* * *" } } }), /five fields/);
  assert.throws(() => table({ a: { ...base, trigger: { webhook: true } } }), /unknown webhook/);
  assert.throws(() => parseTable(JSON.stringify({ version: 2, jobs: {} }), { signed: true }), /version 1/);
  // Its own name in needs means its last outputs, and is no cycle.
  assert.deepEqual(table({ a: { ...base, needs: ["a"] } }).get("a")?.needs, ["a"]);
});

test("a repository whose history isn't signed can't name a secret", () => {
  assert.throws(() => table({ a: { ...base, secret: "issues-token" } }, false), /names a secret, and this repository's history isn't signed/);
  assert.equal(table({ a: base }, false).get("a")?.secret, null);
});

test("patterns: * stays within a segment, ** crosses them", () => {
  assert.ok(matches("refs/pull/*/head", "refs/pull/12/head"));
  assert.ok(!matches("refs/pull/*/head", "refs/pull/12/merge"));
  assert.ok(!matches("refs/heads/*", "refs/heads/a/b"));
  assert.ok(matches("tooling/blacksand-t3/lib/**", "tooling/blacksand-t3/lib/files/x.sh"));
  assert.ok(matches("tooling/**/pin.json", "tooling/blacksand-t3/pin.json"));
  assert.ok(matches("tooling/**/pin.json", "tooling/pin.json"));
  assert.ok(!matches("ci/run", "ci/runner"));
  assert.ok(!matches("a.b", "aXb"));
});

test("a timer's latest time is at or before now, to the minute, in UTC", () => {
  const at = (iso: string) => Date.parse(iso);
  assert.equal(latestTime("23 * * * *", at("2026-11-10T22:30:15Z")), at("2026-11-10T22:23:00Z"));
  assert.equal(latestTime("23 * * * *", at("2026-11-10T22:23:00Z")), at("2026-11-10T22:23:00Z"));
  assert.equal(latestTime("23 * * * *", at("2026-11-10T22:22:59Z")), at("2026-11-10T21:23:00Z"));
  assert.equal(latestTime("23 7 * * *", at("2026-11-10T07:00:00Z")), at("2026-11-09T07:23:00Z"));
  // 2026-11-10 is a Tuesday: the latest Monday 05:41 is the day before.
  assert.equal(latestTime("41 5 * * 1", at("2026-11-10T12:00:00Z")), at("2026-11-09T05:41:00Z"));
  assert.equal(latestTime("0 0 1 1 *", at("2026-11-10T12:00:00Z")), at("2026-01-01T00:00:00Z"));
  assert.equal(latestTime("*/15 9-10 * * 7", at("2026-11-10T12:00:00Z")), at("2026-11-08T10:45:00Z"));
  assert.equal(latestTime("0 0 30 2 *", at("2026-11-10T12:00:00Z")), null);
});

test("records must last a timer's longest wait plus its run: the weekly code scan needs 7 days and an hour, so 8 days", () => {
  const now = Date.parse("2026-11-10T22:30:00Z");
  const DAY = 86_400_000;
  const jobs = parseTable(fs.readFileSync(path.join(CI, "jobs.json"), "utf8"), { signed: true });
  assert.equal(keepNeeded(jobs, now), 7 * DAY + 60 * 60_000);
  assert.ok(keepNeeded(jobs, now) > 7 * DAY && keepNeeded(jobs, now) <= 8 * DAY);
  assert.equal(keepNeeded(table({ a: { ...base, trigger: { schedule: "23 * * * *" } } }), now), 3_600_000 + 10 * 60_000);
  // Uneven timers: the longest wait counts (Friday 18:00 to Monday 09:00).
  assert.equal(keepNeeded(table({ a: { ...base, trigger: { schedule: "0 9,18 * * 1-5" } } }), now), 63 * 3_600_000 + 10 * 60_000);
  assert.equal(keepNeeded(table({ a: { ...base, trigger: { schedule: "0 0 1 * *" } } }), now), 31 * DAY + 10 * 60_000);
  assert.equal(keepNeeded(table({ a: base }), now), 0, "no timer, nothing to keep for");
});

test("a job and the jobs it needs share one platform, so they move between platforms (and sites) together", () => {
  const jobs = parseTable(fs.readFileSync(path.join(CI, "jobs.json"), "utf8"), { signed: true });
  for (const job of jobs.values()) for (const need of job.needs) assert.equal(jobs.get(need.replace(/@last$/, ""))?.platform, job.platform, `${job.name} needs ${need}`);
  assert.deepEqual([jobs.get("report"), jobs.get("evaluate"), jobs.get("evaluate-check")].map((job) => job?.platform), ["linux-x64", "linux-x64", "linux-x64"]);
});

test("a yearly or leap-day timer is bounded too, wherever in the calendar it's asked; one that can't be bounded asks for forever", () => {
  const DAY = 86_400_000;
  const run = 10 * 60_000;
  const yearly = table({ a: { ...base, trigger: { schedule: "0 0 1 1 *" } } });
  const leap = table({ a: { ...base, trigger: { schedule: "0 0 29 2 *" } } });
  for (const at of ["2026-01-02T00:00:00Z", "2026-11-10T22:30:00Z", "2027-12-31T23:59:00Z", "2028-03-01T00:00:00Z", "2029-06-15T12:00:00Z"]) {
    // Over eight years the longest wait between New Years spans a leap year: 366 days.
    assert.equal(keepNeeded(yearly, Date.parse(at)), 366 * DAY + run, at);
    // Leap days are four years apart: 1,461 days.
    assert.equal(keepNeeded(leap, Date.parse(at)), 1461 * DAY + run, at);
  }
  assert.equal(keepNeeded(table({ a: { ...base, trigger: { schedule: "0 0 30 2 *" } } }), Date.parse("2026-11-10T00:00:00Z")), Infinity);
  // So a site keeping records 14 days can't run a yearly job: it would run again once its record expired.
  assert.ok(keepNeeded(yearly, Date.parse("2026-11-10T00:00:00Z")) > 14 * DAY);
});

test("a job may name another's last outputs (<job>@last): it must be a job, and it neither waits nor makes a cycle", () => {
  const jobs = table({ a: { ...base, needs: ["b", "c@last"] }, b: base, c: { ...base, needs: ["a"] } });
  assert.deepEqual(jobs.get("a")?.needs, ["b", "c@last"]);
  assert.throws(() => table({ a: { ...base, needs: ["nope@last"] } }), /needs nope@last, which isn't a job/);
  assert.throws(() => table({ a: { ...base, needs: ["b@first"] }, b: base }), /allowed strings/);
});
