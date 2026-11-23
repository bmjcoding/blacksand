// The as-needed decision (ci/pipeline/decide.mjs): a full run starts only for its reasons (a push or a request; the
// nightly start, once, however many nights were missed; a fix upstream the watch found; something held and main
// changed), decides only from the watch's and the last check's outputs and git, and ignores whatever an `evaluate`
// output says, as ci/run passes it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { decide, keyTime, latestNightly, nightlyDue, nightlyHour } from "./decide.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const A = "a".repeat(40);
const B = "b".repeat(40);
const HOUR = 3_600_000;
const quiet = { commit: A, lastNightly: "2026-11-11T01:00:00.000Z", releases: [{ held: false }] };

test("timer keys, and the nightly start they make up", () => {
  assert.equal(keyTime("t20261111T0313Z"), Date.parse("2026-11-11T03:13:00Z"));
  assert.equal(keyTime(A), null);
  assert.equal(latestNightly(Date.parse("2026-11-11T00:30:00Z"), 1), Date.parse("2026-11-10T01:00:00Z"));
  assert.equal(latestNightly(Date.parse("2026-11-11T01:00:00Z"), 1), Date.parse("2026-11-11T01:00:00Z"));
  assert.equal(nightlyDue("t20261111T0113Z", 1, "2026-11-10T01:00:00.000Z"), Date.parse("2026-11-11T01:00:00Z"));
  assert.equal(nightlyDue("t20261111T0213Z", 1, "2026-11-11T01:00:00.000Z"), null, "once a night");
  // Three nights missed: the next hour makes up the latest one, once.
  assert.equal(nightlyDue("t20261114T0913Z", 1, "2026-11-11T01:00:00.000Z"), Date.parse("2026-11-14T01:00:00Z"));
  assert.equal(nightlyHour("0"), 0);
  assert.equal(nightlyHour("23"), 23);
  for (const bad of [undefined, "", "24", "-1", "1.5", "one"]) assert.throws(() => nightlyHour(bad), /UTC hour/);
});

test("a full run starts only for its reasons", () => {
  const at = (key, over = {}) => decide({ key, hour: 1, check: quiet, watch: { fix: false }, head: A, ...over });
  assert.deepEqual(at("t20261111T0313Z"), { run: false, reason: "nothing new since the last run" });
  assert.equal(at(B).run, true, "a push to main (the job table's paths filter it)");
  assert.equal(at("r-asked").run, true, "by hand");
  assert.equal(at(`r-replay-${"a".repeat(32)}`).run, true, "no request name is special: there's no replay route");
  assert.match(at("t20261112T0113Z").reason, /^the nightly run of 2026-11-12T01:00/);
  assert.equal(at("t20261111T0313Z", { check: null }).run, true, "no check yet: the nightly run is due");
  assert.match(at("t20261111T0313Z", { watch: { fix: true } }).reason, /a fix upstream/);
  assert.equal(at("t20261111T0313Z", { watch: { fix: "true" } }).run, false, "only a literal true");
  const held = { ...quiet, releases: [{ held: true }] };
  assert.equal(at("t20261111T0313Z", { check: held }).run, false, "held, but main hasn't changed");
  assert.match(at("t20261111T0313Z", { check: held, head: B }).reason, /held, and main has changed/);
  assert.equal(at("t20261111T0313Z", { check: quiet, head: B }).run, false, "main changed, but nothing was held");
});

test("as a command it reads only the watch's and the last check's outputs: an evaluate output saying run changes nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-decide-"));
  try {
    for (const sub of ["report", "evaluate-check@last", "evaluate"]) fs.mkdirSync(path.join(dir, sub));
    fs.writeFileSync(path.join(dir, "report", "watch.json"), JSON.stringify({ fix: false }));
    fs.writeFileSync(path.join(dir, "evaluate-check@last", "held.json"), JSON.stringify(quiet));
    // What hostile code in the evaluate guest could leave: every reason, in every name decide reads.
    for (const name of ["watch.json", "held.json", "decision.json"]) fs.writeFileSync(path.join(dir, "evaluate", name), JSON.stringify({ fix: true, run: true, lastNightly: null, releases: [{ held: true }], commit: "c".repeat(40) }));
    const run = (args) => spawnSync(process.execPath, [path.join(HERE, "decide.mjs"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, CI_NEEDS: dir }, timeout: 10_000 });
    const out = path.join(dir, "decision.json");
    const ran = run(["--key", "t20261111T0313Z", "--nightly-hour", "1", "--report", path.join(dir, "report"), "--check", path.join(dir, "evaluate-check@last"), "--head", A, "--out", out]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), { run: false, reason: "nothing new since the last run" });
    assert.notEqual(run(["--key", "t20261111T0313Z", "--report", "x", "--check", "y", "--head", A, "--out", out]).status, 0, "no nightly start: it refuses");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // And ci/run hands it nothing from evaluate.
  const run = fs.readFileSync(path.join(HERE, "..", "run"), "utf8");
  const call = /node ci\/pipeline\/decide\.mjs[^\n]*(?:\\\n[^\n]*)*/.exec(run)?.[0] ?? "";
  assert.match(call, /--report "\$CI_NEEDS\/report" --check "\$CI_NEEDS\/evaluate-check@last"/);
  assert.doesNotMatch(call, /CI_NEEDS\/evaluate[" /]/);
});

test("a nightly run the watch says is in flight isn't started again; other reasons still run", () => {
  const yesterday = { commit: A, lastNightly: "2026-11-10T01:00:00.000Z", releases: [{ held: false }] };
  assert.equal(decide({ key: "t20261111T0213Z", hour: 1, check: yesterday, watch: { nightlyInFlight: true }, head: A }).run, false);
  assert.equal(decide({ key: "t20261111T0213Z", hour: 1, check: yesterday, watch: { nightlyInFlight: false }, head: A }).run, true);
  assert.match(decide({ key: "t20261111T0213Z", hour: 1, check: yesterday, watch: { nightlyInFlight: true, fix: true }, head: A }).reason, /a fix upstream/);
});

test("holds on releases main's pin is already past are no reason for another run", () => {
  const held = { commit: A, lastNightly: "2026-11-11T01:00:00.000Z", releases: [{ ref: "v0.1.9-nightly.20261111.4490", held: true }] };
  assert.equal(decide({ key: "t20261111T0313Z", hour: 1, check: held, watch: {}, head: B, pinned: "v0.1.9-nightly.20261111.4495" }).run, false);
  assert.equal(decide({ key: "t20261111T0313Z", hour: 1, check: held, watch: {}, head: B, pinned: "v0.1.9-nightly.20261111.4480" }).run, true);
});
