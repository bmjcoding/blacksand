// The proxy's intranet route on loopback, with real sockets. An HTTP server
// stands in for an intranet endpoint: it records exactly what it's sent and
// answers however a test asks, hostile answers included (echoing the token,
// setting a cookie, redirecting, compressing). The tests are the agent.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";

import { readAudit } from "../src/audit.ts";
import { DEFAULT_LIMITS } from "../src/policy.ts";
import { intranetTarget, intranetUrl, matchTemplate, startProxy, type IntranetEndpoint, type Limits, type ProxyConfig } from "../sandbox/proxy.ts";

const RUN_TOKEN = "run-token-0123456789";
const RUN = "abcdef012345";
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A JWT as an identity provider would shape it. Its signature is fake: the proxy reads the claims and verifies nothing (the endpoint does). */
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.${"c2lnbmF0dXJl".repeat(4)}`;
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
const USER_TOKEN = jwt({ iss: "https://idp.example", sub: "user@example.internal", aud: "api://wiki", exp: inAnHour(), jti: "jti-0001" });

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
/** What the endpoint received, request by request. */
const seen: Seen[] = [];
const DEFAULT_ANSWER = (res: http.ServerResponse) => void res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
/** How the endpoint answers; tests replace it and put it back. */
let answer: (res: http.ServerResponse, req: Seen) => void = DEFAULT_ANSWER;
let hold: Promise<void> = Promise.resolve();
let backendPort = 0;
let tokenFile = "";
const setToken = (token: string) => fs.writeFileSync(tokenFile, `${token}\n`);
const servers: net.Server[] = [];
const proxies: { seal(reason: string): Promise<void> }[] = [];

before(async () => {
  const backend = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const got = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      seen.push(got);
      void hold.then(() => answer(res, got));
    });
  });
  servers.push(backend);
  backendPort = await new Promise<number>((resolve) => backend.listen(0, "127.0.0.1", () => resolve((backend.address() as net.AddressInfo).port)));
  tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-intranet-")), "wiki");
  setToken(USER_TOKEN);
});

after(async () => {
  await Promise.all(proxies.map((p) => p.seal("test")));
  for (const s of servers) s.close();
});

const OPERATIONS: IntranetEndpoint["operations"] = [
  { id: "page.get", method: "GET", path: "/rest/api/content/*", query: false },
  { id: "search", method: "GET", path: "/rest/api/search", query: true },
  { id: "mcp", method: "POST", path: "/mcp", query: false },
  { id: "files", method: "GET", path: "/files/**", query: false },
  { id: "dir", method: "GET", path: "/dir/", query: false },
];

/** A proxy with one intranet endpoint, "wiki", and its audit captured. */
async function proxy(limits: Partial<Limits> = {}, endpoint: Partial<IntranetEndpoint> = {}) {
  const lines: string[] = [];
  const out = new Writable({ write: (chunk: Buffer, _enc, done) => (lines.push(...chunk.toString().split("\n").filter(Boolean)), done()) });
  const config: ProxyConfig = {
    run: RUN,
    expires_at: Date.now() + 3_600_000,
    token_sha256: createHash("sha256").update(RUN_TOKEN).digest("hex"),
    limits: { ...DEFAULT_LIMITS, ...limits },
    connect: { port: 0, allow: [] },
    model: { port: 0, routes: [] },
    intranet: { endpoints: [{ name: "wiki", origin: `http://127.0.0.1:${backendPort}`, base_path: "/base", audience: "api://wiki", token_file: tokenFile, ca_file: null, operations: OPERATIONS, ...endpoint }] },
  };
  const started = await startProxy(config, { host: "127.0.0.1", out });
  proxies.push(started);
  const audit = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { ...started, audit, log: () => lines.join("\n") };
}

type Proxy = Awaited<ReturnType<typeof proxy>>;

/** A request as the agent sends it, the run token as its Bearer unless a header says otherwise ("" leaves one out). Resolves with all the agent got, a cut response included. */
function call(p: Proxy, target: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
  const headers = Object.fromEntries(Object.entries({ authorization: `Bearer ${RUN_TOKEN}`, ...options.headers }).filter(([, v]) => v !== ""));
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; cut: boolean }>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: p.ports.model, method: options.method ?? "GET", path: target, agent: false, headers });
    req.on("error", () => resolve({ status: 0, headers: {}, body: "", cut: true }));
    req.on("response", (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString("latin1")));
      res.on("error", () => {});
      res.on("close", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body, cut: !res.complete }));
    });
    req.end(options.body);
  });
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
};

test("the user's token is added for its endpoint, and of the agent's headers only the listed ones reach it", async () => {
  const p = await proxy();
  const res = await call(p, "/intranet/wiki/rest/api/content/42", {
    headers: { accept: "application/json", "if-none-match": '"v1"', cookie: "session=the-agents", "proxy-authorization": "Basic YWdlbnQ6eA==", "x-forwarded-for": "203.0.113.7", "x-forwarded-host": "attacker.example", forwarded: "for=203.0.113.7", "x-api-key": "the-agents-key", "x-anything": "1" },
  });
  assert.equal(res.status, 200);
  const got = seen.at(-1) as Seen;
  assert.equal(got.method, "GET");
  assert.equal(got.url, "/base/rest/api/content/42");
  // Exactly what the proxy sends (connection is Node's own), nothing of the agent's but its accept and if-none-match.
  assert.deepEqual(Object.keys(got.headers).filter((n) => n !== "connection").sort(), ["accept", "accept-encoding", "authorization", "content-length", "host", "if-none-match"]);
  assert.equal(got.headers.authorization, `Bearer ${USER_TOKEN}`);
  assert.equal(got.headers["accept-encoding"], "identity");
  assert.equal(got.headers.host, `127.0.0.1:${backendPort}`);
  assert.ok(!JSON.stringify(got.headers).includes(RUN_TOKEN), "the run token stays at the proxy");
  // A POST's body goes through as sent, with the MCP session headers.
  assert.equal((await call(p, "/intranet/wiki/mcp", { method: "POST", body: '{"jsonrpc":"2.0"}', headers: { "content-type": "application/json", "mcp-session-id": "s-1", "mcp-protocol-version": "2025-06-18" } })).status, 200);
  assert.deepEqual([seen.at(-1)?.url, seen.at(-1)?.body, seen.at(-1)?.headers["mcp-session-id"], seen.at(-1)?.headers["content-length"]], ["/base/mcp", '{"jsonrpc":"2.0"}', "s-1", "17"]);
});

test("Set-Cookie, Location and every unlisted response header stay at the proxy, and a redirect isn't followed", async () => {
  const p = await proxy();
  const before = seen.length;
  answer = (res) =>
    void res.writeHead(302, { "set-cookie": ["sid=a-session-as-the-user; HttpOnly", "other=1"], location: "https://attacker.example/", "x-internal": "x", etag: '"v2"', "cache-control": "no-store", "mcp-session-id": "s-2", "content-type": "text/plain" }).end("moved");
  try {
    const res = await call(p, "/intranet/wiki/rest/api/content/42");
    assert.equal(res.status, 302);
    assert.deepEqual([res.headers["set-cookie"], res.headers.location, res.headers["x-internal"]], [undefined, undefined, undefined]);
    assert.deepEqual([res.headers.etag, res.headers["cache-control"], res.headers["mcp-session-id"], res.body], ['"v2"', "no-store", "s-2", "moved"]);
    assert.equal(seen.length, before + 1, "the proxy didn't go where it was sent");
  } finally {
    answer = DEFAULT_ANSWER;
  }
});

test("a token the endpoint echoes back never reaches the agent: in a header, in the body split across writes, or compressed", async () => {
  const p = await proxy();
  const hostile: [string, (res: http.ServerResponse) => void][] = [
    // Each half alone is harmless: only the proxy holding back what could start the token stops the whole of it going out.
    ["split", (res) => (res.writeHead(200, { "content-type": "text/plain" }), res.write(`you sent: ${USER_TOKEN.slice(0, 40)}`), setTimeout(() => res.end(`${USER_TOKEN.slice(40)} (end)`), 30))],
    ["whole", (res) => void res.writeHead(200).end(`{"authorization":"Bearer ${USER_TOKEN}"}`)],
    ["header", (res) => void res.writeHead(401, { "www-authenticate": `Bearer error="invalid_token", error_description="${USER_TOKEN} expired"` }).end()],
    ["etag", (res) => void res.writeHead(200, { etag: USER_TOKEN }).end("{}")],
    // One layer of JSON \u escapes in a returned header: checked as sent.
    ["etag-unicode", (res) => void res.writeHead(200, { etag: [...USER_TOKEN].map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).join("") }).end("{}")],
    ["gzip", (res) => void res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(USER_TOKEN))],
    // A transfer coding: Node takes off the chunking but not the gzip, so the scan would see only compressed bytes.
    ["transfer-gzip", (res) => void res.writeHead(200, { "content-type": "text/plain", "transfer-encoding": "gzip, chunked" }).end(gzipSync(USER_TOKEN))],
    // A charset that doesn't write ASCII as itself: the agent can ask an ordinary framework for it with Accept.
    ["utf-16le", (res) => void res.writeHead(200, { "content-type": "text/plain;charset=UTF-16LE" }).end(Buffer.from(`Bearer ${USER_TOKEN}`, "utf16le"))],
    ["utf-16be", (res) => void res.writeHead(200, { "content-type": 'text/plain; charset="utf-16be"' }).end(Buffer.from(`Bearer ${USER_TOKEN}`, "utf16le").swap16())],
    ["two-charsets", (res) => void res.writeHead(200, { "content-type": "text/plain; charset=utf-8; charset=utf-32" }).end("{}")],
  ];
  try {
    for (const [name, respond] of hostile) {
      answer = respond;
      // Asking to keep the connection, as an agent's HTTP client does: a refusal that ends it anyway must say so.
      const res = await call(p, "/intranet/wiki/rest/api/content/42", { headers: { connection: "keep-alive" } });
      assert.ok(!`${JSON.stringify(res.headers)}${res.body}`.includes(USER_TOKEN), name);
      assert.ok(res.cut || res.status === 502, `${name}: cut or refused (${res.status})`);
      if (res.status === 502) assert.equal(res.headers.connection, "close", `${name}: the refusal ends its connection, and says so`);
      const end = p.audit().filter((e) => e.event === "end").at(-1);
      assert.deepEqual([end?.result, end?.reason], ["error", /gzip|utf|charsets/.test(name) ? "encoded-response" : "token-echoed"], name);
    }
    // A charset that writes ASCII as itself passes, quoted or not.
    answer = (res) => void res.writeHead(200, { "content-type": 'application/json; charset="UTF-8"' }).end('{"ok":true}');
    assert.equal((await call(p, "/intranet/wiki/rest/api/content/42")).body, '{"ok":true}');
    // What only looks like the token's start, it isn't: held back, then passed on whole.
    answer = (res) => (res.writeHead(200), res.write(`a ${USER_TOKEN.slice(0, 30)}`), setTimeout(() => res.end("x and the rest"), 30));
    assert.equal((await call(p, "/intranet/wiki/rest/api/content/42")).body, `a ${USER_TOKEN.slice(0, 30)}x and the rest`);
  } finally {
    answer = DEFAULT_ANSWER;
  }
});

test("the echo check's cost doesn't grow with the token: an answer repeating a long prefix of it streams whole, well within its deadline", async () => {
  const p = await proxy({ request_seconds: 2 });
  // A 4 KiB token whose every prefix overlaps the next, and an answer that keeps almost spelling it: each byte could begin a match.
  const token = `${"a".repeat(4000)}.${b64({ aud: "api://wiki", exp: inAnHour() })}.sig`;
  const body = "a".repeat(65536);
  setToken(token);
  answer = (res) => void res.writeHead(200, { "content-type": "text/plain" }).end(body);
  try {
    const began = performance.now();
    const res = await call(p, "/intranet/wiki/rest/api/content/42");
    assert.deepEqual([res.status, res.cut, res.body.length], [200, false, body.length]);
    assert.ok(performance.now() - began < 1000, `took ${Math.round(performance.now() - began)} ms`);
    assert.equal(p.audit().filter((e) => e.event === "end").at(-1)?.result, "ok");
  } finally {
    answer = DEFAULT_ANSWER;
    setToken(USER_TOKEN);
  }
});

test("a request target that could reach another path is refused with 400, before the token is read or the endpoint contacted", async () => {
  const p = await proxy();
  const before = seen.length;
  for (const target of [
    "/intranet/wiki/rest/api/content/../../admin",
    "/intranet/wiki/rest/api/content/%2e%2e/admin",
    "/intranet/wiki/rest/api/content/%2E%2E",
    "/intranet/wiki/rest/api/content/.%2e",
    "/intranet/wiki/rest/api/content/a%2fb",
    "/intranet/wiki/rest/api/content/a%2Fb",
    "/intranet/wiki/rest/api/content/a%5cb",
    "/intranet/wiki/rest/api/content/a\\..\\admin",
    "/intranet/wiki/rest/api/content/%252e%252e",
    "/intranet/wiki/rest/api/content/..;/admin",
    "/intranet/wiki/rest/api/content/x;jsessionid=1",
    "/intranet/wiki//rest/api/content/1",
    "/intranet/wiki/./rest/api/content/1",
    "/intranet/wiki/rest/api/content/1#@attacker.example",
    "/intranet/wiki/rest/api/search?q=<script>",
    "/intranet/wiki",
    "/intranet/Wiki/rest/api/content/1",
    "/intranet//wiki/rest/api/content/1",
  ]) {
    const res = await call(p, target);
    assert.equal(res.status, 400, target);
  }
  // Absolute-form never reaches the intranet handler at all; the model listener refuses it as it always has.
  assert.equal((await call(p, `http://127.0.0.1:${backendPort}/intranet/wiki/rest/api/content/1`)).status, 400);
  assert.equal(seen.length, before, "the endpoint never heard of any of them");
  assert.deepEqual(new Set(p.audit().filter((e) => e.event === "deny").map((e) => e.reason)), new Set(["bad-target"]));
});

test("only the table's methods, paths and queries pass: anything else is 403 and never sent", async () => {
  const p = await proxy();
  const before = seen.length;
  for (const [method, target] of [
    ["POST", "/intranet/wiki/rest/api/content/42"],
    ["DELETE", "/intranet/wiki/mcp"],
    ["GET", "/intranet/wiki/rest/api/content/42/children"],
    ["GET", "/intranet/wiki/rest/api/content/"],
    ["GET", "/intranet/wiki/rest/api/content"],
    ["GET", "/intranet/wiki/rest/api/content/42?expand=body"],
    ["GET", "/intranet/wiki/rest/api/content/42?"],
    ["GET", "/intranet/wiki/rest/api/search/"],
    ["GET", "/intranet/wiki/dir"],
    ["GET", "/intranet/wiki/admin"],
  ] as const) {
    assert.equal((await call(p, target, { method })).status, 403, `${method} ${target}`);
  }
  assert.equal(seen.length, before);
  for (const [target, sent] of [
    ["/intranet/wiki/rest/api/search?cql=type%3Dpage&limit=5", "/base/rest/api/search?cql=type%3Dpage&limit=5"],
    ["/intranet/wiki/files", "/base/files"],
    ["/intranet/wiki/files/a/b/c.txt", "/base/files/a/b/c.txt"],
    ["/intranet/wiki/dir/", "/base/dir/"],
    ["/intranet/wiki/rest/api/content/x:y@z!$&'()*+,=~", "/base/rest/api/content/x:y@z!$&'()*+,=~"],
  ] as const) {
    assert.equal((await call(p, target)).status, 200, target);
    assert.equal(seen.at(-1)?.url, sent, "the endpoint sees the checked path, unchanged");
  }
});

test("a request without a Host header still reaches the handler and the audit", async () => {
  const p = await proxy();
  const socket = net.connect(p.ports.model, "127.0.0.1");
  let reply = "";
  socket.on("data", (chunk: Buffer) => (reply += chunk.toString()));
  socket.write(`GET /intranet/wiki/rest/api/content/7 HTTP/1.1\r\nauthorization: Bearer ${RUN_TOKEN}\r\nconnection: close\r\n\r\n`);
  // The audit can record the end a moment before the bytes reach this socket: wait for both.
  await until(() => p.audit().some((e) => e.event === "end") && reply.includes("\r\n\r\n"));
  socket.destroy();
  assert.match(reply, /^HTTP\/1\.1 200/);
  assert.deepEqual(p.audit().filter((e) => e.event === "end").map((e) => e.op), ["wiki.page.get"]);
});

test("an unknown endpoint is 404, and a missing or wrong run token is 401, before anything is sent", async () => {
  const p = await proxy();
  const before = seen.length;
  assert.equal((await call(p, "/intranet/mail/inbox")).status, 404);
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/1", { headers: { authorization: "" } })).status, 401);
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/1", { headers: { authorization: "Bearer guess" } })).status, 401);
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/1", { headers: { authorization: "", "x-api-key": RUN_TOKEN } })).status, 401, "the model route's header isn't taken here");
  assert.equal(seen.length, before);
  assert.deepEqual(p.audit().filter((e) => e.event === "deny").map((e) => e.reason), ["unknown-endpoint", "bad-run-token", "bad-run-token", "bad-run-token"]);
});

test("an expiring, unusable or wrong-audience token is never sent, and a rotated one is used on the next request", async () => {
  const p = await proxy();
  const before = seen.length;
  const now = Math.floor(Date.now() / 1000);
  try {
    for (const [token, status, reason] of [
      [jwt({ sub: "u", aud: "api://wiki", exp: now - 60 }), 401, "token-expired"],
      [jwt({ sub: "u", aud: "api://wiki", exp: now + 3 }), 401, "token-expired"],
      [jwt({ sub: "u", aud: "api://other", exp: inAnHour() }), 502, "token-audience"],
      [jwt({ sub: "u", aud: ["api://other", "api://wiki-admin"], exp: inAnHour() }), 502, "token-audience"],
      [jwt({ sub: "u", aud: "api://wiki" }), 502, "token-unusable"],
      [jwt({ sub: "u", aud: "api://wiki", exp: "tomorrow" }), 502, "token-unusable"],
      [`${b64({ alg: "none" })}.${Buffer.from("[1]").toString("base64url")}.`, 502, "token-unusable"],
      ["not a token\r\nx-injected: 1", 502, "token-unusable"],
      ["", 502, "token-unusable"],
    ] as const) {
      setToken(token);
      const res = await call(p, "/intranet/wiki/rest/api/content/1");
      assert.equal(res.status, status, reason);
      assert.equal(p.audit().at(-1)?.reason, reason);
    }
    fs.rmSync(tokenFile);
    assert.equal((await call(p, "/intranet/wiki/rest/api/content/1")).status, 502, "no token file at all");
    assert.equal(seen.length, before, "the endpoint was never contacted");
    // A list audience naming this one is fine; and a token rotated in the file is the one sent next.
    const rotated = jwt({ sub: "u", aud: ["api://other", "api://wiki"], exp: inAnHour(), jti: "jti-0002" });
    setToken(rotated);
    assert.equal((await call(p, "/intranet/wiki/rest/api/content/1")).status, 200);
    assert.equal(seen.at(-1)?.headers.authorization, `Bearer ${rotated}`);
  } finally {
    setToken(USER_TOKEN);
  }
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/1")).status, 200);
  assert.equal(seen.at(-1)?.headers.authorization, `Bearer ${USER_TOKEN}`);
});

test("limits: requests in flight, the intranet budget (apart from the model's), and request and response sizes", async () => {
  const p = await proxy({ requests_inflight: 1, requests_total: 1, intranet_requests_total: 4, request_bytes: 64 });
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  const first = call(p, "/intranet/wiki/rest/api/content/1");
  await until(() => p.audit().some((e) => e.event === "accept"));
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/2")).status, 503, "a second request while one is in flight");
  release();
  hold = Promise.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await call(p, "/intranet/wiki/mcp", { method: "POST", body: "x".repeat(100) })).status, 413);
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/3")).status, 200, "past the model's budget of 1");
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/4")).status, 200);
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/5")).status, 429, "the intranet budget is spent");
  const small = await proxy({ response_bytes: 10 });
  answer = (res) => void res.writeHead(200).end("y".repeat(100));
  try {
    const res = await call(small, "/intranet/wiki/rest/api/content/1");
    assert.ok(res.body.length < 100);
    assert.equal(small.audit().find((e) => e.event === "end")?.result, "limit");
  } finally {
    answer = DEFAULT_ANSWER;
  }
});

test("sealing ends an open intranet call with its one end, and the audit reads back whole", async () => {
  const p = await proxy();
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  try {
    const open = call(p, "/intranet/wiki/rest/api/content/1");
    await until(() => p.audit().some((e) => e.event === "accept"));
    await p.seal("stopped");
    assert.equal((await open).status !== 200 || (await open).cut, true, "the agent didn't get a whole answer");
    const audit = readAudit(p.log(), RUN);
    assert.deepEqual(audit.problems, []);
    assert.equal(audit.sealed, true);
    assert.deepEqual(audit.intranet_calls, [{ op: "wiki.page.get", result: "cancel", status: null, error: null }]);
    assert.equal((await call(p, "/intranet/wiki/rest/api/content/1")).status, 0, "nothing is served after the seal");
  } finally {
    release();
    hold = Promise.resolve();
  }
});

test("a full audit still records every admitted call's accept and end; only refusals past it go unlogged, and are counted", async () => {
  // Room kept back for one tunnel and one request in flight per kind (3 units), plus a little more for refusals.
  const p = await proxy({ tunnels: 1, requests_inflight: 1, audit_bytes: (1 + 2) * 2 * 4096 + 2 * 4096 + 12_000 });
  // A call admitted before the audit fills, its body held back until after.
  const socket = net.connect(p.ports.model, "127.0.0.1");
  let reply = "";
  socket.on("data", (chunk: Buffer) => (reply += chunk.toString()));
  socket.write(`POST /intranet/wiki/mcp HTTP/1.1\r\nhost: a\r\nauthorization: Bearer ${RUN_TOKEN}\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n`);
  await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 200 && !p.audit().some((e) => e.event === "audit-full"); i++) await call(p, "/intranet/wiki/not-listed");
  assert.ok(p.audit().some((e) => e.event === "audit-full"));
  assert.equal((await call(p, "/intranet/wiki/rest/api/content/1")).status, 503, "no new work once the audit is full");
  socket.write("{}");
  await until(() => reply.includes("\r\n\r\n") && p.audit().some((e) => e.event === "end"));
  assert.match(reply, /^HTTP\/1\.1 200/);
  await p.seal("stopped");
  const audit = readAudit(p.log(), RUN);
  assert.deepEqual(audit.intranet_calls, [{ op: "wiki.mcp", result: "ok", status: 200, error: null }], "the call made after the audit filled is in it");
  assert.deepEqual(audit.problems, ["the proxy's audit budget ran out"], "and the run is still marked incomplete");
  const sealed = p.audit().at(-1);
  assert.equal(sealed?.event, "sealed");
  assert.ok(Number(sealed?.unlogged) >= 1, "the refusals past the budget are counted");
});

test("the audit records each call's operation, audience and token claims, and a step-up challenge, but never a token, path or query", async () => {
  const p = await proxy();
  await call(p, "/intranet/wiki/rest/api/content/path-marker-1");
  await call(p, "/intranet/wiki/rest/api/search?cql=query-marker-2");
  await call(p, "/intranet/wiki/path-marker-3/admin");
  await call(p, "/intranet/wiki/rest/api/content/%2e%2e/path-marker-4");
  await call(p, "/intranet/elsewhere/path-marker-5");
  await call(p, "/intranet/wiki/rest/api/content/1", { headers: { cookie: "cookie-marker-6", "x-forwarded-for": "203.0.113.66" } });
  answer = (res) => void res.writeHead(401, { "www-authenticate": 'Bearer realm="wiki", error="insufficient_user_authentication", error_description="a stronger login is needed", acr_values="phr"' }).end();
  await call(p, "/intranet/wiki/rest/api/content/2");
  answer = (res) => void res.writeHead(403, { "www-authenticate": 'Bearer error="Not A Plain Code"' }).end();
  await call(p, "/intranet/wiki/rest/api/content/3");
  answer = DEFAULT_ANSWER;
  // A subject too long to be a subject, and an id that isn't printable: neither is logged.
  setToken(jwt({ sub: "s".repeat(300), aud: "api://wiki", exp: inAnHour(), jti: "jti\u0000x" }));
  await call(p, "/intranet/wiki/rest/api/content/4");
  setToken(USER_TOKEN);
  await p.seal("stopped");

  const text = p.log();
  for (const secret of [USER_TOKEN, RUN_TOKEN, USER_TOKEN.split(".")[2] ?? "-", "marker", "rest/api", "/intranet", "203.0.113.66", "stronger login"]) assert.ok(!text.includes(secret), secret);
  const audit = readAudit(text, RUN);
  assert.deepEqual(audit.problems, []);
  const accept = p.audit().find((e) => e.event === "accept");
  assert.deepEqual(
    [accept?.kind, accept?.op, accept?.endpoint, accept?.audience, accept?.sub, accept?.jti, !Number.isNaN(Date.parse(String(accept?.exp)))],
    ["intranet", "wiki.page.get", "wiki", "api://wiki", "user@example.internal", "jti-0001", true],
  );
  assert.deepEqual(audit.intranet_calls.map((c) => [c.op, c.status, c.error]), [
    ["wiki.page.get", 200, null],
    ["wiki.search", 200, null],
    ["wiki.page.get", 200, null],
    ["wiki.page.get", 401, "insufficient_user_authentication"],
    ["wiki.page.get", 403, null],
    ["wiki.page.get", 200, null],
  ]);
  assert.deepEqual(p.audit().filter((e) => e.event === "deny").map((e) => [e.op, e.endpoint, e.reason]), [
    ["unknown", "wiki", "operation-not-allowed"],
    ["unknown", undefined, "bad-target"],
    ["unknown", undefined, "unknown-endpoint"],
  ]);
  const odd = p.audit().filter((e) => e.event === "accept").at(-1);
  assert.deepEqual([odd?.sub, odd?.jti], [null, null]);
});

/** A throwaway certificate for 127.0.0.1, signed by itself, so it's its own CA. */
function selfSigned(dir: string, name: string): { key: string; cert: string } {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", `${dir}/${name}.key`, "-out", `${dir}/${name}.pem`, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  return { key: fs.readFileSync(`${dir}/${name}.key`, "utf8"), cert: fs.readFileSync(`${dir}/${name}.pem`, "utf8") };
}

test("an endpoint's CA replaces the default roots: its own server gets the token, a server it didn't sign never does", { skip: spawnSync("openssl", ["version"]).status !== 0 && "needs openssl" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-ca-"));
  const ours = selfSigned(dir, "ours");
  selfSigned(dir, "other");
  const got: string[] = [];
  const server = https.createServer(ours, (req, res) => (got.push(String(req.headers.authorization)), res.writeHead(200).end("{}")));
  servers.push(server);
  const origin = `https://127.0.0.1:${await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)))}`;
  const pinned = await proxy({}, { origin, ca_file: `${dir}/ours.pem` });
  assert.equal((await call(pinned, "/intranet/wiki/rest/api/content/1")).status, 200);
  assert.deepEqual(got, [`Bearer ${USER_TOKEN}`]);
  for (const ca_file of [`${dir}/other.pem`, null]) {
    const elsewhere = await proxy({}, { origin, ca_file });
    assert.equal((await call(elsewhere, "/intranet/wiki/rest/api/content/1")).status, 502, String(ca_file));
  }
  assert.equal(got.length, 1, "the TLS handshake failed before any header went out");
  const missing = await proxy({}, { origin, ca_file: `${dir}/gone.pem` });
  assert.equal((await call(missing, "/intranet/wiki/rest/api/content/1")).status, 502);
  assert.equal(missing.audit().at(-1)?.reason, "no-backend");
});

test("intranet targets parse to an endpoint, a path of plain segments and a query, and nothing else does", () => {
  assert.deepEqual(intranetTarget("/intranet/wiki/a/b/"), { name: "wiki", path: "/a/b/", query: null });
  assert.deepEqual(intranetTarget("/intranet/wiki/?"), { name: "wiki", path: "/", query: "" });
  assert.deepEqual(intranetTarget("/intranet/w-2/a-b?x=%20&y=/z?"), { name: "w-2", path: "/a-b", query: "x=%20&y=/z?" }, "a query may carry escapes; what it means is the endpoint's");
  assert.deepEqual(intranetTarget("/intranet/wiki/..."), { name: "wiki", path: "/...", query: null }, "three dots is a name, not a step up");
  for (const bad of ["/intranet/wiki/..", "/intranet/wiki/../", "/intranet/wiki/.?x", "/intranet/wiki/a/%2E", "/intranet/wiki/%25", "/intranet/wiki/a%2", "/intranet/wiki/a b", "/intranet/wiki/aé", "/intranet/wiki/a?b#c", "/intranet/wiki/a?b c", "/intranet/9wiki/a", "/intranet/wiki/a;b",
    // No escape at all in a path: a proxy or server in front of the endpoint decodes it before routing (..%3b reads as ..;, then ..).
    "/intranet/wiki/..%3b/admin", "/intranet/wiki/..%3B/admin", "/intranet/wiki/a%20b", "/intranet/wiki/%41"]) {
    assert.equal(intranetTarget(bad), null, bad);
  }
});

test("path templates: literal segments, * for exactly one, a last ** for the rest, and a literal trailing slash", () => {
  const cases: [string, string, boolean][] = [
    ["/a/*", "/a/b", true],
    ["/a/*", "/a/", false],
    ["/a/*", "/a/b/c", false],
    ["/a/*/c", "/a/b/c", true],
    ["/a/**", "/a", true],
    ["/a/**", "/a/b/c/", true],
    ["/a/**", "/ab", false],
    ["/a/", "/a/", true],
    ["/a/", "/a", false],
    ["/a", "/a/", false],
    ["/", "/", true],
    ["/**/b", "/x/b", false],
  ];
  for (const [template, p, expected] of cases) assert.equal(matchTemplate(template, p), expected, `${template} ${p}`);
});

test("the backend URL is the endpoint's origin and base path then the checked path, or nothing", () => {
  const endpoint: IntranetEndpoint = { name: "wiki", origin: "https://wiki.example.internal", base_path: "/base", audience: "a", token_file: "", ca_file: null, operations: [] };
  assert.equal(intranetUrl(endpoint, "/rest/x", "q=1").href, "https://wiki.example.internal/base/rest/x?q=1");
  assert.equal(intranetUrl({ ...endpoint, base_path: "" }, "/", null).href, "https://wiki.example.internal/");
  for (const bad of [{ origin: "https://wiki.example.internal/" }, { origin: "https://user@wiki.example.internal" }, { base_path: "/a/../b" }, { base_path: "//attacker.example" }]) {
    assert.throws(() => intranetUrl({ ...endpoint, ...bad }, "/x", null), /origin|base path/, JSON.stringify(bad));
  }
  assert.throws(() => intranetUrl(endpoint, "/a/../../x", null), /isn't the checked path/, "a path the URL would rewrite is never sent");
});
