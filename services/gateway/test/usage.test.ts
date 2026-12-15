// Usage, quota and plan-limit evidence (S §7.1–§7.3). Protects: the SSE tap
// reads the same events however the stream is split, ignores comments and
// pings, and stops at its bound; usage is merged from its protocol positions
// with no inferred zeros, and a missing operand gives null; the returned
// model comes only from its protocol position; quota rows keep each window as
// named; and only signed plan-window evidence on a 429 can move a Claude
// request to the second login. Breaks if the meters read bytes by regex, add
// zeros, merge windows, or widen the plan-limit test.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  claudePlanLimit, claudeQuota, codexQuota, codexRateLimits, grokQuota, isStale, messagesMeter, normalize, responsesMeter, sseEvents, type SseEvent,
} from "../src/usage.ts";

const AT = "2026-12-12T00:00:00.000Z";

const collect = (chunks: readonly Buffer[], max = 1 << 20) => {
  const events: SseEvent[] = [];
  const tap = sseEvents((e) => events.push(e), max);
  for (const c of chunks) tap.push(c);
  tap.end();
  return { events, overflowed: tap.overflowed };
};

const STREAM = [
  ": a comment\r\n",
  "event: ping\r\ndata: {}\r\n\r\n",
  "event: message_start\ndata: {\"a\":1,\ndata: \"b\":\"é\"}\n\n",
  "id: 7\rretry: 10\revent: x\rdata\r\r",
  ":keepalive\n\n",
  "event: no_data\n\n",
  "data: last\n\n",
  "event: cut\ndata: never finished",
].join("");
const EXPECTED: SseEvent[] = [
  { event: "ping", data: "{}" },
  { event: "message_start", data: "{\"a\":1,\n\"b\":\"é\"}" },
  { event: "x", data: "" },
  { event: null, data: "last" },
];

test("SSE events read the same at every split point and in single bytes, CRLF, LF and CR alike", () => {
  const body = Buffer.from(STREAM, "utf8");
  assert.deepEqual(collect([body]).events, EXPECTED);
  assert.deepEqual(collect([...body].map((_, i) => body.subarray(i, i + 1))).events, EXPECTED, "a multi-byte character split across chunks too");
  for (let i = 1; i < body.length; i++) assert.deepEqual(collect([body.subarray(0, i), body.subarray(i)]).events, EXPECTED, `split at ${i}`);
});

test("an SSE event larger than its bound stops the tap for good; smaller ones before it were seen", () => {
  const big = `data: ok\n\ndata: ${"x".repeat(100)}\n\ndata: after\n\n`;
  const { events, overflowed } = collect([Buffer.from(big)], 64);
  assert.equal(overflowed, true);
  assert.deepEqual(events, [{ event: null, data: "ok" }]);
  assert.equal(collect([Buffer.from(":".repeat(100))], 64).overflowed, true, "comment lines count toward the bound");
});

/** Feeds SSE text through the tap into a meter, parsing each event's data as JSON. */
function metered(meter: ReturnType<typeof messagesMeter>, sse: string) {
  const tap = sseEvents((e) => meter.event(e.event, JSON.parse(e.data)), 1 << 16);
  tap.push(Buffer.from(sse));
  tap.end();
  return meter;
}
const sse = (events: [string, unknown][]) => events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

test("Messages usage merges the latest present value per field; input total adds cache read and creation", () => {
  const m = metered(messagesMeter(), sse([
    ["message_start", { type: "message_start", message: { model: "demo-model", usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 0 }, output_tokens: 1, service_tier: "standard" } } }],
    ["ping", { type: "ping" }],
    ["content_block_delta", { type: "content_block_delta", delta: { type: "text_delta", text: "\"model\":\"spoofed-model\"" } }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 50 } }],
    ["message_delta", { type: "message_delta", delta: {}, usage: { output_tokens: 80, input_tokens: 10 } }],
    ["message_stop", { type: "message_stop" }],
  ]));
  assert.equal(m.model(), "demo-model", "the model from message_start, never text in the stream");
  assert.equal(m.stop(), "tool_use");
  assert.deepEqual(m.usage(), { basis: "messages", native: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 0 }, output_tokens: 80 } });
  assert.deepEqual(normalize(m.usage()), { inputTotal: 17, uncachedInput: 10, cacheRead: 5, cacheWrite: 2, output: 80, reasoning: null });
});

test("missing counters stay missing: a sparse stream gives nulls, not zeros, and no usage at all is null", () => {
  const sparse = metered(messagesMeter(), sse([["message_start", { message: { usage: { input_tokens: 10 } } }], ["message_delta", { usage: { output_tokens: 3 } }]]));
  assert.deepEqual(normalize(sparse.usage()), { inputTotal: null, uncachedInput: 10, cacheRead: null, cacheWrite: null, output: 3, reasoning: null });
  const none = metered(messagesMeter(), sse([["message_start", { message: { model: "demo-model" } }], ["message_stop", {}]]));
  assert.equal(none.usage(), null);
  assert.deepEqual(normalize(null), { inputTotal: null, uncachedInput: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null });
  assert.deepEqual(normalize({ basis: "cloudcode", native: { promptTokenCount: 3 } }).inputTotal, null, "Cloud Code waits for capture");
});

test("Messages JSON replies meter from usage and model; an error reply stops as error", () => {
  const m = messagesMeter();
  m.json({ type: "message", model: "demo-model", stop_reason: "end_turn", usage: { input_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 9 } });
  assert.equal(m.model(), "demo-model");
  assert.equal(m.stop(), "end_turn");
  assert.equal(normalize(m.usage()).inputTotal, 4);
  const e = messagesMeter();
  e.json({ type: "error", error: { type: "overloaded_error", message: "x" } });
  assert.equal(e.stop(), "error");
  assert.equal(e.usage(), null);
});

test("Responses usage is inclusive: uncached is input minus cached, reasoning is within output, Grok cost ticks are kept", () => {
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 130, cost_in_usd_ticks: 123456 };
  const m = metered(responsesMeter(), sse([
    ["response.created", { type: "response.created", response: { model: "demo-model", status: "in_progress" } }],
    ["response.output_text.delta", { type: "response.output_text.delta", delta: "{\"model\":\"spoofed\"}" }],
    ["response.completed", { type: "response.completed", response: { model: "demo-model", status: "completed", usage } }],
  ]));
  assert.equal(m.model(), "demo-model");
  assert.equal(m.stop(), "completed");
  assert.deepEqual(m.usage(), { basis: "responses", native: usage });
  assert.deepEqual(normalize(m.usage()), { inputTotal: 100, uncachedInput: 60, cacheRead: 40, cacheWrite: null, output: 30, reasoning: 10 });
  const incomplete = metered(responsesMeter(), sse([["response.incomplete", { response: { status: "incomplete", usage: { input_tokens: 5, output_tokens: 1 } } }]]));
  assert.deepEqual(normalize(incomplete.usage()), { inputTotal: 5, uncachedInput: null, cacheRead: null, cacheWrite: null, output: 1, reasoning: null });
  const unfinished = metered(responsesMeter(), sse([["response.created", { response: { model: "demo-model" } }], ["response.in_progress", { response: { usage: { input_tokens: 9 } } }]]));
  assert.equal(unfinished.usage(), null, "usage only from the terminal event");
  const json = responsesMeter();
  json.json({ model: "demo-model", status: "completed", usage: { input_tokens: 2, output_tokens: 1 } });
  assert.equal(normalize(json.usage()).output, 1);
});

test("only plain numeric usage fields are kept, nested one level and bounded", () => {
  const m = messagesMeter();
  const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`field_${i}`, i]));
  m.json({ usage: { ...wide, text: "x", negative: -1, fraction: 0.5, "Bad-Name": 1, deep: { a: { b: 1 }, ok: 2 } } });
  const native = m.usage()!.native;
  assert.equal(Object.keys(native).length, 32);
  assert.equal(Object.hasOwn(native, "text") || Object.hasOwn(native, "negative") || Object.hasOwn(native, "fraction") || Object.hasOwn(native, "Bad-Name"), false);
});

// ---- quota ----

test("Claude's unified headers become one row per named window, plus overall, representative claim and overage", () => {
  const rows = claudeQuota({
    "anthropic-ratelimit-unified-5h-status": "allowed", "anthropic-ratelimit-unified-5h-utilization": "0.42", "anthropic-ratelimit-unified-5h-reset": "1797000000",
    "anthropic-ratelimit-unified-7d-utilization": "0.9", "anthropic-ratelimit-unified-7d_oi-status": "allowed_warning",
    "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-overage-status": "rejected", "anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
  }, AT);
  assert.deepEqual(rows.map((r) => [r.window, r.status, r.value, r.unit, r.class, r.resetAt]), [
    ["5h", "window", 0.42, "fraction", "allowed", new Date(1797000000 * 1000).toISOString()],
    ["7d", "window", 0.9, "fraction", null, null],
    ["7d_oi", "window", null, null, "allowed_warning", null],
    ["unified", "window", null, null, "allowed", null],
    ["representative-claim", "window", null, null, "five_hour", null],
    ["overage", "overage", null, null, "rejected", null],
  ]);
  assert.ok(rows.every((r) => r.mode === "passive" && r.observedAt === AT));
  assert.deepEqual(claudeQuota({ "content-type": "application/json" }, AT), [], "nothing observed is nothing, not zero");
});

test("Codex headers keep primary, secondary and named families as sent, credits when both flags are present, and a usage-limit 429 as exhausted", () => {
  const headers = {
    "x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "1797000000",
    "x-codex-secondary-used-percent": "40", "x-codex-secondary-window-minutes": "10080",
    "x-gpt-spark-primary-used-percent": "3", "x-gpt-spark-limit-name": "Spark",
    "x-codex-active-limit": "codex", "x-codex-credits-has-credits": "true", "x-codex-credits-unlimited": "false", "x-codex-credits-balance": "17",
  };
  const rows = codexQuota(headers, AT);
  assert.deepEqual(rows.map((r) => [r.window, r.status, r.value, r.unit, r.durationSeconds, r.class]), [
    ["primary", "window", 12.5, "percent", 18000, null],
    ["secondary", "window", 40, "percent", 604800, null],
    ["gpt-spark:primary", "window", 3, "percent", null, "Spark"],
    ["active", "window", null, null, null, "codex"],
    ["credits", "credit", 17, "credits", null, "has-credits"],
  ]);
  assert.equal(codexQuota({ "x-codex-credits-has-credits": "true" }, AT).length, 0, "one credit flag alone builds no credit row");
  const error = { error: { type: "usage_limit_reached", resets_at: 1797000000 } };
  const exhausted = codexQuota({}, AT, error, 429);
  assert.deepEqual(exhausted.map((r) => [r.window, r.status, r.resetRaw, r.resetUnit]), [["usage_limit", "exhausted", "1797000000", "unix-seconds"]]);
  assert.deepEqual(codexQuota({}, AT, error, 200), [], "only a 429 is exhaustion");
  assert.deepEqual(codexQuota({}, AT, { error: { type: "usage_not_included" } }, 429), []);
});

test("Codex rate-limit events read their JSON positions", () => {
  const rows = codexRateLimits({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 5, window_minutes: 300, reset_at: 1797000000 } }, credits: { has_credits: false, unlimited: true }, limit_name: "codex" }, AT);
  assert.deepEqual(rows.map((r) => [r.window, r.value, r.durationSeconds, r.class]), [["primary", 5, 18000, "codex"], ["credits", null, null, "unlimited"]]);
  assert.deepEqual(codexRateLimits({ type: "other" }, AT), []);
});

test("Grok's Retry-After is retry advice in whole seconds, nothing more", () => {
  assert.deepEqual(grokQuota({ "retry-after": "30" }, AT).map((r) => [r.status, r.retrySeconds, r.resetAt]), [["throttle", 30, null]]);
  assert.deepEqual(grokQuota({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }, AT), []);
  assert.deepEqual(grokQuota({}, AT), []);
});

test("an observation whose reset has passed is stale; one with no reset never is", () => {
  const [row] = claudeQuota({ "anthropic-ratelimit-unified-5h-utilization": "1", "anthropic-ratelimit-unified-5h-reset": "1797000000" }, AT);
  assert.equal(isStale(row!, 1797000000 * 1000 - 1), false);
  assert.equal(isStale(row!, 1797000000 * 1000), true);
  const [bare] = claudeQuota({ "anthropic-ratelimit-unified-5h-utilization": "1" }, AT);
  assert.equal(isStale(bare!, Number.MAX_SAFE_INTEGER), false);
});

// ---- the Claude plan-limit move (S §7.3) ----

const CLAIMS = [{ claim: "five_hour", models: ["demo-model"] }, { claim: "seven_day", models: ["demo-model"] }, { claim: "overage", models: ["demo-model"] }];
const RATE_LIMIT = Buffer.from(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }));
const claim = (c: string) => ({ "anthropic-ratelimit-unified-representative-claim": c });

test("plan-limit evidence: one signed claim at a time moves, for its listed models only", () => {
  for (const c of ["five_hour", "seven_day"]) {
    assert.equal(claudePlanLimit(429, claim(c), RATE_LIMIT, "demo-model", CLAIMS, 65536), true, c);
    assert.equal(claudePlanLimit(429, claim(c), RATE_LIMIT, "other-model", CLAIMS, 65536), false, `${c} for an unlisted model`);
  }
  assert.equal(claudePlanLimit(429, claim("seven_day_opus"), RATE_LIMIT, "demo-model", CLAIMS, 65536), false, "an unsigned claim");
});

test("plan-limit evidence: a bare 429, overage, retry hints, rejected-on-2xx and other errors never move", () => {
  const no = (status: number, headers: Record<string, string | string[]>, body: Buffer, why: string) => assert.equal(claudePlanLimit(status, headers, body, "demo-model", CLAIMS, 65536), false, why);
  no(429, {}, Buffer.alloc(0), "a bare 429");
  no(429, {}, RATE_LIMIT, "a 429 without a representative claim");
  no(429, { "retry-after": "30" }, RATE_LIMIT, "a retry hint alone");
  no(429, claim("overage"), RATE_LIMIT, "the overage claim, even if listed");
  no(200, { ...claim("five_hour"), "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-overage-status": "allowed" }, Buffer.from("{}"), "rejected with overage on a 200");
  no(429, { ...claim("five_hour"), "anthropic-ratelimit-unified-5h-utilization": "1.0" }, Buffer.from("{}"), "utilization alone");
  no(429, { "anthropic-ratelimit-unified-representative-claim": ["five_hour", "five_hour"] }, RATE_LIMIT, "a repeated claim header");
  for (const type of ["invalid_request_error", "permission_error", "authentication_error", "overloaded_error", "api_error"]) {
    no(429, claim("five_hour"), Buffer.from(JSON.stringify({ type: "error", error: { type } })), type);
  }
  no(429, claim("five_hour"), Buffer.from(JSON.stringify({ error: { type: "rate_limit_error" } })), "not the Anthropic error shape");
  no(429, claim("five_hour"), Buffer.from("{not json"), "malformed");
  assert.equal(claudePlanLimit(429, claim("five_hour"), Buffer.concat([RATE_LIMIT, Buffer.alloc(100, 0x20)]), "demo-model", CLAIMS, 65536), true, "whitespace around the error object still parses");
  assert.equal(claudePlanLimit(429, claim("five_hour"), RATE_LIMIT, "demo-model", CLAIMS, RATE_LIMIT.length - 1), false, "oversized");
  no(429, claim("five_hour"), Buffer.from([0xff, 0xfe]), "not UTF-8");
});

// Protects (round 2 F1, N6, item 6): one SSE parser emits each frame's exact bytes with its parsed event: any two line endings
// end a frame (\n\r\n included), multi-line data is joined, and the frames concatenate back to the exact input.
test("sseEvents hands back exact frames with their events, at any boundary and any split", () => {
  const input = Buffer.from('event: a\ndata: {"type":\ndata: "message_stop"}\n\r\n: ping\r\n\r\ndata: {"delta":{"type":"error"},"type":"content_block_delta"}\r\rtail');
  for (let split = 0; split <= input.length; split++) {
    const frames: { raw: string; event: { event: string | null; data: string } | null }[] = [];
    const tap = sseEvents(() => {}, 1 << 20, (raw, event) => frames.push({ raw: raw.toString(), event }));
    tap.push(input.subarray(0, split));
    tap.push(input.subarray(split));
    const rest = tap.rest().toString();
    assert.equal(frames.map((f) => f.raw).join("") + rest, input.toString(), `split ${split}`);
    assert.equal(frames.length, 3, `split ${split}`);
    assert.deepEqual(frames[0]!.event, { event: "a", data: '{"type":\n"message_stop"}' });
    assert.equal(frames[1]!.event, null);
    assert.equal(rest, "tail");
  }
});
