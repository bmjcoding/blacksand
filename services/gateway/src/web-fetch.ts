// The local `web_fetch` tool, gateway side (addendum v2 §4 web_fetch), and the rebuilt `tools/list` it appears in.
// A `tools/call` of `web_fetch` is never forwarded to the tools server: its one argument `{url}` is checked (§1 DNS name, https on
// 443, no credentials, fragment, controls, known secret or ambiguous parsing), the call is charged against the run's and the
// issuer's rolling per-minute caps and the gateway's in-flight cap, its private accept (with the full URL as `fetchUrl`) is synced,
// and standing egress fetches it over the fetch channel under the generation the gateway last published. The text comes back
// labelled `UNTRUSTED WEB CONTENT`, guarded, durably taints the session, runs the tool's hooks and syncs `end` before release: the
// same tail as every MCP tool (mcp.ts `finishToolReply`).
// `tools/list` is rebuilt: the upstream page (if any) is checked (well formed, unique names, never an upstream `web_fetch`),
// filtered to the tools the run may call, and the local tool's entry is added once, on the first page; pagination is kept.
// Where its protection ends: an allowed URL can carry data out up to `urlBytes` per call at the configured rates, and the page
// text is the web's: the taint, guard and hooks are what stand between it and the agent.

import { Readable } from "node:stream";

import type { Gateway } from "./context.ts";
import { fetchViaEgress } from "./egress-fetch.ts";
import { guarded } from "./guard.ts";
import { Refusal, sendJson } from "./http.ts";
import { finishToolReply, guardSnapshot, MCP_RESPONSE_MAX_BYTES, refusalOf, type McpState } from "./mcp.ts";
import type { JsonRpcId } from "./mcp-protocol.ts";
import { parseFetchUrl } from "./names.ts";
import { WEB_FETCH, type Tool } from "./policy.ts";
import type { Attempt, Run } from "./runs.ts";
import type { ServerResponse } from "node:http";

const MINUTE_MS = 60_000;
/** The label every fetched page starts with, so no reader mistakes it for the tool server's or the gateway's own words. */
export const UNTRUSTED_LABEL = "UNTRUSTED WEB CONTENT";
const DEFAULT_DESCRIPTION = "Fetch one public HTTPS page (text or HTML) as untrusted text.";

/** The local tool's `tools/list` entry. */
export function localToolEntry(tool: Tool): Record<string, unknown> {
  return {
    name: WEB_FETCH,
    description: tool.description ?? DEFAULT_DESCRIPTION,
    inputSchema: { type: "object", properties: { url: { type: "string", description: "An absolute https:// URL on port 443." } }, required: ["url"], additionalProperties: false },
  };
}

/**
 * Rolling per-minute fetch accepts per run and per issuer, seeded from the startup replay (`runs.recentFetches`) so a restart keeps
 * the caps. A key whose window empties is dropped, so finished runs leave nothing behind (round 1 A12).
 */
export class FetchRates {
  readonly #byRun = new Map<string, number[]>();
  readonly #byIssuer = new Map<string, number[]>();
  inflight = 0;

  constructor(seed: readonly { iss: string; run: string; t: number }[]) {
    for (const r of seed) this.add(r.iss, r.run, r.t);
  }

  /** Accepts in the last minute for `key`; an empty window removes the key. */
  #recent(map: Map<string, number[]>, key: string, now: number): number {
    const kept = (map.get(key) ?? []).filter((t) => now - t < MINUTE_MS);
    if (kept.length) map.set(key, kept);
    else map.delete(key);
    return kept.length;
  }

  /** Drop every key whose window has emptied (called on each check, so the maps hold only live windows). */
  #sweep(now: number): void {
    for (const map of [this.#byRun, this.#byIssuer]) for (const key of [...map.keys()]) this.#recent(map, key, now);
  }

  spent(iss: string, run: string, now: number, perRun: number, perIssuer: number): boolean {
    this.#sweep(now);
    return this.#recent(this.#byRun, `${iss}\0${run}`, now) >= perRun || this.#recent(this.#byIssuer, iss, now) >= perIssuer;
  }

  add(iss: string, run: string, t: number): void {
    this.#byRun.set(`${iss}\0${run}`, [...(this.#byRun.get(`${iss}\0${run}`) ?? []), t]);
    this.#byIssuer.set(iss, [...(this.#byIssuer.get(iss) ?? []), t]);
  }

  /** How many keys are held (tests). */
  get size(): number {
    return this.#byRun.size + this.#byIssuer.size;
  }
}

const rates = new WeakMap<Gateway, FetchRates>();
function ratesOf(gw: Gateway): FetchRates {
  let r = rates.get(gw);
  if (!r) {
    r = new FetchRates(gw.runs.recentFetches);
    rates.set(gw, r);
  }
  return r;
}

/** Whether the run may see and call the local tool: policy allows it, a fetch channel exists, and the effective grant names it. */
function localAllowed(gw: Gateway, run: Run): Tool | null {
  const tool = gw.policy.tools.get(WEB_FETCH);
  return tool && tool.effect === "allow" && gw.policy.webFetch && run.effective!.grants.allowedTools.includes(WEB_FETCH) ? tool : null;
}

/** Pass `bytes` through the response guard for `snapshot`: throws `secret_in_response` when it would spell one. */
async function guardBytes(bytes: Buffer, snapshot: readonly string[]): Promise<Buffer> {
  const out: Buffer[] = [];
  try {
    for await (const chunk of Readable.from([bytes]).pipe(guarded(snapshot))) out.push(chunk as Buffer);
  } catch (error) {
    throw refusalOf(error);
  }
  return Buffer.concat(out);
}

export async function webFetchCall(gw: Gateway, run: Run, call: { id: JsonRpcId; params: Record<string, unknown>; tool: Tool }, response: ServerResponse, signal: AbortSignal, state: McpState): Promise<void> {
  const config = gw.policy.webFetch;
  if (!config) throw new Refusal(403, "tool_denied", "This gateway has no fetch channel.");
  const args = call.params.arguments;
  // Exactly `{"url": "…"}`: headers, methods, bodies or any other argument are refused, not ignored.
  if (typeof args !== "object" || args === null || Array.isArray(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, "url")) {
    throw new Refusal(400, "invalid_request", "web_fetch takes exactly {\"url\": \"https://…\"}.");
  }
  const raw = (args as { url: unknown }).url;
  const url = parseFetchUrl(raw, config.urlBytes);
  const snapshot = guardSnapshot(gw, run);
  if (!url || url.port !== "" || snapshot.some((secret) => (raw as string).includes(secret))) throw new Refusal(400, "invalid_request", "The URL is not one https page on a public DNS name.");
  const href = raw as string;
  if (gw.issuers.blocked(run.iss)) throw new Refusal(403, "issuer_suspended", "The run's issuer is suspended.");
  const r = ratesOf(gw);
  const now = gw.now();
  if (r.inflight >= config.inflight) throw new Refusal(429, "capacity_exceeded", "Too many fetches are in flight.");
  if (r.spent(run.iss, run.runId, now, config.perRunPerMinute, config.perIssuerPerMinute)) throw new Refusal(429, "budget_exhausted", "The fetch rate for this run or issuer is spent.");

  const recheck = (): void => {
    gw.runs.assertLive(run);
    if (gw.issuers.blocked(run.iss)) throw new Refusal(403, "issuer_suspended", "The run's issuer is suspended.");
    signal.throwIfAborted();
    if (!run.effective!.grants.allowedTools.includes(WEB_FETCH)) throw new Refusal(403, "policy_denied", "A renewal narrowed the run past this tool.");
  };
  recheck();
  // Lines for the taint, each hook and a flag transition, as for any untrusted tool.
  const hookCount = call.tool.postHooks.length;
  state.claim = gw.records.claim(1 + hookCount + (hookCount > 0 ? 1 : 0));
  if (!state.claim) throw new Refusal(503, "records_unavailable", "Records are at their reserve.");
  // The private accept (addendum §4, an exception to S §8.2): the full URL, read back only by the owner's includePrivate query.
  state.attempt = gw.runs.accept(run, "call", { operation: state.operation ?? "mcp.tools/call", opKind: "mcp", tool: WEB_FETCH, fetchUrl: href }, { inputBytes: Buffer.byteLength(href), outputTokens: null, model: false });
  const attempt: Attempt = state.attempt;
  r.add(run.iss, run.runId, now);
  state.started = gw.now();
  state.endFields = { status: null, bytes_up: Buffer.byteLength(href) };
  r.inflight++;
  let text: string;
  try {
    recheck();
    const answer = await fetchViaEgress({
      socket: config.socket,
      request: { generation: gw.issuers.snapshot().generation, id: attempt.id, iss: run.iss, run: run.runId, deadline: run.deadline, url: href },
      timeoutMs: config.totalMs, signal, maxResponseBytes: config.responseBytes * 6 + 1024,
    });
    if (answer.id !== attempt.id) throw new Refusal(502, "upstream_error", "The fetch channel answered another call.");
    text = answer.text;
  } finally {
    r.inflight--;
  }
  recheck();
  const result = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { content: [{ type: "text", text: `${UNTRUSTED_LABEL}\n${text}` }], isError: false } }));
  if (result.length > MCP_RESPONSE_MAX_BYTES) throw new Refusal(502, "upstream_response_too_large", "The fetched page is larger than the gateway passes on.");
  const reply = await guardBytes(result, snapshot);
  state.endFields = { status: 200, bytes_up: Buffer.byteLength(href), bytes_down: reply.length, ttfb_ms: gw.now() - state.started };
  return finishToolReply(gw, run, call.tool, WEB_FETCH, state as McpState & { attempt: Attempt }, { reply, sse: false, status: 200 }, response, signal, recheck);
}

/** `tools/list` with no tools server: the local tool alone, when the run may call it. */
export function localToolsList(gw: Gateway, run: Run, id: JsonRpcId, params: Record<string, unknown>, response: ServerResponse, state: McpState): void {
  const tool = localAllowed(gw, run);
  const first = params.cursor === undefined;
  state.attempt = gw.runs.accept(run, "call", { operation: state.operation ?? "mcp.tools/list", opKind: "mcp" }, { inputBytes: 0, outputTokens: null, model: false });
  state.attempt.end("ok", { status: 200, elapsed_ms: 0 });
  sendJson(response, 200, { jsonrpc: "2.0", id, result: { tools: tool && first ? [localToolEntry(tool)] : [] } });
}

const SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
/** How deep the schema walk goes; a schema nested deeper is refused (a bound on the walk, never a recursion without one). */
const SCHEMA_DEPTH = 16;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A JSON Schema a client can use, checked at every visited level within SCHEMA_DEPTH (round 2 F7, round 3 A3-4): `type` a known
 * type name or a list of them; `properties` an object of schemas; `required` distinct strings naming listed properties; `items`
 * a schema or a list of them; `anyOf`/`oneOf`/`allOf` lists of schemas and `not` a schema. A boolean schema is valid below the
 * root. Other keywords pass as the server wrote them.
 */
function schemaOk(v: unknown, depth: number): boolean {
  if (depth > SCHEMA_DEPTH) return false;
  if (typeof v === "boolean") return depth > 0;
  if (!isPlain(v)) return false;
  const t = v.type;
  if (t !== undefined && !(typeof t === "string" ? SCHEMA_TYPES.has(t) : Array.isArray(t) && t.length > 0 && t.every((x) => typeof x === "string" && SCHEMA_TYPES.has(x)))) return false;
  const props = v.properties;
  if (props !== undefined && (!isPlain(props) || !Object.values(props).every((p) => schemaOk(p, depth + 1)))) return false;
  const req = v.required;
  if (req !== undefined) {
    if (!Array.isArray(req) || !req.every((r) => typeof r === "string") || new Set(req).size !== req.length) return false;
    if (props !== undefined && !req.every((r) => Object.hasOwn(props as object, r as string))) return false;
  }
  const items = v.items;
  if (items !== undefined && !(Array.isArray(items) ? items.every((i) => schemaOk(i, depth + 1)) : schemaOk(items, depth + 1))) return false;
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const list = v[key];
    if (list !== undefined && !(Array.isArray(list) && list.length > 0 && list.every((x) => schemaOk(x, depth + 1)))) return false;
  }
  if (v.not !== undefined && !schemaOk(v.not, depth + 1)) return false;
  return true;
}

/** A tool's input or output schema: an object schema at the root (`type` absent or `"object"`), valid all the way down. */
function objectSchema(v: unknown): boolean {
  return isPlain(v) && (v.type === undefined || v.type === "object") && schemaOk(v, 0);
}

/** The JSON-RPC response object in a buffered reply: the JSON body, or the SSE event whose data answers `id`. */
function rpcResponse(reply: Buffer, sse: boolean, id: JsonRpcId): Record<string, unknown> | null {
  const parse = (text: string): Record<string, unknown> | null => {
    try {
      const v: unknown = JSON.parse(text);
      return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  if (!sse) return parse(reply.toString("utf8"));
  for (const event of reply.toString("utf8").replace(/\r\n?/g, "\n").split("\n\n")) {
    const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (data.length === 0) continue;
    const v = parse(data.join("\n"));
    if (v && v.id === id && (Object.hasOwn(v, "result") || Object.hasOwn(v, "error"))) return v;
  }
  return null;
}

/**
 * The upstream `tools/list` page, rebuilt (addendum §4): a JSON-RPC error passes unchanged; otherwise the result must hold a list
 * of tools with unique string names and no `web_fetch` (502 `upstream_error`), keeps only tools the policy allows and the run's
 * effective grant names, and gains the local entry once, on the first page. Other result fields (e.g. `nextCursor`) are kept.
 */
export function mergedToolsList(gw: Gateway, run: Run, id: JsonRpcId, params: Record<string, unknown>, reply: Buffer, sse: boolean): Buffer {
  const message = rpcResponse(reply, sse, id);
  const bad = (): never => {
    throw new Refusal(502, "upstream_error", "The tools server's tool list is malformed or shadows a local tool.");
  };
  if (!message || message.jsonrpc !== "2.0" || message.id !== id) return bad();
  // A protocol error is the tools server's answer, preserved (as JSON when it came as an event stream).
  // `result` and `error` are exclusive; an error is a protocol error (integer code, string message), kept intact (round 2 F7).
  const hasResult = Object.hasOwn(message, "result");
  if (Object.hasOwn(message, "error")) {
    const e = message.error as Record<string, unknown> | null;
    const protocolError = typeof e === "object" && e !== null && !Array.isArray(e) && Number.isSafeInteger(e.code) && typeof e.message === "string";
    if (hasResult || !protocolError) return bad();
    return sse ? Buffer.from(JSON.stringify(message)) : reply;
  }
  const result = message.result;
  if (typeof result !== "object" || result === null || Array.isArray(result)) return bad();
  const tools = (result as Record<string, unknown>).tools;
  if (!Array.isArray(tools)) return bad();
  // Pagination and each descriptor are typed (round 1 A11): a cursor is a string, a tool an object with a unique string name, an
  // object input schema and string description and title when present.
  const r = result as Record<string, unknown>;
  if (r.nextCursor !== undefined && typeof r.nextCursor !== "string") return bad();
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const names = new Set<string>();
  for (const t of tools) {
    if (!isObj(t)) return bad();
    const name = t.name;
    if (typeof name !== "string" || name === "" || names.has(name) || name === WEB_FETCH) return bad();
    if (!objectSchema(t.inputSchema) || (t.description !== undefined && typeof t.description !== "string") || (t.title !== undefined && typeof t.title !== "string")) return bad();
    if (t.outputSchema !== undefined && !objectSchema(t.outputSchema)) return bad();
    names.add(name);
  }
  const grants = run.effective!.grants.allowedTools;
  const kept = tools.filter((t) => {
    const name = (t as { name: string }).name;
    return gw.policy.tools.get(name)?.effect === "allow" && grants.includes(name);
  });
  const local = localAllowed(gw, run);
  const first = params.cursor === undefined;
  const merged = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result: { ...r, tools: local && first ? [localToolEntry(local), ...kept] : kept } }));
  // The local entry may push a page past the reply cap; a page the gateway would not relay from upstream is not relayed merged.
  if (merged.length > MCP_RESPONSE_MAX_BYTES) throw new Refusal(502, "upstream_response_too_large", "The merged tool list is larger than the gateway passes on.");
  return merged;
}
