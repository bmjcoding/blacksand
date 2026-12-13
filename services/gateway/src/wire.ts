// Wire checks for native model operations (S §5.1, §6.2): request framing,
// the request body, beta values, and the headers that go up and come back.
//
// A grant names an operation and models, but a body can still ask the vendor
// to act for the run: search the web, call a remote MCP server, read stored
// files, continue a stored conversation, keep working after the run. Those run
// on the vendor's side, out of reach of the destination list and the record.
// So each protocol accepts only the fields and content its clients send, with
// local tools only, refuses everything else by its class (nothing unknown is
// dropped), and returns a body rebuilt from what it checked: the caller
// serializes exactly that object, never the caller's bytes. The only fields
// removed rather than refused are caller identity and free-form metadata
// (S §5.1: no caller user ID to a vendor); each is named in `dropped`.
//
// Opaque positions, copied without inspection: text, tool input schemas and
// function parameters, tool call inputs and arguments, structured output
// schemas, thinking signatures and encrypted reasoning. Everything else is a
// closed object: unknown keys are refused.
//
// Pure functions over an already-parsed object (the strict parser in json.ts
// refuses duplicate keys, bad UTF-8 and deep nesting first). No I/O.
// Where it stops: these checks decide what the request asks the vendor to do,
// not whether a vendor honours a field it documents differently; §9
// qualification compares captured client traffic against these closures.

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";

/** A request the wire checks refuse, with its HTTP status and fixed code from S §10's catalogue. */
export class WireRefusal extends Error {
  readonly status: number;
  readonly code: string;
  /** Where in the body (or which header) the refusal arose; caller-supplied key names are reduced to [A-Za-z0-9_.-]. */
  readonly field: string;
  constructor(status: number, code: string, field = "") {
    super(code);
    this.status = status;
    this.code = code;
    this.field = field.replace(/[^A-Za-z0-9_.[\]-]/g, "?").slice(0, 128);
  }
}

const STATUS: Record<string, number> = {
  invalid_request: 400,
  invalid_output_cap: 400,
  encoded_request: 415,
  credential_needs_owner: 503,
};
const refuse = (code: string, field = ""): never => {
  throw new WireRefusal(STATUS[code] ?? 403, code, field);
};

export type Protocol = "messages" | "responses" | "cloudcode" | "empty";
export interface Checked {
  /** The rebuilt body to serialize, or null for an operation that carries none. */
  body: Record<string, unknown> | null;
  model: string | null;
  /** The output tokens this call may produce: the validated field, a qualified maximum, or null where the protocol has no supported cap. */
  outputCap: number | null;
  /** Body fields removed (never forwarded), by path. */
  dropped: string[];
}

type Json = Record<string, unknown>;
type Check = (value: unknown, path: string) => unknown;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

// ---- Small checkers. Each returns the value to forward or refuses. ----

const str: Check = (v, p) => (typeof v === "string" ? v : refuse("unsupported-field", p));
const bool: Check = (v, p) => (typeof v === "boolean" ? v : refuse("unsupported-field", p));
const num: Check = (v, p) => (typeof v === "number" && Number.isFinite(v) ? v : refuse("unsupported-field", p));
const count: Check = (v, p) => (Number.isSafeInteger(v) && (v as number) >= 0 ? v : refuse("unsupported-field", p));
const oneOf = (...values: readonly unknown[]): Check => (v, p) => (values.includes(v) ? v : refuse("unsupported-field", p));
/** Opaque JSON object: a schema, a tool input. Kept as parsed. */
const opaqueObject: Check = (v, p) => (isObject(v) ? v : refuse("unsupported-field", p));
const opaque: Check = (v) => v;
const arrayOf = (check: Check): Check => (v, p) => (Array.isArray(v) ? v.map((x, i) => check(x, `${p}[${i}]`)) : refuse("unsupported-field", p));
const strings = arrayOf(str);

/**
 * A closed object: every key must be listed, each value passes its check, and
 * the result is a new object holding only those keys (a key such as
 * "__proto__" is never listed, so it is refused, never assigned).
 */
function closed(v: unknown, p: string, fields: Readonly<Record<string, Check>>, required: readonly string[] = [], code = "unsupported-field"): Json {
  if (!isObject(v)) return refuse("unsupported-field", p);
  const out: Json = {};
  for (const [key, value] of Object.entries(v)) {
    const check = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (!check) return refuse(code, `${p}.${key}`);
    out[key] = check(value, `${p}.${key}`);
  }
  for (const key of required) if (!Object.hasOwn(out, key)) refuse("unsupported-field", `${p}.${key}`);
  return out;
}

/** A union of closed objects keyed by `type`. */
function byType(v: unknown, p: string, kinds: Readonly<Record<string, (v: Json, p: string) => Json>>, unknownCode = "unsupported-field"): Json {
  if (!isObject(v) || typeof v.type !== "string") return refuse("unsupported-field", p);
  const kind = Object.hasOwn(kinds, v.type) ? kinds[v.type] : undefined;
  return kind ? kind(v, p) : refuse(unknownCode, `${p}.type`);
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,127}$/i;
/** Canonical, non-empty base64. */
const base64: Check = (v, p) => (typeof v === "string" && v.length > 0 && BASE64.test(v) ? v : refuse("remote-input", p));
/** `data:<type>;base64,<data>`: inline bytes the vendor never fetches. */
const dataUrl: Check = (v, p) => {
  const m = typeof v === "string" ? /^data:([^;,]+);base64,(.*)$/s.exec(v) : null;
  return m && MEDIA_TYPE.test(m[1]!) && m[2]!.length > 0 && BASE64.test(m[2]!) ? v : refuse("remote-input", p);
};
const mediaType: Check = (v, p) => (typeof v === "string" && MEDIA_TYPE.test(v) ? v : refuse("unsupported-field", p));

/** A model the route, issuer and token all name: exact string match only. */
function model(v: unknown, models: readonly string[], p = "model"): string {
  if (typeof v !== "string") return refuse("invalid_request", p);
  return models.includes(v) ? v : refuse("policy_denied", p);
}

/** An output cap: a positive safe integer no larger than the per-call ceiling. */
function cap(v: unknown, max: number, p: string): number {
  return Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= max ? (v as number) : refuse("invalid_output_cap", p);
}

// ---- Framing (every listener, before any body byte is read) ----

/** Header names that appear more than once in `rawHeaders` (Node keeps only the first of some, such as content-type). */
function repeated(rawHeaders: readonly string[] | undefined): Set<string> {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (let i = 0; rawHeaders && i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase();
    if (seen.has(name)) twice.add(name);
    seen.add(name);
  }
  return twice;
}

/**
 * Refuses a request body the gateway would have to decode before it could
 * check it: any Content-Encoding but absent or identity, any Transfer-Encoding
 * but absent or plain chunked (415 encoded_request), and a repeated
 * Content-Type (400 invalid_request). Pass `rawHeaders` to see repeats Node
 * folds away; without it only a joined value is caught.
 */
export function checkRequestFraming(headers: IncomingHttpHeaders, rawHeaders?: readonly string[]): void {
  const coding = headers["content-encoding"];
  if (coding !== undefined && !/^identity$/i.test(String(coding).trim())) refuse("encoded_request", "content-encoding");
  const transfer = headers["transfer-encoding"];
  if (transfer !== undefined && !/^chunked$/i.test(String(transfer).trim())) refuse("encoded_request", "transfer-encoding");
  if (Array.isArray(headers["content-type"]) || repeated(rawHeaders).has("content-type")) refuse("invalid_request", "content-type");
  if (repeated(rawHeaders).has("content-encoding") || repeated(rawHeaders).has("transfer-encoding")) refuse("encoded_request", "content-encoding");
}

// ---- Anthropic Messages ----

const cacheControl: Check = (v, p) => closed(v, p, { type: oneOf("ephemeral"), ttl: oneOf("5m", "1h") }, ["type"]);
const outputConfig: Check = (v, p) =>
  closed(v, p, {
    effort: oneOf("low", "medium", "high", "xhigh", "max"),
    format: (f, fp) => closed(f, fp, { type: oneOf("json_schema"), schema: opaqueObject }, ["type", "schema"]),
  });

/** Block sources the vendor reads inline. URL and file sources make it fetch or read stored data: remote-input. */
function source(v: unknown, p: string, allowed: readonly ("base64" | "text" | "content")[]): Json {
  if (!isObject(v) || !allowed.includes(v.type as "base64")) return refuse("remote-input", `${p}.type`);
  if (v.type === "base64") return closed(v, p, { type: str, media_type: mediaType, data: base64 }, ["media_type", "data"]);
  if (v.type === "text") return closed(v, p, { type: str, media_type: oneOf("text/plain"), data: str }, ["data"]);
  return closed(v, p, { type: str, content: (c, cp) => (typeof c === "string" ? c : arrayOf((b, bp) => messagesBlock(b, bp, CONTENT_SOURCE_BLOCKS))(c, cp)) }, ["content"]);
}

/** Content only the vendor's own tools produce: a vendor tool ran or is being asked to. */
const MESSAGES_PROVIDER_BLOCKS = /^(server_tool_use|mcp_tool_use|mcp_tool_result|container_upload|.*_tool_result)$/;
const BLOCK: Readonly<Record<string, (v: Json, p: string) => Json>> = {
  text: (v, p) => closed(v, p, { type: str, text: str, cache_control: cacheControl }, ["text"]),
  image: (v, p) => closed(v, p, { type: str, source: (s, sp) => source(s, sp, ["base64"]), cache_control: cacheControl }, ["source"]),
  document: (v, p) =>
    closed(v, p, {
      type: str, source: (s, sp) => source(s, sp, ["base64", "text", "content"]), title: str, context: str,
      citations: (c, cp) => closed(c, cp, { enabled: bool }), cache_control: cacheControl,
    }, ["source"]),
  tool_use: (v, p) => closed(v, p, { type: str, id: str, name: str, input: opaqueObject, cache_control: cacheControl }, ["id", "name", "input"]),
  tool_result: (v, p) =>
    closed(v, p, {
      type: str, tool_use_id: str, is_error: bool, cache_control: cacheControl,
      content: (c, cp) => (typeof c === "string" ? c : arrayOf((b, bp) => messagesBlock(b, bp, TOOL_RESULT_BLOCKS))(c, cp)),
    }, ["tool_use_id"]),
  tool_reference: (v, p) => closed(v, p, { type: str, tool_name: str, cache_control: cacheControl }, ["tool_name"]),
  thinking: (v, p) => closed(v, p, { type: str, thinking: str, signature: str }, ["thinking", "signature"]),
  redacted_thinking: (v, p) => closed(v, p, { type: str, data: str }, ["data"]),
};
const MESSAGE_BLOCKS = Object.keys(BLOCK);
/** A tool result returns the run's own local output: text, inline images and documents, tool references. */
const TOOL_RESULT_BLOCKS = ["text", "image", "document", "tool_reference"];
const CONTENT_SOURCE_BLOCKS = ["text", "image"];
const SYSTEM_BLOCKS = ["text"];

function messagesBlock(v: unknown, p: string, allowed: readonly string[]): Json {
  if (isObject(v) && typeof v.type === "string" && MESSAGES_PROVIDER_BLOCKS.test(v.type)) return refuse("provider-tool", `${p}.type`);
  if (isObject(v) && typeof v.type === "string" && !allowed.includes(v.type)) return refuse("unsupported-field", `${p}.type`);
  return byType(v, p, BLOCK);
}
const content = (allowed: readonly string[]): Check => (v, p) => (typeof v === "string" ? v : arrayOf((b, bp) => messagesBlock(b, bp, allowed))(v, p));

/** A local tool: the client runs it. A typed tool (web search, code execution, MCP toolsets, server-side tool search) runs at the vendor. */
const messagesTool: Check = (v, p) => {
  if (isObject(v) && v.type !== undefined && v.type !== "custom") return refuse("provider-tool", `${p}.type`);
  return closed(v, p, { type: str, name: str, description: str, input_schema: opaqueObject, cache_control: cacheControl, defer_loading: bool }, ["name", "input_schema"]);
};

const toolChoice: Check = (v, p) => {
  if (!isObject(v)) return refuse("unsupported-field", p);
  if (v.type === "tool") return closed(v, p, { type: str, name: str, disable_parallel_tool_use: bool }, ["name"]);
  if (v.type === "auto" || v.type === "any") return closed(v, p, { type: str, disable_parallel_tool_use: bool });
  if (v.type === "none") return closed(v, p, { type: str });
  return refuse("unsupported-field", `${p}.type`);
};

const thinking: Check = (v, p) => {
  if (!isObject(v)) return refuse("unsupported-field", p);
  if (v.type === "enabled") return closed(v, p, { type: str, budget_tokens: count }, ["budget_tokens"]);
  if (v.type === "disabled" || v.type === "adaptive") return closed(v, p, { type: str });
  return refuse("unsupported-field", `${p}.type`);
};

/** A context edit's threshold: "all" or {type, value}. */
const editAmount: Check = (v, p) => (v === "all" ? v : closed(v, p, { type: (t, tp) => (typeof t === "string" && /^[a-z_]{1,64}$/.test(t) ? t : refuse("unsupported-field", tp)), value: count }, ["type", "value"]));
const contextManagement: Check = (v, p) =>
  closed(v, p, {
    edits: arrayOf((e, ep) => {
      if (!isObject(e) || typeof e.type !== "string" || !/^clear_[a-z0-9_]{1,64}$/.test(e.type)) return refuse("unsupported-field", `${ep}.type`);
      return closed(e, ep, {
        type: str, trigger: editAmount, keep: editAmount, clear_at_least: editAmount, exclude_tools: strings,
        clear_tool_inputs: (c, cp) => (typeof c === "boolean" ? c : strings(c, cp)),
      });
    }),
  });

const MESSAGES_PROVIDER_TOP = new Set(["mcp_servers", "container"]);

/**
 * A Messages request rebuilt from its checked fields. `max_tokens` is
 * required (400 invalid_output_cap); `model` must be listed (403
 * policy_denied); `metadata.user_id` is dropped; `service_tier`, remote MCP,
 * containers, vendor tools and blocks, and URL or file sources are refused.
 */
export function checkMessages(body: unknown, o: { models: readonly string[]; maxOutputTokensPerCall: number }): Checked {
  if (!isObject(body)) return refuse("invalid_request", "");
  for (const key of Object.keys(body)) if (MESSAGES_PROVIDER_TOP.has(key)) refuse("provider-tool", key);
  const dropped: string[] = [];
  const out = closed(body, "", {
    model: (v) => model(v, o.models),
    max_tokens: (v) => cap(v, o.maxOutputTokensPerCall, "max_tokens"),
    // Claude Code sends `role: "system"` entries inside `messages` (both pinned versions, k3s run F4): the genuine client's
    // request is relayed, with the same content checks as any other message.
    messages: arrayOf((m, p) => closed(m, p, { role: oneOf("user", "assistant", "system"), content: content(MESSAGE_BLOCKS), output_config: outputConfig }, ["role", "content"])),
    system: content(SYSTEM_BLOCKS),
    tools: arrayOf(messagesTool),
    tool_choice: toolChoice,
    metadata: (v, p) => {
      closed(v, p, { user_id: (u, up) => (u === null || typeof u === "string" ? u : refuse("unsupported-field", up)) });
      if (isObject(v) && Object.hasOwn(v, "user_id")) dropped.push("metadata.user_id");
      return undefined;
    },
    stream: bool,
    temperature: num,
    top_p: num,
    top_k: count,
    stop_sequences: strings,
    thinking,
    context_management: contextManagement,
    output_config: outputConfig,
  });
  if (!Object.hasOwn(out, "max_tokens")) refuse("invalid_output_cap", "max_tokens");
  if (!Object.hasOwn(out, "model")) refuse("invalid_request", "model");
  if (!Object.hasOwn(out, "messages")) refuse("invalid_request", "messages");
  delete out.metadata;
  return { body: out, model: out.model as string, outputCap: out.max_tokens as number, dropped };
}

// ---- Responses (Codex, Grok Build, Muse) ----

export type ResponsesProvider = "openai" | "grok" | "meta";

/**
 * What each provider's client may send, beyond the shared core. Codex's set
 * is the one proxy.ts accepted from captured Codex traffic. Grok Build and
 * Muse start from the core with function tools only and no client cache key;
 * §9 capture widens a row only by signed commit.
 * - prompt_cache_key: Codex sends it to keep its conversation on a warm cache
 *   (without it every turn pays full input against the subscription). It is
 *   a per-conversation value the client generates, not an account or user
 *   identity. Not observed for the other two, so refused there.
 */
const RESPONSES_TABLE: Readonly<Record<ResponsesProvider, { items: readonly string[]; tools: readonly string[]; promptCacheKey: boolean; reasoningContext: readonly string[] }>> = {
  // Codex 0.177 sends `reasoning.context: "all_turns"` when its model metadata lists reasoning levels (k3s run 2).
  openai: {
    items: ["message", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "reasoning", "tool_search_call", "tool_search_output", "additional_tools"],
    tools: ["function", "custom", "namespace", "tool_search"],
    promptCacheKey: true,
    reasoningContext: ["all_turns"],
  },
  // Both CLIs send a per-conversation `prompt_cache_key`; Muse Code also groups its local tools in a `namespace` (k3s run).
  grok: { items: ["message", "function_call", "function_call_output", "reasoning"], tools: ["function"], promptCacheKey: true, reasoningContext: [] },
  meta: { items: ["message", "function_call", "function_call_output", "reasoning"], tools: ["function", "namespace"], promptCacheKey: true, reasoningContext: [] },
};

/** Top-level fields that continue or store state at the vendor. */
const RESPONSES_STATE = new Set(["previous_response_id", "conversation", "prompt"]);
/** Item and tool types that run at the vendor: hosted search of every kind, computer, shell, code execution, image generation, MCP. */
const RESPONSES_PROVIDER = /(^|_)(web_search|file_search|x_search|collections?_search|mcp|code_interpreter|code_execution|image_generation|computer|computer_use|local_shell|shell)(_|$)/;

const customFormat: Check = (v, p) => {
  if (isObject(v) && v.type === "text") return closed(v, p, { type: str });
  if (isObject(v) && v.type === "grammar") return closed(v, p, { type: str, syntax: oneOf("lark", "regex"), definition: str }, ["syntax", "definition"]);
  return refuse("unsupported-field", p);
};

/** A local tool of a kind the provider's row allows. Every vendor-run tool is refused. */
function responsesTool(v: unknown, p: string, kinds: readonly string[], nested = false): Json {
  if (!isObject(v) || typeof v.type !== "string") return refuse("unsupported-field", p);
  const local = v.type === "function" || v.type === "custom" || (v.type === "namespace" && !nested) || (v.type === "tool_search" && v.execution === "client");
  if (!local || !kinds.includes(v.type)) return refuse("provider-tool", `${p}.type`);
  if (v.type === "function") return closed(v, p, { type: str, name: str, description: str, parameters: opaqueObject, strict: bool, defer_loading: bool }, ["name"]);
  if (v.type === "custom") return closed(v, p, { type: str, name: str, description: str, format: customFormat, defer_loading: bool }, ["name"]);
  if (v.type === "tool_search") return closed(v, p, { type: str, execution: str, description: str, parameters: opaqueObject });
  return closed(v, p, {
    type: str, name: str, description: str,
    tools: arrayOf((t, tp) => (isObject(t) && (t.type === "function" || t.type === "custom") ? responsesTool(t, tp, kinds, true) : refuse("provider-tool", `${tp}.type`))),
  }, ["name", "tools"]);
}

/** Content parts. Images and files must be inline base64: a file ID or URL makes the vendor read stored data or fetch. */
const PART: Readonly<Record<string, (v: Json, p: string) => Json>> = {
  input_text: (v, p) => closed(v, p, { type: str, text: str }, ["text"]),
  output_text: (v, p) => closed(v, p, { type: str, text: str, annotations: (a, ap) => (Array.isArray(a) && a.length === 0 ? a : refuse("unsupported-field", ap)), logprobs: opaque }, ["text"]),
  refusal: (v, p) => closed(v, p, { type: str, refusal: str }, ["refusal"]),
  summary_text: (v, p) => closed(v, p, { type: str, text: str }, ["text"]),
  reasoning_text: (v, p) => closed(v, p, { type: str, text: str }, ["text"]),
  input_image: (v, p) => closed(v, p, { type: str, image_url: dataUrl, detail: oneOf("auto", "low", "high", "original") }, ["image_url"], "remote-input"),
  input_file: (v, p) => closed(v, p, { type: str, filename: str, file_data: (d, dp) => (typeof d === "string" && d.startsWith("data:") ? dataUrl(d, dp) : base64(d, dp)) }, ["file_data"], "remote-input"),
};
/** A part of one of the `allowed` types; a file ID or file URL on any part is remote-input. */
const parts = (allowed: readonly string[]): Check =>
  arrayOf((v, p) => {
    if (isObject(v) && (Object.hasOwn(v, "file_id") || Object.hasOwn(v, "file_url"))) return refuse("remote-input", p);
    if (isObject(v) && typeof v.type === "string" && !allowed.includes(v.type)) return refuse("unsupported-field", `${p}.type`);
    return byType(v, p, PART);
  });
const MESSAGE_PARTS = ["input_text", "output_text", "refusal", "input_image", "input_file"];
const OUTPUT_PARTS = ["input_text", "input_image", "input_file"];
const textOrParts = (allowed: readonly string[]): Check => (v, p) => (typeof v === "string" ? v : parts(allowed)(v, p));
const status = oneOf("in_progress", "completed", "incomplete");

function responsesItem(v: unknown, p: string, row: (typeof RESPONSES_TABLE)[ResponsesProvider]): Json {
  if (!isObject(v)) return refuse("unsupported-field", p);
  const type = v.type === undefined && v.role !== undefined ? "message" : String(v.type);
  if (type === "item_reference") return refuse("stored-state", `${p}.type`);
  if (RESPONSES_PROVIDER.test(type)) return refuse("provider-tool", `${p}.type`);
  if (!row.items.includes(type)) return refuse("unsupported-field", `${p}.type`);
  const id = str;
  switch (type) {
    case "message":
      return closed(v, p, { type: str, id, role: oneOf("user", "assistant", "system", "developer"), content: textOrParts(MESSAGE_PARTS), status, phase: str }, ["role", "content"]);
    case "function_call":
      return closed(v, p, { type: str, id, call_id: str, name: str, namespace: str, arguments: str, status }, ["call_id", "name", "arguments"]);
    case "function_call_output":
      return closed(v, p, { type: str, id, call_id: str, output: textOrParts(OUTPUT_PARTS), status }, ["call_id", "output"]);
    case "custom_tool_call":
      return closed(v, p, { type: str, id, call_id: str, name: str, namespace: str, input: str, status }, ["call_id", "name", "input"]);
    case "custom_tool_call_output":
      return closed(v, p, { type: str, id, call_id: str, output: textOrParts(OUTPUT_PARTS), status }, ["call_id", "output"]);
    case "reasoning":
      return closed(v, p, { type: str, id, summary: parts(["summary_text"]), content: parts(["reasoning_text"]), encrypted_content: (e, ep) => (e === null ? e : str(e, ep)), status }, ["summary"]);
    case "tool_search_call":
      // `execution: "client"` is required: a call or output without it could be the vendor's own hosted search.
      return closed(v, p, { type: str, id, call_id: str, execution: oneOf("client"), arguments: opaque, status }, ["execution"]);
    case "tool_search_output":
      return closed(v, p, { type: str, id, call_id: str, execution: oneOf("client"), status, tools: arrayOf((t, tp) => responsesTool(t, tp, row.tools)) }, ["execution"]);
    default: // additional_tools: how Codex offers more local tools mid-conversation.
      return closed(v, p, { type: str, id, role: str, tools: arrayOf((t, tp) => responsesTool(t, tp, row.tools)) }, ["tools"]);
  }
}

/**
 * A Responses request rebuilt from its checked fields, per provider.
 * `store` must be present and false (S §6.2: explicit false where omission
 * could retain data); `background` absent or false; nothing is inserted.
 * `max_output_tokens`, if present, is a positive safe integer within the
 * per-call ceiling; if absent the call's cap is the route's qualified maximum,
 * or the call is refused.
 */
export function checkResponses(body: unknown, o: { provider: ResponsesProvider; models: readonly string[]; maxOutputTokensPerCall: number; qualifiedMaxOutput: number | null }): Checked {
  if (!isObject(body)) return refuse("invalid_request", "");
  const row = RESPONSES_TABLE[o.provider];
  for (const key of Object.keys(body)) if (RESPONSES_STATE.has(key)) refuse("stored-state", key);
  const dropped: string[] = [];
  const drop = (name: string): Check => (v, p) => (isObject(v) ? (dropped.push(name), undefined) : refuse("unsupported-field", p));
  const out = closed(body, "", {
    model: (v) => model(v, o.models),
    input: (v, p) => (typeof v === "string" ? v : arrayOf((i, ip) => responsesItem(i, ip, row))(v, p)),
    instructions: str,
    tools: arrayOf((t, p) => responsesTool(t, p, row.tools)),
    tool_choice: (v, p) => {
      if (v === "auto" || v === "none" || v === "required") return v;
      if (isObject(v) && (v.type === "function" || v.type === "custom") && row.tools.includes(v.type)) return closed(v, p, { type: str, name: str }, ["name"]);
      return refuse("provider-tool", p);
    },
    parallel_tool_calls: bool,
    reasoning: (v, p) => closed(v, p, {
      effort: oneOf("none", "minimal", "low", "medium", "high", "xhigh"), summary: oneOf("auto", "concise", "detailed", "none"),
      ...(row.reasoningContext.length ? { context: oneOf(...row.reasoningContext) } : {}),
    }),
    store: (v, p) => (v === false ? v : refuse("stored-state", p)),
    background: (v, p) => (v === false ? v : refuse("stored-state", p)),
    stream: bool,
    include: arrayOf(oneOf("reasoning.encrypted_content")),
    ...(row.promptCacheKey ? { prompt_cache_key: str } : {}),
    text: (v, p) =>
      closed(v, p, {
        verbosity: oneOf("low", "medium", "high"),
        format: (f, fp) => {
          if (isObject(f) && (f.type === "text" || f.type === "json_object")) return closed(f, fp, { type: str });
          if (isObject(f) && f.type === "json_schema") return closed(f, fp, { type: str, name: str, description: str, schema: opaqueObject, strict: bool }, ["name", "schema"]);
          return refuse("unsupported-field", fp);
        },
      }),
    client_metadata: drop("client_metadata"),
    metadata: drop("metadata"),
    max_output_tokens: (v) => cap(v, o.maxOutputTokensPerCall, "max_output_tokens"),
    temperature: num,
    top_p: num,
    truncation: oneOf("auto", "disabled"),
  });
  if (!Object.hasOwn(out, "model")) refuse("invalid_request", "model");
  if (!Object.hasOwn(out, "store")) refuse("stored-state", "store");
  delete out.client_metadata;
  delete out.metadata;
  let outputCap = out.max_output_tokens as number | undefined;
  if (outputCap === undefined) {
    if (o.qualifiedMaxOutput === null) return refuse("invalid_output_cap", "max_output_tokens");
    outputCap = cap(o.qualifiedMaxOutput, o.maxOutputTokensPerCall, "max_output_tokens");
  }
  return { body: out, model: out.model as string, outputCap, dropped };
}

// ---- Cloud Code (Antigravity) ----

/** Tool kinds that run at Google: search, grounding, code execution, URL fetching, maps, computer use. */
const CLOUD_CODE_PROVIDER_TOOLS = new Set([
  "googleSearch", "google_search", "googleSearchRetrieval", "google_search_retrieval", "codeExecution", "code_execution",
  "urlContext", "url_context", "enterpriseWebSearch", "enterprise_web_search", "googleMaps", "google_maps", "computerUse", "computer_use",
  "retrieval", "fileSearch", "file_search",
]);
/** Keys that point the vendor at stored or remote data. */
const CLOUD_CODE_REMOTE = new Set(["fileUri", "file_uri", "fileData", "file_data"]);

/** A deep rebuild of parsed JSON that refuses remote data references anywhere and vendor tools in any `tools` list. */
function rebuild(v: unknown, p: string, inTools: boolean): unknown {
  if (Array.isArray(v)) return v.map((x, i) => (inTools && isObject(x) ? cloudTool(x, `${p}[${i}]`) : rebuild(x, `${p}[${i}]`, false)));
  if (!isObject(v)) return v;
  const out: Json = {};
  for (const [key, value] of Object.entries(v)) {
    if (CLOUD_CODE_REMOTE.has(key)) return refuse("remote-input", `${p}.${key}`);
    if (key === "__proto__") return refuse("unsupported-field", `${p}.${key}`);
    out[key] = rebuild(value, `${p}.${key}`, key === "tools" && Array.isArray(value));
  }
  return out;
}
function cloudTool(v: Json, p: string): Json {
  for (const key of Object.keys(v)) if (CLOUD_CODE_PROVIDER_TOOLS.has(key)) refuse("provider-tool", `${p}.${key}`);
  return rebuild(v, p, false) as Json;
}

/**
 * A Cloud Code request (Antigravity's `v1internal` operations), rebuilt from
 * the parsed object. The field closure waits for §9 capture (S §5.4 [U]), and
 * the route ships `off` until then. Until that capture, this holds only the
 * rules that do not depend on the shape: an object, an exact model if one is
 * named, no vendor-run tool in any `tools` list, no file or URI reference
 * anywhere. No output cap is read or inserted (null). `requireModel` (a
 * route whose shape is a model operation) refuses a body that names no model,
 * so `allowedModels` cannot be skipped by leaving it out.
 */
export function checkCloudCode(body: unknown, o: { models: readonly string[]; requireModel?: boolean }): Checked {
  if (!isObject(body)) return refuse("invalid_request", "");
  const out = rebuild(body, "", false) as Json;
  if (o.requireModel === true && !Object.hasOwn(out, "model")) refuse("invalid_request", "model");
  const named = Object.hasOwn(out, "model") ? model(out.model, o.models) : null;
  return { body: out, model: named, outputCap: null, dropped: [] };
}

/** An operation that carries no body (a GET-style read): any body byte is refused. */
export function checkEmpty(body: Buffer): Checked {
  if (body.length !== 0) refuse("invalid_request", "body");
  return { body: null, model: null, outputCap: null, dropped: [] };
}

// ---- Headers ----

/**
 * The beta values a request turns on: each comma-separated member exactly
 * one of the route's signed `allowed` list, no duplicates, no empty members.
 * Anything else, or a header repeated, is 403 unsupported-beta.
 */
export function checkBetas(value: string | string[] | undefined, allowed: readonly string[]): string[] {
  if (value === undefined) return [];
  if (typeof value !== "string") return refuse("unsupported-beta", "anthropic-beta");
  const betas = value.split(",").map((b) => b.trim());
  if (betas.some((b) => !allowed.includes(b)) || new Set(betas).size !== betas.length) refuse("unsupported-beta", "anthropic-beta");
  return betas;
}

/**
 * Names never copied from a caller, whatever a route lists: credentials,
 * cookies, forwarding and proxy headers, and the headers the gateway rebuilds
 * itself. Policy load should refuse a `pass` list naming one; this is the
 * second line.
 */
export function neverPassed(name: string): boolean {
  return /^(authorization|x-api-key|cookie|cookie2|host|content-length|content-encoding|transfer-encoding|accept-encoding|connection|keep-alive|upgrade|te|trailer|forwarded|via|x-real-ip|openai-beta)$/.test(name) || /^(x-forwarded-|proxy-)/.test(name);
}

/**
 * The caller headers a route passes: exact lowercase names from `pass`, each
 * at most once (a repeat is 400 invalid_request; pass `rawHeaders` to see
 * repeats Node joins). An `openai-beta` header is always 403
 * unsupported-beta. `anthropic-beta` is never copied here: the caller sends
 * the list checkBetas returned, so no unchecked beta value can pass.
 */
export function passHeaders(headers: IncomingHttpHeaders, pass: readonly string[], o: { rawHeaders?: readonly string[] } = {}): Record<string, string> {
  if (headers["openai-beta"] !== undefined) refuse("unsupported-beta", "openai-beta");
  const twice = repeated(o.rawHeaders);
  const out: Record<string, string> = {};
  for (const name of pass) {
    if (neverPassed(name) || name === "anthropic-beta") continue;
    const value = headers[name];
    if (value === undefined) continue;
    if (typeof value !== "string" || twice.has(name)) return refuse("invalid_request", name);
    out[name] = value;
  }
  return out;
}

export type AddSource = "grantBearer" | "grantApiKey" | "grantAccountId" | "authority" | "bodyBytes" | "identity" | "constant" | "lastCliUserAgent";
export interface AddContext {
  grantBearer?: string;
  grantApiKey?: string;
  grantAccountId?: string;
  authority: string;
  bodyBytes: number;
  lastCliUserAgent?: string | null;
}

/**
 * The headers a route adds, each from its signed source. A source the call
 * cannot supply refuses it (503 credential_needs_owner): no value is ever
 * invented, a missing last-proven User-Agent included.
 */
export function addHeaders(add: Readonly<Record<string, { source: AddSource; value?: string }>>, ctx: AddContext): Record<string, string> {
  const out: Record<string, string> = {};
  const need = (value: string | null | undefined, name: string): string => (typeof value === "string" && value.length > 0 ? value : refuse("credential_needs_owner", name));
  for (const [name, { source, value }] of Object.entries(add)) {
    switch (source) {
      case "grantBearer": out[name] = `Bearer ${need(ctx.grantBearer, name)}`; break;
      case "grantApiKey": out[name] = need(ctx.grantApiKey, name); break;
      case "grantAccountId": out[name] = need(ctx.grantAccountId, name); break;
      case "authority": out[name] = ctx.authority; break;
      case "bodyBytes": out[name] = String(ctx.bodyBytes); break;
      case "identity": out[name] = "identity"; break;
      case "constant":
        if (typeof value !== "string") throw new Error(`header ${name}: a constant needs its signed value`);
        out[name] = value;
        break;
      case "lastCliUserAgent": out[name] = need(ctx.lastCliUserAgent, name); break;
      default: throw new Error(`header ${name}: unknown source`);
    }
  }
  return out;
}

/** Response headers never returned, listed or not: cookies, redirects, upgrades and hop-by-hop framing. */
const NEVER_RETURNED = /^(set-cookie|set-cookie2|location|upgrade|connection|keep-alive|transfer-encoding|te|trailer|proxy-.*|alt-svc)$/;

/** The vendor's response headers a route returns: exact names from `list`, never a cookie, redirect or upgrade. */
export function returnHeaders(upstream: IncomingHttpHeaders, list: readonly string[]): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const name of list) {
    const value = upstream[name];
    if (value !== undefined && !NEVER_RETURNED.test(name)) out[name] = value;
  }
  return out;
}
