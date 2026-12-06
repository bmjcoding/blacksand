// What the gateway's tests share: the gateway on loopback with real sockets, a stand-in tools server and a stand-in model
// provider that record what reaches them, and requests written out by hand so the gateway is held to its wire form.

import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import type { BlacksandGatewayAuditSnapshot } from "../src/audit.ts";
import { createEd25519Authority, type Ed25519Authority } from "../src/ed25519-jwt.ts";
import { loadGatewayPolicy } from "../src/policy.ts";
import { startBlacksandGateway, type BlacksandGatewayOptions } from "../src/server.ts";

export const CONTROL_TOKEN = "control-plane-token-for-tests";
export const MCP_TOKEN = "mcp-upstream-token-for-tests";
export const PROVIDER_KEY = "vck_live_secret_do_not_leak_999";
export const ISSUER = "test-issuer";
export const CLAUDE = "anthropic/claude-sonnet-5.5";
export const GPT = "openai/gpt-6.2-sol";
/** The tools the shipped example policy allows. It denies `delete_document`. */
export const ALLOWED_TOOLS = ["search_documents", "read_document", "plan_change"];

export const EXAMPLE_POLICY_FILE = fileURLToPath(new URL("../policy.example.json", import.meta.url));
/** The shipped example policy, so the tests run on the file the docs point at. */
export const examplePolicy = () => loadGatewayPolicy(EXAMPLE_POLICY_FILE);

export interface Closable {
  close(): Promise<void>;
}

// Everything a test starts that listens on a socket is noted here as it starts. A test file closes what is noted after each test
// (`afterEach(closeAll)`), so no listening socket outlives its test, whatever made the test end.
const opened = new Set<Closable>();
export function tracked<T extends Closable>(resource: T): T {
  opened.add(resource);
  return resource;
}
export async function closeAll(): Promise<void> {
  const left = [...opened];
  opened.clear();
  await Promise.allSettled(left.map((resource) => resource.close()));
}

export async function listen(handler: http.RequestListener): Promise<{ url: string } & Closable> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return tracked({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
}

async function bodyOf(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** One request as an upstream received it. */
export interface UpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** Resolves once the gateway's connection for this request has closed. */
  closed: Promise<void>;
}

export interface Upstream extends Closable {
  url: string;
  requests: UpstreamRequest[];
  /** Resolves with request number `count` (from 1) once it has arrived. */
  arrived(count: number): Promise<UpstreamRequest>;
}

/** A server that keeps every request as it arrived, body included, and lets `respond` decide each answer. */
async function upstream(respond: (request: UpstreamRequest, response: http.ServerResponse, index: number) => void | Promise<void>): Promise<Upstream> {
  const requests: UpstreamRequest[] = [];
  const waiting: { count: number; resolve: (request: UpstreamRequest) => void }[] = [];
  const listening = await listen((request, response) => {
    void (async () => {
      const closed = new Promise<void>((resolve) => response.on("close", () => resolve()));
      const seen: UpstreamRequest = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: await bodyOf(request), closed };
      requests.push(seen);
      for (const waiter of waiting.splice(0)) {
        if (waiter.count <= requests.length) waiter.resolve(requests[waiter.count - 1]!);
        else waiting.push(waiter);
      }
      await respond(seen, response, requests.length - 1);
    })();
  });
  return {
    url: listening.url,
    requests,
    close: listening.close,
    arrived: (count) => (requests.length >= count ? Promise.resolve(requests[count - 1]!) : new Promise((resolve) => waiting.push({ count, resolve }))),
  };
}

/** The JSON-RPC result a tools server gives a well-formed call: complete, and naming the method or tool it ran. */
export function toolResult(request: UpstreamRequest): string {
  const call = JSON.parse(request.body) as { id: unknown; method: string; params?: { name?: string } };
  return JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { resultType: "complete", isError: false, content: [{ type: "text", text: `${call.params?.name ?? call.method} ran` }] } });
}

/** A stand-in for the MCP tools server the gateway fronts. Without `respond` it answers every request with `toolResult`. */
export function fakeTools(respond?: (request: UpstreamRequest, response: http.ServerResponse, index: number) => void | Promise<void>): Promise<Upstream> {
  return upstream(respond ?? ((request, response) => void response.writeHead(200, { "content-type": "application/json" }).end(toolResult(request))));
}

/** A stand-in for the model provider gateway. Anything but POST /language-model is a 404, as it would be there. */
export function fakeProvider(respond: (request: UpstreamRequest, response: http.ServerResponse, index: number) => void | Promise<void>): Promise<Upstream> {
  return upstream((request, response, index) => (request.url === "/language-model" ? respond(request, response, index) : void response.writeHead(404).end()));
}

export const sse = (parts: unknown[]): string => parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("");
/** Usage as the provider gateway reports it: input tokens in three buckets, and output tokens. */
export const usage = (noCache: number, cacheRead: number, cacheWrite: number, output: number): unknown => ({
  inputTokens: { total: noCache + cacheRead + cacheWrite, noCache, cacheRead, cacheWrite },
  outputTokens: { total: output, text: output, reasoning: 0 },
});
/** A model turn that says something and stops, in the provider gateway's stream format. */
export const textTurn = (text: string, tokens = usage(100, 0, 0, 20)): string =>
  sse([{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", delta: text }, { type: "text-end", id: "t1" }, { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: tokens }]);
export const ok = (response: http.ServerResponse, stream: string): void => void response.writeHead(200, { "content-type": "text/event-stream" }).end(stream);
/** Whether the user's text in a model request is `say`: how a fake provider chooses its answer. */
export const asks = (request: UpstreamRequest, say: string): boolean => request.body.includes(`"text":"${say}"`);

export interface Stack extends Closable {
  authority: Ed25519Authority;
  url: string;
  /** The stand-in tools server, unless the stack was pointed at another one. */
  tools: Upstream;
  token(claims?: Partial<{ runId: string; sessionId: string; allowedTools: string[]; allowedModels: string[]; subject: string }>): string;
  control(method: "GET" | "POST", pathname: string, body?: unknown, bearer?: string): Promise<Response>;
  /** Close the gateway and start it again on the same port with the same options, as a restarted process would. */
  restart(): Promise<void>;
}

/**
 * A gateway on an ephemeral port in front of a stand-in tools server, with the signing authority in process and the shipped
 * example policy. `providerUrl` gives it a model provider and a key; `mcpUrl` points it at another tools server.
 */
export async function startStack(options: { gateway?: Partial<BlacksandGatewayOptions>; providerUrl?: string; mcpUrl?: string } = {}): Promise<Stack> {
  const authority = createEd25519Authority({ issuer: ISSUER });
  const tools = await fakeTools();
  const gatewayOptions: BlacksandGatewayOptions = {
    upstreamMcpUrl: options.mcpUrl ?? tools.url,
    upstreamMcpToken: MCP_TOKEN,
    authority,
    controlToken: CONTROL_TOKEN,
    policy: examplePolicy(),
    ...(options.providerUrl ? { upstreamLlmBaseUrl: options.providerUrl, aiGatewayApiKey: PROVIDER_KEY } : {}),
    ...options.gateway,
  };
  let gateway = tracked(await startBlacksandGateway(gatewayOptions));
  const { port, url } = gateway;
  return {
    authority,
    url,
    tools,
    token: (claims = {}) =>
      authority.signCapability({
        runId: claims.runId ?? "run_1",
        sessionId: claims.sessionId ?? "ses_1",
        allowedTools: claims.allowedTools ?? ALLOWED_TOOLS,
        allowedModels: claims.allowedModels ?? [CLAUDE, GPT],
        ...(claims.subject ? { subject: claims.subject } : {}),
        ttlSeconds: 120,
      }),
    control: (method, pathname, body, bearer = CONTROL_TOKEN) =>
      fetch(`${url}/control/v1${pathname}`, {
        method,
        // No kept-alive socket: a test restarts the gateway under this helper.
        headers: { authorization: `Bearer ${bearer}`, connection: "close", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    async restart() {
      await gateway.close();
      gateway = tracked(await startBlacksandGateway({ ...gatewayOptions, port }));
    },
    async close() {
      await Promise.all([gateway.close(), tools.close()]);
    },
  };
}

export const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };

/** One MCP POST written out by hand. `body` is sent as it is when it is a string, and as JSON otherwise. */
export function mcpPost(url: string, bearer: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${bearer}`, connection: "close", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
export const callTool = (url: string, bearer: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> =>
  mcpPost(url, bearer, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name, ...headers });

/** One call to the LLM route. `say` is the user's text, which a fake provider reads to choose its answer. */
export function llmPost(stack: Stack, bearer: string, model: string | null, body: Record<string, unknown> = {}, headers: Record<string, string> = {}, route = "language-model", say = "hi"): Promise<Response> {
  return fetch(`${stack.url}/llm/v1/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, ...(model ? { "ai-language-model-id": model } : {}), "ai-language-model-streaming": "true", ...headers },
    body: JSON.stringify({ prompt: [{ role: "user", content: [{ type: "text", text: say }] }], maxOutputTokens: 256, ...body }),
  });
}

export const errorCode = async (response: Response): Promise<unknown> => ((await response.json()) as { error: { code: unknown } }).error.code;

export async function auditOf(stack: Stack, sessionId: string): Promise<BlacksandGatewayAuditSnapshot> {
  const response = await stack.control("GET", `/audit?sessionId=${sessionId}`);
  assert.equal(response.status, 200);
  return (await response.json()) as BlacksandGatewayAuditSnapshot;
}
