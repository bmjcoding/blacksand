// node --test test/: the supply-chain network gates against a mocked npm:
// bounded HTTP fetches (lib/http.mjs) and 24-hour dependency release-age,
// integrity substitution, and soft advisory notices (lib/gates.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";

import { dependencyAgeGate } from "../lib/gates.mjs";
import { request } from "../lib/http.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-30T12:00:00.000Z");
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const origFetch = globalThis.fetch;
function mockFetch(t, handlers) {
  const calls = [];
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const handler = handlers[String(url)];
    return handler ? handler(init, calls.length) : new Response("not found", { status: 404 });
  };
  return calls;
}

const registry = (name) => `https://registry.npmjs.org/${name.replace("/", "%2f")}`;

test("request retries 5xx and transport errors, and fails fast on other statuses", async (t) => {
  let n = 0;
  mockFetch(t, {
    "https://x.test/flaky": () => (++n === 1 ? json({}, 503) : n === 2 ? Promise.reject(new TypeError("fetch failed")) : json({ ok: true })),
    "https://x.test/bad": () => json({}, 400),
  });
  assert.deepEqual(await request("https://x.test/flaky", { backoffMs: 1 }), { ok: true });
  assert.equal(n, 3);
  const calls = mockFetch(t, { "https://x.test/bad": () => json({}, 400) });
  await assert.rejects(request("https://x.test/bad", { backoffMs: 1 }), /answered 400/);
  assert.equal(calls.length, 1);
  mockFetch(t, {});
  assert.equal(await request("https://x.test/missing", { notFound: "null" }), null);
  await assert.rejects(request("https://x.test/missing"), /answered 404/);
});

test("request honors Retry-After, and gives up when it wouldn't fit the deadline", { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0); // no jitter: the retry is due exactly at Retry-After
  let n = 0;
  const limited = mockFetch(t, { "https://x.test/limited": () => (++n === 1 ? json({}, 429, { "retry-after": "1" }) : json({ ok: true })) });
  const answer = request("https://x.test/limited", { backoffMs: 1 });
  await new Promise((resolve) => setImmediate(resolve)); // the first attempt's promises settle; its retry waits on the timer
  t.mock.timers.tick(999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(limited.length, 1, "no retry before Retry-After");
  t.mock.timers.tick(1);
  assert.deepEqual(await answer, { ok: true });
  assert.equal(limited.length, 2, "the retry at Retry-After succeeded");
  const calls = mockFetch(t, { "https://x.test/later": () => json({}, 429, { "retry-after": "3600" }) });
  await assert.rejects(request("https://x.test/later", { deadlineMs: 10_000 }), /wouldn't fit/);
  assert.equal(calls.length, 1);
});

test("a body that trickles past the deadline is abandoned, and size is capped", async (t) => {
  mockFetch(t, {
    "https://x.test/trickle": () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"partial":'));
          },
        }),
        { status: 200 },
      ),
    "https://x.test/huge": () => new Response("x".repeat(2048), { status: 200 }),
  });
  const started = Date.now();
  await assert.rejects(request("https://x.test/trickle", { timeoutMs: 150, attempts: 2, backoffMs: 1 }), /Timeout|timed out|aborted/i);
  assert.ok(Date.now() - started < 2000, "the deadline covered the body");
  await assert.rejects(request("https://x.test/huge", { as: "text", maxBytes: 1024 }), /over the 1024-byte limit/);
});

test("dependency ages: invalid or missing publish times are unknown, never old", async (t) => {
  mockFetch(t, {
    [registry("trust-dates")]: () =>
      json({
        versions: { "1.0.0": {}, "1.1.0": {}, "1.2.0": {}, "1.3.0": {}, "1.4.0": {} },
        time: { "1.0.0": ago(30), "1.1.0": "not-a-date", "1.2.0": ago(0.5), "1.3.0": "2026-10-01", "1.5.0": ago(30) },
      }),
  });
  const gate = await dependencyAgeGate(["trust-dates@1.0.0"], ["trust-dates@1.1.0", "trust-dates@1.2.0", "trust-dates@1.3.0", "trust-dates@1.4.0", "trust-dates@1.5.0"], { now: NOW });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.unknown, ["trust-dates@1.1.0", "trust-dates@1.3.0", "trust-dates@1.4.0", "trust-dates@1.5.0"]);
  assert.deepEqual(gate.young.map((y) => y.pkg), ["trust-dates@1.2.0"]);
  await assert.rejects(dependencyAgeGate([], [], { minDays: Number.NaN }), /non-negative number/);
});

test("a dependency under a commented packages header is still age-checked, and publisher changes emit soft advisories without blocking", async (t) => {
  const calls = mockFetch(t, {
    [registry("trust-fresh")]: () =>
      json({
        versions: {
          "0.9.0": { _npmUser: { name: "orig" }, dist: { integrity: "sha512-old" } },
          "1.0.0": { _npmUser: { name: "GitHub Actions" }, dist: { integrity: "sha512-test" } },
        },
        time: { "0.9.0": ago(30), "1.0.0": ago(0.5) },
      }),
  });
  const lock = (pkgs) => ["lockfileVersion: '9.0'", "importers:", "  .: {}", "packages: # valid YAML comment", ...pkgs].join("\n");
  const gate = await dependencyAgeGate(
    lock(["  trust-base@1.0.0: {resolution: {integrity: sha512-a}}"]),
    lock(["  trust-base@1.0.0: {resolution: {integrity: sha512-a}}", "  trust-fresh@1.0.0: {resolution: {integrity: sha512-test}}"]),
    { now: NOW },
  );
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.young.map((y) => y.pkg), ["trust-fresh@1.0.0"]);
  assert.equal(calls.length, 1);

  // Same package aged > 24 h passes, reporting the publisher change as a non-blocking advisory.
  mockFetch(t, {
    [registry("trust-aged")]: () =>
      json({
        versions: {
          "0.9.0": { _npmUser: { name: "orig" }, dist: { integrity: "sha512-old" } },
          "1.0.0": { _npmUser: { name: "GitHub Actions" }, dist: { integrity: "sha512-ok" } },
        },
        time: { "0.9.0": ago(30), "1.0.0": ago(2) },
      }),
  });
  const aged = await dependencyAgeGate(
    lock(["  trust-aged@0.9.0: {resolution: {integrity: sha512-old}}"]),
    lock(["  trust-aged@1.0.0: {resolution: {integrity: sha512-ok}}"]),
    { now: NOW },
  );
  assert.equal(aged.ok, true);
  assert.equal(aged.advisories.length, 1);
  assert.match(aged.advisories[0].notes.join(), /new publisher/);
});
