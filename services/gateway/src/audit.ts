// Metering and audit, kept per session in this process's memory: a hash chain of every decision the gateway made, the spans that
// go with them, and the model usage the provider reported for the calls it proxied.
import { createHash, randomBytes } from "node:crypto";
import type { GatewaySpan } from "./telemetry.ts";
import { exportSpan, spanOf } from "./telemetry.ts";

/**
 * One decision, sealed into its session's chain. `mcpMethod` and `mcpName` carry every kind of record, not only MCP calls: a model
 * call is `llm/invoke` with the model as its name, and a Kill Switch pull is `control/kill`.
 */
export interface GatewayAuditRecord {
  id: string;
  seq: number;
  at: string;
  runId: string;
  sessionId: string;
  traceId: string;
  mcpMethod: string;
  mcpName: string;
  decision: "allowed" | "denied" | "killed";
  reason?: string;
  durationMs: number;
  /** The hash of the record before this one in the same session's chain (64 zeros for the first). */
  prevSha256: string;
  sha256: string;
}

/** What a caller of `record` supplies: the gateway adds the id, the time, the sequence number and the hashes. */
export type GatewayAuditEntry = Omit<GatewayAuditRecord, "id" | "seq" | "at" | "prevSha256" | "sha256">;

/** What GET /control/v1/audit?sessionId= returns: one session's records and nothing of any other session. */
export interface BlacksandGatewayAuditSnapshot {
  protocol: "mcp-stateless-2026-07-28";
  authScheme: "ed25519-jwks";
  policyId: string;
  zeroKeyAgent: boolean;
  sessionId: string;
  killed: boolean;
  killedRuns: string[];
  totalCalls: number;
  allowedCalls: number;
  deniedCalls: number;
  killedCalls: number;
  /** Records sealed into this session's hash chain since the gateway started. */
  sealedAuditCount: number;
  recentCalls: GatewayAuditRecord[];
  recentSpans: GatewaySpan[];
}

/** One model's share of what the gateway proxied for a session, read from the provider's own usage figures. */
export interface GatewayModelUsage {
  model: string;
  /** Calls the provider answered with a 2xx. */
  calls: number;
  /** Of those, calls whose usage could not be read (a stream cut before its end): the token figures are a lower bound by these. */
  unmeteredCalls: number;
  inputTokens: number;
  outputTokens: number;
}

/** What GET /control/v1/sessions/:sessionId/usage returns: the session's model usage since the gateway started. */
export interface BlacksandGatewayUsage {
  sessionId: string;
  models: GatewayModelUsage[];
}

const AUDIT_RING = 100;
const SPAN_RING = 80;
const MAX_AUDITED_SESSIONS = 2_000;

interface SessionAudit {
  /** By model: what the provider said each proxied call used. */
  usage: Map<string, Omit<GatewayModelUsage, "model">>;
  ring: GatewayAuditRecord[];
  spans: GatewaySpan[];
  seq: number;
  prevHash: string;
  allowed: number;
  denied: number;
  killed: number;
}

export class GatewayAudit {
  readonly #policyId: string;
  readonly #region: string;
  readonly #tracesUrl: string | null;
  readonly #sessions = new Map<string, SessionAudit>();

  /** `tracesUrl` is where each span is also exported, or null for no export. */
  constructor(options: { policyId: string; region: string; tracesUrl: string | null }) {
    this.#policyId = options.policyId;
    this.#region = options.region;
    this.#tracesUrl = options.tracesUrl;
  }

  /** A session's audit, made on first use. The session idle longest is dropped when there are too many to keep. */
  #open(sessionId: string): SessionAudit {
    let audit = this.#sessions.get(sessionId);
    if (audit) {
      // Keep the map in order of last use, so the session dropped at the cap is the one idle longest.
      this.#sessions.delete(sessionId);
    } else {
      audit = { usage: new Map(), ring: [], spans: [], seq: 0, prevHash: "0".repeat(64), allowed: 0, denied: 0, killed: 0 };
      if (this.#sessions.size >= MAX_AUDITED_SESSIONS) {
        const oldest = this.#sessions.keys().next().value;
        if (oldest !== undefined) this.#sessions.delete(oldest);
      }
    }
    this.#sessions.set(sessionId, audit);
    return audit;
  }

  /**
   * Seal one record into its session's chain: sha256 = SHA-256(JSON.stringify({ prevSha256, seq, id, at, runId, sessionId, traceId,
   * mcpMethod, mcpName, decision, reason, durationMs })), with `reason` left out when there is none. A reader holding a session's
   * records can check each link.
   */
  record(entry: GatewayAuditEntry): GatewayAuditRecord {
    const audit = this.#open(entry.sessionId);
    audit.seq += 1;
    const id = `aud_${randomBytes(6).toString("hex")}`;
    const at = new Date().toISOString();
    const prevSha256 = audit.prevHash;
    const body = {
      at,
      runId: entry.runId,
      sessionId: entry.sessionId,
      traceId: entry.traceId,
      mcpMethod: entry.mcpMethod,
      mcpName: entry.mcpName,
      decision: entry.decision,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      durationMs: entry.durationMs,
    };
    const sha256 = createHash("sha256").update(JSON.stringify({ prevSha256, seq: audit.seq, id, ...body })).digest("hex");
    audit.prevHash = sha256;
    const sealed: GatewayAuditRecord = { id, seq: audit.seq, ...body, prevSha256, sha256 };
    audit.ring.unshift(sealed);
    if (audit.ring.length > AUDIT_RING) audit.ring.pop();
    audit[entry.decision] += 1;

    const span = spanOf(sealed, this.#policyId, this.#region);
    audit.spans.unshift(span);
    if (audit.spans.length > SPAN_RING) audit.spans.pop();
    if (this.#tracesUrl) exportSpan(this.#tracesUrl, span);
    return sealed;
  }

  /** Count one call the provider answered. `used` is null when its usage never arrived, and the call is then counted as unmetered. */
  meter(sessionId: string, model: string, used: { inputTokens: number; outputTokens: number } | null): void {
    const usage = this.#open(sessionId).usage;
    const sofar = usage.get(model) ?? { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0 };
    usage.set(model, {
      calls: sofar.calls + 1,
      unmeteredCalls: sofar.unmeteredCalls + (used ? 0 : 1),
      inputTokens: sofar.inputTokens + (used?.inputTokens ?? 0),
      outputTokens: sofar.outputTokens + (used?.outputTokens ?? 0),
    });
  }

  usage(sessionId: string): BlacksandGatewayUsage {
    return { sessionId, models: [...(this.#sessions.get(sessionId)?.usage ?? [])].map(([model, used]) => ({ model, ...used })) };
  }

  /** One session's audit as the control plane serves it. The kill state is the caller's to supply: this module does not hold it. */
  snapshot(sessionId: string, status: { killed: boolean; killedRuns: string[] }): BlacksandGatewayAuditSnapshot {
    const audit = this.#sessions.get(sessionId);
    return {
      protocol: "mcp-stateless-2026-07-28",
      authScheme: "ed25519-jwks",
      policyId: this.#policyId,
      zeroKeyAgent: true,
      sessionId,
      killed: status.killed,
      killedRuns: status.killedRuns,
      totalCalls: audit ? audit.allowed + audit.denied + audit.killed : 0,
      allowedCalls: audit?.allowed ?? 0,
      deniedCalls: audit?.denied ?? 0,
      killedCalls: audit?.killed ?? 0,
      sealedAuditCount: audit?.seq ?? 0,
      recentCalls: audit ? audit.ring.slice(0, 30) : [],
      recentSpans: audit ? audit.spans.slice(0, 30) : [],
    };
  }
}
