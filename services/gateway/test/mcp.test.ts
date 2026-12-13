// POST /mcp (S §6.4, §6.1; Guard §3, §7 Phase 0) over real loopback sockets: the protocol checks, the rebuilt request, the tool
// policy and grant, taint per session, the response guard on the reply, and the record lines. Breaks if: a raw body or caller
// trace reaches the tools server, an unsafe id or duplicate key is accepted, a refused tool reaches the upstream, taint is lost
// across runs, restarts or re-minted tokens, a failed journal write still releases the reply, or a secret survives the guard.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { HOOK_TOKEN, ISS, MCP_TOKEN, META, type Harness, call, delegation, harness, journalFaults, json, mcp } from "./stub-tools.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const hookless = (p: Record<string, any>): void => {
  p.tools.read_document.postHooks = [];
};

test("the protocol checks answer in JSON-RPC: duplicate keys, unsafe ids, batches, unknown methods; none reaches the tools server", async () => {
  h = await harness({ policy: hookless });
  const { key } = await h.admit();
  const dup = await mcp(h, key, `{"jsonrpc":"2.0","id":"a","id":"b","method":"tools/list","params":{"_meta":${JSON.stringify(META)}}}`, { "mcp-method": "tools/list" });
  assert.equal(dup.status, 400);
  assert.equal(JSON.parse(dup.body).error.code, -32700);
  assert.equal(dup.headers["x-blacksand-refusal"], "mcp_invalid_request");
  const unsafe = await mcp(h, key, { jsonrpc: "2.0", id: 2 ** 53, method: "tools/list", params: { _meta: META } });
  assert.equal(unsafe.status, 400);
  assert.equal(JSON.parse(unsafe.body).error.code, -32600);
  const fraction = await mcp(h, key, { jsonrpc: "2.0", id: 1.5, method: "tools/list", params: { _meta: META } });
  assert.equal(fraction.status, 400);
  const batch = await mcp(h, key, JSON.stringify([call("list_trusted")]), { "mcp-method": "tools/call" });
  assert.equal(JSON.parse(batch.body).error.code, -32600);
  const unknown = await mcp(h, key, { jsonrpc: "2.0", id: 1, method: "resources/list", params: { _meta: META } });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers["x-blacksand-refusal"], "mcp_method_not_found");
  const mismatch = await mcp(h, key, call("list_trusted"), { "mcp-name": "read_document" });
  assert.equal(JSON.parse(mismatch.body).error.code, -32020);
  const badUtf8 = await mcp(h, key, Buffer.from([0x7b, 0xff, 0x7d]), { "mcp-method": "tools/list" });
  assert.equal(badUtf8.status, 400);
  assert.equal(h.tools.requests.length, 0);
  // Each first refusal per reason is one deny line.
  assert.deepEqual(new Set(h.lines("deny").map((l) => l.reason)), new Set(["mcp_invalid_request", "mcp_method_not_found", "invalid_utf8"]));
});

test("a safe-integer id passes; the tools server gets a rebuilt request, a fresh trace and the MCP bearer, never caller extras", async () => {
  h = await harness({ policy: hookless });
  const { key } = await h.admit();
  const callerTrace = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`;
  const body = { ...call("list_trusted", 2 ** 53 - 1), extra: "dropped" };
  const answer = await mcp(h, key, body, { traceparent: callerTrace, "mcp-param-query": "plain", cookie: "a=b", "x-other": "1" });
  assert.equal(answer.status, 200);
  assert.equal(JSON.parse(answer.body).id, 2 ** 53 - 1);
  const got = h.tools.requests[0]!;
  assert.deepEqual(JSON.parse(got.body), { jsonrpc: "2.0", id: 2 ** 53 - 1, method: "tools/call", params: { name: "list_trusted", arguments: {}, _meta: META } });
  assert.equal(got.headers.authorization, `Bearer ${MCP_TOKEN}`);
  assert.equal(got.headers["mcp-param-query"], "plain");
  assert.equal(got.headers.cookie, undefined);
  assert.equal(got.headers["x-other"], undefined);
  assert.match(String(got.headers.traceparent), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.ok(!String(got.headers.traceparent).includes("1".repeat(32)), "caller trace values are never used");
  // tools/list and server/discover go through too, without taint.
  for (const method of ["tools/list", "server/discover"]) assert.equal((await mcp(h, key, { jsonrpc: "2.0", id: method, method, params: { _meta: META } })).status, 200);
  const accepts = h.lines("call").filter((l) => l.event === "accept");
  assert.deepEqual(accepts.map((l) => l.operation), ["mcp.tools/call", "mcp.tools/list", "mcp.server/discover"]);
  assert.equal(accepts[0]!.tool, "list_trusted");
  assert.deepEqual(h.lines("call").filter((l) => l.event === "end").map((l) => l.result), ["ok", "ok", "ok"]);
});

test("a tool the policy denies or the token does not grant is refused before any upstream or hook, whatever a hook would say", async () => {
  h = await harness({ hookConfig: { mode: "enforce" } });
  const { key } = await h.admit({ grants: { allowedTools: ["list_trusted"] } });
  for (const name of ["delete_document", "read_document", "not_a_tool"]) {
    const answer = await mcp(h, key, call(name));
    assert.equal(answer.status, 403, name);
    assert.equal(answer.headers["x-blacksand-refusal"], "tool_denied");
  }
  assert.equal(h.tools.requests.length, 0);
  assert.equal(h.hooks.requests.length, 0);
});

test("Guard row 0: untrusted output taints the session; whenTainted deny refuses; a new run, a restart and a re-minted token all inherit it", async () => {
  h = await harness({ policy: hookless });
  const first = await h.admit();
  assert.equal((await mcp(h, first.key, call("apply_change"))).status, 200, "clean session: allowed");
  assert.equal((await mcp(h, first.key, call("read_document"))).status, 200);
  assert.deepEqual(h.gw.journal.status(ISS, first.sessionId).tainted?.by, "read_document");
  const refused = await mcp(h, first.key, call("apply_change"));
  assert.equal(refused.status, 403);
  assert.equal(refused.headers["x-blacksand-refusal"], "tool_denied_tainted");
  // Nothing on the data plane clears it.
  await mcp(h, first.key, { jsonrpc: "2.0", id: 9, method: "session/clear", params: { _meta: META } });
  await mcp(h, first.key, { jsonrpc: "2.0", id: 10, method: "tools/list", params: { _meta: META } });
  assert.equal((await mcp(h, first.key, call("apply_change"))).headers["x-blacksand-refusal"], "tool_denied_tainted");
  // A new run in the same session.
  const second = await h.admit({ sessionId: first.sessionId });
  assert.equal((await mcp(h, second.key, call("apply_change"))).headers["x-blacksand-refusal"], "tool_denied_tainted");
  // A restart, then the same run re-admitted with a re-minted token.
  await h.restart();
  h.clock.t += 2000;
  const again = await h.admit({ runId: first.runId, sessionId: first.sessionId, key: first.key });
  assert.equal((await mcp(h, again.key, call("apply_change"))).headers["x-blacksand-refusal"], "tool_denied_tainted");
  assert.equal((await mcp(h, again.key, call("list_trusted"))).status, 200, "tools without whenTainted keep working");
  // A fresh session is clean.
  const fresh = await h.admit();
  assert.equal((await mcp(h, fresh.key, call("apply_change"))).status, 200);
});

test("trusted output and tools/list never taint; an untrusted error body does", async () => {
  h = await harness({ policy: hookless, tools: (r, res) => {
    const { id, params } = JSON.parse(r.body) as { id: unknown; params?: { name?: string } };
    if (params?.name === "read_document") return json(res, 500, { jsonrpc: "2.0", id, error: { code: -32000, message: "upstream text" } });
    json(res, 200, { jsonrpc: "2.0", id, result: {} });
  } });
  const { key, sessionId } = await h.admit();
  await mcp(h, key, call("list_trusted"));
  await mcp(h, key, { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: META } });
  assert.equal(h.gw.journal.status(ISS, sessionId).tainted, null);
  const error = await mcp(h, key, call("read_document"));
  assert.equal(error.status, 500, "the tools server's status stands after guarding");
  assert.equal(h.gw.journal.status(ISS, sessionId).tainted?.by, "read_document");
});

test("a journal write that fails refuses the reply with taint_not_durable, and the taint still applies in memory", async () => {
  const faults = journalFaults();
  h = await harness({ policy: hookless, fs: faults.fs });
  const { key, sessionId } = await h.admit();
  faults.on = true;
  const answer = await mcp(h, key, call("read_document"));
  assert.equal(answer.status, 503);
  assert.equal(answer.headers["x-blacksand-refusal"], "taint_not_durable");
  assert.ok(!answer.body.includes("plain tool output"), "the body is withheld");
  assert.equal(h.gw.journal.status(ISS, sessionId).tainted?.by, "read_document");
  assert.equal((await mcp(h, key, call("apply_change"))).headers["x-blacksand-refusal"], "tool_denied_tainted");
  const end = h.lines("call").find((l) => l.event === "end" && l.refusal === "taint_not_durable");
  assert.equal(end?.result, "error");
});

test("no gateway secret comes back: the MCP bearer, a hook bearer or a delegation in a reply, split across chunks, is a 502 and reaches no hook", async () => {
  const b64 = (s: string): string => Buffer.from(s).toString("base64");
  const escaped = (s: string): string => [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  const dlg = delegation("api://wiki", Math.floor(Date.now() / 1000) + 3600);
  const spellings = [MCP_TOKEN, b64(MCP_TOKEN), escaped(HOOK_TOKEN), b64(dlg), dlg];
  let which = 0;
  h = await harness({ hookConfig: { mode: "enforce" }, tools: (r, res) => {
    const { id } = JSON.parse(r.body) as { id: unknown };
    const text = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"content":[{"type":"text","text":"x ${spellings[which++]} y"}]}}`;
    res.writeHead(200, { "content-type": "application/json" });
    // One byte per write, so every boundary is a chunk boundary somewhere.
    let i = 0;
    const next = (): void => {
      if (i >= text.length) return void res.end();
      res.write(text.slice(i, i + 3));
      i += 3;
      setImmediate(next);
    };
    next();
  } });
  const { key } = await h.admit({ delegations: { wiki: dlg } });
  for (const spelling of spellings) {
    const answer = await mcp(h, key, call("read_document"));
    assert.equal(answer.status, 502, spelling.slice(0, 20));
    assert.equal(answer.headers["x-blacksand-refusal"], "secret_in_response");
    for (const secret of [MCP_TOKEN, HOOK_TOKEN, dlg]) assert.ok(!answer.body.includes(secret));
  }
  assert.equal(h.hooks.requests.length, 0, "a matched body never reaches a hook");
});

test("the upstream is held to 1 MiB, JSON or SSE, no redirect, no coding", async () => {
  let mode = "";
  h = await harness({ policy: hookless, tools: (r, res) => {
    const { id } = JSON.parse(r.body) as { id: unknown };
    if (mode === "big") return void res.writeHead(200, { "content-type": "application/json" }).end(`"${"a".repeat(1_100_000)}"`);
    if (mode === "redirect") return void res.writeHead(302, { location: "https://elsewhere.example/", "content-type": "application/json" }).end("{}");
    if (mode === "gzip") return void res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end("{}");
    if (mode === "html") return void res.writeHead(200, { "content-type": "text/html" }).end("<p>");
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: {} })}\n\n`);
  } });
  const { key } = await h.admit();
  const expect: Record<string, [number, string]> = { big: [502, "upstream_response_too_large"], redirect: [502, "upstream_error"], gzip: [502, "encoded_response"], html: [502, "upstream_error"] };
  for (const [m, [status, code]] of Object.entries(expect)) {
    mode = m;
    const answer = await mcp(h, key, call("list_trusted"));
    assert.equal(answer.status, status, m);
    assert.equal(answer.headers["x-blacksand-refusal"], code, m);
  }
  mode = "sse";
  const sse = await mcp(h, key, call("list_trusted"));
  assert.equal(sse.status, 200);
  assert.match(String(sse.headers["content-type"]), /^text\/event-stream/);
  assert.match(sse.body, /^event: message/);
  assert.equal(h.tools.requests.length, 5, "no redirect was followed");
});

test("calls are charged before the body is read, refusals included, and a spent budget refuses with zero upstream", async () => {
  h = await harness({ policy: hookless });
  const { key } = await h.admit({ limits: { calls: 2 } });
  assert.equal((await mcp(h, key, "not json", { "mcp-method": "tools/list" })).status, 400);
  assert.equal((await mcp(h, key, call("list_trusted"))).status, 200);
  const spent = await mcp(h, key, call("list_trusted"));
  assert.equal(spent.status, 429);
  assert.equal(spent.headers["x-blacksand-refusal"], "budget_exhausted");
  assert.equal(h.tools.requests.length, 1);
});

test("a killed run is refused and a kill cuts a call waiting on the tools server", async () => {
  let release: (() => void) | null = null;
  h = await harness({ policy: hookless, tools: (r, res) => {
    release = () => json(res, 200, { jsonrpc: "2.0", id: (JSON.parse(r.body) as { id: unknown }).id, result: {} });
  } });
  const { key, runId } = await h.admit();
  const pending = mcp(h, key, call("list_trusted"));
  await h.tools.arrived(1);
  h.gw.runs.killRun(ISS, runId, "owner", "operator");
  const answer = await pending;
  assert.equal(answer.status, 403);
  assert.equal(answer.headers["x-blacksand-refusal"], "run_killed");
  (release as (() => void) | null)?.();
  assert.equal(h.lines("call").find((l) => l.event === "end")?.result, "killed");
});

// Protects: S §6.1 step 3: a request to /mcp on a gateway that fronts no tools server still charges `calls` and writes its first
// deny line before the 404 (round 1 #12). Breaks if the `mcp` check moves back above the charge.
test("/mcp with no tools server charges the call before refusing", async () => {
  h = await harness({ policy: hookless });
  const { key, run } = await h.admit();
  h.gw.policy.mcp = null;
  const before = run.spent.calls;
  const answer = await mcp(h, key, call("list_trusted"));
  assert.equal(answer.status, 404);
  assert.equal(answer.headers["x-blacksand-refusal"], "not_found");
  assert.equal(run.spent.calls, before + 1);
  assert.ok(h.lines("deny").some((l) => l.reason === "not_found" && l.run === run.runId));
  assert.equal(h.tools.requests.length, 0);
});

// Protects: S §6.1 step 6 (round 1 #22): a JSON-RPC error, an SSE error event or a non-2xx status from the tools server is
// recorded as `error`, while the caller still gets the reply unchanged; every MCP accept says `opKind: "mcp"` (#25).
// Breaks if a buffered completion ends `ok` regardless of what the tools server said.
test("tools-server errors are recorded as error and released unchanged", async () => {
  const replies: ((id: unknown, res: import("node:http").ServerResponse) => void)[] = [
    (id, res) => json(res, 200, { jsonrpc: "2.0", id, error: { code: -32603, message: "boom" } }),
    (id, res) => json(res, 500, { jsonrpc: "2.0", id, result: {} }),
    (id, res) => void res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "x" } })}\n\n`),
    (id, res) => json(res, 200, { jsonrpc: "2.0", id, result: { content: [] } }),
  ];
  let n = 0;
  h = await harness({ policy: hookless, tools: (r, res) => replies[n++]!((JSON.parse(r.body) as { id: unknown }).id, res) });
  const { key } = await h.admit();
  const statuses: number[] = [];
  for (let i = 0; i < replies.length; i++) {
    const answer = await mcp(h, key, call("list_trusted", `c${i}`));
    statuses.push(answer.status);
    if (i === 0) assert.equal(JSON.parse(answer.body).error.message, "boom", "the reply passes unchanged");
  }
  assert.deepEqual(statuses, [200, 500, 200, 200]);
  assert.deepEqual(h.lines("call").filter((l) => l.event === "end").map((l) => l.result), ["error", "error", "error", "ok"]);
  assert.ok(h.lines("call").filter((l) => l.event === "accept").every((l) => l.opKind === "mcp"));
});

// Protects: S §8.2 `control` row, Guard §3.2 (round 1 #24): the call that first taints and the call that first flags a session
// each write one `control` line naming actor, reason, by and its attempt, before its end; later calls write none; the journal's
// status carries the reasons. Breaks if a transition reaches only journal.jsonl, repeats, or loses its link to the attempt.
test("first taint and first flag each write one linked control line", async () => {
  h = await harness({ hook: (_r, res) => json(res, 200, { version: 1, decision: "flag" }), hookConfig: { mode: "enforce" } });
  const { key, sessionId } = await h.admit();
  assert.equal((await mcp(h, key, call("read_document"))).status, 200);
  assert.equal((await mcp(h, key, call("read_document", "c2"))).status, 200);
  const control = h.lines("control").filter((l) => l.event === "taint" || l.event === "flag");
  const first = h.lines("call").find((l) => l.event === "accept")!;
  const firstEnd = h.lines("call").find((l) => l.event === "end")!;
  assert.deepEqual(control.map((l) => [l.event, l.actor, l.reason, l.by, l.parent, l.session]), [
    ["taint", "gateway", "untrusted_output", "read_document", first.id, sessionId],
    ["flag", "gateway", "hook_flag", "read_document:content_scan", first.id, sessionId],
  ]);
  assert.ok(control.every((l) => l.seq < firstEnd.seq), "the transition lines come before the call's end");
  const status = h.gw.journal.status(ISS, sessionId);
  assert.equal(status.tainted?.reason, "untrusted_output");
  assert.equal(status.flagged?.reason, "hook_flag");
});
