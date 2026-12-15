// Records without self-DoS (spec §8.2, §10 bullet 7): eight live streams beside a killed run that floods the gateway.
//
// Deep tier: real wall time, real fsync on this machine's disk, hundreds of requests. Run it on the target disk (the Builder's)
// to measure there; elsewhere it is development evidence only.
// Protects: other runs complete while a killed run floods (the flood is refusing before they start and until they all end, by
// count, never by wall time); the flood writes a bounded number of lines; the kill is durable; record accepts stay within the
// policy's p95 target. Breaks if: refusals of a killed run each write a line, or a flood starves streams.

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { request as httpRequest } from "node:http";

import { UA, messagesStream, startStack, type Stack } from "./stack.ts";

let stack: Stack | null = null;
after(async () => stack?.close());

test("eight streams finish beside a flooding killed run, with bounded denies, a durable kill and p95 accept on target", { timeout: 120_000 }, async () => {
  stack = await startStack({
    handler: (_q, res) => {
      // A slow stream: a few events spaced out, as a model answers.
      setTimeout(() => messagesStream(res, { text: "x".repeat(2048) }), 30);
    },
    mutate: (p) => {
      Object.assign(p.principals.lab.limits, { calls: 100_000, modelCalls: 100_000, connections: 16, inflight: 16 });
      Object.assign(p.capacity, { perSource: 128, connections: 512 });
    },
    logins: 1,
  });
  const s = stack;
  const records = s.gateway.gw.records;
  // Only accept lines are timed (S §8.2 load target): ends, budgets and denials are not accepts.
  const timings: number[] = [];
  const append = records.append.bind(records);
  records.append = (input) => {
    const t = performance.now();
    try {
      return append(input);
    } finally {
      if (input.event === "accept") timings.push(performance.now() - t);
    }
  };
  /** One streamed call: time to the first body byte, and whether the stream reached its terminal frame. */
  const port = Number(new URL(s.data).port);
  const streamed = (runKey: string): Promise<{ status: number; firstByteMs: number; complete: boolean }> => new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: "demo-model", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] });
    const t = performance.now();
    const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/anthropic/v1/messages?beta=true", headers: { authorization: `Bearer ${runKey}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": UA, "content-length": String(Buffer.byteLength(body)) } }, (res) => {
      let first = 0;
      let text = "";
      res.on("data", (c: Buffer) => {
        first ||= performance.now() - t;
        text += c.toString("utf8");
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, firstByteMs: first, complete: text.includes("message_stop") }));
      res.on("error", () => resolve({ status: res.statusCode ?? 0, firstByteMs: first, complete: false }));
    });
    req.on("error", reject);
    req.end(body);
  });

  const killed = await s.admit();
  const runs = await Promise.all(Array.from({ length: 8 }, () => s.admit()));
  assert.equal((await s.control("POST", `/control/v1/runs/${killed.runId}/kill`)).status, 200);
  const headBefore = records.head.seq;

  // The flood is counted, not timed (L1, Node 26 rerun): it is already refusing before the streams start, it runs until they
  // have all finished, and it reaches MIN_REFUSALS whatever the machine's speed. It cannot hang (A3/N6): any answer but a
  // refusal (403, or a reset under load) or a lane's exception fails the test at once, attempts are bounded, and so is the test.
  const MIN_REFUSALS = 100;
  const MAX_ATTEMPTS = 50_000;
  let flooding = true;
  let stop = false;
  let denied = 0;
  let attempts = 0;
  let underway!: () => void;
  const started = new Promise<void>((r) => (underway = r));
  const flood = Promise.all(Array.from({ length: 16 }, async () => {
    while (!stop && (flooding || denied < MIN_REFUSALS)) {
      if (++attempts > MAX_ATTEMPTS) throw new Error(`the flood made ${MAX_ATTEMPTS} attempts without finishing (${denied} refusals)`);
      const r = await s.messages(killed.runKey);
      if (r.status !== 403 && r.status !== 0) throw new Error(`the killed run's call was answered ${r.status}, not refused`);
      denied++;
      if (denied >= 16) underway();
    }
  }));
  const firstBytes: number[] = [];
  let deniedAtStart = 0;
  let deniedAtEnd = 0;
  let streams: boolean[][] = [];
  let failed = false;
  try {
    await Promise.race([started, flood]);
    deniedAtStart = denied;
    streams = await Promise.all(runs.map(async (run) => {
      const out = [];
      for (let i = 0; i < 5; i++) {
        const r = await streamed(run.runKey);
        firstBytes.push(r.firstByteMs);
        out.push(r.status === 200 && r.complete);
      }
      return out;
    }));
    deniedAtEnd = denied;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    flooding = false;
    if (failed) {
      stop = true;
      await flood.catch(() => {});
    }
  }
  await flood;

  assert.ok(streams.flat().every(Boolean), "every other run's stream completes through its terminal frame");
  assert.ok(deniedAtEnd > deniedAtStart, `the flood ran while the streams did (${deniedAtStart} → ${deniedAtEnd} refusals)`);
  assert.ok(denied >= MIN_REFUSALS, `the flood ran (${denied} refusals)`);
  // The killed run's refusals write nothing: only the eight runs' 40 calls (accept + end + budget blocks) were added.
  const added = records.head.seq - headBefore;
  assert.ok(added <= 40 * 2 + 8 * 10, `bounded lines while flooding (${added})`);
  const status = await s.control("GET", `/control/v1/sessions/${killed.sessionId}/status`);
  assert.ok(status.json.killedRuns.some((k: { id: string }) => k.id === killed.runId), "the kill is durable in the journal");
  timings.sort((a, b) => a - b);
  const p95 = timings[Math.floor(timings.length * 0.95)] ?? 0;
  const target = s.gateway.gw.policy.records.acceptP95Ms;
  firstBytes.sort((a, b) => a - b);
  console.log(`accept p95 ${p95.toFixed(2)} ms over ${timings.length} accepts (target ${target}), first byte p50 ${firstBytes[Math.floor(firstBytes.length / 2)]!.toFixed(1)} ms, refusals ${denied}, lines ${added}`);
  assert.ok(p95 <= target, `p95 accept ${p95.toFixed(2)} ms within ${target} ms`);
});
