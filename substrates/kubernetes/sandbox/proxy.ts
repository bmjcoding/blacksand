// One run's egress proxy, running in its own Pod beside the run's Sandbox; or,
// in service mode (src/service.ts), a service principal's finite TLS proxy.
//   node proxy.ts CONFIG.json
//
// - CONNECT listener: the run token (Proxy-Authorization), then the run's
//   allowlist (exact host and port). It resolves names itself (the sandbox has
//   no DNS) and refuses non-public addresses unless the entry says that host is
//   private. No TLS interception: it sees host, port and bytes.
// - Model listener: a fixed table of provider operations. The request target
//   must be exactly /<route><operation path>[allowed query]; the backend URL is
//   the route's configured origin and base path plus that operation's path,
//   never anything taken from the request. The body must name a granted model.
//   Only then is the backend credential added: a key from this Pod's Secret,
//   or, on an Amazon Bedrock route, a SigV4 signature made with this Pod's
//   own short-lived role credentials (EKS Pod Identity), so no key exists.
//   The answer goes back only through the response guard below: one that
//   would hand the client that credential is cut.
// - Intranet routes, on the model listener under /intranet/: calls to the
//   endpoints the configuration names. The target must be
//   /intranet/<endpoint><path>[?query] with plain path segments only (no dot
//   segment, no ";", no percent-escape), and match the endpoint's operation
//   table: method, path template, and whether a query passes. The backend URL
//   is the endpoint's configured origin and base path plus that checked path.
//   Only then is the endpoint's credential read (each time, so a rotated one
//   is used), checked and added. A run's endpoints are called as the user:
//   the user's token for that endpoint, a JWT for its audience that isn't
//   about to expire. A service's endpoints are called with credentials its
//   operator holds: a bearer JWT for a configured issuer, subject, audience
//   and scopes, or OIDC client credentials for one code exchange. Only listed
//   headers pass either way, so no cookie or forwarding header goes out and no
//   cookie or redirect comes back, and a response that would hand the client
//   a credential (as written, percent-encoded, base64, or behind JSON escapes)
//   is cut.
// - Service mode: HTTPS on the model listener only, for one Host authority;
//   CONNECT is closed. A service endpoint's or route's private addresses are
//   refused unless its entry allows them, and each answer is checked before
//   any of it leaves (intranet bodies are buffered, model streams guarded as
//   in a run, UTF-8 only and never a redirect).
//   A run's kind of endpoint or route is never served in service mode, and
//   the reverse.
// - Limits: concurrent tunnels and requests, request budgets, absolute
//   lifetimes, and request, response, tunnel and audit byte caps. Past its
//   expiry, or on SIGTERM, it seals: refuses new work, ends what's open,
//   writes the closing marker and exits.
// - Audit: one JSON line per event, numbered from 1: on stdout in a run, and
//   to a synchronous durable sink in service mode, where a failed write
//   closes admission before anything is forwarded. Each accepted tunnel or
//   request has an `accept` and exactly one `end` (ok, error, timeout, cancel
//   or limit); a refusal is one `deny`. Only fixed operation names, validated
//   hosts, granted model ids and validated token claims (audience, subject,
//   id, expiry) are logged, never payloads, paths, queries, tokens or
//   credentials.
//
// Self-contained (node:* only): it's shipped into the cluster as this one file.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync, realpathSync, statSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, connect, isIP, type AddressInfo, type Socket } from "node:net";
import { Transform, type Duplex, type Writable } from "node:stream";

export interface Allow {
  host: string;
  port: number;
  /** The host is meant to be on a private network (it's refused otherwise). */
  private: boolean;
}

export type RouteName = "anthropic" | "openai";

/** Key prefixes that belong to the other provider: a route never sends one. */
const FOREIGN_KEY_PREFIXES: Record<RouteName, readonly string[]> = {
  anthropic: ["sk-proj-", "sk-svcacct-", "sk-admin-"],
  openai: ["sk-ant-"],
};


interface RouteBase {
  name: RouteName;
  /** scheme://host[:port] and nothing else, as `new URL(x).origin` writes it. */
  origin: string;
  /** "" or a path prefix such as /anthropic, with no trailing slash. */
  base_path: string;
  /** The run's grant: the only model ids a request may name. */
  models: string[];
}

/** A backend that takes a key. */
export interface KeyRoute extends RouteBase {
  auth?: "key";
  /** How the backend takes its credential: `x-api-key: K` or `authorization: Bearer K`. */
  header: "x-api-key" | "authorization";
  /** File holding the backend credential, mounted into this Pod only. */
  secret_file: string;
  /** Service mode only: the host may be on a private network (refused otherwise), and PEM roots replace the default ones. A run's routes keep the defaults. */
  private?: boolean;
  ca_file?: string | null;
}

/**
 * Amazon Bedrock: every request signed (SigV4) with this Pod's own role
 * credentials. The grant stays in the agent's first-party model ids;
 * `backend_models` names what each granted one is called on Bedrock (an
 * inference profile), and the body sent carries that name. A run's proxy
 * only: a service proxy has no Pod Identity, and refuses to start with one.
 */
export interface SigV4Route extends RouteBase {
  auth: "sigv4";
  region: string;
  /** The SigV4 service name, which follows from the host: bedrock-runtime's is "bedrock". */
  service: "bedrock" | "bedrock-mantle";
  backend_models: Record<string, string>;
}

export type Route = KeyRoute | SigV4Route;

/** One call an intranet endpoint allows: a method, a path template (`*` one segment, a last `**` the rest), and whether a query string passes. */
export interface IntranetOperation {
  id: string;
  method: string;
  path: string;
  query: boolean;
  /** A service endpoint's closed JSON fields and value restrictions, checked before any credential is read. */
  body?: JsonGrant;
}

interface EndpointBase {
  name: string;
  /** scheme://host[:port], as for a route: https (a run's tests use http on loopback; service mode refuses anything else). */
  origin: string;
  base_path: string;
  /** PEM roots that replace the default ones for this endpoint (its internal CA); null for the defaults. */
  ca_file: string | null;
  operations: IntranetOperation[];
}

/** A run's endpoint, called as the user. */
export interface DelegatedEndpoint extends EndpointBase {
  /** The `aud` the user's token must carry: a token for another service is never sent here. */
  audience: string;
  /** The user's token for this endpoint, mounted into this Pod only; read per request, so a rotated one is used. */
  token_file: string;
}

/** A service's endpoint, called with a credential its operator holds, read per request. */
export interface ServiceEndpoint extends EndpointBase {
  /** The host may be on a private network (refused otherwise). */
  private: boolean;
  auth: { kind: "public" } | { kind: "bearer"; token_file: string; audience: string; issuer: string; subject: string; scopes: string[] }
    | { kind: "oidc"; client_id: string; client_secret_file: string; redirect_uri: string };
}

export type IntranetEndpoint = DelegatedEndpoint | ServiceEndpoint;

/** A deliberately small JSON boundary; the receiver still authorizes every operation. */
export interface JsonGrant {
  fields: string[];
  required: string[];
  values: Record<string, string[]>;
  prefixes: Record<string, string>;
}

export interface Limits {
  tunnels: number;
  requests_inflight: number;
  requests_total: number;
  /** The intranet routes' own request budget, apart from the model's. */
  intranet_requests_total: number;
  request_bytes: number;
  response_bytes: number;
  tunnel_bytes: number;
  tunnel_seconds: number;
  request_seconds: number;
  audit_bytes: number;
}

/** The longest audit entry: an intranet accept, with an audience and two claims of up to 256 characters, each up to twice that once escaped. */
export const ENTRY_MAX = 4096;
/**
 * The audit room kept back so all work in flight still records its accept and end, and the closing marker fits: at most
 * tunnels + 2 × requests_inflight units are open at once in a run, and requests_inflight in service mode, which has no tunnels
 * and counts both kinds of request together.
 */
export const auditReserve = (limits: Limits, service: boolean): number => (service ? limits.requests_inflight : limits.tunnels + 2 * limits.requests_inflight) * 2 * ENTRY_MAX + 2 * ENTRY_MAX;
/** The smallest audit budget that admits any work: the opening line and one accept (an entry each, at most) above the reserve. */
export const auditFloor = (limits: Limits, service: boolean): number => auditReserve(limits, service) + 2 * ENTRY_MAX;
/** The largest token or bearer file the proxy reads. */
export const TOKEN_BYTES = 16384;

export interface ProxyConfig {
  run: string;
  /** Milliseconds since the epoch: from then the token is refused and the proxy seals. */
  expires_at: number;
  token_sha256: string;
  limits: Limits;
  connect: { port: number; allow: Allow[] };
  model: { port: number; routes: Route[] };
  /** Endpoints on the model listener: a run's, called as the user, or a service's (service mode only); absent when there are none. */
  intranet?: { endpoints: IntranetEndpoint[] };
}

/** The provider operations a grant can cover, one per route: method, path and the query strings accepted with it. */
export const OPERATIONS: Record<RouteName, { op: string; method: string; path: string; queries: readonly string[] }> = {
  anthropic: { op: "anthropic.messages", method: "POST", path: "/v1/messages", queries: ["", "?beta=true"] },
  openai: { op: "openai.responses", method: "POST", path: "/v1/responses", queries: [""] },
};

export type Result = "ok" | "error" | "timeout" | "cancel" | "limit";

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
// Plain segments only: no empty, "." or ".." segment can move the path.
const BASE_PATH = /^(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)*$/;
/** Request headers passed to the backend; every other one, credentials and provider org/project selectors included, is dropped. */
const FORWARDED = ["content-type", "accept", "user-agent", "anthropic-version", "anthropic-beta"];
/**
 * The headers an intranet call passes each way; every other one stays at the proxy. Never the client's Authorization, Cookie,
 * Proxy-* or X-Forwarded-* out, never Set-Cookie (a session as the user) or Location (somewhere else to go) back. A run's endpoints
 * get content negotiation, conditional requests and MCP's session; a service's JSON operations need conditional writes only, and
 * their answers always go back as uncached JSON.
 */
const INTRANET_HEADERS: Record<"delegated" | "service", { forwarded: readonly string[]; returned: readonly string[] }> = {
  delegated: {
    forwarded: ["content-type", "accept", "accept-language", "user-agent", "if-match", "if-none-match", "if-modified-since", "if-unmodified-since", "mcp-session-id", "mcp-protocol-version", "last-event-id"],
    returned: ["content-type", "content-encoding", "content-language", "etag", "last-modified", "cache-control", "retry-after", "www-authenticate", "mcp-session-id", "request-id", "x-request-id"],
  },
  service: { forwarded: ["content-type", "if-match", "if-none-match"], returned: ["etag", "request-id", "x-request-id"] },
};
/**
 * The Anthropic beta features a request may turn on: the ones Claude Code
 * 2.1.309 sends, none of which runs anything on the provider's side. Any other
 * beta (an MCP connector, files, code execution) refuses the request. Codex
 * sends no beta header, so the OpenAI route accepts none.
 */
export const ANTHROPIC_BETAS = new Set([
  "claude-code-20250219", "interleaved-thinking-2025-05-14", "thinking-token-count-2026-05-13", "context-management-2025-06-27",
  "per-turn-control-2026-07-01", "mid-conversation-tool-changes-2026-07-01", "advanced-tool-use-2025-11-20", "effort-2025-11-24",
]);

// ---- The request body: checked field by field and rebuilt before the key is read ----
//
// A grant names an operation and models, but a body can still ask the provider
// to act for the run: search the web, call an MCP server, read stored files,
// continue someone else's conversation, keep working after the run. Those all
// run on the provider's side, out of reach of the allowlist and the audit. So
// each route accepts only the fields and content the two agents actually send,
// with local tools only, refuses everything else by name of its class (never
// dropping it silently), and forwards a body rebuilt from what it checked.

export type BodyVerdict = { ok: true; body: Record<string, unknown> } | { ok: false; status: number; reason: string };

class Refusal extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}
const refuseBody = (reason: string): never => {
  throw new Refusal(reason);
};
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (v: Json, allowed: ReadonlySet<string>, reason = "unsupported-field") => {
  for (const key of Object.keys(v)) if (!allowed.has(key)) refuseBody(reason);
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : refuseBody("unsupported-field"));

const MESSAGES_TOP = new Set(["model", "max_tokens", "messages", "system", "tools", "tool_choice", "metadata", "stream", "temperature", "top_p", "top_k", "stop_sequences", "thinking", "context_management", "output_config"]);
const MESSAGES_PROVIDER = new Set(["mcp_servers", "container"]);
const MESSAGES_TOOL = new Set(["name", "description", "input_schema", "cache_control", "defer_loading", "type"]);
/** Content a Messages request may carry: text, tool calls and results, thinking, and images or documents given inline. */
const MESSAGES_BLOCKS = new Set(["text", "image", "document", "tool_use", "tool_result", "tool_reference", "thinking", "redacted_thinking"]);
/** Content only the provider's own tools produce: it means a provider tool ran, or is being asked to. */
const MESSAGES_PROVIDER_BLOCKS = /^(server_tool_use|mcp_tool_use|mcp_tool_result|container_upload|.*_tool_result)$/;

function messagesBlock(block: unknown): void {
  if (typeof block === "string") return;
  if (!isObject(block) || typeof block.type !== "string") return refuseBody("unsupported-content");
  if (block.type === "tool_result") return void (typeof block.content === "string" || block.content === undefined || list(block.content).forEach(messagesBlock));
  if (MESSAGES_PROVIDER_BLOCKS.test(block.type)) return refuseBody("provider-tool");
  if (!MESSAGES_BLOCKS.has(block.type)) return refuseBody("unsupported-content");
  if (block.type === "image" || block.type === "document") {
    const source = block.source;
    if (!isObject(source) || !["base64", "text", "content"].includes(String(source.type))) return refuseBody("remote-input"); // url and file sources make the provider fetch
    if (source.type === "content") list(source.content).forEach(messagesBlock);
  }
}

function checkMessages(body: Json): Json {
  for (const key of Object.keys(body)) if (MESSAGES_PROVIDER.has(key)) refuseBody("provider-tool");
  onlyKeys(body, MESSAGES_TOP);
  for (const tool of body.tools === undefined ? [] : list(body.tools)) {
    if (!isObject(tool)) return refuseBody("unsupported-field");
    if (tool.type !== undefined && tool.type !== "custom") return refuseBody("provider-tool"); // web search, code execution, MCP toolsets, server-side tool search
    onlyKeys(tool, MESSAGES_TOOL);
  }
  if (body.tool_choice !== undefined && (!isObject(body.tool_choice) || !["auto", "any", "tool", "none"].includes(String(body.tool_choice.type)))) refuseBody("unsupported-field");
  if (body.context_management !== undefined) {
    if (!isObject(body.context_management)) return refuseBody("unsupported-field");
    onlyKeys(body.context_management, new Set(["edits"]));
    for (const edit of list(body.context_management.edits ?? [])) if (!isObject(edit) || !/^clear_/.test(String(edit.type))) refuseBody("unsupported-field");
  }
  if (typeof body.system !== "string" && body.system !== undefined) list(body.system).forEach(messagesBlock);
  for (const message of body.messages === undefined ? [] : list(body.messages)) {
    if (!isObject(message) || !["user", "assistant", "system"].includes(String(message.role))) return refuseBody("unsupported-content");
    onlyKeys(message, new Set(["role", "content", "output_config"]));
    if (typeof message.content !== "string") list(message.content).forEach(messagesBlock);
  }
  return body;
}

const RESPONSES_TOP = new Set(["model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "store", "stream", "include", "prompt_cache_key", "text", "client_metadata", "metadata", "max_output_tokens", "temperature", "top_p", "truncation", "service_tier", "user", "safety_identifier", "background"]);
const RESPONSES_STATE = new Set(["previous_response_id", "conversation", "prompt"]);
const RESPONSES_INCLUDE = new Set(["reasoning.encrypted_content"]);
/** Input items a Responses request may carry: messages, the run's own local tool calls and results, its reasoning, and more local tools (additional_tools: how Codex offers its tools to gpt-6.1-sol). */
const RESPONSES_ITEMS = new Set(["message", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "reasoning", "tool_search_call", "tool_search_output", "additional_tools"]);
const RESPONSES_PROVIDER_ITEMS = /(^|_)(web_search|file_search|mcp|code_interpreter|image_generation|computer|local_shell|shell)(_|$)/;
const RESPONSES_PARTS = new Set(["input_text", "output_text", "refusal", "input_image", "input_file", "summary_text", "reasoning_text"]);

/** A local tool: a function or a custom tool, tool search the client itself runs, or a namespace of functions and custom tools. Every provider-run tool is refused. */
function localTool(tool: unknown, nested = false): void {
  if (!isObject(tool)) return refuseBody("unsupported-field");
  if (tool.type === "namespace" && !nested) {
    onlyKeys(tool, new Set(["type", "name", "description", "tools"]));
    for (const inner of list(tool.tools)) {
      if (!isObject(inner) || !["function", "custom"].includes(String(inner.type))) return refuseBody("provider-tool");
      localTool(inner, true);
    }
    return;
  }
  if (tool.type === "function") return onlyKeys(tool, new Set(["type", "name", "description", "parameters", "strict", "defer_loading"]));
  if (tool.type === "custom") return onlyKeys(tool, new Set(["type", "name", "description", "format", "defer_loading"]));
  if (tool.type === "tool_search" && tool.execution === "client") return onlyKeys(tool, new Set(["type", "execution", "description", "parameters"]));
  refuseBody("provider-tool");
}

function responsesPart(part: unknown): void {
  if (typeof part === "string") return;
  if (!isObject(part) || !RESPONSES_PARTS.has(String(part.type))) return refuseBody("unsupported-content");
  if (part.file_id !== undefined || part.file_url !== undefined) return refuseBody("remote-input"); // files stored with the provider, or fetched by it
  if (part.type === "input_image" && (typeof part.image_url !== "string" || !part.image_url.startsWith("data:"))) refuseBody("remote-input");
}

function checkResponses(body: Json): Json {
  for (const key of Object.keys(body)) if (RESPONSES_STATE.has(key)) refuseBody("stored-state"); // another response, conversation or stored prompt
  onlyKeys(body, RESPONSES_TOP);
  if (body.background !== undefined && body.background !== false) refuseBody("background");
  if (body.store !== undefined && body.store !== false) refuseBody("retention");
  for (const item of body.include === undefined ? [] : list(body.include)) if (!RESPONSES_INCLUDE.has(String(item))) refuseBody("unsupported-field");
  for (const tool of body.tools === undefined ? [] : list(body.tools)) localTool(tool);
  const choice = body.tool_choice;
  if (choice !== undefined && !["auto", "none", "required"].includes(String(choice)) && !(isObject(choice) && ["function", "custom"].includes(String(choice.type)))) refuseBody("provider-tool");
  if (typeof body.input !== "string") {
    for (const item of body.input === undefined ? [] : list(body.input)) {
      if (!isObject(item)) return refuseBody("unsupported-content");
      const type = item.type === undefined && item.role !== undefined ? "message" : String(item.type);
      if (type === "item_reference") return refuseBody("stored-state");
      if (RESPONSES_PROVIDER_ITEMS.test(type)) return refuseBody("provider-tool");
      if (!RESPONSES_ITEMS.has(type)) return refuseBody("unsupported-content");
      if (type === "additional_tools") {
        onlyKeys(item, new Set(["type", "id", "role", "tools"]));
        for (const tool of list(item.tools)) localTool(tool);
      }
      for (const field of ["content", "output", "summary"]) if (Array.isArray(item[field])) (item[field] as unknown[]).forEach(responsesPart);
    }
  }
  return { ...body, store: false, background: false };
}

/** The checked, rebuilt body for a route, or the refusal and its fixed reason. */
export function checkBody(route: RouteName, body: unknown): BodyVerdict {
  try {
    if (!isObject(body)) return { ok: false, status: 400, reason: "not-an-object" };
    return { ok: true, body: route === "anthropic" ? checkMessages(body) : checkResponses(body) };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, status: 403, reason: error.reason };
    throw error;
  }
}

/** Beta headers: Anthropic's from the list above, OpenAI's none. Null when they're fine, else the refusal reason. */
export function checkBetas(route: RouteName, headers: http.IncomingHttpHeaders): string | null {
  if (headers["openai-beta"] !== undefined) return "unsupported-beta";
  const betas = headers["anthropic-beta"];
  if (betas === undefined) return null;
  if (route !== "anthropic" || typeof betas !== "string") return "unsupported-beta";
  return betas.split(",").every((b) => ANTHROPIC_BETAS.has(b.trim())) ? null : "unsupported-beta";
}

// One list per family: a single BlockList also matches IPv4 addresses against
// IPv4-mapped IPv6 rules, so ::ffff:0:0/96 would block every IPv4 address.
const NON_PUBLIC_V4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NON_PUBLIC_V4.addSubnet(net, bits, "ipv4");
// IPv6, including the forms that embed an IPv4 address (mapped, NAT64, 6to4, Teredo).
const NON_PUBLIC_V6 = new BlockList();
for (const [net, bits] of [
  ["::", 127], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) NON_PUBLIC_V6.addSubnet(net, bits, "ipv6");

export function isPublic(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NON_PUBLIC_V4.check(address, "ipv4");
  if (family === 6) return !NON_PUBLIC_V6.check(address, "ipv6");
  return false;
}

/** `host:port` or `[v6]:port` from a CONNECT request, host lowercased; null if malformed. */
export function parseAuthority(text: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9.-]{1,253})):([0-9]{1,5})$/.exec(text);
  if (!m) return null;
  const host = (m[1] ?? m[2] ?? "").toLowerCase().replace(/\.$/, "");
  const port = Number(m[3]);
  return host && port >= 1 && port <= 65535 ? { host, port } : null;
}

/** The route and operation a request target names, compared as exact strings: nothing in it is ever resolved as a URL. */
export function matchOperation(target: string, routes: readonly Route[]): { route: Route; query: string } | null {
  for (const route of routes) {
    const op = OPERATIONS[route.name];
    for (const query of op.queries) if (target === `/${route.name}${op.path}${query}`) return { route, query };
  }
  return null;
}

/** A configured origin and base path, then a fixed or checked path: throws rather than leave them, or send a path other than the one checked. */
function joinUrl(origin: string, basePath: string, path: string, search: string): URL {
  const url = new URL(origin);
  if (url.origin !== origin || url.username || url.password || !BASE_PATH.test(basePath)) throw new Error("route isn't a bare origin and plain base path");
  url.pathname = `${basePath}${path}`;
  url.search = search;
  if (url.pathname !== `${basePath}${path}`) throw new Error("backend URL isn't the checked path under the configured base path");
  return url;
}

/** The backend URL for an operation, from the configured origin and paths only. Throws rather than leave that origin. */
export const backendUrl = (route: Route, query: string): URL => joinUrl(route.origin, route.base_path, OPERATIONS[route.name].path, query);

// ---- Amazon Bedrock: SigV4 with this Pod's own credentials from EKS Pod Identity ----
//
// A signature binds the method, path, signed headers and body hash to a
// moment, so nothing that crosses the wire can be replayed for another
// request; the credentials behind it last hours and are rotated by EKS. No
// AWS SDK: the proxy stays one file of node:* code.

export interface AwsCredentials {
  AccessKeyId: string;
  SecretAccessKey: string;
  Token: string;
  Expiration: string;
}

const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const hexHash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * The Authorization header for one request (AWS Signature Version 4). Every
 * header given is signed (lowercase names); the query is empty, and the path
 * is plain segments (BASE_PATH and the operation table allow nothing else),
 * so it needs no encoding.
 */
export function sigv4(r: { method: string; path: string; headers: Record<string, string>; body: Buffer | string; region: string; service: string; amzDate: string; credentials: Pick<AwsCredentials, "AccessKeyId" | "SecretAccessKey"> }): string {
  const names = Object.keys(r.headers).sort();
  const canonical = [r.method, r.path, "", ...names.map((n) => `${n}:${String(r.headers[n]).trim()}`), "", names.join(";"), hexHash(r.body)].join("\n");
  const scope = `${r.amzDate.slice(0, 8)}/${r.region}/${r.service}/aws4_request`;
  let key = hmac(`AWS4${r.credentials.SecretAccessKey}`, r.amzDate.slice(0, 8));
  for (const part of [r.region, r.service, "aws4_request"]) key = hmac(key, part);
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", r.amzDate, scope, hexHash(canonical)].join("\n")).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${r.credentials.AccessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
}

/** Where EKS Pod Identity serves credentials: the node's agent, by IPv4 or IPv6. The Pod's token goes nowhere else. */
export const POD_IDENTITY_URIS: readonly string[] = ["http://169.254.170.23/v1/credentials", "http://[fd00:ec2::23]/v1/credentials"];

/** A GET's body if it answers 200 within 5 s; else an error. */
const fetchText = (uri: string, authorization: string) =>
  new Promise<string>((resolve, reject) => {
    const req = http.get(uri, { headers: { authorization }, timeout: 5000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => (res.statusCode === 200 ? resolve(text) : reject(new Error("refused"))));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });

/**
 * This Pod's AWS credentials from EKS Pod Identity, fetched the way AWS's own
 * SDKs do it: GET the URI its webhook set, if it's exactly the agent's, with
 * the token file's contents (read every time: the kubelet rotates it) as
 * Authorization. Kept until 5 minutes before they expire, with one fetch at
 * a time however many requests are waiting. Anything unexpected rejects, and
 * the request that needed them is refused; nothing here is logged.
 */
export function podIdentity(env: NodeJS.ProcessEnv, now: () => number, uris: readonly string[] = POD_IDENTITY_URIS): () => Promise<AwsCredentials> {
  let cached: { credentials: AwsCredentials; until: number } | null = null;
  let pending: Promise<AwsCredentials> | null = null;
  const fetch = async (): Promise<AwsCredentials> => {
    const uri = env.AWS_CONTAINER_CREDENTIALS_FULL_URI ?? "";
    if (!uris.includes(uri)) throw new Error("not Pod Identity's URI");
    const token = readFileSync(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ?? "", "utf8");
    if (!token || /[\r\n]/.test(token)) throw new Error("unusable token file"); // a header split in two
    const c: unknown = JSON.parse(await fetchText(uri, token));
    // Printable, so each goes into a header or an HMAC as itself; Node would throw on a control character mid-request.
    if (!isObject(c) || !["AccessKeyId", "SecretAccessKey", "Token", "Expiration"].every((f) => typeof c[f] === "string" && /^[\x21-\x7e]{1,8192}$/.test(String(c[f])))) throw new Error("malformed credentials");
    const credentials: AwsCredentials = { AccessKeyId: String(c.AccessKeyId), SecretAccessKey: String(c.SecretAccessKey), Token: String(c.Token), Expiration: String(c.Expiration) };
    const expires = Date.parse(credentials.Expiration);
    if (!(expires > now())) throw new Error("expired credentials");
    cached = { credentials, until: expires - 300_000 };
    return credentials;
  };
  return () => (cached && now() < cached.until ? Promise.resolve(cached.credentials) : (pending ??= fetch().finally(() => (pending = null))));
}

// ---- Intranet targets: an endpoint, a path of plain segments, a query ----
//
// A segment is plain RFC 3986 pchar characters: no "." or ".." segment, no
// empty one but a trailing slash, no ";" (servlet servers drop path
// parameters, so "..;" reads as ".."), and no percent-encoding at all. Any
// escape is something a server, or a proxy in front of it, decodes before it
// routes ("%3b", "%2e", "%2f", "%25"…), so the path it acts on wouldn't be the
// one checked here. A path that needs one isn't supported. The query is RFC
// 3986 query characters, escapes included: what it means is the endpoint's.
const SEGMENT = "(?!\\.\\.?(?:[/?]|$))[A-Za-z0-9._~!$&'()*+,=:@-]+";
const INTRANET_TARGET = new RegExp(`^/intranet/([a-z][a-z0-9-]{0,30})((?:/${SEGMENT})+/?|/)(?:\\?((?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*))?$`);

/** The endpoint, path and query (null without a "?") an intranet request target names; null unless it has exactly that form. */
export function intranetTarget(target: string): { name: string; path: string; query: string | null } | null {
  const m = INTRANET_TARGET.exec(target);
  return m ? { name: m[1] ?? "", path: m[2] ?? "", query: m[3] ?? null } : null;
}

/** Whether a checked path fits a template: literal segments, `*` one non-empty segment, a last `**` whatever remains; a trailing slash is literal. */
export function matchTemplate(template: string, path: string): boolean {
  const want = template.split("/");
  const got = path.split("/");
  for (const [i, part] of want.entries()) {
    if (part === "**" && i === want.length - 1) return true;
    if (i >= got.length || (part === "*" ? got[i] === "" : part !== got[i])) return false;
  }
  return want.length === got.length;
}

/** The backend URL for an intranet call: the endpoint's configured origin and base path, then the checked path and query. */
export const intranetUrl = (endpoint: IntranetEndpoint, path: string, query: string | null): URL => joinUrl(endpoint.origin, endpoint.base_path, path, query === null ? "" : `?${query}`);

// ---- The user's token: never verified here (the endpoint does that), only checked to be worth sending ----

/** A JWT's claims: three base64url parts, the middle one a JSON object. Null for anything else. */
export function jwtClaims(token: string): Json | null {
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(token)) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return isObject(claims) ? claims : null;
  } catch {
    return null;
  }
}
/** `exp` in milliseconds, when it's a number of seconds a Date can hold; else null. */
export const expiresMs = (claims: Json): number | null => (typeof claims.exp === "number" && claims.exp > 0 && claims.exp < 253_402_300_800 ? claims.exp * 1000 : null);
/** Whether `aud`, a string or a list, names exactly this audience. */
export const forAudience = (claims: Json, audience: string): boolean => (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(audience);
/** A claim fit to log or record: printable ASCII, 1 to 256 characters; else null. */
export const claimText = (value: unknown): string | null => (typeof value === "string" && /^[\x20-\x7e]{1,256}$/.test(value) ? value : null);

/** Whether `aud` is exactly this one audience, alone: a service's bearer tokens are single-audience. */
const exactAudience = (claims: Json, audience: string) => claims.aud === audience || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === audience);

/** A bounded, printable credential file (an optional trailing newline is dropped); throws for anything else. */
function readBoundedSecret(file: string, max: number): string {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > max) throw new Error("credential-unusable");
  const buffer = readFileSync(file);
  const text = buffer.toString("utf8").trim();
  if (buffer.length > max || !/^[\x21-\x7e]+$/.test(text)) throw new Error("credential-unusable");
  return text;
}

/**
 * The JWT in `file` as it is now, if it's worth sending: for this audience, and not expiring within 5 s. A service's token must
 * also be for exactly that one audience, from the configured issuer and subject, carry every configured scope, be valid already,
 * and live at most an hour. Nothing is verified (the endpoint does that): these are routing guards, not authentication.
 */
function readToken(file: string, at: number, audience: string, service?: { issuer: string; subject: string; scopes: string[] }): { token: string; claims: Json; exp: number } | { status: number; reason: string } {
  let token = "";
  try {
    token = readBoundedSecret(file, TOKEN_BYTES);
  } catch {}
  const claims = jwtClaims(token);
  const exp = claims && expiresMs(claims);
  if (!claims || !exp) return { status: 502, reason: "token-unusable" };
  if (exp <= at + 5000) return { status: 401, reason: "token-expired" };
  if (!(service ? exactAudience(claims, audience) : forAudience(claims, audience))) return { status: 502, reason: "token-audience" };
  if (service) {
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    if (exp > at + 3600_000 || claims.iss !== service.issuer || claims.sub !== service.subject || (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf * 1000 > at)) || typeof claims.scope !== "string" || !service.scopes.every((s) => scopes.includes(s))) return { status: 502, reason: "token-unusable" };
  }
  return { token, claims, exp };
}

/** Whether a JSON object fits a grant: only its fields, every required one, values from the listed choices, and prefixed values that are plain relative paths. */
function grantedJson(value: Json, grant: JsonGrant): boolean {
  return Object.keys(value).every((k) => grant.fields.includes(k)) && grant.required.every((k) => Object.hasOwn(value, k))
    && Object.entries(grant.values).every(([k, choices]) => typeof value[k] === "string" && choices.includes(value[k]))
    && Object.entries(grant.prefixes).every(([k, prefix]) => typeof value[k] === "string" && value[k].startsWith(prefix) && /^[A-Za-z0-9._/-]{1,256}$/.test(value[k]) && !value[k].split("/").some((p) => p === "." || p === ".." || p === ""));
}

const formComponent = (text: string) => new URLSearchParams({ v: text }).toString().slice(2);
const tlsHost = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/** Resolve once, check every answer, and hand the numeric address to TLS while
 * keeping the configured URL hostname for certificate verification and SNI. */
function checkedLookup(privateAllowed: boolean): NonNullable<https.RequestOptions["lookup"]> {
  return (hostname, options, callback) => {
    void lookup(hostname, { all: true, verbatim: true }).then((addresses) => {
      if (!addresses.length || (!privateAllowed && !addresses.every((a) => isPublic(a.address)))) return callback(new Error("non-public-address"), "", 4);
      const selected = addresses.find((a) => a.family === 4) ?? addresses[0]!;
      if (typeof options === "object" && options.all) callback(null, [{ address: selected.address, family: selected.family }]);
      else callback(null, selected.address, selected.family);
    }, () => callback(new Error("no-address"), "", 4));
  };
}

// ---- What goes back to the client: never a credential this proxy added ----
//
// A response is watched for each credential its request carried, spelled the
// ways a routine upstream echoes one: as written, percent-encoded (URI or
// form, hex digits in either case inside an encoded triplet, while the
// credential's own letters keep their case), base64, and any of those behind
// JSON escapes (\uXXXX and the short forms). Matching runs across chunk
// boundaries, and only bytes that could still begin a spelling are held back,
// so an answer that never spells one is never delayed. The body must be one
// the matcher can read as it is: a content coding, a transfer coding other
// than plain chunked (Node un-chunks but doesn't decompress), or a charset
// that doesn't write ASCII as itself (UTF-16 or UTF-32, which a client can ask
// for with Accept) is refused, as is a content type naming more than one
// charset. That covers what an endpoint does carelessly or a client can
// negotiate, not an upstream disguising a credential on purpose: it already
// holds the credential.

/** Charsets that write ASCII as itself. Service mode takes UTF-8 alone. */
const ASCII_CHARSETS = ["utf-8", "us-ascii", "iso-8859-1"] as const;

/** Whether a response's body can be matched as it arrives: no content coding, plain chunking at most, and at most one charset, one of `charsets`. */
function scannable(headers: http.IncomingHttpHeaders, charsets: readonly string[]): boolean {
  const type = String(headers["content-type"] ?? "").toLowerCase();
  const charset = /;\s*charset\s*=\s*"?([a-z0-9._-]+)"?\s*(?:;|$)/.exec(type)?.[1];
  const text = !type.includes("charset") || (type.split("charset").length === 2 && charset !== undefined && charsets.includes(charset));
  return text && /^(identity)?$/i.test(String(headers["content-encoding"] ?? "")) && /^(chunked)?$/i.test(String(headers["transfer-encoding"] ?? "").trim());
}

const JSON_ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const upperHex = (c: string) => (c >= "a" && c <= "f" ? c.toUpperCase() : c);

/**
 * One spelling's linear matcher (Knuth-Morris-Pratt). `step` takes the next character of the text, as written and as folded
 * (every hex letter up to two places after a "%" uppercased), with `before(k)`, the character as written k places before it,
 * and says whether the text now ends with the whole spelling; `matched` is how much of it the text ends with. A percent
 * encoding's spelling reads the folded text, so its triplets' hex digits match in either case while its literal letters keep
 * theirs. A "%" just before the spelling folds its first two characters too: those compare hex letters in either case, and a
 * whole match checks them again as written.
 */
function spellingMatcher(text: string, percent: boolean) {
  const same = (k: number, c: string) => (percent && k < 2 ? upperHex(c) === upperHex(text[k]!) : c === text[k]);
  const back = [0];
  for (let k = 1, j = 0; k < text.length; k++) {
    while (j > 0 && !same(j, text[k]!)) j = back[j - 1]!;
    if (same(j, text[k]!)) j++;
    back.push(j);
  }
  const begins = (before: (k: number) => string) => {
    const first = before(text.length - 1);
    const second = before(text.length - 2);
    return first === text[0] && (first === "%" ? upperHex(second) : second) === text[1];
  };
  let matched = 0;
  return {
    matched: () => matched,
    step(written: string, folded: string, before: (k: number) => string): boolean {
      const c = percent ? folded : written;
      while (matched > 0 && !same(matched, c)) matched = back[matched - 1]!;
      if (same(matched, c)) matched++;
      if (matched < text.length) return false;
      if (!percent || begins(before)) return true;
      matched = back[text.length - 1]!;
      return false;
    },
  };
}

/**
 * A matcher for the spellings of `secrets`, over text as written and as JSON-unescaped at once. `feed` takes text whose first
 * character is at an absolute offset and says whether a spelling is now complete; `end` says the same once an unfinished escape
 * counts as written; `pending` is the earliest offset a spelling still in progress began at (Infinity for none). Each character
 * costs a bounded number of steps per spelling (amortized), however long the credential.
 */
function credentialMatcher(secrets: readonly string[]) {
  const spellings = new Map<string, boolean>();
  for (const s of secrets.filter(Boolean)) {
    spellings.set(s, false);
    spellings.set(Buffer.from(s).toString("base64"), false);
    for (const encoded of [encodeURIComponent(s), formComponent(s)]) if (encoded !== s) spellings.set(encoded, encoded.includes("%"));
  }
  const longest = Math.max(2, ...[...spellings.keys()].map((text) => text.length));
  /** Every character a spelling can begin with: while no match is in progress, any other one moves nothing. */
  const firsts = new Set([...spellings.keys()].flatMap((text) => [text[0]!, text[0]!.toLowerCase(), text[0]!.toUpperCase()]));
  /** One view of the text: each spelling's matcher, and its last characters and their offsets, for where a partial match began. */
  const view = () => {
    const matchers = [...spellings].map(([text, percent]) => spellingMatcher(text, percent));
    const chars = new Array<string>(longest);
    const starts = new Array<number>(longest);
    let count = 0;
    let previous = "";
    let beforePrevious = "";
    let partial = false;
    const before = (k: number) => chars[(count - 1 - k) % longest]!;
    return {
      step(c: string, at: number): boolean {
        const folded = previous === "%" || beforePrevious === "%" ? upperHex(c) : c;
        beforePrevious = previous;
        previous = c;
        chars[count % longest] = c;
        starts[count++ % longest] = at;
        if (!partial && !firsts.has(c) && !firsts.has(folded)) return false;
        partial = false;
        for (const m of matchers) {
          if (m.step(c, folded, before)) return true;
          partial ||= m.matched() > 0;
        }
        return false;
      },
      earliest(): number {
        let matched = 0;
        for (const m of matchers) matched = Math.max(matched, m.matched());
        return matched ? starts[(count - matched) % longest]! : Infinity;
      },
    };
  };
  const written = view();
  const unescaped = view();
  let escaped = "";
  let escapedAt = 0;
  const flushEscape = () => {
    const pending = escaped;
    escaped = "";
    for (let j = 0; j < pending.length; j++) if (unescaped.step(pending[j]!, escapedAt + j)) return true;
    return false;
  };
  return {
    feed(text: string, at: number): boolean {
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!;
        const p = at + i;
        if (written.step(ch, p)) return true;
        if (!escaped) {
          if (ch === "\\") [escaped, escapedAt] = [ch, p];
          else if (unescaped.step(ch, p)) return true;
        } else if (escaped === "\\") {
          if (ch === "u") escaped += ch;
          else {
            escaped = "";
            const plain = JSON_ESCAPES[ch];
            if (plain !== undefined ? unescaped.step(plain, escapedAt) : unescaped.step("\\", escapedAt) || unescaped.step(ch, p)) return true;
          }
        } else if (/^[0-9a-f]$/i.test(ch)) {
          escaped += ch;
          if (escaped.length === 6) {
            const plain = String.fromCharCode(parseInt(escaped.slice(2), 16));
            escaped = "";
            if (unescaped.step(plain, escapedAt)) return true;
          }
        } else {
          // "\u" and fewer than four hex digits: those characters as written, then this one afresh.
          if (flushEscape()) return true;
          if (ch === "\\") [escaped, escapedAt] = [ch, p];
          else if (unescaped.step(ch, p)) return true;
        }
      }
      return false;
    },
    end: flushEscape,
    pending: () => Math.min(written.earliest(), unescaped.earliest(), escaped ? escapedAt : Infinity),
  };
}

/** Whether some text spells any of `secrets`. */
const reflects = (text: string, secrets: readonly string[]): boolean => {
  const matcher = credentialMatcher(secrets);
  return matcher.feed(text, 0) || matcher.end();
};

/** Whether any value of `headers` (each member of a list), as it would be sent, spells any of `secrets`. */
const headersReflect = (headers: http.OutgoingHttpHeaders, secrets: readonly string[]): boolean =>
  Object.values(headers).some((value) => [value ?? ""].flat().some((v) => reflects(String(v), secrets)));

/**
 * A response body on its way to the client, failed with "token-echoed" once it would spell one of `secrets`; only bytes that
 * could still begin one wait for the next chunk. Held bytes stay as the slices they arrived in, so each byte is copied at
 * most once, however long the credential.
 */
export function guarded(secrets: readonly string[]): Transform {
  const matcher = credentialMatcher(secrets);
  const held: (Buffer | undefined)[] = [];
  let first = 0; // index of the oldest held slice
  let heldAt = 0; // stream offset of the oldest held byte
  let heldBytes = 0;
  /** Takes the held bytes before stream offset `upTo`, in order. */
  const release = (upTo: number): Buffer | undefined => {
    const out: Buffer[] = [];
    while (heldAt < upTo) {
      const slice = held[first]!;
      const take = Math.min(slice.length, upTo - heldAt);
      out.push(slice.subarray(0, take));
      if (take === slice.length) held[first++] = undefined;
      else held[first] = slice.subarray(take);
      heldAt += take;
      heldBytes -= take;
    }
    if (first > 1024 && first * 2 > held.length) held.splice(0, first), (first = 0);
    return out.length === 0 ? undefined : out.length === 1 ? out[0] : Buffer.concat(out);
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const at = heldAt + heldBytes;
      if (matcher.feed(chunk.toString("latin1"), at)) return done(new Refusal("token-echoed"));
      held.push(chunk);
      heldBytes += chunk.length;
      done(null, release(Math.max(heldAt, Math.min(matcher.pending(), at + chunk.length))));
    },
    flush(done) {
      if (matcher.end()) return done(new Refusal("token-echoed"));
      done(null, release(heldAt + heldBytes));
    },
  });
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();

/** The run token: x-api-key or Authorization: Bearer on the model listener, Proxy-Authorization: Basic (any user) on CONNECT. */
function presentedToken(req: http.IncomingMessage, listener: "model" | "connect"): string | null {
  if (listener === "connect") {
    const basic = /^Basic ([A-Za-z0-9+/=]{1,700})$/.exec(req.headers["proxy-authorization"] ?? "")?.[1];
    if (!basic) return null;
    const decoded = Buffer.from(basic, "base64").toString("utf8");
    return decoded.includes(":") ? decoded.slice(decoded.indexOf(":") + 1) : null;
  }
  const key = req.headers["x-api-key"];
  if (typeof key === "string") return key;
  return /^Bearer (\S{1,512})$/.exec(req.headers.authorization ?? "")?.[1] ?? null;
}


export interface ProxyOptions {
  host?: string;
  /** Where audit lines go (stdout in the cluster). */
  out?: Writable;
  now?: () => number;
  /** Called once the closing marker is written. */
  onSealed?: () => void;
  /** Where a Bedrock route's credentials come from (EKS Pod Identity, from this process's environment, by default). */
  awsCredentials?: () => Promise<AwsCredentials>;
  /** Service mode uses this synchronous durable sink, never stdout. A throw closes admission. */
  record?: (line: string) => void;
  /** Service mode: the one Host authority served, the listener's TLS identity, and what the opening line records. */
  service?: { authority: string; tls: { key: Buffer; cert: Buffer }; context: Record<string, unknown> };
}

export async function startProxy(config: ProxyConfig, options: ProxyOptions = {}) {
  const host = options.host ?? "::";
  const out = options.out ?? process.stdout;
  const now = options.now ?? Date.now;
  const service = options.service !== undefined;
  // A run's proxy holds the user's tokens and its own Pod's credentials; a service proxy holds its operator's. Neither serves the other's.
  if ((config.intranet?.endpoints ?? []).some((e) => ("auth" in e) !== service) || (service && config.model.routes.some((r) => r.auth === "sigv4"))) throw new Error("an intranet endpoint or model route of the other mode");
  const awsCredentials = options.awsCredentials ?? podIdentity(process.env, now);
  const limits = config.limits;
  const expected = Buffer.from(config.token_sha256, "hex");
  const tokenOk = (token: string | null) => token !== null && timingSafeEqual(sha256(token), expected);

  // The audit: numbered lines, a byte budget, and no new work while the output
  // can't keep up. Work already admitted always records its accept and its end,
  // and the closing marker always fits: room for that is kept back
  // (auditReserve). Past the rest the audit is full: one marker says so, new
  // work is refused, and later refusals are only counted (in the closing
  // marker); in service mode it also seals. A durable sink that fails closes
  // admission at once, and anything accepted but not yet forwarded ends
  // unforwarded.
  const KEPT_BACK = auditReserve(limits, service);
  let auditFailed = false;
  let seq = 0;
  let auditBytes = 0;
  let auditFull = false;
  let unlogged = 0;
  let waiting = false;
  const write = (entry: Record<string, unknown>) => {
    const line = `${JSON.stringify({ seq: ++seq, t: new Date(now()).toISOString(), run: config.run, ...entry })}\n`;
    auditBytes += Buffer.byteLength(line);
    if (options.record) {
      try { options.record(line); } catch { auditFailed = true; queueMicrotask(() => void seal("audit-failed")); }
      return;
    }
    if (!out.write(line) && !waiting) {
      waiting = true;
      out.once("drain", () => (waiting = false));
    }
  };
  const log = (entry: Record<string, unknown>) => {
    if (auditFailed) return;
    if (!auditFull && auditBytes + ENTRY_MAX > limits.audit_bytes - KEPT_BACK) {
      auditFull = true;
      write({ event: "audit-full" });
      if (service) queueMicrotask(() => void seal("audit-full"));
    }
    if (auditFull && entry.event !== "accept" && entry.event !== "end") return void unlogged++;
    write(entry);
  };
  /** Whether accepted work must end before it's forwarded: the durable sink failed, or (in service mode) the audit is full. */
  const halted = () => auditFailed || (service && auditFull);

  let ids = 0;
  let requestsTotal = 0;
  let intranetTotal = 0;
  let sealing: Promise<void> | null = null;
  const inUse = { connect: 0, model: 0, intranet: 0 };
  const busy = () => inUse.connect + inUse.model + inUse.intranet;
  /** Requests in flight against `requests_inflight`: in a run, model and intranet apart; in service mode, together. */
  const inFlight = (kind: "model" | "intranet") => (service ? inUse.model + inUse.intranet : inUse[kind]);
  const active = new Map<number, () => void>();
  /** Why new work is refused right now, or null. */
  const closedReason = () => (sealing ? "sealed" : now() >= config.expires_at ? "expired" : auditFailed ? "audit-failed" : auditFull ? "audit-full" : waiting ? "audit-backpressure" : null);

  /** One admitted unit of work. `end` logs its one terminal result and frees its slot, however it finishes; `drop` frees a slot never used. */
  function admit(kind: keyof typeof inUse, id: number) {
    inUse[kind]++;
    let done = false;
    const free = () => {
      if (done) return false;
      done = true;
      inUse[kind]--;
      active.delete(id);
      return true;
    };
    return {
      drop: free,
      /** Starts the tracked part: `cleanup` runs on any ending but ok. */
      accept(base: Record<string, unknown>, cleanup: () => void) {
        log({ ...base, id, event: "accept" });
        const end = (result: Result, extra: Record<string, unknown> = {}) => {
          if (!free()) return;
          log({ ...base, id, event: "end", result, ...extra });
          if (result !== "ok") cleanup();
        };
        active.set(id, () => end("cancel"));
        if (halted()) end("error");
        return end;
      },
    };
  }

  // Neither listener reads Host (CONNECT names its target; the others are fixed tables), and a request without one
  // must still reach a handler and the audit rather than be answered by Node unrecorded. Service mode checks it itself.
  const tunnel = http.createServer({ requireHostHeader: false }, (_req, res) => res.writeHead(405, { allow: "CONNECT" }).end());
  tunnel.maxConnections = limits.tunnels * 2;
  tunnel.on("drop", () => log({ kind: "connect", op: "connect", id: ++ids, event: "deny", reason: "too-many-connections", status: 0 }));
  tunnel.on("connect", async (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    const id = ++ids;
    const target = parseAuthority(req.url ?? "");
    const base: Record<string, unknown> = { kind: "connect", op: "connect", ...(target ? { authority: `${target.host}:${target.port}` } : {}) };
    client.on("error", () => client.destroy());
    const deny = (reason: string, status: number) => {
      log({ ...base, id, event: "deny", reason, status });
      const challenge = status === 407 ? 'Proxy-Authenticate: Basic realm="blacksand"\r\n' : "";
      client.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${challenge}Content-Length: 0\r\n\r\n`, () => client.destroy());
    };
    const closed = closedReason();
    if (closed) return deny(closed, 503);
    if (!target) return deny("malformed", 400);
    if (!tokenOk(presentedToken(req, "connect"))) return deny("bad-run-token", 407);
    const allow = config.connect.allow.find((a) => a.host === target.host && a.port === target.port);
    if (!allow) return deny("not-allowlisted", 403);
    if (inUse.connect >= limits.tunnels) return deny("too-many-tunnels", 503);
    const slot = admit("connect", id);
    const refuse = (reason: string, status: number) => (slot.drop(), deny(reason, status));
    let addresses: string[];
    try {
      addresses = isIP(target.host) ? [target.host] : (await lookup(target.host, { all: true, verbatim: true })).map((a) => a.address);
    } catch {
      return refuse("no-address", 502);
    }
    if (!allow.private && !addresses.every(isPublic)) return refuse("non-public-address", 403);
    // Connect only to addresses that were checked, never a second lookup's answer; IPv4 first, then the rest in turn.
    let upstream: Socket | null = null;
    for (const address of [...addresses.filter((a) => isIP(a) === 4), ...addresses.filter((a) => isIP(a) === 6)]) {
      upstream = await open(address, target.port).catch(() => null);
      if (upstream) {
        base.address = address;
        break;
      }
    }
    if (!upstream) return refuse("upstream-unreachable", 502);
    const socket = upstream;
    if (client.destroyed || sealing) return void (socket.destroy(), slot.drop()); // the client gave up, or the proxy sealed, while this connected
    const started = now();
    const end = slot.accept(base, () => (socket.destroy(), client.destroy()));
    const finish = (result: Result) => () => {
      clearTimeout(lifetime);
      end(result, { bytes_up: socket.bytesWritten, bytes_down: socket.bytesRead, ms: now() - started });
    };
    const lifetime = setTimeout(finish("timeout"), limits.tunnel_seconds * 1000);
    socket.setTimeout(300_000, finish("timeout"));
    const capped = () => socket.bytesRead + socket.bytesWritten > limits.tunnel_bytes && finish("limit")();
    socket.on("data", capped);
    client.on("data", capped);
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.write(head);
    client.pipe(socket).pipe(client);
    socket.on("error", finish("error"));
    socket.once("close", finish("ok"));
    client.once("close", () => (socket.destroy(), finish("ok")()));
  });

  /** Reads a request body up to the cap (413 past it), then hands it on; a client that leaves mid-body frees its slot. */
  function readBody(req: http.IncomingMessage, slot: { drop(): boolean }, refuse: (status: number, reason: string) => void, then: (body: Buffer) => void) {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      const was = size;
      size += chunk.length;
      if (size <= limits.request_bytes) return void chunks.push(chunk);
      if (was <= limits.request_bytes) refuse(413, "request-too-large");
      req.destroy();
    });
    req.on("error", () => slot.drop());
    req.on("close", () => void (req.complete || slot.drop())); // the client went away mid-body
    req.on("end", () => {
      if (size > limits.request_bytes) return;
      if (sealing) return refuse(503, "sealed");
      then(Buffer.concat(chunks));
    });
  }


  const handle: http.RequestListener = (req, res) => {
    if (options.service && (req.headers.host !== options.service.authority || req.headersDistinct.host?.length !== 1)) {
      log({ kind: "intranet", op: "unknown", id: ++ids, event: "deny", reason: "bad-host", status: 400 });
      return void res.writeHead(400, { connection: "close" }).end();
    }
    if ((req.url ?? "").startsWith("/intranet/")) return intranet(req, res);
    const id = ++ids;
    const matched = matchOperation(req.url ?? "", config.model.routes);
    const op = matched ? OPERATIONS[matched.route.name] : null;
    const base: Record<string, unknown> = { kind: "model", op: op?.op ?? "unknown" };
    const deny = (status: number, reason: string) => {
      log({ ...base, id, event: "deny", reason, status });
      if (!res.headersSent) res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: { type: "blacksand_proxy", message: reason } }));
    };
    const closed = closedReason();
    if (closed) return deny(503, closed);
    if (!(req.url ?? "").startsWith("/")) return deny(400, "bad-target");
    if (!matched || !op) return deny(404, "unknown-operation");
    if (req.method !== op.method) return deny(405, "method-not-allowed");
    if (!tokenOk(presentedToken(req, "model"))) return deny(401, "bad-run-token");
    if (inFlight("model") >= limits.requests_inflight) return deny(503, "too-many-requests");
    if (requestsTotal >= limits.requests_total) return deny(429, "request-budget-spent");
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return deny(415, "not-json");
    requestsTotal++;
    const slot = admit("model", id);
    const refuse = (status: number, reason: string) => (slot.drop(), deny(status, reason));
    readBody(req, slot, refuse, (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        return refuse(400, "bad-json");
      }
      const requested = isObject(parsed) ? parsed.model : undefined;
      if (typeof requested !== "string" || !matched.route.models.includes(requested)) return refuse(403, "model-not-granted");
      const beta = checkBetas(matched.route.name, req.headers);
      if (beta) return refuse(403, beta);
      const checked = checkBody(matched.route.name, parsed);
      if (!checked.ok) return refuse(checked.status, checked.reason);
      const route = matched.route;
      // What goes on is the checked object, serialised again: never the client's bytes, so no duplicate key or odd encoding reads differently upstream.
      // On Bedrock it names the model by its Bedrock name, and asks for no service tier: a faster one costs several times as much, and
      // which tier to pay for is the account's choice, not the agent's.
      let sent = checked.body;
      if (route.auth === "sigv4") {
        const backend = Object.hasOwn(route.backend_models, requested) ? route.backend_models[requested] : undefined;
        if (!backend) return refuse(502, "no-backend");
        const { service_tier: _tier, ...rest } = sent;
        sent = { ...rest, model: backend };
      }
      const body = Buffer.from(JSON.stringify(sent));
      let target: URL;
      try {
        target = backendUrl(route, route.auth === "sigv4" ? "" : matched.query); // Bedrock's path takes no query: ?beta=true is first-party only
      } catch {
        return refuse(502, "no-backend");
      }
      const headers: http.OutgoingHttpHeaders = { host: target.host, "content-length": body.length, "accept-encoding": "identity" };
      for (const name of FORWARDED) if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
      /** Sends the request with its credential. The answer must be scannable and never spell `secrets`; in service mode it's UTF-8 and no redirect. */
      const send = (credentialHeaders: Record<string, string>, secrets: string[], transport: https.RequestOptions = {}) => {
        const started = now();
        let bytesDown = 0;
        let returned: string | null = null;
        let sniffed = "";
        const upstream = (target.protocol === "https:" ? https : http).request(target, { method: op.method, headers: { ...headers, ...credentialHeaders }, ...transport, agent: false });
        const end = slot.accept({ ...base, model: requested, destination: target.origin }, () => (upstream.destroy(), res.destroy()));
        const finish = (result: Result, status: number | null = null) => {
          clearTimeout(lifetime);
          end(result, { status, returned_model: returned, bytes_up: body.length, bytes_down: bytesDown, ms: now() - started });
        };
        const lifetime = setTimeout(() => finish("timeout"), limits.request_seconds * 1000);
        upstream.on("response", (answer) => {
          const status = answer.statusCode ?? 502;
          const back: http.OutgoingHttpHeaders = {};
          for (const name of ["content-type", "request-id", "x-request-id"]) if (answer.headers[name] !== undefined) back[name] = answer.headers[name];
          if (!scannable(answer.headers, service ? ["utf-8"] : ASCII_CHARSETS) || (service && status >= 300 && status < 400) || headersReflect(back, secrets)) return finish("error", status);
          res.writeHead(status, back);
          answer.on("data", (chunk: Buffer) => {
            bytesDown += chunk.length;
            if (bytesDown > limits.response_bytes) return finish("limit", status);
          });
          // The returned model is sampled only from bytes that are passed on.
          const sample = (chunk: Buffer) => {
            if (sniffed.length < 65_536) {
              sniffed += chunk.subarray(0, 65_536 - sniffed.length).toString("latin1");
              const named = /"model"\s*:\s*"([^"\\]{1,128})"/.exec(sniffed)?.[1];
              if (named && MODEL_ID.test(named)) returned = named;
            }
          };
          const scan = guarded(secrets);
          scan.on("data", sample);
          scan.on("error", () => finish("error", status));
          scan.on("end", () => finish("ok", status));
          answer.pipe(scan).pipe(res);
          answer.on("error", () => finish("error", status));
        });
        upstream.on("error", () => {
          if (!res.headersSent) res.writeHead(502, { "content-type": "application/json", connection: "close" }).end('{"error":{"type":"blacksand_proxy","message":"upstream"}}');
          finish("error");
        });
        res.once("close", () => finish("cancel")); // after a finished response the end is already logged, so this does nothing
        if (halted()) return void upstream.destroy();
        upstream.end(body);
      };
      if (route.auth === "sigv4") {
        if (route.name === "anthropic") headers["anthropic-version"] = "2023-06-01"; // the version Bedrock's Messages path takes; newer SDKs send later ones
        // The body is the proxy's own JSON, so its type is too: nothing the client chose is signed (SigV4 canonicalises header
        // whitespace its own way, and a value the signer read differently from AWS would fail every request).
        headers["content-type"] = "application/json";
        // If SigV4 is refused on a path (Bedrock documents only API keys on /anthropic), the fallback is a short-term Bedrock API key
        // minted here from these same credentials (a presigned CallWithBearerToken URL, base64) and sent as that route's header.
        return void awsCredentials().then(
          (credentials) => {
            if (sealing) return refuse(503, "sealed");
            if (res.destroyed) return void slot.drop(); // the client went away while they were fetched
            const amzDate = new Date(now()).toISOString().replace(/[-:]|\.\d{3}/g, "");
            const signed = { "content-type": String(headers["content-type"]), host: target.host, "x-amz-date": amzDate, "x-amz-security-token": credentials.Token };
            const authorization = sigv4({ method: op.method, path: target.pathname, headers: signed, body, region: route.region, service: route.service, amzDate, credentials });
            // What goes to Bedrock, and so must never come back: the session token and the signed Authorization.
            send({ ...signed, authorization }, [credentials.Token, authorization]);
          },
          () => refuse(502, "no-backend-credentials"),
        );
      }
      let transport: https.RequestOptions = {};
      if (service) {
        if (isIP(tlsHost(target)) && !route.private && !isPublic(tlsHost(target))) return refuse(403, "non-public-address");
        try {
          transport = { lookup: checkedLookup(route.private === true), ...(route.ca_file ? { ca: readFileSync(route.ca_file) } : {}) };
        } catch {
          return refuse(502, "no-backend");
        }
      }
      let credential: string;
      try {
        credential = service ? readBoundedSecret(route.secret_file, 4096) : readFileSync(route.secret_file, "utf8").trim();
      } catch {
        return refuse(502, "no-backend");
      }
      // A key in another provider's format was put in the wrong Secret: sending it would hand it to the wrong company.
      if (FOREIGN_KEY_PREFIXES[route.name].some((prefix) => credential.startsWith(prefix))) return refuse(502, "key-for-another-provider");
      send({ [route.header]: route.header === "authorization" ? `Bearer ${credential}` : credential }, [credential], transport);
    });
  };

  /**
   * An intranet endpoint's credential as it is now, checked to be worth sending: the headers it adds, the values a response must
   * never spell, what the audit records of it, and (for a code exchange) the body that goes instead. Or why it isn't sent.
   */
  function credentialFor(endpoint: IntranetEndpoint, body: Buffer): { headers: Record<string, string>; secrets: string[]; audit: Record<string, unknown>; body: Buffer } | { status: number; reason: string } {
    const bearer = (file: string, audience: string, rules?: { issuer: string; subject: string; scopes: string[] }) => {
      const t = readToken(file, now(), audience, rules);
      if (!("token" in t)) return t;
      return { headers: { authorization: `Bearer ${t.token}` }, secrets: [t.token], audit: { audience, sub: claimText(t.claims.sub), jti: claimText(t.claims.jti), exp: new Date(t.exp).toISOString() }, body };
    };
    if (!("auth" in endpoint)) return bearer(endpoint.token_file, endpoint.audience);
    const auth = endpoint.auth;
    if (auth.kind === "public") return { headers: {}, secrets: [], audit: {}, body };
    if (auth.kind === "bearer") return bearer(auth.token_file, auth.audience, auth);
    // The code exchange: client_secret_basic, and every form field but the code and its verifier from configuration.
    let secret: string;
    try {
      secret = readBoundedSecret(auth.client_secret_file, 4096);
    } catch {
      return { status: 502, reason: "no-backend" };
    }
    const input = JSON.parse(body.toString("utf8")) as { code: string; code_verifier: string };
    const basic = Buffer.from(`${formComponent(auth.client_id)}:${formComponent(secret)}`).toString("base64");
    const form = new URLSearchParams({ grant_type: "authorization_code", client_id: auth.client_id, redirect_uri: auth.redirect_uri, code: input.code, code_verifier: input.code_verifier });
    return { headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" }, secrets: [secret, basic], audit: {}, body: Buffer.from(form.toString()) };
  }

  // A call to an intranet endpoint: checked against the endpoint's table before any credential is even read. A run's endpoint
  // streams its answer back, guarded; a service endpoint's answer is checked whole, as JSON, before any of it leaves.
  function intranet(req: http.IncomingMessage, res: http.ServerResponse) {
    const id = ++ids;
    const target = intranetTarget(req.url ?? "");
    const endpoint = config.intranet?.endpoints.find((e) => e.name === target?.name);
    const operation = target && endpoint?.operations.find((o) => o.method === req.method && matchTemplate(o.path, target.path) && (target.query === null || o.query));
    const base: Record<string, unknown> = { kind: "intranet", op: endpoint && operation ? `${endpoint.name}.${operation.id}` : "unknown", ...(endpoint ? { endpoint: endpoint.name } : {}) };
    const answerError = (status: number, reason: string) => {
      if (!res.headersSent) res.writeHead(status, { "content-type": "application/json", connection: "close", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: { type: "blacksand_proxy", message: reason } }));
    };
    const deny = (status: number, reason: string) => {
      log({ ...base, id, event: "deny", reason, status });
      answerError(status, reason);
    };
    const closed = closedReason();
    if (closed) return deny(503, closed);
    if (!target) return deny(400, "bad-target");
    if (!endpoint) return deny(404, "unknown-endpoint");
    if (!tokenOk(/^Bearer (\S{1,512})$/.exec(req.headers.authorization ?? "")?.[1] ?? null) || req.headersDistinct.authorization?.length !== 1) return deny(401, "bad-run-token");
    if (!operation) return deny(403, "operation-not-allowed");
    if (inFlight("intranet") >= limits.requests_inflight) return deny(503, "too-many-requests");
    // A run's intranet calls have their own budget; a service's count against its one request budget, as its model calls do.
    if (service ? requestsTotal >= limits.requests_total : intranetTotal >= limits.intranet_requests_total) return deny(429, "request-budget-spent");
    if (service) requestsTotal++;
    else intranetTotal++;
    const slot = admit("intranet", id);
    const refuse = (status: number, reason: string) => (slot.drop(), deny(status, reason));
    readBody(req, slot, refuse, (received) => {
      let body = received;
      if (["GET", "HEAD"].includes(operation.method)) {
        if (body.length) return refuse(400, "body-not-allowed");
      } else if ("auth" in endpoint) {
        // A service endpoint takes a JSON object only: the code exchange's fixed shape, or what the operation's grant allows, rebuilt.
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) return refuse(415, "not-json");
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          return refuse(400, "bad-json");
        }
        if (!isObject(parsed)) return refuse(400, "not-an-object");
        if (endpoint.auth.kind === "oidc") {
          if (Object.keys(parsed).some((k) => !["code", "code_verifier"].includes(k)) || typeof parsed.code !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(parsed.code) || typeof parsed.code_verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(parsed.code_verifier)) return refuse(400, "exchange-input");
        } else if (!operation.body || !grantedJson(parsed, operation.body)) return refuse(403, "body-not-granted");
        body = Buffer.from(JSON.stringify(parsed));
      }
      let url: URL;
      let ca: Buffer | undefined;
      try {
        url = intranetUrl(endpoint, target.path, target.query);
        if (service && url.protocol !== "https:") throw new Error("a service endpoint is https");
        ca = endpoint.ca_file === null ? undefined : readFileSync(endpoint.ca_file);
      } catch {
        return refuse(502, "no-backend");
      }
      if ("auth" in endpoint && isIP(tlsHost(url)) && !endpoint.private && !isPublic(tlsHost(url))) return refuse(403, "non-public-address");
      // The credential as it is now (it may have been rotated). Unusable, about to expire, or for another audience, it isn't sent at all.
      const credential = credentialFor(endpoint, body);
      if (!("headers" in credential)) return refuse(service ? 502 : credential.status, credential.reason);
      body = credential.body;
      const passed = INTRANET_HEADERS["auth" in endpoint ? "service" : "delegated"];
      const headers: http.OutgoingHttpHeaders = { "accept-encoding": "identity" };
      if (!("auth" in endpoint && endpoint.auth.kind === "oidc")) for (const name of passed.forwarded) if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
      if ("auth" in endpoint) headers.accept = "application/json";
      Object.assign(headers, credential.headers, { host: url.host, "content-length": body.length });
      const started = now();
      let status: number | null = null;
      let challenge: string | null = null;
      let bytesDown = 0;
      const transport: https.RequestOptions = "auth" in endpoint ? { lookup: checkedLookup(endpoint.private) } : {};
      const upstream = (url.protocol === "https:" ? https : http).request(url, { method: operation.method, headers, agent: false, ...transport, ...(ca === undefined ? {} : { ca }) });
      // A complete refusal already sent stays whole: the connection closes after it.
      const end = slot.accept({ ...base, ...credential.audit }, () => (upstream.destroy(), res.writableEnded || res.destroy()));
      const finish = (result: Result, extra: Record<string, unknown> = {}) => {
        clearTimeout(lifetime);
        end(result, { status, error: challenge, bytes_up: body.length, bytes_down: bytesDown, ms: now() - started, ...extra });
      };
      const lifetime = setTimeout(() => finish("timeout"), limits.request_seconds * 1000);
      /** Refuses an answer that has begun to arrive: a 502 that ends its connection, and says so, so no next request is sent on it and lost. */
      const refused = (answer: http.IncomingMessage, reason: string, result: Result = "error") => {
        answer.destroy();
        if (!res.headersSent && !res.destroyed) answerError(502, reason);
        finish(result, { reason });
      };
      upstream.on("response", (answer) => {
        status = answer.statusCode ?? 502;
        // A step-up or scope challenge belongs in the audit; only its error code is kept, and only if it's a plain one.
        if (status === 401 || status === 403) challenge = /(?:^|[\s,])error="([a-z_]{1,64})"/.exec(String(answer.headers["www-authenticate"] ?? ""))?.[1] ?? null;
        const back: http.OutgoingHttpHeaders = "auth" in endpoint ? { "content-type": "application/json", "cache-control": "no-store" } : {};
        for (const name of passed.returned) if (answer.headers[name] !== undefined) back[name] = answer.headers[name];
        const json = /^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(String(answer.headers["content-type"] ?? ""));
        if (headersReflect(back, credential.secrets)) return refused(answer, "token-echoed");
        if (!scannable(answer.headers, service ? ["utf-8"] : ASCII_CHARSETS) || ("auth" in endpoint && operation.method !== "HEAD" && !json)) return refused(answer, "encoded-response");
        if ("auth" in endpoint && status >= 300 && status < 400) return refused(answer, "upstream-redirect");
        const scan = guarded(credential.secrets);
        answer.on("data", (chunk: Buffer) => void ((bytesDown += chunk.length) > limits.response_bytes && ("auth" in endpoint ? refused(answer, "response-too-large", "limit") : finish("limit"))));
        answer.on("error", () => finish("error"));
        if (!("auth" in endpoint)) {
          res.writeHead(status, back);
          scan.on("error", () => finish("error", { reason: "token-echoed" }));
          scan.on("end", () => finish("ok"));
          answer.pipe(scan).pipe(res);
          return;
        }
        const received: Buffer[] = [];
        scan.on("data", (chunk: Buffer) => received.push(chunk));
        scan.on("error", () => refused(answer, "token-echoed"));
        scan.on("end", () => {
          if (res.headersSent || res.destroyed) return;
          if (operation.method === "HEAD") return void (res.writeHead(status ?? 502, back).end(), finish("ok"));
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(received).toString("utf8"));
          } catch {
            return refused(answer, "upstream-json");
          }
          if (reflects(JSON.stringify(parsed), credential.secrets)) return refused(answer, "token-echoed");
          if (endpoint.auth.kind === "oidc") {
            if (status !== 200 || !isObject(parsed) || typeof parsed.id_token !== "string" || parsed.id_token.length > 16384 || !jwtClaims(parsed.id_token)) return refused(answer, "exchange-rejected");
            parsed = { id_token: parsed.id_token };
          }
          res.writeHead(status ?? 502, back).end(JSON.stringify(parsed));
          finish("ok");
        });
        answer.pipe(scan);
      });
      upstream.on("error", () => {
        if (!res.headersSent && !res.destroyed) answerError(502, "upstream");
        finish("error");
      });
      res.once("close", () => finish("cancel")); // after a finished response the end is already logged, so this does nothing
      if (halted()) return void upstream.destroy();
      upstream.end(body);
    });
  }

  const model = options.service
    ? https.createServer({ ...options.service.tls, minVersion: "TLSv1.2", handshakeTimeout: 5000, requireHostHeader: false }, handle)
    : http.createServer({ requireHostHeader: false }, handle);
  model.maxConnections = limits.requests_inflight * 4;
  // Past that, a connection is closed as it arrives; it's still one refusal in the audit.
  model.on("drop", () => log({ kind: "model", op: "unknown", id: ++ids, event: "deny", reason: "too-many-connections", status: 0 }));
  for (const [server, kind] of [[tunnel, "connect"], [model, "model"]] as const) {
    // A request Node can't parse never reaches a handler: answer it, and audit it as a refusal (a reset idle socket isn't a request).
    server.on("clientError", (error: NodeJS.ErrnoException, socket: Duplex) => {
      if (error.code !== "ECONNRESET") log({ kind, op: kind === "connect" ? "connect" : "unknown", id: ++ids, event: "deny", reason: "bad-request", status: 400 });
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      else socket.destroy();
    });
  }
  model.requestTimeout = options.service ? limits.request_seconds * 1000 : 120_000;
  if (options.service) {
    model.headersTimeout = Math.min(5000, limits.request_seconds * 1000);
    model.on("connection", (socket) => { const timer = setTimeout(() => socket.destroy(), limits.request_seconds * 1000); socket.once("close", () => clearTimeout(timer)); });
    model.on("connect", (_req, socket) => socket.destroy());
  }

  /** Refuses new work, ends what's open (each logs its end), then writes the closing marker. */
  function seal(reason: string): Promise<void> {
    sealing ??= (async () => {
      for (const cancel of [...active.values()]) cancel();
      for (let i = 0; busy() && i < 100; i++) await new Promise((r) => setTimeout(r, 20));
      write({ event: "sealed", reason, entries: seq + 1, audit_full: auditFull, unlogged, ...(options.record ? { audit_failed: auditFailed } : {}), unfinished: busy() });
      for (const socket of sockets) socket.destroy(); // CONNECT sockets included, which closeAllConnections doesn't reach
      await Promise.all([tunnel, model].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
      clearTimeout(expiry);
      options.onSealed?.();
    })();
    return sealing;
  }

  // Every socket either listener holds, so sealing can close them all.
  const sockets = new Set<Socket>();
  for (const server of [tunnel, model]) server.on("connection", (socket: Socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));

  const listen = (server: http.Server, port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
    });
  // Service mode has no CONNECT listener.
  const ports = { connect: options.service ? 0 : await listen(tunnel, config.connect.port), model: 0 };
  try { ports.model = await listen(model, config.model.port); } catch (error) { tunnel.close(); throw error; }
  const expiry = setTimeout(() => void seal("expired"), Math.min(2 ** 31 - 1, Math.max(0, config.expires_at - now())));
  write({ event: "start", ...(options.service?.context ?? {}), ports, expires_at: new Date(config.expires_at).toISOString(), limits });
  return { ports, seal };
}


function open(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, timeout: 10_000 });
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.removeAllListeners("error");
      socket.removeAllListeners("timeout");
      resolve(socket);
    });
    socket.once("timeout", () => socket.destroy(new Error("connect timeout")));
    socket.once("error", reject);
  });
}

// A ConfigMap mount is a symlink, and Node runs the file it points to.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const config = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as ProxyConfig;
  const proxy = await startProxy(config, { onSealed: () => process.stdout.write("", () => process.exit(0)) });
  process.once("SIGTERM", () => void proxy.seal("stopped"));
}
