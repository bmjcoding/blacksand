// The MCP 2026-07-28 Streamable HTTP rules the gateway holds a request to before it forwards it: per-request metadata in headers
// and `_meta`, header-to-body validation, and the JSON-RPC error codes the specification allocates.
// https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
import type { IncomingHttpHeaders } from "node:http";

export const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_SUPPORTED_VERSIONS: readonly string[] = [MCP_PROTOCOL_VERSION];

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

export const MCP_ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  headerMismatch: -32020,
  unsupportedProtocolVersion: -32022,
} as const;

/** The methods that need an `Mcp-Name` header, and the `params` field it mirrors. */
const NAMED_METHODS: Readonly<Record<string, "name" | "uri">> = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri" };

export type JsonRpcId = string | number;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface McpRequest {
  id: JsonRpcId;
  method: string;
  params: Record<string, unknown>;
  meta: Record<string, unknown>;
  /** What the `Mcp-Name` header mirrors: `params.name` for tools/call and prompts/get, `params.uri` for resources/read; otherwise null. */
  name: string | null;
}

export type McpValidation = { ok: true; request: McpRequest } | { ok: false; status: number; id: JsonRpcId | null; error: JsonRpcError };

/** A value in the specification's Base64 sentinel form is anything that opens and closes as one, whatever lies between. */
const isEnvelope = (value: string): boolean => value.length >= 11 && value.startsWith("=?base64?") && value.endsWith("?=");

/**
 * The value an `Mcp-Name` header carries, decoded when it is in sentinel form. A header that opens and closes as the sentinel form
 * is one, and is then held to it: null when what lies between is not canonical Base64, or the bytes are not UTF-8. Every code
 * point is kept as sent, a leading U+FEFF included.
 */
function decodeMcpHeaderValue(value: string): string | null {
  if (!isEnvelope(value)) return /^[\x20-\x7E]*$/.test(value) ? value : null;
  const encoded = value.slice(9, -2);
  const bytes = Buffer.from(encoded, "base64");
  // Node's decoder skips what it does not understand; encoding the bytes again shows whether the text was Base64 to begin with.
  if (bytes.toString("base64") !== encoded) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value.trim() : undefined;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * One POST to an MCP endpoint, checked as the specification requires of anything that reads the body: a single JSON-RPC request,
 * the three standard headers present, and each header equal to the body field it mirrors.
 */
export function validateMcpRequest(headers: IncomingHttpHeaders, body: unknown): McpValidation {
  const refuse = (status: number, id: JsonRpcId | null, code: number, message: string, data?: unknown): McpValidation => ({
    ok: false,
    status,
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });

  if (Array.isArray(body)) return refuse(400, null, MCP_ERROR.invalidRequest, "Invalid request: the body must be a single JSON-RPC request, not a batch");
  const message = record(body);
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method) {
    return refuse(400, null, MCP_ERROR.invalidRequest, "Invalid request: expected a JSON-RPC 2.0 request object");
  }
  const rawId = message.id;
  if (rawId === undefined) return refuse(400, null, MCP_ERROR.invalidRequest, "Invalid request: this endpoint accepts no notifications");
  if (!(typeof rawId === "string" || (typeof rawId === "number" && Number.isInteger(rawId)))) {
    return refuse(400, null, MCP_ERROR.invalidRequest, "Invalid request: id must be a string or an integer");
  }
  const id: JsonRpcId = rawId;
  const method = message.method;
  const supported = { supported: [...MCP_SUPPORTED_VERSIONS] };

  const headerVersion = header(headers, "mcp-protocol-version");
  if (!headerVersion) {
    const legacy = method === "initialize" ? ` This server speaks only ${MCP_SUPPORTED_VERSIONS.join(", ")}, which has no initialize handshake.` : "";
    return refuse(400, id, MCP_ERROR.headerMismatch, `Header mismatch: the MCP-Protocol-Version header is required.${legacy}`, supported);
  }
  if (!MCP_SUPPORTED_VERSIONS.includes(headerVersion)) {
    return refuse(400, id, MCP_ERROR.unsupportedProtocolVersion, "Unsupported protocol version", { ...supported, requested: headerVersion });
  }

  if (message.params !== undefined && !record(message.params)) return refuse(400, id, MCP_ERROR.invalidParams, "Invalid params: params must be an object");
  const params = record(message.params) ?? {};
  const meta = record(params._meta) ?? {};
  const bodyVersion = meta[META_PROTOCOL_VERSION];
  if (typeof bodyVersion !== "string") return refuse(400, id, MCP_ERROR.invalidParams, `Invalid params: _meta["${META_PROTOCOL_VERSION}"] is required`);
  if (bodyVersion !== headerVersion) {
    return refuse(400, id, MCP_ERROR.headerMismatch, `Header mismatch: MCP-Protocol-Version header value '${headerVersion}' does not match body value '${bodyVersion}'`);
  }
  if (!record(meta[META_CLIENT_CAPABILITIES])) return refuse(400, id, MCP_ERROR.invalidParams, `Invalid params: _meta["${META_CLIENT_CAPABILITIES}"] is required`);

  const headerMethod = header(headers, "mcp-method");
  if (!headerMethod) return refuse(400, id, MCP_ERROR.headerMismatch, "Header mismatch: the Mcp-Method header is required");
  if (headerMethod !== method) return refuse(400, id, MCP_ERROR.headerMismatch, `Header mismatch: Mcp-Method header value '${headerMethod}' does not match body value '${method}'`);

  let name: string | null = null;
  const mirrored = Object.hasOwn(NAMED_METHODS, method) ? NAMED_METHODS[method] : undefined;
  if (mirrored) {
    const value = params[mirrored];
    if (typeof value !== "string" || !value) return refuse(400, id, MCP_ERROR.invalidParams, `Invalid params: ${mirrored} is required`);
    name = value;
    const rawName = header(headers, "mcp-name");
    if (rawName === undefined) return refuse(400, id, MCP_ERROR.headerMismatch, "Header mismatch: the Mcp-Name header is required");
    const headerName = decodeMcpHeaderValue(rawName);
    if (headerName === null) return refuse(400, id, MCP_ERROR.headerMismatch, "Header mismatch: the Mcp-Name header contains invalid characters");
    if (headerName !== name) return refuse(400, id, MCP_ERROR.headerMismatch, `Header mismatch: Mcp-Name header value '${headerName}' does not match body value '${name}'`);
  }

  return { ok: true, request: { id, method, params, meta, name } };
}

export function jsonRpcErrorBody(id: JsonRpcId | null, error: JsonRpcError): string {
  return JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), error });
}

/**
 * A response body as text, read no further than `maxBytes` of decoded body (after any content encoding fetch has undone). Null
 * when the body is longer: reading stops at the chunk that crosses the limit and the connection is dropped, so no more than the
 * limit and one chunk is ever held.
 */
export async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
