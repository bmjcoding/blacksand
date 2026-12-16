// The native relay end to end on real sockets (spec §5, §6.1, §6.3, §7.1, §7.3, §10 bullets 1, 3, 5): the whole gateway, a TLS
// stand-in for the vendor, two Claude logins and a credit key.
// Breaks if: a run key or local carrier reaches the vendor; a request moves to login B without positive plan-limit evidence on
// that attempt; a known limit is not skipped; the credit attempt happens with a switch off; a reply spelling a login is
// released; or the gateway calls the vendor before anything asks it to.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { request as httpRequest } from "node:http";

import { limitReset, terminalKind } from "../src/native.ts";
import { CREDIT_KEY, SETUP_A, SETUP_B, UA, call, messagesStream, planLimit, startStack, type Stack } from "./stack.ts";

let stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.map((s) => s.close()));
  stacks = [];
});
const start = async (o: Parameters<typeof startStack>[0]): Promise<Stack> => {
  const s = await startStack(o);
  stacks.push(s);
  return s;
};
const bearerOf = (s: Stack, i: number): string | undefined => s.vendor.requests[i]?.headers.authorization as string | undefined;

test("A succeeds: the login is swapped in, the carrier and caller identity never leave, usage is metered and recorded", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res, { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25" } }) });
  assert.equal(s.vendor.requests.length, 0, "no vendor call before a request asks for one");
  const run = await s.admit();
  const r = await s.messages(run.runKey, { body: { model: "demo-model", max_tokens: 100, stream: true, metadata: { user_id: "user_123" }, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(r.status, 200);
  assert.match(r.body, /message_stop/);
  assert.equal(s.vendor.requests.length, 1);
  const sent = s.vendor.requests[0]!;
  assert.equal(sent.headers.authorization, `Bearer ${SETUP_A}`);
  assert.ok(!JSON.stringify(sent).includes(run.runKey), "the run key never reaches the vendor");
  assert.ok(!sent.body.includes("user_123"), "a caller user id never reaches the vendor");
  assert.equal(sent.headers["accept-encoding"], "identity");
  assert.equal(sent.headers["anthropic-beta"], "oauth-2025-04-20");
  const usage = await s.control("GET", `/control/v1/sessions/${run.sessionId}/usage?limit=10`);
  const end = usage.json.usage.find((u: { kind: string }) => u.kind === "call");
  assert.equal(end.result, "ok");
  assert.equal(end.usage.native.output_tokens, 5);
  const records = await s.control("GET", `/control/v1/sessions/${run.sessionId}/records?limit=100`);
  assert.ok(records.json.records.every((r: Record<string, unknown>) => r.keyHash === undefined && r.payload === undefined), "private digests stay out of queries");
  assert.ok(!JSON.stringify(records.json).includes(SETUP_A));
});

test("A limit, B success: one move, on positive plan-limit evidence only; both attempts share one request id", async () => {
  const s = await start({ handler: (_q, res, i) => (i === 1 ? planLimit(res, "five_hour", Date.now()) : messagesStream(res)) });
  const run = await s.admit();
  const r = await s.messages(run.runKey);
  assert.equal(r.status, 200);
  assert.deepEqual([bearerOf(s, 0), bearerOf(s, 1)], [`Bearer ${SETUP_A}`, `Bearer ${SETUP_B}`]);
  const records = (await s.control("GET", `/control/v1/sessions/${run.sessionId}/records?limit=100`)).json.records.filter((x: { kind: string }) => x.kind === "call");
  assert.deepEqual(records.map((x: { event: string; result?: string; label: string }) => `${x.event}:${x.label}:${x.result ?? ""}`), ["accept:ultra-a:", "end:ultra-a:limit", "accept:ultra-b:", "end:ultra-b:ok"]);
  assert.equal(new Set(records.map((x: { requestId: string }) => x.requestId)).size, 1);
});

test("double limit with the switch off: B's limit returns; the next request skips A; one call each when B limits again", async () => {
  const s = await start({ handler: (_q, res) => planLimit(res, "five_hour", Date.now()), credit: { enabled: false } });
  const run = await s.admit();
  const first = await s.messages(run.runKey);
  assert.equal(first.status, 429);
  assert.equal(s.vendor.requests.length, 2);
  assert.ok(s.vendor.requests.every((q) => q.path === "/v1/messages?beta=true"), "zero requests to the credit operation with the switch off");
  const second = await s.messages(run.runKey);
  assert.equal(second.status, 429);
  assert.deepEqual([bearerOf(s, 2), bearerOf(s, 3)], [`Bearer ${SETUP_B}`, `Bearer ${SETUP_A}`], "A's future reset is skipped first");
  assert.equal(s.vendor.requests.length, 4);
});

test("double limit with every switch on: exactly one credit attempt, with the key, the same body and no OAuth beta", async () => {
  const s = await start({ handler: (q, res) => (q.path === "/v1/messages" ? messagesStream(res) : planLimit(res, "seven_day", Date.now())), credit: { enabled: true } });
  const run = await s.admit();
  const r = await s.messages(run.runKey);
  assert.equal(r.status, 200);
  assert.equal(s.vendor.requests.length, 3);
  const credit = s.vendor.requests[2]!;
  assert.equal(credit.path, "/v1/messages");
  assert.equal(credit.headers["x-api-key"], CREDIT_KEY);
  assert.equal(credit.headers.authorization, undefined);
  assert.equal(credit.headers["anthropic-beta"], undefined);
  assert.equal(credit.body, s.vendor.requests[0]!.body);
  const accepts = (await s.control("GET", `/control/v1/sessions/${run.sessionId}/records?limit=100`)).json.records.filter((x: { kind: string; event: string }) => x.kind === "call" && x.event === "accept");
  assert.equal(accepts[2].billing, "credit:anthropic");
  assert.deepEqual(accepts[2].sources, [accepts[0].id, accepts[1].id]);
});

test("only signed plan-window rows move: a bare 429, the overage claim, an unlisted claim, a refusal and a 2xx never do", async () => {
  const cases: [string, (res: import("node:http").ServerResponse) => void, number][] = [
    ["bare 429", (res) => res.writeHead(429, { "content-type": "application/json" }).end('{"type":"error","error":{"type":"rate_limit_error","message":"x"}}'), 429],
    ["overage claim", (res) => planLimit(res, "overage", Date.now()), 429],
    ["unlisted claim", (res) => planLimit(res, "opus_weekly", Date.now()), 429],
    ["refusal beside a limit hint", (res) => res.writeHead(403, { "content-type": "application/json", "anthropic-ratelimit-unified-representative-claim": "five_hour" }).end('{"type":"error","error":{"type":"permission_error","message":"x"}}'), 403],
    ["rejected with overage on a 200", (res) => messagesStream(res, { headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-overage-status": "allowed" } }), 200],
  ];
  for (const [name, answer, status] of cases) {
    const s = await start({ handler: (_q, res) => answer(res) });
    const run = await s.admit();
    const r = await s.messages(run.runKey);
    assert.equal(r.status, status, name);
    assert.equal(s.vendor.requests.length, 1, `${name}: zero subsequent attempts`);
  }
});

test("one login: no move and no credit attempt", async () => {
  const s = await start({ handler: (_q, res) => planLimit(res, "five_hour", Date.now()), logins: 1 });
  const run = await s.admit();
  assert.equal((await s.messages(run.runKey)).status, 429);
  assert.equal(s.vendor.requests.length, 1);
});

test("a reply that spells a login is never released, in the headers or across chunks of a stream", async () => {
  const half = SETUP_A.length / 2;
  const s = await start({
    handler: (q, res, i) => {
      if (i === 1) return void res.writeHead(200, { "content-type": "application/json", "request-id": SETUP_A }).end("{}");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: {"echo":"${SETUP_A.slice(0, half)}`);
      setTimeout(() => res.end(`${SETUP_A.slice(half)}"}\n\n`), 5);
      void q;
    },
    mutate: (p) => (p.providers.anthropic.routes.messages.return = [...p.providers.anthropic.routes.messages.return]),
    logins: 1,
  });
  const run = await s.admit();
  const headerEcho = await s.messages(run.runKey);
  assert.equal(headerEcho.status, 502);
  assert.equal(headerEcho.headers["x-blacksand-refusal"], "secret_in_response");
  const streamEcho = await s.messages(run.runKey);
  assert.ok(!streamEcho.body.includes(SETUP_A), "the completing byte is never released");
});

test("local refusals reach no vendor: Origin, coded body, bad carrier, unknown route, invalid output cap, provider tools", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res) });
  const run = await s.admit();
  const port = Number(new URL(s.data).port);
  const refused = async (r: { status: number; headers: Record<string, unknown> }, status: number, code: string) => {
    assert.equal(r.status, status, code);
    assert.equal(r.headers["x-blacksand-refusal"], code);
  };
  await refused(await s.messages(run.runKey, { headers: { origin: "https://example.com" } }), 403, "origin_forbidden");
  await refused(await s.messages(run.runKey, { headers: { "content-encoding": "gzip" } }), 415, "encoded_request");
  await refused(await s.messages("0".repeat(64)), 401, "run_unknown");
  await refused(await s.messages(`${run.runKey}x`), 401, "unauthorized");
  await refused(await s.messages(run.runKey, { body: { model: "demo-model", max_tokens: 0, messages: [] } }), 400, "invalid_output_cap");
  await refused(await s.messages(run.runKey, { body: { model: "demo-model", max_tokens: 10, messages: [], tools: [{ type: "web_search_20250305", name: "web_search" }] } }), 403, "provider-tool");
  await refused(await s.messages(run.runKey, { body: { model: "other-model", max_tokens: 10, messages: [] } }), 403, "policy_denied");
  // An oversized body: the refusal itself reaches the caller (the rest of the body is discarded, not read).
  await refused(await s.messages(run.runKey, { body: { model: "demo-model", max_tokens: 10, messages: [{ role: "user", content: "x".repeat(1_100_000) }] } }), 413, "payload_too_large");
  await refused(await call(port, "GET", "/anthropic/v1/messages?beta=true", {}), 405, "method_not_allowed");
  await refused(await call(port, "POST", "/nowhere", {}), 404, "not_found");
  assert.equal(s.vendor.requests.length, 0, "denied dispatch reaches no upstream");
  const health = await call(port, "GET", "/healthz", {});
  assert.deepEqual(JSON.parse(health.body), { status: "ok", records: "ok", guards: 1 });
});

test("a kill cuts an open stream and refuses the next call; DELETE freezes a receipt with every line of the run", async () => {
  let release: (() => void) | null = null;
  const s = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: {"type":"message_start","message":{"model":"demo-model","usage":{"input_tokens":1}}}\n\n`);
      release = () => res.end();
    },
    logins: 1,
  });
  const run = await s.admit();
  const open = s.messages(run.runKey);
  while (!release) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await s.control("POST", `/control/v1/runs/${run.runId}/kill`)).status, 200);
  const cut = await open;
  assert.ok(!cut.body.includes("message_stop"));
  assert.equal((await s.messages(run.runKey)).status, 403);
  (release as () => void)();
  const closed = await s.control("DELETE", `/control/v1/runs/${run.runId}`);
  assert.equal(closed.status, 200);
  const page = await s.control("GET", `/control/v1/runs/${run.runId}/receipt?limit=500`);
  assert.equal(page.json.lines.length, closed.json.receipt.rows);
  const results = page.json.lines.map((l: string) => JSON.parse(l)).filter((x: { kind: string; event: string }) => x.kind === "call" && x.event === "end").map((x: { result: string }) => x.result);
  assert.deepEqual(results, ["killed"]);
});

// ---- Round 1 review fixes ----

const callEnds = (s: Stack): Record<string, unknown>[] => [...s.gateway.gw.records.replay()].map((x) => x.record as Record<string, unknown>).filter((r) => r.kind === "call" && r.event === "end");

/** Read a streamed reply chunk by chunk, calling `seen` with everything received so far. */
function stream(s: Stack, runKey: string, seen: (text: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const port = Number(new URL(s.data).port);
    const body = JSON.stringify({ model: "demo-model", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] });
    const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/anthropic/v1/messages?beta=true", headers: { authorization: `Bearer ${runKey}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": UA, "content-length": String(Buffer.byteLength(body)) } }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        text += c.toString("utf8");
        seen(text);
      });
      res.on("end", () => resolve(text));
      res.on("error", () => resolve(text));
    });
    req.on("error", reject);
    req.end(body);
  });
}

// Protects (review A2, item 13): earlier frames stream promptly; the terminal frame reaches the caller only after the end line
// is durable. Breaks if: a sparse event waits for the next chunk, or `message_stop` arrives before the record says ok.
test("streams: frames go out promptly; the terminal frame waits for the end line", async () => {
  // Ordering, not wall time: the stand-in sends `message_stop` only once the caller has received `message_start`. A gateway
  // that held an earlier frame back would never let that happen, and the test fails at its 5 s bound instead of on a race.
  let clientHasStart: () => void = () => {};
  const started = new Promise<void>((resolve) => (clientHasStart = resolve));
  const s = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: {"type":"message_start","message":{"model":"demo-model","usage":{"input_tokens":1,"output_tokens":1}}}\n\n`);
      void started.then(() => {
        res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
        setTimeout(() => res.write(": keepalive\n\n"), 5);
        setTimeout(() => res.end(), 15);
      });
    },
    logins: 1,
  });
  const run = await s.admit();
  let stopSeenWithEnd: boolean | null = null;
  let boundFired = false;
  const bound = setTimeout(() => ((boundFired = true), clientHasStart()), 5_000);
  let startedEarly = false;
  await stream(s, run.runKey, (text) => {
    if (!startedEarly && text.includes("message_start")) {
      startedEarly = true;
      clearTimeout(bound);
      clientHasStart();
    }
    if (stopSeenWithEnd === null && text.includes("message_stop")) stopSeenWithEnd = callEnds(s).length === 1;
  });
  clearTimeout(bound);
  assert.equal(startedEarly && !boundFired, true, "message_start reached the caller before the vendor sent anything more");
  assert.equal(stopSeenWithEnd, true, "the end line was durable before the terminal frame arrived");
});

// Protects (review A14, item 22): a 200 stream that carries only an error event is recorded as an error.
test("a 2xx stream with an error event is recorded as error", async () => {
  const s = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n`);
    },
    logins: 1,
  });
  const run = await s.admit();
  await s.messages(run.runKey);
  assert.deepEqual(callEnds(s).map((e) => e.result), ["error"]);
});

// Protects (review A12, N5, item 16): once login B is accepted, B's own outcome is final.
test("after a move, B's failure is the answer: a secret echo and a kill are not hidden behind A's limit", async () => {
  const s = await start({
    handler: (_q, res, i) => {
      if (i === 1) return planLimit(res, "five_hour", Date.now());
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ echo: SETUP_B }));
    },
  });
  const run = await s.admit();
  const r = await s.messages(run.runKey);
  assert.equal(r.status, 502);
  assert.equal(r.headers["x-blacksand-refusal"], "secret_in_response");
});

// Protects (review A7, N5, item 15): the credit attempt is revalidated under the credit route's pass list; with a held login's
// generation changed meanwhile, B's limit stands and no credit request is sent.
test("credit attempt: the credit route's own pass list; a changed generation keeps B's limit", async () => {
  const t = await start({
    handler: (q, res) => (q.path === "/v1/messages" ? messagesStream(res) : planLimit(res, "five_hour", Date.now())),
    credit: { enabled: true, pass: ["content-type"] },
  });
  const run = await t.admit();
  assert.equal((await t.messages(run.runKey)).status, 200);
  const credit = t.vendor.requests[2]!;
  assert.equal(credit.headers["user-agent"], undefined, "only the credit route's pass list");
  assert.equal(credit.headers["anthropic-version"], undefined);
  // A held login's generation moves between its limit and the credit decision: B's limit stands.
  const u = await start({
    handler: (q, res, i) => {
      if (i === 2) {
        void u.admin("POST", "/admin/v1/providers/anthropic/credentials/ultra-a/suspend", {}).then(() => planLimit(res, "five_hour", Date.now()));
        return;
      }
      if (q.path === "/v1/messages") return messagesStream(res);
      planLimit(res, "five_hour", Date.now());
    },
    credit: { enabled: true },
  });
  const run2 = await u.admit();
  assert.equal((await u.messages(run2.runKey)).status, 429);
  assert.ok(u.vendor.requests.every((q) => q.path !== "/v1/messages"), "no credit request");
});

// Protects (review A11, item 17): the skip uses the exhausted window's reset only.
test("the skip deadline is the rejected window's reset, not a later unrelated one", async () => {
  const s = await start({
    handler: (_q, res, i) => {
      if (i !== 1) return messagesStream(res);
      const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } });
      const nowS = Math.floor(Date.now() / 1000);
      res.writeHead(429, {
        "content-type": "application/json", "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(nowS + 3600),
        "anthropic-ratelimit-unified-7d-status": "allowed", "anthropic-ratelimit-unified-7d-reset": String(nowS + 600_000),
      }).end(body);
    },
  });
  const run = await s.admit();
  await s.messages(run.runKey);
  const limits = (await s.admin("GET", "/admin/v1/limits")).json.limits as { label: string; reset_at: string | null }[];
  const a = Date.parse(limits.find((l) => l.label === "ultra-a")!.reset_at!);
  assert.ok(Math.abs(a - (Date.now() + 3_600_000)) < 10_000, "about an hour, not a week");
});

// Protects (review A13, N12, item 21): the absolute bound covers a buffered body; a kill during a buffered reply records killed.
test("timeouts: a slow buffered body hits the total bound; a kill during it records killed", async () => {
  const s = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
      const t = setInterval(() => res.write(" "), 25);
      const done = setTimeout(() => (clearInterval(t), res.end("}")), 500);
      res.once("close", () => (clearInterval(t), clearTimeout(done)));
    },
    mutate: (p) => Object.assign(p.capacity, { totalMs: 200, headersMs: 150, idleMs: 1000 }),
    logins: 1,
  });
  const run = await s.admit();
  const r = await s.messages(run.runKey);
  assert.equal(r.status, 504);
  assert.equal(callEnds(s)[0]!.result, "timeout");
  const v = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
    },
    logins: 1,
  });
  const run2 = await v.admit();
  const open = v.messages(run2.runKey);
  while (v.vendor.requests.length === 0) await new Promise((x) => setTimeout(x, 1));
  await new Promise((x) => setTimeout(x, 10));
  await v.control("POST", `/control/v1/runs/${run2.runId}/kill`);
  await open;
  assert.equal(callEnds(v)[0]!.result, "killed");
});

// Protects (round 2 F1, N6, F7, items 6–7): terminal detection reads the joined data's top-level type (a multi-line stop is
// terminal; a nested "type":"error" is not an error), and a model stream that ends without its terminal event is an error.
test("terminal frames: multi-line stop held, nested type ignored, premature EOF is an error", async () => {
  assert.equal(terminalKind({ event: null, data: '{"type":\n"message_stop"}' }, "messages"), "terminal");
  assert.equal(terminalKind({ event: "content_block_delta", data: '{"delta":{"type":"error"},"type":"content_block_delta"}' }, "messages"), null);
  assert.equal(terminalKind({ event: null, data: '{"item":{"type":"message"},"type":"response.completed"}' }, "responses"), "terminal");
  const s = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: {"type":"message_start","message":{"model":"demo-model","usage":{"input_tokens":1,"output_tokens":1}}}\n\n`);
      setTimeout(() => res.write('data: {"type":\ndata: "message_stop"}\n\n'), 5);
      setTimeout(() => res.write(": ping\n\n"), 15);
      setTimeout(() => res.end(), 35);
    },
    logins: 1,
  });
  const run = await s.admit();
  let stopSeenWithEnd: boolean | null = null;
  await stream(s, run.runKey, (text) => {
    if (stopSeenWithEnd === null && text.includes("message_stop")) stopSeenWithEnd = callEnds(s).length === 1;
  });
  assert.equal(stopSeenWithEnd, true, "the multi-line terminal frame waited for the end line");
  assert.equal(callEnds(s)[0]!.result, "ok");
  const early = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: {"type":"message_start","message":{"model":"demo-model","usage":{"input_tokens":1}}}\n\n`);
    },
    logins: 1,
  });
  const run2 = await early.admit();
  await early.messages(run2.runKey);
  assert.equal(callEnds(early)[0]!.result, "error", "no message_stop before EOF");
});

const allEnds = (s: Stack): Record<string, unknown>[] => [...s.gateway.gw.records.replay()].map((x) => x.record as Record<string, unknown>);

// Protects (round 2 F5, N3, item 8): with every switch on, a credit attempt that cannot be accepted (key suspended, or no budget
// left) returns B's held limit reply unchanged. Breaks if: the caller gets 503 credential_needs_owner or 429 budget_exhausted.
test("A3-R5 credit prerequisites failing before accept return B's limit (B's ID, both ends)", async () => {
  for (const block of ["suspended", "budget"] as const) {
    const s = await start({
      handler: (q, res, i) => (q.path === "/v1/messages" ? messagesStream(res) : limitWith(res, "five_hour", i === 1 ? "req_A" : "req_B")),
      credit: { enabled: true },
      ...(block === "budget" ? { mutate: (p: Record<string, any>) => (p.principals.lab.limits.outputTokens = 200) } : {}),
    });
    if (block === "suspended") await s.admin("POST", "/admin/v1/providers/anthropic/credentials/credit/suspend", {});
    const run = await s.admit();
    const r = await s.messages(run.runKey);
    assert.equal(r.status, 429, block);
    assert.equal(r.headers["x-blacksand-refusal"], undefined, `${block}: the vendor's reply, not a local refusal`);
    assert.match(r.body, /rate_limit_error/);
    assert.equal(s.vendor.requests.length, 2, `${block}: no credit request`);
    assert.equal(r.headers["request-id"], "req_B", `${block}: B's reply, by its ID`);
    assert.deepEqual(callEnds(s).map((e) => `${e.label}:${e.result}`), ["ultra-a:limit", "ultra-b:limit"], `${block}: both ends`);
  }
});

// Protects (round 2 F6, item 9): the skip deadline is the reset of the window the representative claim names (not the earliest
// rejected one); the login's next end, a transport failure included, replaces it.
test("skip deadline follows the representative claim; any later end clears it", async () => {
  let mode: "limit" | "reset" = "limit";
  const s = await start({
    handler: (_q, res) => {
      if (mode === "reset") return void res.socket?.destroy();
      const nowS = Math.floor(Date.now() / 1000);
      res.writeHead(429, {
        "content-type": "application/json", "anthropic-ratelimit-unified-representative-claim": "seven_day",
        "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(nowS + 3600),
        "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-7d-reset": String(nowS + 600_000),
      }).end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }));
    },
    logins: 1,
  });
  const run = await s.admit();
  const resetOfA = async () => ((await s.admin("GET", "/admin/v1/limits")).json.limits as { label: string; reset_at: string | null }[]).find((l) => l.label === "ultra-a")!.reset_at;
  await s.messages(run.runKey);
  assert.ok(Math.abs(Date.parse((await resetOfA())!) - (Date.now() + 600_000_000)) < 10_000, "the seven-day window's reset, not the five-hour one");
  mode = "reset";
  await s.messages(run.runKey);
  assert.equal(await resetOfA(), null, "a transport failure is the login's new last attempt");
  assert.equal(limitReset([{ mode: "passive", source: "x", window: "representative-claim", status: "unknown", value: null, unit: null, durationSeconds: null, resetRaw: null, resetUnit: null, resetAt: null, retrySeconds: null, class: "seven_day", observedAt: "" }]), null, "a claim whose window was not reported gives no deadline");
});

// Protects (round 2 F21, item 10): a post-accept failure is recorded by its end only, never also as a first denial.
test("a vendor disconnect after accept writes an end, not a denial", async () => {
  const s = await start({ handler: (_q, res) => void res.socket?.destroy(), logins: 1 });
  const run = await s.admit();
  await s.messages(run.runKey);
  const kinds = allEnds(s).filter((r) => r.run === run.runId).map((r) => `${r.kind}/${r.event}`);
  assert.ok(kinds.includes("call/end"));
  assert.ok(!kinds.includes("deny/deny"), kinds.join(","));
});

/** A plan-window 429 carrying its own response ID, so a test can tell which login's reply reached the caller. */
function limitWith(res: import("node:http").ServerResponse, claim: string, id: string): void {
  const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } });
  res.writeHead(429, { "content-type": "application/json", "request-id": id, "anthropic-ratelimit-unified-representative-claim": claim, "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600) }).end(body);
}

// A3-R5 (Astra round 3, R5; was round 2 F20): every §7.3 stop condition at the first and at the second login, with distinct
// response IDs (A answers `req_A`, B `req_B`): the caller's status and the reply's ID, the recorded ends and the attempt count.
// Pre-accept stops (an unusable login) write no new end. Breaks if: any stop moves, hides B's outcome, or records wrongly.
test("A3-R5 second-attempt matrix: every stop condition at either login, B's reply identified", async () => {
  type Answer = (res: import("node:http").ServerResponse, id: string) => void;
  const json = (res: import("node:http").ServerResponse, status: number, id: string, body: string, headers: Record<string, string> = {}) => res.writeHead(status, { "content-type": "application/json", "request-id": id, ...headers }).end(body);
  const cases: { name: string; answer: Answer | "unusable"; status: number; result: string | null; replyId: boolean; mutate?: (p: Record<string, any>) => void }[] = [
    { name: "bare 429", answer: (res, id) => json(res, 429, id, '{"type":"error","error":{"type":"rate_limit_error","message":"x"}}'), status: 429, result: "error", replyId: true },
    { name: "refusal", answer: (res, id) => json(res, 403, id, '{"type":"error","error":{"type":"permission_error","message":"x"}}'), status: 403, result: "error", replyId: true },
    { name: "overage claim", answer: (res, id) => limitWith(res, "overage", id), status: 429, result: "error", replyId: true },
    { name: "unlisted claim", answer: (res, id) => limitWith(res, "opus_weekly", id), status: 429, result: "error", replyId: true },
    { name: "malformed error body", answer: (res, id) => json(res, 429, id, "not json", { "anthropic-ratelimit-unified-representative-claim": "five_hour" }), status: 429, result: "error", replyId: true },
    { name: "oversized error body", answer: (res, id) => json(res, 429, id, JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "x".repeat(70_000) } }), { "anthropic-ratelimit-unified-representative-claim": "five_hour" }), status: 502, result: "error", replyId: false },
    { name: "in-stream error", answer: (res, id) => res.writeHead(200, { "content-type": "text/event-stream", "request-id": id }).end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n'), status: 200, result: "error", replyId: true },
    { name: "timeout", answer: () => {}, status: 504, result: "timeout", replyId: false, mutate: (p) => Object.assign(p.capacity, { totalMs: 300, headersMs: 200 }) },
    { name: "secret echo", answer: (res, id) => json(res, 200, id, JSON.stringify({ a: SETUP_A, b: SETUP_B })), status: 502, result: "error", replyId: false },
    { name: "reset", answer: (res) => void res.socket?.destroy(), status: 502, result: "error", replyId: false },
    { name: "coded reply", answer: (res, id) => json(res, 200, id, "x", { "content-encoding": "gzip" }), status: 502, result: "error", replyId: false },
    { name: "unusable login", answer: "unusable", status: 0, result: null, replyId: false },
  ];
  const pairs = cases.flatMap((c) => ([1, 2] as const).map((position) => ({ c, position })));
  for (let i = 0; i < pairs.length; i += 4) {
    await Promise.all(pairs.slice(i, i + 4).map(async ({ c, position }) => {
      const s = await start({
        handler: (_q, res, idx) => {
          const id = idx === 1 ? "req_A" : "req_B";
          if (position === 2 && idx === 1) return limitWith(res, "five_hour", id);
          if (c.answer !== "unusable") c.answer(res, id);
        },
        ...(c.mutate ? { mutate: c.mutate } : {}),
      });
      if (c.answer === "unusable") await s.admin("POST", `/admin/v1/providers/anthropic/credentials/${position === 1 ? "ultra-a" : "ultra-b"}/suspend`, {});
      const run = await s.admit();
      const r = await s.messages(run.runKey);
      const at = `${c.name} at ${position}`;
      if (c.answer === "unusable") {
        // Pre-accept: no attempt and no end for the unusable login. At A: no login answers; at B: A's limit is the answer.
        assert.equal(r.status, position === 1 ? 503 : 429, at);
        assert.equal(s.vendor.requests.length, position - 1, `${at}: attempts`);
        assert.deepEqual(callEnds(s).map((e) => `${e.label}:${e.result}`), position === 1 ? [] : ["ultra-a:limit"], `${at}: ends`);
        if (position === 2) assert.equal(r.headers["request-id"], "req_A", `${at}: A's reply`);
        return;
      }
      assert.equal(r.status, c.status, at);
      assert.equal(s.vendor.requests.length, position, `${at}: attempts`);
      assert.deepEqual(callEnds(s).map((e) => `${e.label}:${e.result}`), position === 1 ? [`ultra-a:${c.result}`] : ["ultra-a:limit", `ultra-b:${c.result}`], `${at}: ends`);
      if (c.replyId) assert.equal(r.headers["request-id"], position === 1 ? "req_A" : "req_B", `${at}: whose reply`);
    }));
  }
});

// ---- Round 3 (final) review fixes ----

// A3-R1 (Astra round 3, R1): an initial UTF-8 BOM must not hide the first field. Probe: HTTP 200 SSE whose first frame is
// `﻿data: {"type":"message_stop"}\n\n`, a comment at 50 ms, EOF at 170 ms. On first receipt of message_stop exactly one call
// end exists, usage is ok, and the caller gets the vendor's bytes unchanged. Also with the BOM split across two chunks.
test("A3-R1 an initial BOM: the stop is held until its end commits, usage ok, bytes unchanged, also split", async () => {
  await Promise.all([false, true].map(async (split) => {
    const sent: Buffer[] = [];
    const s = await start({
      handler: (_q, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const write = (b: Buffer) => (sent.push(b), res.write(b));
        const frame = Buffer.from('﻿data: {"type":"message_stop"}\n\n', "utf8");
        if (split) {
          write(frame.subarray(0, 1));
          setTimeout(() => write(frame.subarray(1)), 5);
        } else write(frame);
        setTimeout(() => write(Buffer.from(": comment\n\n")), 15);
        setTimeout(() => res.end(), 35);
      },
      logins: 1,
    });
    const run = await s.admit();
    let endsAtStop: number | null = null;
    const received = await stream(s, run.runKey, (text) => {
      if (endsAtStop === null && text.includes("message_stop")) endsAtStop = callEnds(s).length;
    });
    assert.equal(endsAtStop, 1, `split ${split}: one call end at first receipt of message_stop`);
    assert.equal(callEnds(s)[0]!.result, "ok", `split ${split}: usage ok`);
    assert.equal(received, Buffer.concat(sent).toString("utf8"), `split ${split}: bytes unchanged`);
  }));
});

// A3-R2 (Astra round 3, R2): a required end that cannot commit (the clock stepped back 60 s inside the vendor handler, after
// accept; JSON usage reply) answers 503; after the clock advances 61 s, DELETE must not report a clean close, and the orphan
// shows as unknown in the usage view.
test("A3-R2 a failed required end blocks a clean close and shows as unknown", async () => {
  let now = Date.now() + 1_000;
  const s = await start({
    handler: (_q, res) => {
      now -= 60_000;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", model: "demo-model", usage: { input_tokens: 1, output_tokens: 2 } }));
    },
    logins: 1,
    now: () => now,
  });
  const run = await s.admit();
  const r = await s.messages(run.runKey, { body: { model: "demo-model", max_tokens: 10, messages: [{ role: "user", content: "hi" }] } });
  assert.equal(r.status, 503);
  now += 61_000;
  const closed = await s.control("DELETE", `/control/v1/runs/${run.runId}`);
  assert.notEqual(closed.status, 200, "not a clean close");
  const usage = (await s.admin("GET", `/admin/v1/usage?run=${run.runId}&limit=100`)).json.usage as { kind: string; result: string }[];
  assert.ok(usage.some((u) => u.kind === "call" && u.result === "unknown"), JSON.stringify(usage));
});

// A3-R3 (Astra round 3, R3): on the Messages route, `message_start` then another protocol's `response.completed` then EOF is
// not a completed stream: usage must be error (as for the start alone).
test("A3-R3 Messages: another protocol's completion marker is not success", async () => {
  const s = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"type":"message_start"}\n\ndata: {"type":"response.completed"}\n\n');
    },
    logins: 1,
  });
  const run = await s.admit();
  await s.messages(run.runKey);
  assert.equal(callEnds(s)[0]!.result, "error");
  assert.equal(terminalKind({ event: null, data: '{"type":"message_stop"}' }, "responses"), null, "and Responses does not take message_stop");
});

// ---- k3s testbed fixes ----

// K3S-F4 (decision): Claude Code's `role: "system"` entry inside `messages` is relayed (it was refused at every first call).
test("K3S-F4 a Claude Code body with a system-role message is relayed", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res), logins: 1 });
  const run = await s.admit();
  const r = await s.messages(run.runKey, { body: { model: "demo-model", max_tokens: 128000, stream: true, messages: [{ role: "user", content: "hi" }, { role: "system", content: [{ type: "text", text: "reminder" }] }] } });
  assert.equal(r.status, 200);
  assert.equal(s.vendor.requests.length, 1);
  assert.match(s.vendor.requests[0]!.body, /"role":"system"/);
});

// K3S-DIAG (decision): a wire refusal names the refused JSON path in its reply to the caller; the record keeps the code only.
test("K3S-DIAG a refusal reply names the refused path; the deny record does not", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res), logins: 1 });
  const run = await s.admit();
  const r = await s.messages(run.runKey, { body: { model: "demo-model", max_tokens: 10, messages: [{ role: "tool", content: "x" }] } });
  assert.equal(r.status, 403);
  const body = JSON.parse(r.body) as { error: { code: string; field?: string; message: string } };
  assert.equal(body.error.code, "unsupported-field");
  assert.equal(body.error.field, ".messages[0].role");
  assert.match(body.error.message, /\.messages\[0\]\.role/);
  const deny = [...s.gateway.gw.records.replay()].map((x) => x.record).find((x) => x.kind === "deny")!;
  assert.equal(JSON.stringify(deny).includes("messages[0]"), false, "records carry no caller-supplied names");
});
