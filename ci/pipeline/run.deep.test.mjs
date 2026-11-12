// ci/run's update pipeline jobs, as a guest runs them, on an hour with no reason for a full run: `evaluate` decides from
// the watch's and the last check's outputs alone and ends at once (an evaluate output saying otherwise changes
// nothing), and `evaluate-check` carries the last check's outputs forward. Deep: runs the real script.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { ROOT } from "./upstreams.mjs";

const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();

function run(job, { needs, env = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-run-"));
  const out = path.join(dir, "out");
  fs.mkdirSync(out);
  for (const [name, files] of Object.entries(needs)) {
    fs.mkdirSync(path.join(dir, "needs", name), { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, "needs", name, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, "needs", name, file), text);
    }
  }
  const started = Date.now();
  const ran = spawnSync("bash", [path.join(ROOT, "ci", "run"), job], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: dir, CI_OUT: out, CI_NEEDS: path.join(dir, "needs"), CI_KEY: "t20261111T0313Z", CI_NIGHTLY_HOUR: "1", ...env } });
  return { ...ran, out, seconds: (Date.now() - started) / 1000, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const checked = { commit: head, lastNightly: "2026-11-11T01:00:00.000Z", releases: [{ held: false }] };

test("evaluate ends at once on an hour with no reason, whatever an evaluate output says", () => {
  const ran = run("evaluate", {
    needs: {
      report: { "watch.json": JSON.stringify({ fix: false }) },
      "evaluate-check@last": { "held.json": JSON.stringify(checked) },
      evaluate: { "watch.json": JSON.stringify({ fix: true }), "held.json": JSON.stringify({ releases: [{ held: true }], lastNightly: null }), "decision.json": JSON.stringify({ run: true }) },
    },
  });
  try {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(fs.readFileSync(path.join(ran.out, "exit"), "utf8").trim(), "skip");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ran.out, "decision.json"), "utf8")), { run: false, reason: "nothing new since the last run" });
    assert.ok(ran.seconds < 30, `it took ${ran.seconds} s`);
    assert.doesNotMatch(ran.stdout + ran.stderr, /pnpm|Installing/);
  } finally {
    ran.cleanup();
  }
});

test("evaluate refuses to decide without the nightly start", () => {
  const ran = run("evaluate", { needs: { report: {}, "evaluate-check@last": {} }, env: { CI_NIGHTLY_HOUR: "" } });
  try {
    assert.notEqual(ran.status, 0);
    assert.match(ran.stderr, /CI_NIGHTLY_HOUR/);
  } finally {
    ran.cleanup();
  }
});

test("evaluate-check carries the last check's outputs forward when there was no full run", () => {
  const ran = run("evaluate-check", { needs: { evaluate: { exit: "skip\n" }, "evaluate-check": { "held.json": JSON.stringify(checked), verdict: "changed\n" } } });
  try {
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ran.out, "held.json"), "utf8")), checked);
    assert.equal(fs.readFileSync(path.join(ran.out, "verdict"), "utf8"), "changed\n");
  } finally {
    ran.cleanup();
  }
});

test("evaluate-check: a missing evaluation result is a failed attempt, never a quiet hour carrying the last success", () => {
  const ran = run("evaluate-check", { needs: { evaluate: {}, "evaluate-check": { "held.json": JSON.stringify(checked), verdict: "unchanged\n" } } });
  try {
    assert.equal(ran.status, 0, ran.stderr);
    const held = JSON.parse(fs.readFileSync(path.join(ran.out, "held.json"), "utf8"));
    assert.equal(held.status, "evaluation-failed");
    assert.deepEqual(held.releases, checked.releases, "the last held list stands");
    assert.equal(fs.readFileSync(path.join(ran.out, "verdict"), "utf8").trim(), "skipped");
  } finally {
    ran.cleanup();
  }
});

test("evaluate-check: a quiet hour carries a checked pin forward as ready/, never as pin/, so the signer isn't asked again", () => {
  const ran = run("evaluate-check", { needs: { evaluate: { exit: "skip\n" }, "evaluate-check": { "held.json": JSON.stringify(checked), verdict: "changed\n", "pin/pin.json": "{}", "pin/main-sha": "x\n" } } });
  try {
    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(fs.existsSync(path.join(ran.out, "ready", "pin.json")));
    assert.ok(!fs.existsSync(path.join(ran.out, "pin")));
  } finally {
    ran.cleanup();
  }
});

test("a quiet evaluate carries the last full run's outputs forward, its exit as ran-exit, through any number of quiet hours", () => {
  const quietHour = (last) => run("evaluate", { needs: { report: { "watch.json": JSON.stringify({ fix: false }) }, "evaluate-check@last": { "held.json": JSON.stringify(checked) }, evaluate: last } });
  const full = { exit: "3\n", "report.md": "every candidate held\n", "metrics.json": "{}\n", "resolved/base.yaml": "lockfile\n", "decision.json": JSON.stringify({ run: true }) };
  const first = quietHour(full);
  try {
    assert.equal(first.status, 0, first.stderr);
    const read = (dir, file) => fs.readFileSync(path.join(dir, file), "utf8");
    assert.equal(read(first.out, "exit"), "skip\n");
    assert.equal(read(first.out, "ran-exit"), "3\n");
    assert.equal(read(first.out, "report.md"), "every candidate held\n");
    assert.equal(read(first.out, "resolved/base.yaml"), "lockfile\n");
    assert.equal(JSON.parse(read(first.out, "decision.json")).run, false, "its own decision, not the carried one");
    // The next quiet hour gets this one's outputs, and still carries the full run.
    const carried = Object.fromEntries(["exit", "ran-exit", "report.md", "metrics.json", "resolved/base.yaml"].map((file) => [file, read(first.out, file)]));
    const second = quietHour(carried);
    try {
      assert.equal(read(second.out, "ran-exit"), "3\n");
      assert.equal(read(second.out, "report.md"), "every candidate held\n");
    } finally {
      second.cleanup();
    }
  } finally {
    first.cleanup();
  }
});

test("evaluate-check: an attempt that left no resolved lockfiles keeps the last check's copy, as it keeps the held list", () => {
  const ran = run("evaluate-check", { needs: { evaluate: {}, "evaluate-check": { "held.json": JSON.stringify(checked), verdict: "unchanged\n", "resolved/base.yaml": "lockfile\n" } } });
  try {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(fs.readFileSync(path.join(ran.out, "resolved/base.yaml"), "utf8"), "lockfile\n");
  } finally {
    ran.cleanup();
  }
});
