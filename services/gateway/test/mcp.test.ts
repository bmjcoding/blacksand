// POST /mcp: the gateway as an MCP 2026-07-28 endpoint, and as a proxy to the tools server behind it.

import assert from "node:assert/strict";
import * as zlib from "node:zlib";
import { afterEach, test } from "node:test";

import { META, MCP_TOKEN, PROVIDER_KEY, auditOf, callTool, closeAll, errorCode, fakeProvider, fakeTools, mcpPost, startStack, toolResult } from "./harness.ts";

afterEach(closeAll);

// Protects: the gateway's conformance to MCP revision 2026-07-28 on POST /mcp: required headers, header-to-body agreement for all
// three named methods (strict Base64 sentinel form included), required `_meta`, the status and JSON-RPC code of each refusal, and
// that nothing it refuses is forwarded.
// Breaks if: a header check becomes "only when present", resources/read skips its Mcp-Name check, a lenient Base64 or UTF-8 decoder
// lets a malformed header through, `initialize` is forwarded, or an unknown method reaches the tools server.
// Why existing tests miss it: every other test sends a conforming request.
test("the gateway holds POST /mcp to MCP 2026-07-28 before it forwards anything", async () => {
  const stack = await startStack();
  const good = { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "search_documents" };
  const call = (name: string, meta: Record<string, unknown> = META): unknown => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {}, _meta: meta } });
  const { "io.modelcontextprotocol/protocolVersion": _version, ...metaWithoutVersion } = META;
  const { "io.modelcontextprotocol/clientCapabilities": _capabilities, ...metaWithoutCapabilities } = META;
  const without = (name: string): Record<string, string> => Object.fromEntries(Object.entries(good).filter(([key]) => key !== name));
  const read = (uri: string): unknown => ({ jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri, _meta: META } });

  // [what is sent, headers, body, expected HTTP status, expected JSON-RPC error code, expected x-blacksand-refusal]
  const refusals: [string, Record<string, string>, unknown, number, number, string][] = [
    ["a body that is not JSON", good, "{", 400, -32700, "mcp_invalid_request"],
    ["no MCP-Protocol-Version header", without("mcp-protocol-version"), call("search_documents"), 400, -32020, "mcp_invalid_request"],
    ["a protocol version the gateway does not speak", { ...good, "mcp-protocol-version": "2025-11-25" }, call("search_documents", { ...META, "io.modelcontextprotocol/protocolVersion": "2025-11-25" }), 400, -32022, "mcp_invalid_request"],
    ["header and body versions that differ", good, call("search_documents", { ...META, "io.modelcontextprotocol/protocolVersion": "2025-11-25" }), 400, -32020, "mcp_invalid_request"],
    ["no protocol version in _meta", good, call("search_documents", metaWithoutVersion), 400, -32602, "mcp_invalid_request"],
    ["no client capabilities in _meta", good, call("search_documents", metaWithoutCapabilities), 400, -32602, "mcp_invalid_request"],
    ["no Mcp-Method header", without("mcp-method"), call("search_documents"), 400, -32020, "mcp_invalid_request"],
    ["an Mcp-Method that is not the body's method", { ...good, "mcp-method": "tools/list" }, call("search_documents"), 400, -32020, "mcp_invalid_request"],
    ["no Mcp-Name header on tools/call", without("mcp-name"), call("search_documents"), 400, -32020, "mcp_invalid_request"],
    ["an Mcp-Name that is not the body's tool", good, call("delete_document"), 400, -32020, "mcp_invalid_request"],
    ["a batch", good, [call("search_documents")], 400, -32600, "mcp_invalid_request"],
    ["a notification", good, { jsonrpc: "2.0", method: "tools/call", params: { name: "search_documents", _meta: META } }, 400, -32600, "mcp_invalid_request"],
    ["the removed initialize handshake", {}, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old", version: "1" } } }, 400, -32020, "mcp_invalid_request"],
    ["a method the gateway does not forward", { ...good, "mcp-method": "resources/list" }, { jsonrpc: "2.0", id: 7, method: "resources/list", params: { _meta: META } }, 404, -32601, "mcp_method_not_found"],
    // resources/read mirrors params.uri in Mcp-Name, and is held to that before the gateway says it does not forward the method.
    ["resources/read without Mcp-Name", { ...without("mcp-name"), "mcp-method": "resources/read" }, read("file:///a"), 400, -32020, "mcp_invalid_request"],
    ["resources/read with an Mcp-Name that is not the uri", { ...good, "mcp-method": "resources/read", "mcp-name": "file:///b" }, read("file:///a"), 400, -32020, "mcp_invalid_request"],
    ["resources/read with matching headers", { ...good, "mcp-method": "resources/read", "mcp-name": "file:///a" }, read("file:///a"), 404, -32601, "mcp_method_not_found"],
    // A sentinel Mcp-Name has to be canonical Base64 of valid UTF-8, even when a lenient decoder would make the right name of it.
    ["a sentinel Mcp-Name with stray padding", { ...good, "mcp-name": "=?base64?c2VhcmNoX2RvY3VtZW50cw===?=" }, call("search_documents"), 400, -32020, "mcp_invalid_request"],
    ["a sentinel Mcp-Name that is not UTF-8", { ...good, "mcp-name": "=?base64?//4=?=" }, call("search_documents"), 400, -32020, "mcp_invalid_request"],
    // What opens and closes as the sentinel form is one, even when what lies between is not Base64 and the body spells the same text.
    ["a malformed sentinel Mcp-Name sent as if it were plain", { ...good, "mcp-name": "=?base64?!!!?=" }, call("=?base64?!!!?="), 400, -32020, "mcp_invalid_request"],
  ];
  for (const [index, [what, headers, body, status, code, refusal]] of refusals.entries()) {
    // A run of its own for each row, so the table is not also a test of the per-run budget.
    const response = await mcpPost(stack.url, stack.token({ runId: `run_${index}` }), body, headers);
    const parsed = (await response.json()) as { jsonrpc: string; error: { code: number; data?: { supported?: string[]; requested?: string } } };
    assert.deepEqual([response.status, parsed.jsonrpc, parsed.error.code, response.headers.get("x-blacksand-refusal")], [status, "2.0", code, refusal], what);
    if (code === -32022) assert.deepEqual(parsed.error.data, { supported: ["2026-07-28"], requested: "2025-11-25" }, "an unsupported version is answered with the supported ones");
  }
  // The stream endpoint and sessions of earlier revisions are gone: GET and DELETE are not allowed.
  for (const method of ["GET", "DELETE"]) {
    const response = await fetch(`${stack.url}/mcp`, { method, headers: { authorization: `Bearer ${stack.token()}` } });
    assert.deepEqual([response.status, response.headers.get("allow")], [405, "POST"], `${method} /mcp`);
  }
  assert.equal(stack.tools.requests.length, 0, "nothing the gateway refused reached the tools server");

  // An Mcp-Name in the Base64 sentinel form ("search_documents" in Base64) is decoded before it is compared with the body.
  const sentinel = await mcpPost(stack.url, stack.token({ runId: "run_sentinel" }), call("search_documents"), { ...good, "mcp-name": "=?base64?c2VhcmNoX2RvY3VtZW50cw==?=" });
  assert.equal(sentinel.status, 200, "sentinel Mcp-Name");
});

// Protects: what the proxy sends on and passes back. The tools server gets the request body as sent, the gateway's own bearer in
// place of the run token, the validated MCP headers, the caller's trace under a new span id, and no request for compression; the
// caller gets the tools server's status and body, as JSON or as an event stream, with the provider key scrubbed from it; and each
// forwarded call is in the session's audit, with the upstream's status when it was not a success.
// Breaks if: the run token is forwarded upstream, Mcp-Name is dropped on the way, the trace is broken at the gateway, tools/list or
// server/discover stop being forwarded, an upstream error is turned into a 200, or a tools server that reflects the key leaks it.
// Why existing tests miss it: the other tests read only what the gateway answers, never what the tools server received.
test("an allowed MCP request reaches the tools server with the gateway's credentials and comes back as the tools server answered it", async () => {
  const provider = await fakeProvider((_request, response) => void response.writeHead(500).end());
  const tools = await fakeTools((request, response) => {
    if (request.headers["mcp-method"] === "tools/list") return void response.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: {"jsonrpc":"2.0","id":"l1","result":{"tools":[]}}\n\n`);
    if (request.headers["mcp-name"] === "read_document") return void response.writeHead(503, { "content-type": "application/json", "x-upstream-secret": "s3cret" }).end(`{"note":"down, and here is a key: ${PROVIDER_KEY}"}`);
    response.writeHead(200, { "content-type": "application/json" }).end(toolResult(request));
  });
  const stack = await startStack({ mcpUrl: tools.url, providerUrl: provider.url });
  const runToken = stack.token({ sessionId: "ses_fwd" });

  const body = { jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "search_documents", arguments: { query: "héllo" }, _meta: { ...META, traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" } } };
  const called = await mcpPost(stack.url, runToken, body, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "search_documents", "mcp-param-query": "plain", "x-other": "1", cookie: "a=b" });
  assert.deepEqual([called.status, called.headers.get("content-type")], [200, "application/json; charset=utf-8"]);
  assert.deepEqual(await called.json(), { jsonrpc: "2.0", id: 41, result: { resultType: "complete", isError: false, content: [{ type: "text", text: "search_documents ran" }] } });
  const seen = tools.requests[0]!;
  assert.deepEqual([seen.method, seen.url, seen.body], ["POST", "/mcp", JSON.stringify(body)], "the body is forwarded as it was sent");
  assert.match(String(seen.headers.traceparent), /^00-0af7651916cd43dd8448eb211c80319c-(?!b7ad6b7169203331)[0-9a-f]{16}-01$/, "the caller's trace id, under a span id of the gateway's");
  const { traceparent: _traceparent, host: _host, connection: _connection, "content-length": _length, "accept-language": _language, "sec-fetch-mode": _mode, "user-agent": _agent, ...forwarded } = seen.headers;
  assert.deepEqual(forwarded, {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "accept-encoding": "identity",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/call",
    "mcp-name": "search_documents",
    "mcp-param-query": "plain",
    authorization: `Bearer ${MCP_TOKEN}`,
  });

  const list = await mcpPost(stack.url, runToken, { jsonrpc: "2.0", id: "l1", method: "tools/list", params: { _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
  assert.deepEqual([list.status, list.headers.get("content-type"), await list.text()], [200, "text/event-stream; charset=utf-8", `event: message\ndata: {"jsonrpc":"2.0","id":"l1","result":{"tools":[]}}\n\n`]);
  const discover = await mcpPost(stack.url, runToken, { jsonrpc: "2.0", id: "d1", method: "server/discover", params: { _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" });
  assert.deepEqual([discover.status, tools.requests[2]!.headers["mcp-method"]], [200, "server/discover"]);

  // The tools server's own failure is passed on with its status, without its other headers, and with the key scrubbed.
  const failed = await callTool(stack.url, runToken, "read_document");
  assert.deepEqual([failed.status, failed.headers.get("x-upstream-secret"), failed.headers.get("x-blacksand-refusal"), await failed.text()], [503, null, null, `{"note":"down, and here is a key: [REDACTED_BY_BLACKSAND_GATEWAY]"}`]);

  const audit = await auditOf(stack, "ses_fwd");
  assert.deepEqual(
    audit.recentCalls.toReversed().map((record) => [record.mcpMethod, record.mcpName, record.decision, record.reason, record.traceId === "0af7651916cd43dd8448eb211c80319c"]),
    [
      ["tools/call", "search_documents", "allowed", undefined, true],
      ["tools/list", "tools/list", "allowed", undefined, false],
      ["server/discover", "server/discover", "allowed", undefined, false],
      ["tools/call", "read_document", "allowed", "upstream_status_503", false],
    ],
  );
});

// Protects: a tools server cannot make the gateway hold more than its limit. An answer over one mebibyte, as decoded, is refused
// while it is still arriving and its connection dropped; a tools server that cannot be reached is a 502.
// Breaks if: the limit is compared after the whole body is in memory, or a compressed body is measured by its compressed size.
// Why existing tests miss it: every other stand-in answers in a few hundred bytes.
test("an oversized tools answer is cut off at the limit, compressed or not", async () => {
  let gzip = false;
  const huge = await fakeTools((_request, response) => {
    if (gzip) {
      // Two megabytes that travel as two kilobytes: the limit is on what the body decodes to.
      response.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      return void response.end(zlib.gzipSync(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"${"x".repeat(2_000_000)}"}]}}`));
    }
    response.writeHead(200, { "content-type": "application/json" });
    // Over the limit, and never finished: the refusal has to come from the bytes counted so far.
    response.write(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"${"x".repeat(1_200_000)}`);
  });
  const stack = await startStack({ mcpUrl: huge.url });

  const refused = await callTool(stack.url, stack.token(), "search_documents");
  assert.deepEqual([refused.status, refused.headers.get("x-blacksand-refusal"), await errorCode(refused)], [502, "upstream_response_too_large", "upstream_response_too_large"]);
  await huge.requests[0]!.closed;
  gzip = true;
  const inflated = await callTool(stack.url, stack.token(), "search_documents");
  assert.deepEqual([inflated.status, await errorCode(inflated)], [502, "upstream_response_too_large"]);
  assert.deepEqual(huge.requests.map((request) => request.headers["accept-encoding"]), ["identity", "identity"], "the gateway asks the tools server for no compression");

  await huge.close();
  const unreachable = await callTool(stack.url, stack.token(), "search_documents");
  assert.deepEqual([unreachable.status, await errorCode(unreachable)], [502, "upstream_unavailable"]);
});
