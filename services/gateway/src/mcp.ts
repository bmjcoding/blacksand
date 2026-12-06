// The MCP upstream: POST /mcp, held to MCP 2026-07-28, the tool policy and the run's budget, then forwarded to the tools server
// this gateway fronts.
import type http from "node:http";
import type { GatewayAudit, GatewayAuditRecord } from "./audit.ts";
import type { RunCapabilityClaims } from "./ed25519-jwt.ts";
import { Refusal, readBody, sendJson } from "./http.ts";
import type { JsonRpcId } from "./mcp-protocol.ts";
import { MCP_ERROR, MCP_PROTOCOL_VERSION, jsonRpcErrorBody, readCapped, validateMcpRequest } from "./mcp-protocol.ts";
import type { GatewayPolicy, RunBudget } from "./policy.ts";
import { toolDeniedMessage } from "./policy.ts";
import { createSecretScrubber } from "./scrub.ts";
import { newSpanId, traceIdOf } from "./telemetry.ts";

const MCP_METHODS = new Set(["tools/call", "tools/list", "server/discover"]);
const MCP_RESPONSE_MAX_BYTES = 1_048_576;

export interface McpProxyOptions {
  policy: GatewayPolicy;
  /** The tools server, without the /mcp path or a trailing slash. */
  upstreamUrl: string;
  /** Bearer the tools server expects from this gateway, when it expects one. */
  upstreamToken: string | undefined;
  /** The longest one call may take upstream. */
  timeoutMs: number;
  /** The provider key, scrubbed from whatever the tools server answers. Empty when the gateway holds none. */
  providerKey: string;
  budgets: ReadonlyMap<string, RunBudget>;
  audit: GatewayAudit;
}

/** `signal` ends the call when the run is killed or its caller goes away; `started` is when the request arrived (performance.now()). */
export type McpProxy = (request: http.IncomingMessage, response: http.ServerResponse, claims: RunCapabilityClaims, signal: AbortSignal, started: number) => Promise<void>;

export function createMcpProxy(options: McpProxyOptions): McpProxy {
  const { policy, audit } = options;

  return async (request, response, claims, signal, started) => {
    const ms = (): number => Math.max(1, Math.round(performance.now() - started));
    const base = { runId: claims.runId, sessionId: claims.sessionId };
    // Every request a run sends to /mcp counts against its budget, whatever it asks for and whether or not it is well formed.
    const budget = options.budgets.get(claims.runId);
    if (budget) budget.tools += 1;
    if ((budget?.tools ?? 0) > policy.maxCallsPerRun) {
      const header = (name: string): string => (typeof request.headers[name] === "string" ? request.headers[name].slice(0, 120) : "unknown");
      audit.record({ ...base, traceId: traceIdOf(request), mcpMethod: header("mcp-method"), mcpName: header("mcp-name"), decision: "denied", reason: `max_calls_per_run_exceeded (${policy.maxCallsPerRun})`, durationMs: ms() });
      throw new Refusal(429, "tool_rate_limit", `This run has made its ${policy.maxCallsPerRun} tool calls.`);
    }

    const rawBody = await readBody(request, 256_000, signal);
    // A protocol error is answered in JSON-RPC, as the MCP specification asks of a server that reads the body.
    const rpcError = (status: number, id: JsonRpcId | null, code: number, message: string, data?: unknown): void =>
      sendJson(response, status, jsonRpcErrorBody(id, { code, message, ...(data === undefined ? {} : { data }) }), {
        "x-blacksand-refusal": code === MCP_ERROR.methodNotFound ? "mcp_method_not_found" : "mcp_invalid_request",
      });

    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return rpcError(400, null, MCP_ERROR.parse, "Parse error");
    }
    const checked = validateMcpRequest(request.headers, body);
    if (!checked.ok) {
      audit.record({ ...base, traceId: traceIdOf(request), mcpMethod: "invalid", mcpName: "invalid", decision: "denied", reason: `mcp_error_${checked.error.code}`, durationMs: ms() });
      return rpcError(checked.status, checked.id, checked.error.code, checked.error.message, checked.error.data);
    }
    const { id, method, name, meta } = checked.request;
    const traceId = traceIdOf(request, meta.traceparent);
    const mcpName = name ?? method;
    const record = (decision: GatewayAuditRecord["decision"], reason?: string): void => {
      audit.record({ ...base, traceId, mcpMethod: method, mcpName: mcpName.slice(0, 120), decision, ...(reason === undefined ? {} : { reason }), durationMs: ms() });
    };

    if (!MCP_METHODS.has(method)) {
      record("denied", "method_not_found");
      return rpcError(404, id, MCP_ERROR.methodNotFound, `Method not found: ${method.slice(0, 80)}`);
    }

    if (method === "tools/call" && name !== null) {
      const rule = Object.hasOwn(policy.tools, name) ? policy.tools[name] : undefined;
      if (rule?.effect !== "allow" || !claims.allowedTools.includes(name)) {
        const reason = toolDeniedMessage(name.slice(0, 120), rule);
        record("denied", reason);
        throw new Refusal(403, "tool_denied", reason);
      }
    }

    const forward: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // No compression is asked for. The ceiling below is on the body as decoded, counted chunk by chunk as it is read.
      "accept-encoding": "identity",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": method,
      traceparent: `00-${traceId}-${newSpanId()}-01`,
    };
    // Mcp-Name and any Mcp-Param-* header travel on as the client sent them: the tools server validates them against the body too.
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === "string" && (key === "mcp-name" || key.startsWith("mcp-param-"))) forward[key] = value;
    }
    if (options.upstreamToken) forward.authorization = `Bearer ${options.upstreamToken}`;

    let upstream: Response;
    let text: string;
    try {
      upstream = await fetch(`${options.upstreamUrl}/mcp`, {
        method: "POST",
        headers: forward,
        body: new Uint8Array(rawBody),
        signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]),
        redirect: "error",
      });
      // The ceiling is applied while reading: at the limit the read stops and the upstream connection is dropped.
      const read = await readCapped(upstream, MCP_RESPONSE_MAX_BYTES);
      if (read === null) {
        record("allowed", "upstream_response_too_large");
        throw new Refusal(502, "upstream_response_too_large", "The MCP tools server sent more than the gateway passes on.");
      }
      text = read;
    } catch (error) {
      if (error instanceof Refusal) throw error;
      signal.throwIfAborted();
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      record("allowed", timedOut ? "upstream_timeout" : "upstream_unavailable");
      throw timedOut ? new Refusal(504, "upstream_timeout", "The MCP tools server did not answer in time.") : new Refusal(502, "upstream_unavailable", "The MCP tools server could not be reached.");
    }
    const scrubber = createSecretScrubber(options.providerKey);
    record("allowed", upstream.ok ? undefined : `upstream_status_${upstream.status}`);
    sendJson(response, upstream.status, scrubber.push(text) + scrubber.flush(), {
      "content-type": upstream.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream") ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
    });
  };
}
