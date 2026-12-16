// The local refusal catalogue (S §10) on real sockets: every code the gateway answers itself, each produced by a request on a real
// listener, with its HTTP status and its `x-blacksand-refusal` header, and no denied request reaching the vendor. Also an 8 KiB run
// token as the data-plane carrier, an upload that stops or is cut mid-body, and the Serve data socket's login check. The last
// test fails if any catalogue code had no case. Breaks if a refusal changes code or status, loses its header, or reaches upstream.
//
// Native and vendor cases run on a whole gateway with two Claude logins (stack.ts); admission, carrier and admin-socket cases on a
// gateway whose signer this file holds; MCP and hook cases on the tools harness (stub-tools.ts). Time bounds use mock timers.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { after, mock, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";

import type { GatewayConfig } from "../src/config.ts";
import { MAX_JWT_BYTES, runKeySha256 } from "../src/ed25519-jwt.ts";
import { startGateway } from "../src/server.ts";
import { IMAGE, LOAD, noAclSystem, runFor, signer, stateDir, testPolicy, unflushedFs } from "./fixture.ts";
import { ADMIN, CONTROL, SETUP_A, type Stack, UA, type VendorHandler, call as rawCall, messagesStream, startStack } from "./stack.ts";
import { META, call as tool, harness, journalFaults, json, mcp } from "./stub-tools.ts";
import { ERASURE, OPENAI_CLIENT, OPENAI_ISSUER, QUALIFIED_UA, codexAuthJson } from "./stub-vendor.ts";
import { testRoot } from "./test-root.ts";

/** S §10 "Local refusal catalogue", every code. */
const CATALOGUE = [
  "invalid_request", "invalid_id", "invalid_utf8", "mcp_invalid_request", "invalid_output_cap", "payload_too_large", "encoded_request",
  "unauthorized", "run_unknown", "expired", "proxy_auth_required",
  "origin_forbidden", "run_killed", "policy_denied", "unsupported-field", "unsupported-beta", "provider-tool", "remote-input", "stored-state",
  "tool_denied", "tool_denied_flagged", "tool_denied_tainted", "guard_response_blocked",
  "not_found", "mcp_method_not_found", "method_not_allowed", "upload_timeout",
  "run_conflict", "check_busy", "budget_exhausted", "capacity_exceeded",
  "upstream_error", "encoded_response", "secret_in_response", "upstream_response_too_large", "upstream_timeout",
  "records_unavailable", "taint_not_durable", "state_unavailable", "credential_needs_owner", "guard_unavailable", "jwks_unavailable",
] as const;
type Code = (typeof CATALOGUE)[number];
const covered = new Set<Code>();
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }
function refused(answer: Answer, status: number, code: Code): void {
  assert.equal(answer.headers["x-blacksand-refusal"], code, `${code}: ${answer.status} ${answer.body}`);
  assert.equal(answer.status, status, code);
  covered.add(code);
}

/** One raw request: `body` and headers exactly as given (no defaults). */
function send(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string | Buffer; socketPath?: string }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...(o.socketPath ? { socketPath: o.socketPath } : { host: "127.0.0.1", port }), method: o.method ?? "GET", path: o.path, headers: o.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

/** Read one raw HTTP/1.1 answer head from a socket after writing `text`. */
function rawHead(connectTo: { port: number } | { path: string }, text: string): Promise<Answer> {
  return new Promise((resolve) => {
    const socket = "port" in connectTo ? net.connect(connectTo.port, "127.0.0.1") : net.connect(connectTo.path);
    let buf = "";
    socket.on("error", () => {});
    socket.on("data", (c: Buffer) => (buf += c.toString("latin1")));
    socket.on("close", () => {
      const [line, ...rest] = buf.split("\r\n\r\n")[0]!.split("\r\n");
      const headers = Object.fromEntries(rest.filter((l) => l.includes(":")).map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(line ?? "")?.[1] ?? 0), headers, body: "" });
    });
    socket.write(text);
  });
}

const MESSAGES = "/anthropic/v1/messages?beta=true";
const BODY = { model: "demo-model", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] };
const nativeHeaders = (key: string | null, extra: Record<string, string> = {}): Record<string, string> => ({
  ...(key === null ? {} : { authorization: `Bearer ${key}` }), "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "user-agent": UA, "content-type": "application/json", ...extra,
});
function post(port: number, key: string | null, body: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const text = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  return send(port, { method: "POST", path: MESSAGES, headers: { ...nativeHeaders(key, extra), "content-length": String(Buffer.byteLength(text)) }, body: text });
}
const messages = (s: Stack, key: string | null, body: unknown = BODY, extra: Record<string, string> = {}): Promise<Answer> => post(s.ports.data, key, body, extra);
const admin = (s: Stack, method: string, p: string, body?: unknown): Promise<Answer> =>
  rawCall(s.ports.admin, method, p, { authorization: `Bearer ${ADMIN}` }, body === undefined ? undefined : JSON.stringify(body));
const control = (s: Stack, method: string, p: string, body?: unknown): Promise<Answer> =>
  rawCall(s.ports.control, method, p, { authorization: `Bearer ${CONTROL}` }, body === undefined ? undefined : JSON.stringify(body));

/** Drive mocked timers forward until `done` settles, letting the gateway's own I/O run between ticks. */
async function tickUntil<T>(done: Promise<T>, stepMs: number, max = 200): Promise<T> {
  let settled = false;
  void done.then(() => (settled = true), () => (settled = true));
  for (let i = 0; i < max && !settled; i++) {
    mock.timers.tick(stepMs);
    for (let j = 0; j < 5 && !settled; j++) await turn();
  }
  return done;
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 100_000 && !check(); i++) await turn();
  assert.ok(check(), "condition never held");
};

async function freePorts(n: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: n }, () => new Promise<net.Server>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => resolve(server));
  })));
  const ports = servers.map((server) => (server.address() as net.AddressInfo).port);
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  return ports;
}

// ---- A gateway with no logins and a signer this file holds: admission, carriers, the admin socket ----

interface Bare {
  lab: ReturnType<typeof signer>;
  ports: { data: number; connect: number };
  control(method: string, p: string, body?: unknown): Promise<Answer>;
  data(key: string, body: unknown): Promise<Answer>;
  close(): Promise<void>;
}

async function bare(o: { serveSocket?: string; runs?: number } = {}): Promise<Bare> {
  const [data, connect, ctl, adm] = (await freePorts(4)) as [number, number, number, number];
  const lab = signer("lab");
  const policy = testPolicy({ lab }, (p) => {
    p.listeners = o.serveSocket
      ? {
        // Serve (addendum §2): a private data socket its forwarder reaches with one login, and a separate control bind.
        "serve-data": { planes: ["data"], socket: o.serveSocket, login: "operator@example.invalid" },
        "serve-control": { planes: ["control"], for: "serve-data", host: "127.0.0.1", port: ctl, tls: false },
        admin: { planes: ["admin"], host: "127.0.0.1", port: adm, tls: false },
      }
      : {
        "cluster-gw": { planes: ["data", "connect", "control"], ports: { data, connect, control: ctl }, host: "127.0.0.1", tls: false },
        admin: { planes: ["admin"], host: "127.0.0.1", port: adm, tls: false },
      };
    if (o.serveSocket) p.principals.lab.listener = "serve-data";
    p.adminSha256 = sha(ADMIN);
    p.principals.lab.controlSha256 = sha(CONTROL);
    if (o.runs !== undefined) p.capacity.runs = o.runs;
  }, LOAD);
  const config: GatewayConfig = {
    policyFile: "/unused", policySha256: "f".repeat(64), stateDir: stateDir(), imageDigest: IMAGE, tls: null, mcpToken: "mcp-upstream-token-for-tests-0001",
    hookTokens: new Map([["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN", "hook-token-for-tests-00000000001"]]),
  };
  const gateway = await startGateway({ config, policy, policySha256: "f".repeat(64), resolve: async () => ["127.0.0.1"], fs: unflushedFs, system: noAclSystem });
  return {
    lab, ports: { data, connect },
    control: (method, p, body) => rawCall(ctl, method, p, { authorization: `Bearer ${CONTROL}` }, body === undefined ? undefined : JSON.stringify(body)),
    data: (key, body) => post(data, key, body),
    close: () => gateway.close(),
  };
}

// ---- One whole gateway (two Claude logins, a vendor stand-in) for the native and vendor cases ----

let reply: VendorHandler = (_r, res) => messagesStream(res);
/** The stack's clock: real time plus an offset a case may move (back behind the last record, or past a deadline). */
const clock = { offset: 0 };
let main: Stack | null = null;
const stack = async (): Promise<Stack> =>
  (main ??= await startStack({ handler: (r, res, i) => reply(r, res, i), now: () => Date.now() + clock.offset, mutate: (p) => (p.providers.anthropic.routes.messages.responseBytes = 4096) }));
after(async () => {
  mock.timers.reset();
  await main?.close();
});

test("framing, routing and carriers: origin_forbidden, encoded_request, not_found, method_not_allowed, unauthorized, run_unknown", async () => {
  const s = await stack();
  const { runKey } = await s.admit();
  refused(await messages(s, runKey, BODY, { origin: "https://example.com" }), 403, "origin_forbidden");
  refused(await messages(s, runKey, BODY, { "content-encoding": "gzip" }), 415, "encoded_request");
  refused(await send(s.ports.data, { path: "/nope" }), 404, "not_found");
  refused(await send(s.ports.data, { path: "/mcp" }), 405, "method_not_allowed");
  refused(await messages(s, null), 401, "unauthorized");
  refused(await messages(s, randomBytes(32).toString("hex")), 401, "run_unknown");
  assert.equal(s.vendor.requests.length, 0, "no denied request reaches the vendor");
});

test("body checks: invalid_utf8, invalid_request, invalid_output_cap, payload_too_large, policy_denied and the wire classes", async () => {
  const s = await stack();
  const { runKey } = await s.admit();
  const { model: _m, ...noModel } = BODY;
  const { max_tokens: _t, ...noCap } = BODY;
  refused(await messages(s, runKey, Buffer.from([0x7b, 0xff, 0x7d])), 400, "invalid_utf8");
  refused(await messages(s, runKey, noModel), 400, "invalid_request");
  refused(await messages(s, runKey, noCap), 400, "invalid_output_cap");
  refused(await messages(s, runKey, { ...BODY, messages: [{ role: "user", content: "x".repeat(1_048_577) }] }), 413, "payload_too_large");
  refused(await messages(s, runKey, { ...BODY, model: "other-model" }), 403, "policy_denied");
  refused(await messages(s, runKey, { ...BODY, frobnicate: true }), 403, "unsupported-field");
  refused(await messages(s, runKey, BODY, { "anthropic-beta": "oauth-2025-04-20,made-up-beta" }), 403, "unsupported-beta");
  refused(await messages(s, runKey, { ...BODY, tools: [{ type: "web_search_20250305", name: "web_search" }] }), 403, "provider-tool");
  refused(await messages(s, runKey, { ...BODY, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }] }), 403, "remote-input");
  assert.equal(s.vendor.requests.length, 0);
});

test("vendor answers the gateway will not pass: upstream_error, encoded_response, secret_in_response, upstream_response_too_large", async () => {
  const s = await stack();
  const { runKey } = await s.admit();
  const plain = { ...BODY, stream: false };
  try {
    reply = (_r, res) => res.destroy();
    refused(await messages(s, runKey, plain), 502, "upstream_error");
    reply = (_r, res) => void res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end("x");
    refused(await messages(s, runKey, plain), 502, "encoded_response");
    reply = (_r, res) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", content: [{ type: "text", text: `see ${SETUP_A}` }] }));
    refused(await messages(s, runKey, plain), 502, "secret_in_response");
    reply = (_r, res) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", content: [{ type: "text", text: "x".repeat(8192) }] }));
    refused(await messages(s, runKey, plain), 502, "upstream_response_too_large");
  } finally {
    reply = (_r, res) => messagesStream(res);
  }
});

test("time bounds on fake timers: upload_timeout (a body that goes silent reaches no vendor), upstream_timeout (a silent vendor)", async () => {
  const s = await stack();
  const { runKey } = await s.admit();
  const before = s.vendor.requests.length;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const text = JSON.stringify(BODY);
    const partial = new Promise<Answer>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: s.ports.data, method: "POST", path: MESSAGES, headers: { ...nativeHeaders(runKey), "content-length": String(text.length) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.write(text.slice(0, 10)); // then silence
    });
    refused(await tickUntil(partial, 1000), 408, "upload_timeout");
    assert.equal(s.vendor.requests.length, before, "a stopped upload reaches no vendor");

    reply = () => {}; // never answers
    const silent = messages(s, runKey, { ...BODY, stream: false });
    await until(() => s.vendor.requests.length === before + 1);
    refused(await tickUntil(silent, 5000), 504, "upstream_timeout");
  } finally {
    mock.timers.reset();
    reply = (_r, res) => messagesStream(res);
  }
});

test("an upload cut mid-body reaches no vendor and leaves the run serving", async () => {
  const s = await stack();
  const { runKey } = await s.admit();
  const before = s.vendor.requests.length;
  await new Promise<void>((resolve) => {
    const socket = net.connect(s.ports.data, "127.0.0.1", () => {
      const headers = Object.entries({ ...nativeHeaders(runKey), "content-length": "500" }).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.write(`POST ${MESSAGES} HTTP/1.1\r\nhost: gateway.test\r\n${headers}\r\n{"model":`, () => socket.destroy());
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve());
  });
  const ok = await messages(s, runKey);
  assert.equal(ok.status, 200, ok.body);
  assert.equal(s.vendor.requests.length, before + 1, "only the complete request reached the vendor");
});

test("gateway state: records_unavailable (no line space), state_unavailable (clock behind the last record), expired (deadline passed)", async () => {
  const s = await stack();
  const { runKey } = await s.admit();
  const before = s.vendor.requests.length;
  const records = s.gateway.gw.records;
  records.holdBack(() => Number.MAX_SAFE_INTEGER);
  try {
    refused(await messages(s, runKey), 503, "records_unavailable");
  } finally {
    records.holdBack(() => 65_536);
  }
  clock.offset = records.lastTime - Date.now() - 60_000;
  try {
    refused(await messages(s, runKey), 503, "state_unavailable");
  } finally {
    clock.offset = 0;
  }
  assert.equal(s.vendor.requests.length, before);
  clock.offset = 3601 * 1000; // past the run's deadline, an hour out; the last case on this gateway
  refused(await messages(s, runKey), 401, "expired");
});

// ---- Admission and carriers, on a gateway whose signer this file holds ----

test("admission and kills: invalid_id, run_conflict, run_killed, proxy_auth_required", async () => {
  const b = await bare();
  try {
    refused(await b.control("PUT", "/control/v1/runs/not!an!id", {}), 400, "invalid_id");
    const r = runFor(b.lab, Math.floor(Date.now() / 1000));
    const put = await b.control("PUT", `/control/v1/runs/${r.runId}`, r.body());
    assert.equal(put.status, 200, put.body);
    // The same run ID and token with another key: not the run that was admitted.
    refused(await b.control("PUT", `/control/v1/runs/${r.runId}`, { ...r.body(), runKeySha256: runKeySha256(randomBytes(32).toString("hex")) }), 409, "run_conflict");
    assert.equal((await b.control("POST", `/control/v1/runs/${r.runId}/kill`, {})).status, 200);
    refused(await b.data(r.runKey, BODY), 403, "run_killed");
    refused(await rawHead({ port: b.ports.connect }, "CONNECT egress.example:443 HTTP/1.1\r\nHost: egress.example:443\r\n\r\n"), 407, "proxy_auth_required");
  } finally {
    await b.close();
  }
});

test("an 8 KiB run token is a data-plane carrier; one byte more is unauthorized", async () => {
  const b = await bare();
  try {
    const nowS = Math.floor(Date.now() / 1000);
    const r = runFor(b.lab, nowS);
    const grants = (pad: string[]) => ({ allowedTools: ["read_document", ...pad], allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [], intranet: [], creditFallback: false, repos: {} });
    const sign = (pad: string[]): string => b.lab.sign({ runId: r.runId, sessionId: r.sessionId, deadline: r.deadline, subject: "agent", nowSeconds: nowS, grants: grants(pad) });
    // Tool names the ceiling drops pad the token: whole names first, then one name grown a character at a time.
    const pad: string[] = [];
    const name = (): string => `p${pad.length}.${"x".repeat(100)}`;
    while (sign([...pad, name()]).length <= MAX_JWT_BYTES) pad.push(name());
    let tail = "";
    while (sign([...pad, `t.${tail}x`]).length <= MAX_JWT_BYTES) tail += "x";
    const token = sign([...pad, `t.${tail}`]);
    assert.ok(token.length <= MAX_JWT_BYTES && token.length >= MAX_JWT_BYTES - 2, String(token.length));
    const put = await b.control("PUT", `/control/v1/runs/${r.runId}`, r.body(token));
    assert.equal(put.status, 200, put.body);
    // Accepted as the carrier: the request gets past authentication to the body checks (no output cap: invalid_output_cap).
    const { max_tokens: _t, ...noCap } = BODY;
    refused(await b.data(token, noCap), 400, "invalid_output_cap");
    const answer = await b.data(`${token}${"A".repeat(MAX_JWT_BYTES + 1 - token.length)}`, noCap);
    assert.equal(answer.status, 401);
    assert.equal(answer.headers["x-blacksand-refusal"], "unauthorized");
  } finally {
    await b.close();
  }
});

// ---- Gateways with one setting changed ----

test("capacity_exceeded: the gateway's run cap refuses another admission", async () => {
  const b = await bare({ runs: 1 });
  try {
    const nowS = Math.floor(Date.now() / 1000);
    const first = runFor(b.lab, nowS);
    assert.equal((await b.control("PUT", `/control/v1/runs/${first.runId}`, first.body())).status, 200);
    const second = runFor(b.lab, nowS, { session: "lab-s2" });
    refused(await b.control("PUT", `/control/v1/runs/${second.runId}`, second.body()), 429, "capacity_exceeded");
  } finally {
    await b.close();
  }
});

test("credential_needs_owner: every login suspended", async () => {
  const s = await startStack({ handler: (_r, res) => messagesStream(res) });
  try {
    const { runKey } = await s.admit();
    for (const label of ["ultra-a", "ultra-b"]) {
      const suspended = await admin(s, "POST", `/admin/v1/providers/anthropic/credentials/${label}/suspend`);
      assert.equal(suspended.status, 200, suspended.body);
    }
    refused(await messages(s, runKey), 503, "credential_needs_owner");
    assert.equal(s.vendor.requests.length, 0);
  } finally {
    await s.close();
  }
});

test("jwks_unavailable: an issuer whose key set cannot be fetched admits nothing", async () => {
  const s = await startStack({
    handler: (r, res) => (r.path === "/keys" ? void res.writeHead(500).end() : messagesStream(res)),
    mutate: (p, port) => {
      delete p.principals.lab.jwks;
      p.principals.lab.jwksUrl = `https://issuer.example:${port}/keys`;
      p.network.destinations.push({ host: "issuer.example", port });
    },
  });
  try {
    const r = runFor(signer("lab"), Math.floor(Date.now() / 1000));
    refused(await control(s, "PUT", `/control/v1/runs/${r.runId}`, r.body()), 503, "jwks_unavailable");
  } finally {
    await s.close();
  }
});

/** The stack's policy plus a Codex provider with an owner check and a Responses route (stored-state and check_busy). */
function withCodex(p: Record<string, any>, port: number): void {
  const transport = { host: { source: "authority", reason: "pinned destination" }, "accept-encoding": { source: "identity", reason: "scannable reply" } };
  const bearer = { authorization: { source: "grantBearer", reason: "subscription authentication" }, "chatgpt-account-id": { source: "grantAccountId", reason: "account selection" } };
  const length = { "content-length": { source: "bodyBytes", reason: "checked serialization" } };
  p.network.destinations.push({ host: "chatgpt.com", port }, { host: "auth.openai.com", port });
  p.providers.openai = {
    acknowledgement: { mode: "chatgpt-cli-import-refresh-substitution", record: "owner-2026-12-12" },
    credentials: [{ label: "main", kind: "chatgpt" }], models: ["demo-codex"], quotaCheck: { enabled: true, operation: "codex-usage" },
    refresh: {
      issuer: OPENAI_ISSUER, clientId: OPENAI_CLIENT, url: `https://auth.openai.com:${port}/oauth/token`, encoding: "json", leadSeconds: 300, timeoutMs: 5000, responseBytes: 65536,
      add: { ...transport, ...length, "content-type": { source: "constant", value: "application/json", reason: "token request encoding" }, "user-agent": { source: "lastCliUserAgent", reason: "the cli own user agent" } },
    },
    routes: {
      "codex-responses": {
        route: "qualify", class: "subscription", client: "codex", method: "POST", path: "/openai/v1/responses", url: `https://chatgpt.com:${port}/backend-api/codex/responses`,
        requestBytes: 1048576, responseBytes: 8388608, pass: ["content-type", "accept", "user-agent"], betas: [], return: ["content-type"], qualified: null,
        fixtures: { qualificationUserAgent: QUALIFIED_UA }, add: { ...bearer, ...length, ...transport },
      },
      "codex-usage": {
        route: "qualify", class: "subscription", client: "codex", method: "GET", path: null, url: `https://chatgpt.com:${port}/backend-api/wham/usage`,
        requestBytes: 1, responseBytes: 65536, pass: [], betas: [], return: ["content-type"], qualified: null, add: { ...bearer, ...transport },
      },
    },
  };
  const ceiling = p.principals.lab.grants;
  ceiling.billing.push("subscription:openai");
  ceiling.operations.push("codex-responses");
  ceiling.allowedModels.push("demo-codex");
}

test("stored-state (Responses store:true) and check_busy (a second owner check while one is in flight)", async () => {
  let hold: (() => void) | null = null;
  const s = await startStack({
    handler: (r, res) => {
      if (r.path === "/backend-api/wham/usage") hold = () => json(res, 200, { plan_type: "pro" });
      else messagesStream(res);
    },
    mutate: withCodex,
  });
  try {
    const nowS = Math.floor(Date.now() / 1000);
    const imported = await admin(s, "POST", "/admin/v1/providers/openai/credentials", { label: "main", material: codexAuthJson(nowS + 86_400) });
    assert.equal(imported.status, 200, imported.body);
    const activated = await admin(s, "POST", "/admin/v1/providers/openai/credentials/main/activate", ERASURE(new Date(Date.now() - 1000).toISOString()));
    assert.equal(activated.status, 200, activated.body);
    const { runKey } = await s.admit({ billing: ["subscription:anthropic", "subscription:openai"], operations: ["messages", "codex-responses"], allowedModels: ["demo-model", "demo-codex"] });
    const text = JSON.stringify({ model: "demo-codex", input: "hi", store: true, max_output_tokens: 100 });
    refused(await send(s.ports.data, { method: "POST", path: "/openai/v1/responses", headers: { authorization: `Bearer ${runKey}`, "content-type": "application/json", "user-agent": QUALIFIED_UA, "content-length": String(text.length) }, body: text }), 403, "stored-state");

    const first = admin(s, "POST", "/admin/v1/providers/openai/credentials/main/quota-check");
    await until(() => hold !== null);
    refused(await admin(s, "POST", "/admin/v1/providers/openai/credentials/main/quota-check"), 409, "check_busy");
    hold!();
    const done = await first;
    assert.equal(done.status, 200, done.body);
    assert.equal(s.vendor.requests.filter((r) => r.path === "/backend-api/wham/usage").length, 1, "the busy press made no upstream call");
  } finally {
    await s.close();
  }
});

// ---- MCP and guard hooks (the tools harness) ----

test("MCP: mcp_invalid_request, mcp_method_not_found, tool_denied, tool_denied_flagged, tool_denied_tainted, budget_exhausted", async () => {
  const flagging = await harness({ hook: (_r, res) => json(res, 200, { version: 1, decision: "flag" }), hookConfig: { mode: "enforce" } });
  try {
    const { key } = await flagging.admit();
    refused(await mcp(flagging, key, "{", { "mcp-method": "tools/list" }), 400, "mcp_invalid_request");
    refused(await mcp(flagging, key, { jsonrpc: "2.0", id: 1, method: "resources/list", params: { _meta: META } }), 404, "mcp_method_not_found");
    refused(await mcp(flagging, key, tool("delete_document")), 403, "tool_denied");
    assert.equal((await mcp(flagging, key, tool("read_document"))).status, 200, "the hook flags the session");
    refused(await mcp(flagging, key, tool("apply_change")), 403, "tool_denied_flagged");
  } finally {
    await flagging.close();
  }
  const hookless = await harness({ policy: (p) => (p.tools.read_document.postHooks = []) });
  try {
    const run = await hookless.admit();
    assert.equal((await mcp(hookless, run.key, tool("read_document"))).status, 200, "untrusted output taints the session");
    refused(await mcp(hookless, run.key, tool("apply_change")), 403, "tool_denied_tainted");
    const spent = await hookless.admit({ limits: { calls: 1 } });
    assert.equal((await mcp(hookless, spent.key, tool("list_trusted"))).status, 200);
    refused(await mcp(hookless, spent.key, tool("list_trusted")), 429, "budget_exhausted");
  } finally {
    await hookless.close();
  }
});

test("hooks and journal: guard_response_blocked, guard_unavailable, taint_not_durable", async () => {
  const deny = await harness({ hook: (_r, res) => json(res, 200, { version: 1, decision: "deny" }), hookConfig: { mode: "enforce" } });
  try {
    refused(await mcp(deny, (await deny.admit()).key, tool("read_document")), 403, "guard_response_blocked");
  } finally {
    await deny.close();
  }
  const down = await harness({ hook: (_r, res) => json(res, 500, {}), hookConfig: { mode: "enforce", failMode: "closed" } });
  try {
    refused(await mcp(down, (await down.admit()).key, tool("read_document")), 503, "guard_unavailable");
  } finally {
    await down.close();
  }
  const faults = journalFaults();
  const broken = await harness({ fs: faults.fs, policy: (p) => (p.tools.read_document.postHooks = []) });
  try {
    const { key } = await broken.admit();
    faults.on = true;
    refused(await mcp(broken, key, tool("read_document")), 503, "taint_not_durable");
  } finally {
    faults.on = false;
    await broken.close();
  }
});

// ---- The Serve data socket (addendum §2: its forwarder supplies exactly one login, on data only) ----

test("a Serve data socket takes only its configured login, once, with data authentication", async () => {
  const dir = testRoot("gw-s-");
  fs.mkdirSync(path.join(dir, "serve"), { mode: 0o700 });
  fs.chmodSync(path.join(dir, "serve"), 0o700);
  const socket = path.join(dir, "serve", "s");
  const b = await bare({ serveSocket: socket });
  try {
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600, "private to the binder");
    const login = { "tailscale-user-login": "operator@example.invalid" };
    const r = runFor(b.lab, Math.floor(Date.now() / 1000));
    assert.equal((await b.control("PUT", `/control/v1/runs/${r.runId}`, r.body())).status, 200);
    const ask = (headers: Record<string, string>, p = "/healthz") => send(0, { socketPath: socket, path: p, headers });
    assert.equal((await ask(login)).status, 200, "health is public only behind the login");
    for (const headers of [{}, { "tailscale-user-login": "other@example.invalid" }, { authorization: `Bearer ${r.runKey}` }]) refused(await ask(headers), 401, "unauthorized");
    // The login plus the run's own carrier reaches the run; the login alone authenticates none.
    const text = JSON.stringify(BODY);
    const native = (key: string | null) => send(0, { socketPath: socket, method: "POST", path: MESSAGES, headers: { ...nativeHeaders(key), ...login, "content-length": String(Buffer.byteLength(text)) }, body: text });
    refused(await native(null), 401, "unauthorized");
    const authed = await native(r.runKey);
    assert.ok(authed.status !== 401 && authed.headers["x-blacksand-refusal"] !== "run_unknown", authed.body);
    const twice = await rawHead({ path: socket }, `GET /healthz HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: operator@example.invalid\r\nTailscale-User-Login: operator@example.invalid\r\nConnection: close\r\n\r\n`);
    assert.equal(twice.status, 401, "two login headers are not one login");
    // Data only: no control route answers on the Serve socket, even with the control bearer and the login.
    refused(await ask({ ...login, authorization: `Bearer ${CONTROL}` }, `/control/v1/sessions/${r.sessionId}/status`), 404, "not_found");
  } finally {
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Last: every catalogue code had a case above.
test("every catalogue code has a socket case", () => {
  assert.deepEqual(CATALOGUE.filter((code) => !covered.has(code)), []);
});
