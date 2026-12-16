// What the MCP, hook, CONNECT and intranet tests share: loopback stand-ins (an HTTPS tools server, an HTTP hook server, an HTTPS
// intranet endpoint, a TCP echo server) that record what reaches them, and a Gateway object built from real state (a temp
// state directory opened with openState, a RunRegistry with a static-JWKS issuer) whose handlers a plain loopback server calls.
// The resolver maps the policy's names to 127.0.0.1 and the rules set `allowLoopback`, the test-only seam in transport.ts.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { type FsOps, realFs } from "../src/atomic.ts";
import { attachConnect } from "../src/connect.ts";
import type { Gateway } from "../src/context.ts";
import { createEd25519Authority, newRunId, newRunKey, runKeySha256, type RunGrants, type RunLimits } from "../src/ed25519-jwt.ts";
import type { GrantStore } from "../src/grants.ts";
import { Refusal, sendRefusal } from "../src/http.ts";
import { handleIntranet } from "../src/intranet.ts";
import { handleMcp, refusalOf } from "../src/mcp.ts";
import { MCP_PROTOCOL_VERSION } from "../src/mcp-protocol.ts";
import { type GatewayPolicy, canonical, sha256, validatePolicy } from "../src/policy.ts";
import type { ParsedRecord } from "../src/records.ts";
import { Issuers } from "../src/issuers.ts";
import { type Run, RunRegistry } from "../src/runs.ts";
import { initState, openState } from "../src/state.ts";
import { TokenVerifier } from "../src/tokens.ts";
import { unflushedFs } from "./fixture.ts";

const TLS_DIR = fileURLToPath(new URL("./tls/", import.meta.url));
const TLS = { cert: fs.readFileSync(path.join(TLS_DIR, "server.pem")), key: fs.readFileSync(path.join(TLS_DIR, "server.key")) };
const CA = fs.readFileSync(path.join(TLS_DIR, "ca.pem"));

export const ISS = "lab";
export const MCP_TOKEN = "mcp-bearer-secret-0123456789abcdef";
export const HOOK_TOKEN = "hook-bearer-secret-0123456789abcdef";
export const IMAGE = `sha256:${"a".repeat(64)}`;
export const META = { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} };

// ---- Stand-ins ----

export interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface Stub {
  port: number;
  requests: Received[];
  /** Resolves with request number `n` (from 1) once its body has arrived. */
  arrived(n: number): Promise<Received>;
  close(): Promise<void>;
}

export type Respond = (request: Received, response: http.ServerResponse) => void | Promise<void>;

/** An HTTP or HTTPS (the test CA's server certificate) server that records every request and lets `respond` answer. */
export async function stub(respond: Respond, o: { tls?: boolean } = {}): Promise<Stub> {
  const requests: Received[] = [];
  const waiters: { n: number; resolve: (r: Received) => void }[] = [];
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const r: Received = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      requests.push(r);
      for (const w of waiters.filter((x) => x.n <= requests.length)) w.resolve(requests[w.n - 1]!);
      void Promise.resolve(respond(r, res)).catch(() => res.destroy());
    });
  };
  const server = o.tls ? https.createServer(TLS, handler) : http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (server.address() as net.AddressInfo).port,
    requests,
    arrived: (n) => (requests.length >= n ? Promise.resolve(requests[n - 1]!) : new Promise((resolve) => waiters.push({ n, resolve }))),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const json = (res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}): void => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers }).end(text);
};

/** A tools server that answers every call with a JSON-RPC result holding `text`. */
export const toolsReply = (text = "plain tool output"): Respond => (r, res) => {
  const { id, method } = JSON.parse(r.body) as { id: unknown; method: string };
  // tools/list answers a list (the gateway rebuilds and checks it, addendum §4); everything else one text result.
  if (method === "tools/list") return json(res, 200, { jsonrpc: "2.0", id, result: { tools: [{ name: "read_document", inputSchema: {} }] } });
  json(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
};

/** A hook server that answers every request with `verdict`. */
export const hookReply = (verdict: unknown): Respond => (_r, res) => json(res, 200, verdict);

/** A TCP server that echoes and counts connections and bytes (a CONNECT destination). */
export async function echo(): Promise<{ port: number; connections: number; received: number; sockets: Set<net.Socket>; close(): Promise<void> }> {
  const state = { port: 0, connections: 0, received: 0, sockets: new Set<net.Socket>(), close: async () => {} };
  const server = net.createServer((socket) => {
    state.connections++;
    state.sockets.add(socket);
    socket.on("data", (c: Buffer) => {
      state.received += c.length;
      socket.write(c);
    });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => state.sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  state.port = (server.address() as net.AddressInfo).port;
  state.close = async () => {
    for (const s of state.sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

/** A JWT-shaped delegation (unsigned: the endpoint verifies, the gateway only routes). */
export function delegation(audience: string, expSeconds: number): string {
  const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "EdDSA", typ: "JWT" })}.${part({ iss: "https://idp.example", sub: "user-0001", aud: audience, exp: expSeconds, jti: "dlg-0001" })}.${randomBytes(32).toString("base64url")}`;
}

// ---- The gateway under test ----

export interface HookConfig { mode?: "audit" | "enforce"; failMode?: "taint" | "closed"; detectors?: string[]; timeoutMs?: number }

export interface HarnessOptions {
  tools?: Respond;
  hook?: Respond;
  intranet?: Respond;
  hookConfig?: HookConfig;
  /** Change the policy object before it is validated. */
  policy?: (p: Record<string, any>) => void;
  /** Wraps the storage calls (journal and records), to inject failures. */
  fs?: FsOps;
}

export interface Admitted {
  run: Run;
  runId: string;
  sessionId: string;
  key: string;
  token: string;
}

export interface Harness {
  gw: Gateway;
  /** The loopback data listener's base URL. */
  url: string;
  /** The CONNECT listener's port (plain TCP here: the outer TLS hop is server.ts's). */
  connectPort: number;
  tools: Stub;
  hooks: Stub;
  intranet: Stub;
  egress: Awaited<ReturnType<typeof echo>>;
  clock: { t: number };
  admit(o?: { sessionId?: string; grants?: Partial<RunGrants>; limits?: Partial<RunLimits>; delegations?: Record<string, string>; runId?: string; key?: string }): Promise<Admitted>;
  /** Close the state and open it again: a new RunRegistry rebuilt from records, the same journal file. */
  restart(): Promise<void>;
  /** Every record line of the given kind, parsed. */
  lines(kind?: string): ParsedRecord[];
  close(): Promise<void>;
}

const GRANTS = (h: { egress: { host: string; port: number; private: boolean }[] }): RunGrants => ({
  allowedTools: ["read_document", "list_trusted", "plan_change", "apply_change", "delete_document"],
  allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: h.egress, intranet: ["wiki"], creditFallback: false, repos: {},
});

export async function harness(o: HarnessOptions = {}): Promise<Harness> {
  const tools = await stub(o.tools ?? toolsReply(), { tls: true });
  const hooks = await stub(o.hook ?? hookReply({ version: 1, decision: "allow" }));
  const intranet = await stub(o.intranet ?? ((_r, res) => json(res, 200, { ok: true })), { tls: true });
  const egress = await echo();
  const authority = createEd25519Authority({ issuer: ISS, audience: "lab.gateway" });
  const egressGrants = [{ host: "egress.example", port: egress.port, private: false }];
  const hc = o.hookConfig ?? {};
  const raw: Record<string, any> = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../policy.example.json", import.meta.url)), "utf8"));
  delete raw.principals.lab.jwksUrl;
  raw.principals.lab.jwks = authority.jwks();
  raw.principals.lab.grants = GRANTS({ egress: egressGrants });
  raw.mcp = { url: `https://tools.example:${tools.port}/mcp`, internal: false, bearer: true, timeoutMs: 8000 };
  raw.tools = {
    read_document: { effect: "allow", risk: "low", outputTrust: "untrusted", postHooks: ["content_scan"] },
    list_trusted: { effect: "allow", risk: "low" },
    plan_change: { effect: "allow", risk: "medium", whenFlagged: "deny" },
    apply_change: { effect: "allow", risk: "high", whenTainted: "deny", whenFlagged: "deny" },
    delete_document: { effect: "deny", risk: "critical" },
  };
  raw.hooks = { content_scan: { url: `http://scanner.lab.svc:${hooks.port}/v1/hook`, internal: true, timeoutMs: hc.timeoutMs ?? 3000, mode: hc.mode ?? "audit", failMode: hc.failMode ?? "taint", detectors: hc.detectors ?? [] } };
  raw.intranet = {
    wiki: {
      origin: `https://intranet.example:${intranet.port}`, basePath: "/base", audience: "api://wiki", internal: false,
      operations: [
        { name: "page", method: "GET", path: "/rest/content/*", query: true, pass: ["accept", "if-none-match"], return: ["content-type", "etag"], requestBytes: 1024, responseBytes: 65536 },
        { name: "search", method: "GET", path: "/search", query: false, pass: [], return: ["content-type"], requestBytes: 1024, responseBytes: 65536 },
        { name: "write", method: "POST", path: "/rest/**", query: false, pass: ["content-type"], return: ["content-type"], requestBytes: 64, responseBytes: 65536 },
      ],
    },
  };
  raw.network.destinations = [
    { host: "api.anthropic.com", port: 443 }, { host: "tools.example", port: tools.port }, { host: "scanner.lab.svc", port: hooks.port },
    { host: "intranet.example", port: intranet.port }, { host: "egress.example", port: egress.port },
  ];
  o.policy?.(raw);
  const policy: GatewayPolicy = validatePolicy(raw, { imageDigest: IMAGE, hookTokenEnv: new Set(Object.keys(raw.hooks).map((id) => `BLACKSAND_HOOK_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`)), mcpToken: raw.mcp?.bearer === true });
  const policySha256 = sha256(canonical(raw));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-e-"));
  const clock = { t: Date.now() };
  const now = (): number => clock.t;
  initState(dir, { now, fs: unflushedFs });
  const names = new Set(policy.network.destinations.map((d) => d.host));
  const resolve = async (host: string): Promise<string[]> => (names.has(host) ? ["127.0.0.1"] : []);
  const rules = {
    public: { private: false, internalCidrs: [], protectedCidrs: [], allowLoopback: true as const },
    internal: { private: true, internalCidrs: [], protectedCidrs: [], allowLoopback: true as const },
  };

  let gw!: Gateway;
  const open = (): void => {
    const state = openState(dir, { ...policy.records, now, fs: o.fs ?? unflushedFs, freeBytes: () => 1e12 });
    const verifier = new TokenVerifier(policy.principals, { now, fetch: () => Promise.reject(new Error("no JWKS fetch in tests")) });
    const runs = new RunRegistry({ policy, policySha256, imageDigest: IMAGE, records: state.records, journal: state.journal, verifier, now, usableOperation: () => false });
    runs.rebuild();
    gw = {
      policy, policySha256, imageDigest: IMAGE, runs, issuers: new Issuers({ policy, runs, journal: state.journal, write: (r, ordinary) => runs.write(r, ordinary), publisher: null }), journal: state.journal, records: state.records, grants: null as unknown as GrantStore, now, resolve, rules,
      secrets: { mcpToken: MCP_TOKEN, hookTokens: new Map([["content_scan", HOOK_TOKEN]]) }, upstreamCa: CA, readCa: () => CA,
    };
  };
  open();

  // The data listener's routing, as server.ts does it after its own checks: authenticate, then MCP or intranet.
  const data = http.createServer((req, res) => {
    void (async () => {
      const run = await gw.runs.authenticate({ authorization: req.headersDistinct.authorization, "x-api-key": req.headersDistinct["x-api-key"] }, false, "cluster-gw");
      if (req.url === "/mcp") return handleMcp(gw, run, req, res);
      return handleIntranet(gw, run, req, res);
    })().catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      sendRefusal(res, error instanceof Refusal ? error : refusalOf(error));
    });
  });
  // CONNECT: any plain request gets 405 (server.ts's rule); the 'connect' events are attachConnect's.
  const connect = http.createServer({ requireHostHeader: false }, (_q, s) => void s.writeHead(405).end());
  attachConnect(new Proxy({} as Gateway, { get: (_t, k) => gw[k as keyof Gateway] }), connect, "cluster-gw");
  await new Promise<void>((r) => data.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => connect.listen(0, "127.0.0.1", () => r()));

  let iatBump = 0;
  const h: Harness = {
    get gw() {
      return gw;
    },
    url: `http://127.0.0.1:${(data.address() as net.AddressInfo).port}`,
    connectPort: (connect.address() as net.AddressInfo).port,
    tools, hooks, intranet, egress, clock,
    async admit(a = {}) {
      const nowS = Math.floor(clock.t / 1000) + iatBump++;
      const deadline = Math.floor(clock.t / 1000) + 3000;
      const runId = a.runId ?? newRunId("lab-", deadline);
      const sessionId = a.sessionId ?? `lab-sess-${randomBytes(6).toString("hex")}`;
      const key = a.key ?? newRunKey();
      const token = authority.sign({ runId, sessionId, deadline: Number(runId.slice(4).split(".")[0]), subject: "user-0001", grants: { ...GRANTS({ egress: egressGrants }), ...a.grants }, ...(a.limits ? { limits: a.limits } : {}), nowSeconds: nowS, ttlSeconds: 600 });
      await gw.runs.admit(ISS, runId, { token, runKeySha256: runKeySha256(key), deadline: Number(runId.slice(4).split(".")[0]), delegations: a.delegations ?? {} });
      return { run: gw.runs.find(ISS, runId)!, runId, sessionId, key, token };
    },
    async restart() {
      gw.runs.stop();
      gw.records.close();
      open();
    },
    lines(kind) {
      const out: ParsedRecord[] = [];
      for (const { record } of gw.records.replay()) if (!kind || record.kind === kind) out.push(record);
      return out;
    },
    async close() {
      gw.runs.stop();
      data.closeAllConnections();
      connect.closeAllConnections();
      await Promise.all([new Promise<void>((r) => data.close(() => r())), new Promise<void>((r) => connect.close(() => r())), tools.close(), hooks.close(), intranet.close(), egress.close()]);
      try {
        gw.records.close();
      } catch {
        // Already closed by a fault test.
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return h;
}

// ---- Requests written out by hand ----

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function send(url: string, o: { method?: string; path: string; headers?: Record<string, string>; body?: string | Buffer }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    // `path` as written: a URL string would have its dot segments normalized away before the gateway saw them.
    const base = new URL(url);
    const req = http.request({ host: base.hostname, port: base.port, path: o.path, method: o.method ?? "GET", headers: o.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

/** POST /mcp with the run key, the mirrored headers and a body. `body` may be bytes or a string (sent as is) or an object. */
export function mcp(h: Harness, key: string, body: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const b = body as { method?: string; params?: { name?: string } };
  const mirrored: Record<string, string> = typeof body === "object" && body !== null && !Buffer.isBuffer(body) ? { "mcp-method": String(b.method), ...(b.params?.name ? { "mcp-name": b.params.name } : {}) } : {};
  return send(h.url, {
    method: "POST", path: "/mcp", body: typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "mcp-protocol-version": MCP_PROTOCOL_VERSION, ...mirrored, ...headers },
  });
}

export const call = (name: string, id: string | number = "c1", args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: META } });

/** Fails FsOps.open for journal temp files while `on()` is true (a journal write that cannot complete). */
export function journalFaults(): { fs: FsOps; on: boolean } {
  const control = { on: false, fs: unflushedFs };
  control.fs = { ...unflushedFs, open: (file, flags, mode) => {
    if (control.on && path.basename(file).startsWith("journal.jsonl.")) throw Object.assign(new Error("injected journal failure"), { code: "EIO" });
    return realFs.open(file, flags, mode);
  } };
  return control;
}
