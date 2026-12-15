// The local web_fetch tool, gateway side (addendum v2 §4), over real sockets: the data listener, a stand-in for standing egress's
// fetch channel on a Unix socket, and the stand-in tools server for the merged tools/list.
// Protects: a web_fetch call is never forwarded to the tools server; its arguments are exactly `{url}`; the URL rules; the rolling
// per-run and per-issuer caps, also across a restart; the in-flight cap; the issuer suspension check; the private accept holding the
// URL (never in exports or receipts); the `UNTRUSTED WEB CONTENT` label, guard and durable taint; the merged tools/list (one local
// entry on the first page, grant filtering, pagination kept, an upstream web_fetch refused).
// Breaks if any of those is dropped.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { recordsPage } from "../src/control.ts";
import { exportLine } from "../src/runs.ts";
import { contractCase } from "./contract.ts";
import { MCP_TOKEN, META, type Harness, call, harness, json, mcp } from "./stub-tools.ts";

interface Channel { socket: string; requests: Record<string, unknown>[]; answer: (r: Record<string, unknown>, res: http.ServerResponse) => void; close(): Promise<void> }

/** A stand-in for egress's fetch channel: records each request body, answers `{id, text}` (or what `answer` says). */
async function channel(): Promise<Channel> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-")));
  const socket = path.join(dir, "s");
  const c: Channel = {
    socket, requests: [],
    answer: (r, res) => json(res, 200, { id: r.id, text: "page text" }),
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (x: Buffer) => chunks.push(x));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      c.requests.push(body);
      c.answer(body, res);
    });
  });
  await new Promise<void>((r) => server.listen(socket, () => r()));
  c.close = () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => (fs.rmSync(dir, { recursive: true, force: true }), r()))));
  return c;
}

const WEB_FETCH_BLOCK = (socket: string) => ({ socket, gid: process.getgid!(), urlBytes: 2048, responseBytes: 131072, perRunPerMinute: 6, perIssuerPerMinute: 30, inflight: 4, totalMs: 10000 });

/** The harness with the local tool on: the webFetch block, the tool (untrusted, deny when flagged), standing egress and the grant. */
function withFetch(socket: string, change: (p: Record<string, any>) => void = () => {}) {
  return (p: Record<string, any>): void => {
    p.tools.web_fetch = { effect: "allow", risk: "medium", outputTrust: "untrusted", whenFlagged: "deny" };
    p.webFetch = WEB_FETCH_BLOCK(socket);
    p.standing = { egressPolicySha256: "e".repeat(64), volume: "a".repeat(64), suspend: { socket: "/var/run/bs/suspend/s" }, heartbeatMs: 1000, ackMs: 2000, leaseMs: 5000, paths: { lab: "cli-out" } };
    p.principals.lab.grants.allowedTools.push("web_fetch");
    change(p);
  };
}

const grants = (h: Harness, extra: string[] = ["web_fetch"]) => ({ allowedTools: ["read_document", "list_trusted", ...extra] });
const fetchCall = (args: Record<string, unknown>, id: string | number = "f1") => call("web_fetch", id, args);

let h: Harness | null = null;
let ch: Channel | null = null;
afterEach(async () => {
  await h?.close();
  await ch?.close();
  h = null;
  ch = null;
});

test("contract fetch-ok: one fetch through egress's channel, labelled untrusted text, tainted, audited with a private URL; never forwarded upstream", async () => {
  const c = contractCase("fetch-ok");
  ch = await channel();
  h = await harness({ policy: withFetch(ch.socket) });
  const { key, run, sessionId } = await h.admit({ grants: grants(h) });
  const answer = await mcp(h, key, fetchCall({ url: c.target! }));
  assert.equal(answer.status, c.status);
  const body = JSON.parse(answer.body) as { result: { content: { type: string; text: string }[]; isError: boolean } };
  assert.deepEqual(body.result, { content: [{ type: "text", text: "UNTRUSTED WEB CONTENT\npage text" }], isError: false });
  assert.equal(h.tools.requests.length, 0, "a local call is never forwarded");
  assert.equal(ch.requests.length, 1);
  const req = ch.requests[0]!;
  assert.deepEqual(Object.keys(req).sort(), ["deadline", "generation", "id", "iss", "run", "url", "v"]);
  assert.deepEqual([req.v, req.iss, req.run, req.url, req.deadline, req.generation], [1, "lab", run.runId, c.target, run.deadline, 0]);
  // The accept holds the URL privately; the export, a control read and the receipt never do.
  const accept = h.lines("call").find((r) => r.event === "accept" && r.tool === "web_fetch")!;
  assert.equal(accept.fetchUrl, c.target);
  assert.equal(req.id, accept.id);
  assert.doesNotMatch(exportLine(accept), /page\.example/);
  assert.doesNotMatch(JSON.stringify(recordsPage(h.gw.records, { after: 0, through: undefined, limit: 500 }, () => true)), /page\.example/);
  assert.match(JSON.stringify(recordsPage(h.gw.records, { after: 0, through: undefined, limit: 500 }, () => true, true)), /page\.example\/doc\?q=one/);
  const end = h.lines("call").find((r) => r.event === "end" && r.id === accept.id)!;
  assert.equal(end.result, "ok");
  assert.ok(h.gw.journal.status("lab", sessionId).tainted, "durably tainted");
  assert.equal(h.lines("control").filter((r) => r.event === "taint").length, 1);
});

test("contract fetch-headers: arguments beyond {url} are refused before any dispatch, as are bad URLs and a known secret in one", async () => {
  const c = contractCase("fetch-headers");
  ch = await channel();
  h = await harness({ policy: withFetch(ch.socket) });
  const { key } = await h.admit({ grants: grants(h) });
  const refused = async (args: Record<string, unknown>) => {
    const a = await mcp(h!, key, fetchCall(args));
    assert.equal(a.status, c.status, JSON.stringify(args));
    assert.equal(a.headers["x-blacksand-refusal"], c.code);
  };
  await refused({ url: "https://page.example/doc", headers: { cookie: "a=b" } });
  await refused({});
  await refused({ url: "http://page.example/doc" });
  await refused({ url: "https://page.example:8443/doc" });
  await refused({ url: "https://user:pw@page.example/doc" });
  await refused({ url: "https://page.example/doc#frag" });
  await refused({ url: "https://127.0.0.1/doc" });
  await refused({ url: "https://0x7f.1/doc" });
  await refused({ url: "https://page.example/a b" });
  await refused({ url: "https://PAGE.example/doc" });
  await refused({ url: `https://page.example/${"x".repeat(2100)}` });
  await refused({ url: `https://page.example/?t=${MCP_TOKEN}` });
  await refused({ url: 7 });
  assert.equal(ch.requests.length, 0);
  assert.equal(h.tools.requests.length, 0);
});

test("contract fetch-rate: the run's per-minute cap, kept across a restart; then the issuer's; in flight; a suspended issuer", async () => {
  const c = contractCase("fetch-rate");
  ch = await channel();
  h = await harness({ policy: withFetch(ch.socket, (p) => (p.webFetch.perRunPerMinute = 2, p.webFetch.perIssuerPerMinute = 3)) });
  const a = await h.admit({ grants: grants(h) });
  for (const id of [1, 2]) assert.equal((await mcp(h, a.key, fetchCall({ url: "https://page.example/doc" }, id))).status, 200);
  const spent = await mcp(h, a.key, fetchCall({ url: "https://page.example/doc" }, 3));
  assert.equal(spent.status, c.status);
  assert.equal(spent.headers["x-blacksand-refusal"], c.code);
  await h.restart();
  await h.admit({ runId: a.runId, key: a.key, sessionId: a.sessionId, grants: grants(h) }); // a restart needs the run's full PUT again
  const same = await mcp(h, a.key, fetchCall({ url: "https://page.example/doc" }, 4));
  assert.equal(same.headers["x-blacksand-refusal"], "budget_exhausted", "the rolling cap is rebuilt from the records");
  const b = await h.admit({ grants: grants(h) });
  assert.equal((await mcp(h, b.key, fetchCall({ url: "https://page.example/doc" }, 5))).status, 200);
  const issuerCap = await mcp(h, b.key, fetchCall({ url: "https://page.example/doc" }, 6));
  assert.equal(issuerCap.headers["x-blacksand-refusal"], "budget_exhausted", "the issuer's cap");
  h.clock.t += 61_000;
  assert.equal((await mcp(h, b.key, fetchCall({ url: "https://page.example/doc" }, 7))).status, 200, "the window rolls");
  assert.equal(ch.requests.length, 4);
});

test("web_fetch in flight: the cap answers 429 capacity_exceeded; a channel refusal comes back as egress's code", async () => {
  ch = await channel();
  const held: http.ServerResponse[] = [];
  h = await harness({ policy: withFetch(ch.socket, (p) => (p.webFetch.inflight = 1)) });
  ch.answer = (_r, res) => void held.push(res);
  const a = await h.admit({ grants: grants(h) });
  const first = mcp(h, a.key, fetchCall({ url: "https://page.example/one" }, 1));
  while (held.length === 0) await new Promise((r) => setTimeout(r, 5));
  const second = await mcp(h, a.key, fetchCall({ url: "https://page.example/two" }, 2));
  assert.equal(second.status, 429);
  assert.equal(second.headers["x-blacksand-refusal"], "capacity_exceeded");
  held[0]!.setHeader("x-blacksand-refusal", "issuer_suspended");
  json(held[0]!, 403, { error: { code: "issuer_suspended", message: "x" } });
  const firstAnswer = await first;
  assert.equal(firstAnswer.status, 403);
  // Egress's refusal code passes through (its header names it); nothing is relayed as page text.
  assert.doesNotMatch(firstAnswer.body, /UNTRUSTED/);
});

test("web_fetch is denied without the grant, and when the session is flagged (whenFlagged deny)", async () => {
  ch = await channel();
  h = await harness({ policy: withFetch(ch.socket) });
  const none = await h.admit({ grants: grants(h, []) });
  const denied = await mcp(h, none.key, fetchCall({ url: "https://page.example/doc" }));
  assert.equal(denied.headers["x-blacksand-refusal"], "tool_denied");
  const a = await h.admit({ grants: grants(h) });
  h.gw.journal.flag("lab", a.sessionId, "content_scan", "hook_flag");
  const flagged = await mcp(h, a.key, fetchCall({ url: "https://page.example/doc" }));
  assert.equal(flagged.headers["x-blacksand-refusal"], "tool_denied_flagged");
  assert.equal(ch.requests.length, 0);
});

test("contract list: tools/list merges one local web_fetch on the first page, filters to the grant, keeps pagination", async () => {
  const c = contractCase("list");
  ch = await channel();
  h = await harness({
    policy: withFetch(ch.socket),
    tools: (r, res) => {
      const { id, params } = JSON.parse(r.body) as { id: unknown; params: { cursor?: string } };
      const page = params.cursor ? { tools: [{ name: "plan_change", inputSchema: {} }] } : { tools: [{ name: "read_document", inputSchema: {} }, { name: "delete_document", inputSchema: {} }, { name: "apply_change", inputSchema: {} }], nextCursor: "p2" };
      json(res, 200, { jsonrpc: "2.0", id, result: page });
    },
  });
  const { key } = await h.admit({ grants: { allowedTools: ["read_document", "plan_change", "web_fetch"] } });
  const first = await mcp(h, key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
  assert.equal(first.status, c.status);
  const r1 = JSON.parse(first.body).result as { tools: { name: string }[]; nextCursor: string };
  assert.deepEqual(r1.tools.map((t) => t.name), ["web_fetch", "read_document"], "local first, then only granted and allowed upstream tools");
  assert.equal(r1.nextCursor, "p2");
  const second = await mcp(h, key, { jsonrpc: "2.0", id: 2, method: "tools/list", params: { cursor: "p2", _meta: META } });
  assert.deepEqual((JSON.parse(second.body).result as { tools: { name: string }[] }).tools.map((t) => t.name), ["plan_change"], "the local entry once, on the first page");
});

test("contract shadow: an upstream web_fetch on any page, a duplicate or a malformed list is 502 upstream_error", async () => {
  const c = contractCase("shadow");
  ch = await channel();
  let page: unknown = { tools: [{ name: "web_fetch" }] };
  h = await harness({ policy: withFetch(ch.socket), tools: (r, res) => json(res, 200, { jsonrpc: "2.0", id: (JSON.parse(r.body) as { id: unknown }).id, result: page }) });
  const { key } = await h.admit({ grants: grants(h) });
  const list = (cursor?: string) => mcp(h!, key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { ...(cursor ? { cursor } : {}), _meta: META } });
  for (const [p, cursor] of [[{ tools: [{ name: "web_fetch", inputSchema: {} }] }, undefined], [{ tools: [{ name: "web_fetch", inputSchema: {} }] }, "later"], [{ tools: [{ name: "a", inputSchema: {} }, { name: "a", inputSchema: {} }] }, undefined], [{ tools: "x" }, undefined], [{ tools: [{ nam: "x" }] }, undefined]] as const) {
    page = p;
    const a = await list(cursor);
    assert.equal(a.status, c.status, JSON.stringify(p));
    assert.equal(a.headers["x-blacksand-refusal"], c.code);
  }
});

test("a local-only tools surface: no MCP upstream, web_fetch alone is listed and callable", async () => {
  ch = await channel();
  h = await harness({ policy: withFetch(ch.socket, (p) => { p.mcp = null; p.tools = { web_fetch: p.tools.web_fetch }; p.hooks = {}; p.principals.lab.grants.allowedTools = ["web_fetch"]; p.network.destinations = p.network.destinations.filter((d: { host: string }) => !["tools.example", "scanner.lab.svc"].includes(d.host)); }) });
  const { key } = await h.admit({ grants: { allowedTools: ["web_fetch"] } });
  const list = await mcp(h, key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
  assert.deepEqual((JSON.parse(list.body).result as { tools: { name: string }[] }).tools.map((t) => t.name), ["web_fetch"]);
  assert.equal((await mcp(h, key, fetchCall({ url: "https://page.example/doc" }))).status, 200);
});

test("web_fetch and suspension: a suspension cuts a fetch in flight with 403 issuer_suspended; later calls get the same", async () => {
  ch = await channel();
  const held: http.ServerResponse[] = [];
  h = await harness({ policy: withFetch(ch.socket) });
  ch.answer = (_r, res) => void held.push(res);
  const a = await h.admit({ grants: grants(h) });
  const inFlight = mcp(h, a.key, fetchCall({ url: "https://page.example/one" }, 1));
  while (held.length === 0) await new Promise((r) => setTimeout(r, 5));
  await h.gw.issuers.suspend("lab", { reason: "compromise" });
  const cut = await inFlight;
  assert.equal(cut.status, 403);
  assert.equal(cut.headers["x-blacksand-refusal"], "issuer_suspended");
  const later = await mcp(h, a.key, fetchCall({ url: "https://page.example/two" }, 2));
  assert.equal(later.headers["x-blacksand-refusal"], "issuer_suspended");
  assert.equal(ch.requests.length, 1);
  held[0]!.destroy();
});

test("contract owner-url: only the owner's records read with includePrivate=1 shows the fetch URL; digests never; bad opt-ins are 400", async () => {
  const c = contractCase("owner-url");
  const fetchChannel = await channel();
  const { FakePublisher, startPaths } = await import("./paths.ts");
  const { MCP_PROTOCOL_VERSION } = await import("../src/mcp-protocol.ts");
  const p = await startPaths({
    standing: new FakePublisher(),
    mutate: (raw) => {
      raw.tools.web_fetch = { effect: "allow", risk: "medium", outputTrust: "untrusted" };
      raw.webFetch = WEB_FETCH_BLOCK(fetchChannel.socket);
      raw.principals.cli.grants.allowedTools.push("web_fetch");
    },
  });
  try {
    const run = await p.admit("cli", { grants: { allowedTools: ["web_fetch"] } });
    const body = fetchCall({ url: "https://page.example/doc?q=one" });
    const fetched = await p.call("cli-gw", "POST", "/mcp", { authorization: `Bearer ${run.runKey}`, "mcp-protocol-version": MCP_PROTOCOL_VERSION, "mcp-method": "tools/call", "mcp-name": "web_fetch" }, body);
    assert.equal(fetched.status, 200, fetched.body);
    const owner = await p.admin("GET", "/admin/v1/records?includePrivate=1&limit=500");
    assert.equal(owner.status, c.status);
    const accept = (owner.json.records as Record<string, unknown>[]).find((r) => r.tool === "web_fetch" && r.event === "accept")!;
    assert.equal(accept.fetchUrl, "https://page.example/doc?q=one");
    assert.equal((owner.json.records as Record<string, unknown>[]).some((r) => "keyHash" in r || "subject" in r || "payload" in r), false, "admission digests never leave");
    const plain = await p.admin("GET", "/admin/v1/records?limit=500");
    assert.doesNotMatch(plain.body, /page\.example/);
    for (const bad of ["/admin/v1/records?includePrivate=0", "/admin/v1/records?includePrivate=1&includePrivate=1", "/admin/v1/records?includePrivate=true", "/admin/v1/usage?includePrivate=1"]) {
      const a = await p.admin("GET", bad);
      assert.equal(a.status, 400, bad);
      assert.equal(a.headers["x-blacksand-refusal"], "invalid_request", bad);
    }
    const control = await p.control("cli", "GET", `/control/v1/sessions/${run.sessionId}/records?includePrivate=1`);
    assert.equal(control.headers["x-blacksand-refusal"], "invalid_request", "never on a control path");
  } finally {
    await p.close();
    await fetchChannel.close();
  }
});

// R1-19 A11: a page with an unusable schema or cursor for a granted tool is not passed on as success.
test("R1-19 A11 tools/list refuses non-object input schemas, non-string cursors and descriptions with 502 upstream_error", async () => {
  ch = await channel();
  let page: unknown = {};
  h = await harness({ policy: withFetch(ch.socket), tools: (r, res) => json(res, 200, { jsonrpc: "2.0", id: (JSON.parse(r.body) as { id: unknown }).id, result: page }) });
  const { key } = await h.admit({ grants: grants(h) });
  for (const p of [
    { tools: [{ name: "read_document", inputSchema: 42 }] },
    { tools: [{ name: "read_document", inputSchema: {} }], nextCursor: 42 },
    { tools: [{ name: "read_document", inputSchema: {}, description: 7 }] },
    { tools: [{ name: "read_document" }] },
    { tools: ["read_document"] },
  ]) {
    page = p;
    const a = await mcp(h, key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
    assert.equal(a.headers["x-blacksand-refusal"], "upstream_error", JSON.stringify(p));
  }
  page = { tools: [{ name: "read_document", inputSchema: { type: "object" } }], nextCursor: "n" };
  assert.equal((await mcp(h, key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } })).status, 200);
});

// R1-20 A12: the caps are seeded from the startup replay (no history scan on the request path) and finished runs' windows go.
test("R1-20 A12 fetch rate windows: many old runs leave no keys once their minute has passed; the seed is the replay's last minute", async () => {
  const { FetchRates } = await import("../src/web-fetch.ts");
  const t0 = Date.UTC(2026, 11, 13, 12);
  const r = new FetchRates(Array.from({ length: 1000 }, (_, i) => ({ iss: "lab", run: `lab-1.${i}`, t: t0 })));
  assert.equal(r.spent("lab", "lab-1.0", t0 + 1000, 6, 30), true, "the issuer's cap counts the seeded minute");
  assert.equal(r.spent("lab", "lab-new", t0 + 61_000, 6, 30), false);
  assert.equal(r.size, 0, "every expired window is dropped");
  ch = await channel();
  h = await harness({ policy: withFetch(ch.socket) });
  assert.deepEqual(h.gw.runs.recentFetches, [], "a fresh gateway seeds nothing");
});

// R2-8 F7 (Astra round 2 probe): a numeric schema `type` or `properties` survived the merge, as did an envelope with both a result
// and `error: null`, and one with `error: 3`. Each is now 502 upstream_error; a real protocol error passes intact.
test("R2-8 F7 tools/list refuses unusable schemas and malformed error envelopes; a protocol error passes intact", async () => {
  ch = await channel();
  let answer: Record<string, unknown> = {};
  h = await harness({ policy: withFetch(ch.socket), tools: (r, res) => json(res, 200, { jsonrpc: "2.0", id: (JSON.parse(r.body) as { id: unknown }).id, ...answer }) });
  const { key } = await h.admit({ grants: grants(h) });
  const list = () => mcp(h!, key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
  for (const a of [
    { result: { tools: [{ name: "read_document", inputSchema: { type: 7 } }] } },
    { result: { tools: [{ name: "read_document", inputSchema: { type: "object", properties: 7 } }] } },
    { result: { tools: [{ name: "read_document", inputSchema: { type: "object", properties: { q: 1 } } }] } },
    { result: { tools: [{ name: "read_document", inputSchema: { type: "object", properties: { q: {} }, required: ["z"] } }] } },
    { result: { tools: [{ name: "read_document", inputSchema: {}, outputSchema: { type: "string" } }] } },
    { result: { tools: [] }, error: null },
    { error: 3 },
    { error: { code: "x", message: "m" } },
  ]) {
    answer = a;
    assert.equal((await list()).headers["x-blacksand-refusal"], "upstream_error", JSON.stringify(a));
  }
  answer = { error: { code: -32601, message: "Method not found" } };
  const protocol = await list();
  assert.deepEqual(JSON.parse(protocol.body).error, { code: -32601, message: "Method not found" });
  answer = { result: { tools: [{ name: "read_document", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }] } };
  assert.equal((await list()).status, 200);
});

// A3-4 (Astra round 3 probe, granted and allowed read_document): a property with numeric `type`, the same as an output schema,
// and a property `{"type":"object","properties":7}` each answer 502 upstream_error; a string property passes.
test("A3-4 tools/list refuses invalid property schemas at any level, in input and output schemas; a string property passes", async () => {
  ch = await channel();
  let answer: Record<string, unknown> = {};
  h = await harness({ policy: withFetch(ch.socket), tools: (r, res) => json(res, 200, { jsonrpc: "2.0", id: (JSON.parse(r.body) as { id: unknown }).id, ...answer }) });
  const { key } = await h.admit({ grants: grants(h) });
  const list = () => mcp(h!, key, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } });
  const valid = { type: "object", properties: { q: { type: "string" } } };
  for (const tool of [
    { name: "read_document", inputSchema: { type: "object", properties: { q: { type: 7 } } } },
    { name: "read_document", inputSchema: valid, outputSchema: { type: "object", properties: { q: { type: 7 } } } },
    { name: "read_document", inputSchema: { type: "object", properties: { q: { type: "object", properties: 7 } } } },
  ]) {
    answer = { result: { tools: [tool] } };
    assert.equal((await list()).headers["x-blacksand-refusal"], "upstream_error", JSON.stringify(tool));
  }
  answer = { result: { tools: [{ name: "read_document", inputSchema: valid }] } };
  assert.equal((await list()).status, 200);
});
