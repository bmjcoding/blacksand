// The load test's flood harness (test/flood.ts; cleanup round 2 R5): a lane's failure fails the run at once, before or after the
// startup barrier, even while the work beside it is stalled, and every lane is settled.
// Breaks if: a worker failure waits for the streams to finish (a stalled stream would hide it until the test timeout), or a lane
// keeps calling after the run has failed.

import assert from "node:assert/strict";
import { test } from "node:test";

import { besideFlood } from "./flood.ts";

const options = (call: () => Promise<number>, work: () => Promise<string>) => ({ call, work, refused: (s: number) => s === 403, lanes: 4, startAfter: 16, minRefusals: 40, maxAttempts: 1000 });
const tick = () => new Promise((r) => setImmediate(r));

test("R5 a flood lane failing after the startup barrier fails the run at once, while the work is stalled, and every lane settles", { timeout: 5_000 }, async () => {
  let calls = 0;
  const call = async () => (await tick(), ++calls <= 24 ? 403 : 401);
  let started = false;
  const stalled = () => ((started = true), new Promise<string>(() => {}));
  await assert.rejects(besideFlood(options(call, stalled)), /answered 401, not refused/);
  assert.ok(started, "the failure came after the startup barrier, with the work underway");
  const after = calls;
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls, after, "no lane calls on after the failure");
});

test("R5 a failure before the barrier fails the run without starting the work; a clean flood counts its refusals", { timeout: 5_000 }, async () => {
  let ran = false;
  await assert.rejects(besideFlood(options(async () => (await tick(), 500), async () => ((ran = true), "x"))), /answered 500/);
  assert.equal(ran, false);
  await assert.rejects(besideFlood(options(async () => { await tick(); throw new Error("socket gone"); }, async () => "x")), /socket gone/);
  const ok = await besideFlood(options(async () => (await tick(), 403), async () => (await tick(), "done")));
  assert.equal(ok.result, "done");
  assert.ok(ok.atStart >= 16 && ok.refusals >= 40, JSON.stringify(ok));
});
