// Wire checks (S §5.1, §6.2). Protects: coded or oddly framed request bodies
// are refused before parsing; a Messages, Responses or Cloud Code body asking
// the vendor to act for the run (hosted tools, remote MCP, stored state,
// fetched files, background work) is refused by class, inside nested content
// and tool results too; control objects are closed; output caps are
// required and bounded and never inserted; caller identity never reaches a
// vendor; only exact listed headers and betas pass, and only listed reply
// headers return. Breaks if a closure is loosened, a refusal code changes,
// or a field is silently forwarded or inserted.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addHeaders, checkBetas, checkCloudCode, checkEmpty, checkMessages, checkRequestFraming, checkResponses,
  neverPassed, passHeaders, returnHeaders, WireRefusal,
} from "../src/wire.ts";

const MODELS = ["demo-model"];
const M = { models: MODELS, maxOutputTokensPerCall: 8192 };
const R = { provider: "openai" as const, models: MODELS, maxOutputTokensPerCall: 8192, qualifiedMaxOutput: null };
const B64 = Buffer.from("fixture bytes").toString("base64");

function refused(run: () => unknown, code: string, status = code === "invalid_request" || code === "invalid_output_cap" ? 400 : code === "encoded_request" ? 415 : code === "credential_needs_owner" ? 503 : 403) {
  assert.throws(run, (e: unknown) => {
    assert.ok(e instanceof WireRefusal, String(e));
    assert.equal(e.code, code);
    assert.equal(e.status, status);
    return true;
  });
}

// ---- framing ----

test("a coded or oddly framed request body is refused before it is read", () => {
  checkRequestFraming({ "content-type": "application/json" });
  checkRequestFraming({ "content-encoding": "identity", "transfer-encoding": "chunked" });
  refused(() => checkRequestFraming({ "content-encoding": "gzip" }), "encoded_request");
  refused(() => checkRequestFraming({ "content-encoding": "identity, gzip" }), "encoded_request");
  refused(() => checkRequestFraming({ "transfer-encoding": "gzip, chunked" }), "encoded_request");
  refused(() => checkRequestFraming({ "content-type": "application/json" }, ["Content-Type", "application/json", "content-type", "text/plain"]), "invalid_request");
  refused(() => checkRequestFraming({ "content-encoding": "identity" }, ["Content-Encoding", "identity", "Content-Encoding", "identity"]), "encoded_request");
});

// ---- Messages ----

/** Roughly what Claude Code sends: system attribution block, cached tools, thinking, a tool round trip with an inline image. */
const messagesBody = () => ({
  model: "demo-model",
  max_tokens: 4096,
  stream: true,
  system: [{ type: "text", text: "attribution" }, { type: "text", text: "system prompt", cache_control: { type: "ephemeral", ttl: "1h" } }],
  tools: [{ name: "Read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } }, "x-anything": true }, cache_control: { type: "ephemeral" } }],
  tool_choice: { type: "auto" },
  thinking: { type: "enabled", budget_tokens: 1024 },
  metadata: { user_id: "caller-identity" },
  context_management: { edits: [{ type: "clear_tool_uses_20250919", trigger: { type: "input_tokens", value: 100000 }, keep: { type: "tool_uses", value: 3 } }] },
  output_config: { effort: "high", format: { type: "json_schema", schema: { type: "object", additionalProperties: false } } },
  messages: [
    { role: "user", content: "hello" },
    { role: "assistant", content: [{ type: "thinking", thinking: "…", signature: "sig==" }, { type: "tool_use", id: "t1", name: "Read", input: { path: "a", nested: { any: [1] } } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "file text" }, { type: "image", source: { type: "base64", media_type: "image/png", data: B64 } }] }] },
    { role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "doc" } }, { type: "document", source: { type: "content", content: [{ type: "text", text: "x" }] } }] },
  ],
});

test("a Messages body is rebuilt from its checked fields, with the caller's user ID dropped and named", () => {
  const body = messagesBody();
  const checked = checkMessages(body, M);
  const { metadata: _m, ...expected } = body;
  assert.deepEqual(checked.body, expected);
  assert.notEqual(checked.body, body, "a new object, never the caller's");
  assert.equal(checked.model, "demo-model");
  assert.equal(checked.outputCap, 4096);
  assert.deepEqual(checked.dropped, ["metadata.user_id"]);
  assert.deepEqual(checkMessages({ ...body, metadata: {} }, M).dropped, []);
});

test("Messages max_tokens is required, a positive safe integer within the per-call ceiling", () => {
  const { max_tokens: _x, ...without } = messagesBody();
  refused(() => checkMessages(without, M), "invalid_output_cap");
  for (const bad of [0, -1, 1.5, 8193, "100", Number.MAX_SAFE_INTEGER + 1]) refused(() => checkMessages({ ...messagesBody(), max_tokens: bad }, M), "invalid_output_cap");
  assert.equal(checkMessages({ ...messagesBody(), max_tokens: 8192 }, M).outputCap, 8192);
});

test("the Messages model must be listed exactly", () => {
  refused(() => checkMessages({ ...messagesBody(), model: "demo-model-2" }, M), "policy_denied");
  refused(() => checkMessages({ ...messagesBody(), model: "DEMO-MODEL" }, M), "policy_denied");
  const { model: _x, ...without } = messagesBody();
  refused(() => checkMessages(without, M), "invalid_request");
  refused(() => checkMessages([], M), "invalid_request");
});

test("Messages refuses vendor-run work by class: service tier, MCP servers, containers, server tools and their blocks", () => {
  refused(() => checkMessages({ ...messagesBody(), service_tier: "priority" }, M), "unsupported-field");
  refused(() => checkMessages({ ...messagesBody(), mcp_servers: [] }, M), "provider-tool");
  refused(() => checkMessages({ ...messagesBody(), container: "c" }, M), "provider-tool");
  refused(() => checkMessages({ ...messagesBody(), tools: [{ type: "web_search_20250305", name: "web_search" }] }, M), "provider-tool");
  refused(() => checkMessages({ ...messagesBody(), tools: [{ type: "custom", name: "x", input_schema: {}, input_examples: [] }] }, M), "unsupported-field");
  const said = (block: unknown) => ({ ...messagesBody(), messages: [{ role: "assistant", content: [block] }] });
  refused(() => checkMessages(said({ type: "server_tool_use", id: "s", name: "web_search", input: {} }), M), "provider-tool");
  refused(() => checkMessages(said({ type: "mcp_tool_use", id: "s", name: "x", input: {} }), M), "provider-tool");
  refused(() => checkMessages(said({ type: "tool_result", tool_use_id: "t", content: [{ type: "web_search_tool_result", content: [] }] }), M), "provider-tool");
  refused(() => checkMessages(said({ type: "search_result", source: "x" }), M), "unsupported-field");
  // k3s fixes F4 (owner decision): Claude Code sends `role: "system"` inside `messages`; it is relayed with the same content
  // checks. Any other role stays refused.
  assert.deepEqual(checkMessages({ ...messagesBody(), messages: [{ role: "system", content: "x" }] }, M).body!.messages, [{ role: "system", content: "x" }]);
  refused(() => checkMessages({ ...messagesBody(), messages: [{ role: "tool", content: "x" }] }, M), "unsupported-field");
  refused(() => checkMessages({ ...messagesBody(), messages: [{ role: "system", content: [{ type: "server_tool_use", id: "x", name: "web_search", input: {} }] }] }, M), "provider-tool");
});

test("Messages block sources must be inline: URL and file sources are refused, in tool results too, and base64 must be valid", () => {
  const user = (block: unknown) => ({ ...messagesBody(), messages: [{ role: "user", content: [block] }] });
  refused(() => checkMessages(user({ type: "image", source: { type: "url", url: "https://example.com/a.png" } }), M), "remote-input");
  refused(() => checkMessages(user({ type: "document", source: { type: "file", file_id: "file_1" } }), M), "remote-input");
  refused(() => checkMessages(user({ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "url", url: "https://example.com" } }] }), M), "remote-input");
  refused(() => checkMessages(user({ type: "image", source: { type: "base64", media_type: "image/png", data: "not base64!" } }), M), "remote-input");
  refused(() => checkMessages(user({ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }), M), "remote-input");
  refused(() => checkMessages(user({ type: "image", source: { type: "text", data: "x" } }), M), "remote-input");
  refused(() => checkMessages(user({ type: "image", source: { type: "base64", media_type: "image/png", data: B64, url: "https://example.com" } }), M), "unsupported-field");
});

test("Messages control objects are closed: metadata, tool choice, thinking, output config, context edits, cache control, blocks", () => {
  const withField = (patch: object) => ({ ...messagesBody(), ...patch });
  refused(() => checkMessages(withField({ metadata: { user_id: "u", email: "e" } }), M), "unsupported-field");
  refused(() => checkMessages(withField({ tool_choice: { type: "auto", extra: 1 } }), M), "unsupported-field");
  refused(() => checkMessages(withField({ tool_choice: { type: "web_search" } }), M), "unsupported-field");
  refused(() => checkMessages(withField({ thinking: { type: "enabled", budget_tokens: 10, extra: true } }), M), "unsupported-field");
  refused(() => checkMessages(withField({ output_config: { format: { type: "json_schema", schema: {}, url: "x" } } }), M), "unsupported-field");
  refused(() => checkMessages(withField({ output_config: { effort: "ludicrous" } }), M), "unsupported-field");
  refused(() => checkMessages(withField({ context_management: { edits: [{ type: "fetch_more" }] } }), M), "unsupported-field");
  refused(() => checkMessages(withField({ system: [{ type: "text", text: "x", cache_control: { type: "persistent" } }] }), M), "unsupported-field");
  refused(() => checkMessages(withField({ system: [{ type: "text", text: "x", citations: [] }] }), M), "unsupported-field");
  refused(() => checkMessages(withField({ messages: [{ role: "user", content: [{ type: "text", text: "x", extra: 1 }] }] }), M), "unsupported-field");
  refused(() => checkMessages(JSON.parse('{"model":"demo-model","max_tokens":1,"messages":[],"__proto__":{"polluted":true}}'), M), "unsupported-field");
  refused(() => checkMessages(withField({ unknown_field: 1 }), M), "unsupported-field");
});

// ---- Responses ----

/** Roughly what Codex sends: instructions, local function/custom/namespace tools, reasoning carried encrypted, a tool round trip. */
const responsesBody = () => ({
  model: "demo-model",
  instructions: "be useful",
  input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }, { type: "input_image", image_url: `data:image/png;base64,${B64}` }] },
    { type: "reasoning", summary: [{ type: "summary_text", text: "thought" }], encrypted_content: "opaque" },
    { type: "function_call", call_id: "c1", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
    { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "a b" }, { type: "input_file", filename: "a.pdf", file_data: `data:application/pdf;base64,${B64}` }] },
    { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "*** Begin Patch" },
    { type: "custom_tool_call_output", call_id: "c2", output: "ok" },
    { role: "assistant", content: [{ type: "output_text", text: "done", annotations: [] }] },
  ],
  tools: [
    { type: "function", name: "shell", description: "run", parameters: { type: "object" }, strict: false },
    { type: "custom", name: "apply_patch", format: { type: "grammar", syntax: "lark", definition: "start: x" } },
    { type: "namespace", name: "ns", description: "d", tools: [{ type: "function", name: "inner", parameters: {} }] },
    { type: "tool_search", execution: "client", description: "find tools", parameters: {} },
  ],
  tool_choice: "auto",
  parallel_tool_calls: true,
  reasoning: { effort: "high", summary: "auto" },
  store: false,
  stream: true,
  include: ["reasoning.encrypted_content"],
  prompt_cache_key: "conversation-1",
  text: { verbosity: "low" },
  client_metadata: { anything: "x" },
});

test("a Responses body is rebuilt from its checked fields; client metadata is dropped and named; nothing is inserted", () => {
  const body = responsesBody();
  const checked = checkResponses(body, { ...R, qualifiedMaxOutput: 4096 });
  const { client_metadata: _c, ...expected } = body;
  assert.deepEqual(checked.body, expected);
  assert.deepEqual(checked.dropped, ["client_metadata"]);
  assert.equal(checked.model, "demo-model");
  assert.equal(checked.outputCap, 4096, "the qualified maximum is the cap");
  assert.equal(Object.hasOwn(checked.body!, "max_output_tokens"), false, "the cap is never inserted");
  assert.equal(Object.hasOwn(checked.body!, "background"), false, "background is never inserted");
});

test("Responses store must be present and false; background, stored state and references are refused", () => {
  const { store: _s, ...without } = responsesBody();
  refused(() => checkResponses(without, { ...R, qualifiedMaxOutput: 1 }), "stored-state");
  refused(() => checkResponses({ ...responsesBody(), store: true }, { ...R, qualifiedMaxOutput: 1 }), "stored-state");
  refused(() => checkResponses({ ...responsesBody(), background: true }, { ...R, qualifiedMaxOutput: 1 }), "stored-state");
  assert.equal(checkResponses({ ...responsesBody(), background: false }, { ...R, qualifiedMaxOutput: 1 }).body!.background, false, "an explicit false passes as sent");
  for (const key of ["previous_response_id", "conversation", "prompt"]) refused(() => checkResponses({ ...responsesBody(), [key]: "x" }, { ...R, qualifiedMaxOutput: 1 }), "stored-state");
  refused(() => checkResponses({ ...responsesBody(), input: [{ type: "item_reference", id: "msg_1" }] }, { ...R, qualifiedMaxOutput: 1 }), "stored-state");
});

test("Responses max_output_tokens: bounded if present; if absent, the qualified maximum or a refusal", () => {
  refused(() => checkResponses(responsesBody(), R), "invalid_output_cap");
  assert.equal(checkResponses({ ...responsesBody(), max_output_tokens: 100 }, R).outputCap, 100);
  for (const bad of [0, 8193, 2.5, "1"]) refused(() => checkResponses({ ...responsesBody(), max_output_tokens: bad }, R), "invalid_output_cap");
  refused(() => checkResponses(responsesBody(), { ...R, qualifiedMaxOutput: 9000 }), "invalid_output_cap");
});

test("Responses refuses hosted tools of every kind, as tools, tool choices and input items", () => {
  const o = { ...R, qualifiedMaxOutput: 1 };
  for (const type of ["web_search", "web_search_preview", "file_search", "x_search", "collections_search", "computer_use_preview", "shell", "local_shell", "code_interpreter", "image_generation", "mcp"]) {
    refused(() => checkResponses({ ...responsesBody(), tools: [{ type }] }, o), "provider-tool");
    refused(() => checkResponses({ ...responsesBody(), input: [{ type: `${type}_call`, id: "x" }] }, o), "provider-tool");
  }
  refused(() => checkResponses({ ...responsesBody(), tools: [{ type: "tool_search", execution: "server" }] }, o), "provider-tool");
  refused(() => checkResponses({ ...responsesBody(), tools: [{ type: "namespace", name: "n", tools: [{ type: "web_search" }] }] }, o), "provider-tool");
  refused(() => checkResponses({ ...responsesBody(), tool_choice: { type: "web_search" } }, o), "provider-tool");
  refused(() => checkResponses({ ...responsesBody(), input: [{ type: "additional_tools", tools: [{ type: "mcp", server_url: "https://example.com" }] }] }, o), "provider-tool");
});

// Protects: a tool_search call or output item must say `execution: "client"`; one that leaves it out is refused rather than
// forwarded as if it were the client's own search (round 1 #9). Breaks if `execution` drops out of the item's required list.
test("Responses tool_search items must name execution client", () => {
  const o = { ...R, qualifiedMaxOutput: 1 };
  const withItem = (item: unknown) => ({ ...responsesBody(), input: [item] });
  checkResponses(withItem({ type: "tool_search_call", call_id: "c1", execution: "client", arguments: {} }), o);
  checkResponses(withItem({ type: "tool_search_output", call_id: "c1", execution: "client", tools: [] }), o);
  refused(() => checkResponses(withItem({ type: "tool_search_call", call_id: "c1", arguments: {} }), o), "unsupported-field");
  refused(() => checkResponses(withItem({ type: "tool_search_output", call_id: "c1", tools: [] }), o), "unsupported-field");
  refused(() => checkResponses(withItem({ type: "tool_search_call", call_id: "c1", execution: "server", arguments: {} }), o), "unsupported-field");
});

test("Responses images and files must be inline base64, recursively, tool outputs included", () => {
  const o = { ...R, qualifiedMaxOutput: 1 };
  const user = (part: unknown) => ({ ...responsesBody(), input: [{ role: "user", content: [part] }] });
  const output = (part: unknown) => ({ ...responsesBody(), input: [{ type: "function_call_output", call_id: "c", output: [part] }] });
  for (const wrap of [user, output]) {
    refused(() => checkResponses(wrap({ type: "input_file", file_id: "file_1" }), o), "remote-input");
    refused(() => checkResponses(wrap({ type: "input_file", file_url: "https://example.com/a.pdf" }), o), "remote-input");
    refused(() => checkResponses(wrap({ type: "input_file", file_data: "not base64" }), o), "remote-input");
    refused(() => checkResponses(wrap({ type: "input_image", image_url: "https://example.com/a.png" }), o), "remote-input");
    refused(() => checkResponses(wrap({ type: "input_image", file_id: "file_1" }), o), "remote-input");
    refused(() => checkResponses(wrap({ type: "input_image", image_url: "data:image/png,rawbytes" }), o), "remote-input");
    checkResponses(wrap({ type: "input_file", filename: "a.txt", file_data: B64 }), o);
    checkResponses(wrap({ type: "input_image", image_url: `data:image/jpeg;base64,${B64}`, detail: "high" }), o);
  }
});

test("Responses control objects are closed, and caller identity and service tier are refused", () => {
  const o = { ...R, qualifiedMaxOutput: 1 };
  for (const patch of [{ service_tier: "priority" }, { user: "u" }, { safety_identifier: "s" }, { include: ["file_search_call.results"] },
    { reasoning: { effort: "high", generate_summary: "x" } }, { text: { format: { type: "json_schema", name: "n", schema: {}, extra: 1 } } },
    { text: { verbosity: "loud" } }, { tool_choice: { type: "function", name: "f", extra: 1 } }, { truncation: "never" }]) {
    refused(() => checkResponses({ ...responsesBody(), ...patch }, o), "unsupported-field");
  }
  refused(() => checkResponses({ ...responsesBody(), model: "other" }, o), "policy_denied");
  refused(() => checkResponses({ ...responsesBody(), input: [{ type: "message", role: "user", content: [{ type: "output_text", text: "x", annotations: [{ type: "url_citation", url: "https://example.com" }] }] }] }, o), "unsupported-field");
});

// k3s fixes 6–7: Grok and Muse send `prompt_cache_key`; Muse groups its function tools in a `namespace`. Provider-run tools,
// custom tools and namespaced non-function tools stay refused.
test("Responses rows per provider: Grok and Muse take function tools and a client cache key; Muse also a namespace of functions", () => {
  for (const provider of ["grok", "meta"] as const) {
    const o = { ...R, provider, qualifiedMaxOutput: 1 };
    const minimal = { model: "demo-model", store: false, input: [{ role: "user", content: [{ type: "input_text", text: "x" }] }], tools: [{ type: "function", name: "f", parameters: {} }] };
    checkResponses(minimal, o);
    assert.equal(checkResponses({ ...minimal, prompt_cache_key: "k" }, o).body!.prompt_cache_key, "k");
    refused(() => checkResponses({ ...minimal, tools: [{ type: "custom", name: "c" }] }, o), "provider-tool");
    refused(() => checkResponses({ ...minimal, tools: [{ type: "web_search" }] }, o), "provider-tool");
    refused(() => checkResponses({ ...minimal, input: [{ type: "custom_tool_call", call_id: "c", name: "n", input: "" }] }, o), "unsupported-field");
    const ns = { ...minimal, tools: [{ type: "namespace", name: "shell", tools: [{ type: "function", name: "run", parameters: {} }] }] };
    if (provider === "meta") checkResponses(ns, o);
    else refused(() => checkResponses(ns, o), "provider-tool");
    if (provider === "meta") refused(() => checkResponses({ ...minimal, tools: [{ type: "namespace", name: "n", tools: [{ type: "web_search" }] }] }, o), "provider-tool");
  }
});

// ---- Cloud Code, empty ----

test("a Cloud Code body is rebuilt with an exact model, no Google-run tools and no file references anywhere", () => {
  const body = { model: "demo-model", project: "p", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], tools: [{ functionDeclarations: [{ name: "f", parameters: { type: "object" } }] }] } };
  const checked = checkCloudCode(body, { models: MODELS });
  assert.deepEqual(checked.body, body);
  assert.notEqual(checked.body, body);
  assert.equal(checked.model, "demo-model");
  assert.equal(checked.outputCap, null, "no cap is read or inserted");
  assert.equal(checkCloudCode({ project: "p" }, { models: MODELS }).model, null);
  refused(() => checkCloudCode({ ...body, model: "other" }, { models: MODELS }), "policy_denied");
  for (const tool of [{ googleSearch: {} }, { codeExecution: {} }, { urlContext: {} }, { googleSearchRetrieval: {} }]) {
    refused(() => checkCloudCode({ ...body, request: { ...body.request, tools: [tool] } }, { models: MODELS }), "provider-tool");
  }
  refused(() => checkCloudCode({ ...body, request: { contents: [{ role: "user", parts: [{ fileData: { fileUri: "gs://bucket/x" } }] }] } }, { models: MODELS }), "remote-input");
  refused(() => checkCloudCode({ deep: [{ x: { fileUri: "https://example.com" } }] }, { models: MODELS }), "remote-input");
  refused(() => checkCloudCode("text", { models: MODELS }), "invalid_request");
});

// Protects: a Cloud Code model operation must name its model, so leaving `model` out cannot skip `allowedModels` (round 1 #9).
// Breaks if `requireModel` stops refusing a body without `model`, or starts refusing non-model operations.
test("a Cloud Code model operation without a model is refused", () => {
  refused(() => checkCloudCode({ request: { contents: [] } }, { models: MODELS, requireModel: true }), "invalid_request");
  assert.equal(checkCloudCode({ model: "demo-model", request: { contents: [] } }, { models: MODELS, requireModel: true }).model, "demo-model");
  refused(() => checkCloudCode({ model: "other" }, { models: MODELS, requireModel: true }), "policy_denied");
  assert.equal(checkCloudCode({ project: "p" }, { models: MODELS, requireModel: false }).model, null, "a side operation may name none");
});

test("an operation with no body refuses any body byte", () => {
  assert.deepEqual(checkEmpty(Buffer.alloc(0)), { body: null, model: null, outputCap: null, dropped: [] });
  refused(() => checkEmpty(Buffer.from("{}")), "invalid_request");
});

// ---- headers ----

test("betas pass only as exact members of the route's signed list, once each", () => {
  const allowed = ["oauth-2025-04-20", "interleaved-thinking-2025-05-14"];
  assert.deepEqual(checkBetas(undefined, allowed), []);
  assert.deepEqual(checkBetas("oauth-2025-04-20, interleaved-thinking-2025-05-14", allowed), allowed);
  refused(() => checkBetas("oauth-2025-04-20,files-api-2025-04-14", allowed), "unsupported-beta");
  refused(() => checkBetas("oauth-2025-04-20,oauth-2025-04-20", allowed), "unsupported-beta");
  refused(() => checkBetas("oauth-2025-04-20,,", allowed), "unsupported-beta");
  refused(() => checkBetas(["oauth-2025-04-20"], allowed), "unsupported-beta");
  refused(() => checkBetas("OAUTH-2025-04-20", allowed), "unsupported-beta");
});

test("only listed caller headers pass, once each, never credentials, cookies, forwarding headers or a raw beta list; openai-beta is refused", () => {
  const headers = { "content-type": "application/json", "user-agent": "client/1", authorization: "Bearer run-key", cookie: "c=1", "x-forwarded-for": "10.0.0.1", "proxy-authorization": "x", "x-app": "cli", "anthropic-beta": "oauth-2025-04-20 ,interleaved-thinking-2025-05-14", "x-unlisted": "y" };
  const pass = ["content-type", "user-agent", "authorization", "cookie", "x-forwarded-for", "proxy-authorization", "x-app", "anthropic-beta", "x-missing"];
  assert.deepEqual(passHeaders(headers, pass), { "content-type": "application/json", "user-agent": "client/1", "x-app": "cli" }, "anthropic-beta is sent only as checkBetas returned it");
  refused(() => passHeaders({ ...headers, "openai-beta": "responses=v1" }, ["content-type"]), "unsupported-beta");
  refused(() => passHeaders(headers, ["x-app"], { rawHeaders: ["X-App", "cli", "x-app", "other"] }), "invalid_request");
  for (const name of ["authorization", "x-api-key", "cookie", "x-forwarded-host", "proxy-connection", "host", "content-length", "forwarded"]) assert.equal(neverPassed(name), true, name);
  assert.equal(neverPassed("anthropic-version"), false);
});

test("added headers come from their signed sources, and a missing source refuses rather than inventing a value", () => {
  const add = {
    authorization: { source: "grantBearer" as const }, "chatgpt-account-id": { source: "grantAccountId" as const }, host: { source: "authority" as const },
    "content-length": { source: "bodyBytes" as const }, "accept-encoding": { source: "identity" as const }, originator: { source: "constant" as const, value: "codex_cli_rs" },
    "user-agent": { source: "lastCliUserAgent" as const },
  };
  const ctx = { grantBearer: "grant-access-token", grantAccountId: "acct", authority: "example.com", bodyBytes: 42, lastCliUserAgent: "client/1.2.3" };
  assert.deepEqual(addHeaders(add, ctx), {
    authorization: "Bearer grant-access-token", "chatgpt-account-id": "acct", host: "example.com", "content-length": "42", "accept-encoding": "identity", originator: "codex_cli_rs", "user-agent": "client/1.2.3",
  });
  refused(() => addHeaders(add, { ...ctx, lastCliUserAgent: null }), "credential_needs_owner");
  refused(() => addHeaders({ "x-api-key": { source: "grantApiKey" } }, ctx), "credential_needs_owner");
  const { grantBearer: _g, ...noBearer } = ctx;
  refused(() => addHeaders(add, noBearer), "credential_needs_owner");
  assert.throws(() => addHeaders({ x: { source: "constant" } }, ctx), /signed value/);
});

test("only listed reply headers return, and never a cookie, redirect or upgrade even if listed", () => {
  const upstream = { "content-type": "text/event-stream", "request-id": "r1", "set-cookie": ["a=1"], location: "https://example.com", upgrade: "websocket", "x-unlisted": "u", "anthropic-ratelimit-unified-5h-status": "allowed" };
  assert.deepEqual(returnHeaders(upstream, ["content-type", "request-id", "set-cookie", "location", "upgrade", "anthropic-ratelimit-unified-5h-status", "x-absent"]), {
    "content-type": "text/event-stream", "request-id": "r1", "anthropic-ratelimit-unified-5h-status": "allowed",
  });
});

// R2-F3 (k3s run 2): Codex 0.177.3 sends `reasoning: { effort, summary, context: "all_turns" }` once its model metadata lists
// reasoning levels; every such call was refused `unsupported-field .reasoning.context`. Only that value, only on Codex's row.
test("R2-F3 Codex's reasoning.context all_turns is relayed; any other value, or the field on Grok or Muse, is refused", () => {
  const minimal = (provider: "openai" | "grok" | "meta", context: unknown) => checkResponses({ model: "demo-model", store: false, input: [{ role: "user", content: [{ type: "input_text", text: "x" }] }], reasoning: { effort: "high", summary: "auto", context } }, { ...R, provider, qualifiedMaxOutput: 1 });
  assert.deepEqual(minimal("openai", "all_turns").body!.reasoning, { effort: "high", summary: "auto", context: "all_turns" });
  refused(() => minimal("openai", "last_turn"), "unsupported-field");
  refused(() => minimal("grok", "all_turns"), "unsupported-field");
  refused(() => minimal("meta", "all_turns"), "unsupported-field");
});
