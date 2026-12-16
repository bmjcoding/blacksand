// A whole gateway on loopback for socket tests: the cluster floor's planes and admin (plain HTTP on loopback, which the policy allows), a TLS
// stand-in for the vendor signed by the test CA, the two Claude logins and a credit key imported and activated over the admin
// plane, and helpers to admit a run on the control plane and call the data plane. Resolution is stubbed to 127.0.0.1 and the
// address rules allow loopback: the only two things the service itself never does.

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo, type Socket } from "node:net";
import { fileURLToPath } from "node:url";

import type { FsOps } from "../src/atomic.ts";
import type { GatewayConfig } from "../src/config.ts";
import type { Ed25519Authority, RunGrants } from "../src/ed25519-jwt.ts";
import { startGateway, type GatewayServer } from "../src/server.ts";
import { IMAGE, LOAD, runFor, signer, stateDir, testPolicy, noAclSystem, unflushedFs, type RawPolicy } from "./fixture.ts";

const tls = (name: string): Buffer => fs.readFileSync(fileURLToPath(new URL(`./tls/${name}`, import.meta.url)));
export const TEST_CA = tls("ca.pem");
export const ADMIN = "admin-bearer-for-tests-0123456789abcdef";
export const CONTROL = "control-bearer-for-tests-0123456789abcd";
export const MCP_TOKEN = "mcp-upstream-token-for-tests-0001";
export const HOOK_TOKEN = "hook-token-for-tests-00000000001";
export const UA = "claude-cli/9.9.9 (external, cli)";
export const SETUP_A = `sk-ant-oat01-${"a".repeat(40)}`;
export const SETUP_B = `sk-ant-oat01-${"b".repeat(40)}`;
export const CREDIT_KEY = `sk-ant-api03-${"c".repeat(40)}`;
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

export async function freePorts(n: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: n }, () => new Promise<net.Server>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => resolve(s));
  })));
  const ports = servers.map((s) => (s.address() as AddressInfo).port);
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  return ports;
}

export interface VendorRequest { path: string; headers: http.IncomingHttpHeaders; body: string }
export type VendorHandler = (request: VendorRequest, response: http.ServerResponse, index: number) => void;

export interface Vendor {
  port: number;
  requests: VendorRequest[];
  close(): Promise<void>;
}

export async function vendor(handler: VendorHandler): Promise<Vendor> {
  const requests: VendorRequest[] = [];
  const sockets = new Set<Socket>();
  const server = https.createServer({ key: tls("server.key"), cert: tls("server.pem") }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const seen = { path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      requests.push(seen);
      handler(seen, res, requests.length);
    });
  });
  server.on("secureConnection", (s) => (sockets.add(s), s.once("close", () => sockets.delete(s))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A Messages SSE stream with usage, as Claude's API answers. */
export function messagesStream(response: http.ServerResponse, o: { headers?: Record<string, string>; text?: string } = {}): void {
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "request-id": "req_1", ...o.headers });
  const ev = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  response.write(ev("message_start", { type: "message_start", message: { id: "m", model: "demo-model", usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } }));
  response.write(ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: o.text ?? "hello" } }));
  response.write(ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }));
  response.end(ev("message_stop", { type: "message_stop" }));
}

/** A plan-window 429 for `claim`, with a reset an hour out. */
export function planLimit(response: http.ServerResponse, claim: string, nowMs: number): void {
  const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } });
  response.writeHead(429, {
    "content-type": "application/json", "anthropic-ratelimit-unified-representative-claim": claim, "anthropic-ratelimit-unified-5h-status": "rejected",
    "anthropic-ratelimit-unified-5h-reset": String(Math.floor(nowMs / 1000) + 3600), "content-length": String(Buffer.byteLength(body)),
  });
  response.end(body);
}

export interface Stack {
  gateway: GatewayServer;
  vendor: Vendor;
  dir: string;
  data: string;
  /** The lab issuer's signer. */
  lab: Ed25519Authority;
  /** The loopback ports of the floor's data, CONNECT and control planes and of admin, as the stack chose them. */
  ports: { data: number; connect: number; control: number; admin: number };
  admin(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }>;
  control(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }>;
  /** Admit a run and return its key and id. */
  admit(grants?: Partial<RunGrants>): Promise<{ runId: string; sessionId: string; runKey: string }>;
  /** POST a Messages request on the data plane; resolves with status, headers and the whole body. */
  messages(runKey: string, o?: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>;
  close(): Promise<void>;
}

const call = (port: number | string, method: string, path: string, headers: Record<string, string>, body?: string, signal?: AbortSignal): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
  new Promise((resolve, reject) => {
    // An aborted `signal` destroys the request: the promise settles (rejects) instead of waiting for an answer.
    const req = http.request({ ...(typeof port === "string" ? { socketPath: port } : { host: "127.0.0.1", port }), ...(signal ? { signal } : {}), method, path, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") + "<cut>" }));
    });
    // A connection cut before any answer is a result here, not an error: the gateway cuts streams that way.
    req.on("error", (error) => ((error as NodeJS.ErrnoException).code === "ECONNRESET" ? resolve({ status: 0, headers: {}, body: "<reset>" }) : reject(error)));
    req.end(body);
  });

export interface StackOptions {
  handler: VendorHandler;
  /** Change the raw policy after the stack's own settings. */
  mutate?: (p: RawPolicy, vendorPort: number) => void;
  credit?: { enabled: boolean; pass?: string[] } | null;
  logins?: 1 | 2;
  now?: () => number;
  /** The gateway's storage calls (default unflushedFs; load.deep.test.ts passes realFs to sync to the disk). */
  fs?: FsOps;
}

export async function startStack(o: StackOptions): Promise<Stack> {
  const v = await vendor(o.handler);
  // freePorts picks ports that another test file can take before the gateway binds them; retry a lost race a few times.
  for (let attempt = 1; ; attempt++) {
    try {
      return await build(v, o);
    } catch (error) {
      const lostPort = /EADDRINUSE/.test(`${(error as { code?: string }).code ?? ""} ${String(error)}`);
      if (lostPort && attempt < 3) continue;
      await v.close();
      throw error;
    }
  }
}

async function build(v: Vendor, o: StackOptions): Promise<Stack> {
  const [data, connect, control, admin] = (await freePorts(4)) as [number, number, number, number];
  const lab = signer("lab");
  const policy = testPolicy({ lab }, (p) => {
    // The example's cluster shape on loopback: one floor listener (data, CONNECT, control on their own ports) and admin.
    p.listeners = { "cluster-gw": { planes: ["data", "connect", "control"], ports: { data, connect, control }, host: "127.0.0.1", tls: false }, "cluster-admin": { planes: ["admin"], host: "127.0.0.1", port: admin, tls: false } };
    p.adminSha256 = sha(ADMIN);
    p.principals.lab.controlSha256 = sha(CONTROL);
    const anthropic = p.providers.anthropic;
    const route = anthropic.routes.messages;
    route.url = `https://api.anthropic.com:${v.port}/v1/messages?beta=true`;
    route.fixtures = { qualificationUserAgent: UA };
    p.network.destinations = p.network.destinations.map((d: { host: string; port: number }) => (d.host === "api.anthropic.com" ? { host: d.host, port: v.port } : d));
    if (o.logins === 1) anthropic.credentials.pop();
    if (o.credit) {
      anthropic.credentials.push({ label: "credit", kind: "credit" });
      anthropic.creditAcknowledgement = { mode: "api-credit-key", record: "owner-2026-12-12" };
      anthropic.routes.credit = {
        ...structuredClone(route), class: "credit", client: "claude", path: null, url: `https://api.anthropic.com:${v.port}/v1/messages`, betas: [],
        add: { "x-api-key": { source: "grantApiKey", reason: "credit authentication" }, host: route.add.host, "content-length": route.add["content-length"], "accept-encoding": route.add["accept-encoding"] },
      };
      delete anthropic.routes.credit.planWindowClaims;
      if (o.credit.pass) anthropic.routes.credit.pass = o.credit.pass;
      anthropic.creditFallback = { enabled: o.credit.enabled, operation: "credit" };
      p.principals.lab.grants.creditFallback = true;
    }
    o.mutate?.(p, v.port);
  }, LOAD);
  const dir = stateDir();
  const config: GatewayConfig = {
    policyFile: "/unused", policySha256: "f".repeat(64), stateDir: dir, imageDigest: IMAGE, tls: null, mcpToken: MCP_TOKEN,
    hookTokens: new Map([["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN", HOOK_TOKEN]]),
  };
  const loopback = { internalCidrs: [], protectedCidrs: [], allowLoopback: true as const };
  const gateway = await startGateway({
    config, policy, policySha256: "f".repeat(64), ...(o.now ? { now: o.now } : {}), resolve: async () => ["127.0.0.1"], fs: o.fs ?? unflushedFs, system: noAclSystem,
    rules: { public: { private: false, ...loopback }, internal: { private: true, ...loopback } }, upstreamCa: TEST_CA,
  });
  const json = async (port: number | string, bearer: string, method: string, path: string, body?: unknown) => {
    const r = await call(port, method, path, { authorization: `Bearer ${bearer}` }, body === undefined ? undefined : JSON.stringify(body));
    return { status: r.status, json: r.body ? JSON.parse(r.body) : null };
  };
  const stack: Stack = {
    gateway, vendor: v, dir, data: `http://127.0.0.1:${data}`,
    lab,
    ports: { data, connect, control, admin },
    admin: (method, path, body) => {
      const at = policy.binds.find((b) => b.plane === "admin")!.at;
      return json("socket" in at ? at.socket : at.port, ADMIN, method, path, body);
    },
    control: (method, path, body) => json(control, CONTROL, method, path, body),
    async admit(grants = {}) {
      const nowS = Math.floor((o.now ?? Date.now)() / 1000);
      const r = runFor(lab, nowS, { grants: { allowedTools: ["read_document"], allowedModels: ["demo-model"], billing: policy.principals.get("lab")!.grants.billing, operations: ["messages"], egress: [], intranet: [], creditFallback: Boolean(o.credit), repos: {}, ...grants } });
      const put = await stack.control("PUT", `/control/v1/runs/${r.runId}`, r.body());
      if (put.status !== 200) throw new Error(`PUT failed: ${JSON.stringify(put.json)}`);
      return { runId: r.runId, sessionId: r.sessionId, runKey: r.runKey };
    },
    messages: (runKey, m = {}) =>
      call(data, "POST", "/anthropic/v1/messages?beta=true", { authorization: `Bearer ${runKey}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "user-agent": UA, ...m.headers },
        JSON.stringify(m.body ?? { model: "demo-model", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }), m.signal),
    async close() {
      await gateway.close();
      await v.close();
    },
  };
  const erasure = { provisioningFilesAbsent: true, keyringEntriesAbsent: true, noOtherRefresher: true, freshCheckFoundNoLogin: true, checkedAt: new Date((o.now ?? Date.now)() - 1000).toISOString() };
  const expiresAt = new Date((o.now ?? Date.now)() + 300 * 86_400_000).toISOString();
  const logins: [string, unknown][] = [["ultra-a", { token: SETUP_A, expiresAt }]];
  if (o.logins !== 1) logins.push(["ultra-b", { token: SETUP_B, expiresAt }]);
  if (o.credit) logins.push(["credit", { apiKey: CREDIT_KEY }]);
  try {
    for (const [label, material] of logins) {
      const imported = await stack.admin("POST", "/admin/v1/providers/anthropic/credentials", { label, material });
      if (imported.status !== 200) throw new Error(`import ${label}: ${JSON.stringify(imported.json)}`);
      const activated = await stack.admin("POST", `/admin/v1/providers/anthropic/credentials/${label}/activate`, erasure);
      if (activated.status !== 200) throw new Error(`activate ${label}: ${JSON.stringify(activated.json)}`);
    }
  } catch (error) {
    await gateway.close();
    throw error;
  }
  return stack;
}

export { call };
