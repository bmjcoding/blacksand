// The gateway's telemetry: trace and span ids, the span it keeps for each audit record, and the OTLP/HTTP export of those spans.
// Nothing is exported unless an endpoint is configured, and then only to an https:// address.
import { randomBytes } from "node:crypto";
import type http from "node:http";
import type { GatewayAuditRecord } from "./audit.ts";
import { MCP_PROTOCOL_VERSION } from "./mcp-protocol.ts";

export const SERVICE_NAME = "blacksand-gateway";
export const SERVICE_VERSION = "0.1.0";

export const newTraceId = (): string => randomBytes(16).toString("hex");
export const newSpanId = (): string => randomBytes(8).toString("hex");

/** One span as the audit endpoint lists it. */
export interface GatewaySpan {
  traceId: string;
  spanId: string;
  name: string;
  service: typeof SERVICE_NAME;
  serviceVersion: string;
  workloadClass: "gateway";
  status: "ok" | "error" | "killed";
  durationMs: number;
  at: string;
  attributes: Record<string, string | number | boolean>;
}

/** The trace a request belongs to: the caller's, from MCP `_meta.traceparent` or the `traceparent` header, or a new one. */
export function traceIdOf(request: http.IncomingMessage, metaTraceparent?: unknown): string {
  const candidate = typeof metaTraceparent === "string" ? metaTraceparent : request.headers.traceparent;
  if (typeof candidate === "string") {
    const match = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(candidate.trim());
    if (match?.[1]) return match[1].toLowerCase();
  }
  return newTraceId();
}

/** The span for one sealed audit record. */
export function spanOf(record: GatewayAuditRecord, policyId: string, region: string): GatewaySpan {
  return {
    traceId: record.traceId,
    spanId: newSpanId(),
    name: `mcp.${record.mcpMethod}.${record.mcpName}`,
    service: SERVICE_NAME,
    serviceVersion: SERVICE_VERSION,
    workloadClass: "gateway",
    status: record.decision === "allowed" ? "ok" : record.decision === "killed" ? "killed" : "error",
    durationMs: record.durationMs,
    at: record.at,
    attributes: {
      "mcp.protocol.version": MCP_PROTOCOL_VERSION,
      "mcp.method": record.mcpMethod,
      "mcp.name": record.mcpName,
      "blacksand.decision": record.decision,
      "blacksand.policy_id": policyId,
      "blacksand.audit_seq": record.seq,
      "blacksand.audit_sha256": record.sha256.slice(0, 16),
      "blacksand.run_id": record.runId,
      "blacksand.session_id": record.sessionId,
      "cloud.region": region,
    },
  };
}

/**
 * The OTLP/HTTP traces URL for a configured endpoint, or null when none is configured and nothing is exported. An endpoint that is
 * not an https:// URL is an error: spans name runs and sessions, and do not leave in the clear.
 */
export function otlpTracesUrl(endpoint: string | undefined): string | null {
  const given = (endpoint ?? "").trim();
  if (!given) return null;
  if (!URL.canParse(given) || new URL(given).protocol !== "https:") {
    throw new Error("The OTLP endpoint must be an https:// URL (OTEL_EXPORTER_OTLP_ENDPOINT).");
  }
  const url = new URL(given);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/v1/traces`;
  return url.toString();
}

/** Send one span to the collector. A span that cannot be delivered is dropped: the audit endpoint still has it. */
export function exportSpan(tracesUrl: string, span: GatewaySpan): void {
  const endNs = BigInt(Date.parse(span.at) || Date.now()) * 1_000_000n;
  const startNs = endNs - BigInt(Math.max(1, span.durationMs)) * 1_000_000n;
  void fetch(tracesUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: SERVICE_NAME } },
              { key: "service.version", value: { stringValue: SERVICE_VERSION } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: "blacksand-mcp-gateway", version: SERVICE_VERSION },
              spans: [
                {
                  traceId: span.traceId,
                  spanId: span.spanId,
                  name: span.name,
                  kind: 2,
                  startTimeUnixNano: startNs.toString(),
                  endTimeUnixNano: endNs.toString(),
                  status: { code: span.status === "ok" ? 1 : 2 },
                },
              ],
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(2_000),
    // A collector that redirects could send the span on to an address that is not https.
    redirect: "error",
  }).catch(() => {});
}
