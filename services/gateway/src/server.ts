// The Blacksand gateway: one HTTP service between agents and the tools and models they use. It holds the model provider key, so
// no agent does. README.md beside this package is its contract.
//
//   GET  /healthz                                 liveness and posture; no credentials
//   POST /mcp                                     MCP 2026-07-28 proxy: run token, header-to-body validation, policy, Kill Switch
//   POST /llm/v1/language-model                   LLM proxy: run token, model allowlist, per-run budget; holds the provider key
//   POST /control/v1/sessions/:sessionId/kill     control plane, its own bearer token (BLACKSAND_CONTROL_TOKEN)
//   POST /control/v1/sessions/:sessionId/restore
//   POST /control/v1/runs/:runId/kill
//   GET  /control/v1/sessions/:sessionId/status
//   GET  /control/v1/sessions/:sessionId/usage
//   GET  /control/v1/audit?sessionId=
//
// A run token (an Ed25519 JWT) opens the data plane and nothing else. The control token opens the control plane and is never given
// to an agent. This module starts the service and routes a request; each concern it routes to has a module of its own:
// run-token.ts, mcp.ts, llm.ts, policy.ts, kills.ts and control.ts, audit.ts, telemetry.ts.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { GatewayAudit } from "./audit.ts";
import { createControlPlane } from "./control.ts";
import type { Ed25519Authority, JwksDocument } from "./ed25519-jwt.ts";
import { DEFAULT_AUDIENCE } from "./ed25519-jwt.ts";
import { Refusal, sendJson, sendRefusal } from "./http.ts";
import { KillState } from "./kills.ts";
import { createLlmProxy } from "./llm.ts";
import { MCP_PROTOCOL_VERSION } from "./mcp-protocol.ts";
import { createMcpProxy } from "./mcp.ts";
import type { GatewayPolicy, RunBudget } from "./policy.ts";
import { loadGatewayPolicy } from "./policy.ts";
import { createRunTokenVerifier } from "./run-token.ts";
import { SERVICE_NAME, otlpTracesUrl, traceIdOf } from "./telemetry.ts";

export interface BlacksandGatewayOptions {
  host?: string | undefined;
  port?: number | undefined;
  /** The MCP tools server this gateway fronts, without the /mcp path. */
  upstreamMcpUrl: string;
  /** Bearer the tools server expects from this gateway, when it expects one. */
  upstreamMcpToken?: string | undefined;
  /** The model provider gateway (default https://ai-gateway.vercel.sh/v4/ai). */
  upstreamLlmBaseUrl?: string | undefined;
  /** The provider key. It stays in this process; no response carries it. */
  aiGatewayApiKey?: string | undefined;
  /** The `iss` a run token must carry: the name of whoever signs them. Required unless `authority` is given. */
  tokenIssuer?: string | undefined;
  /** The `aud` a run token must carry (default "blacksand-mcp-gateway"). */
  tokenAudience?: string | undefined;
  /** Where run tokens are verified from: a JWKS URL, a fixed JWKS document, or the authority itself when it is in this process. */
  jwksUrl?: string | undefined;
  jwks?: JwksDocument | undefined;
  authority?: Ed25519Authority | undefined;
  /** Control-plane bearer. At least 16 characters, and not a value any agent holds. */
  controlToken: string;
  /** The tool and model policy. Without it the policy is read from the file BLACKSAND_POLICY_FILE names. */
  policy?: GatewayPolicy | undefined;
  /** The kill journal. Without it kills live in memory only. */
  killStateFile?: string | undefined;
  /** An OTLP/HTTP endpoint to export spans to. It must be an https:// URL. Without it nothing is exported. */
  otlpEndpoint?: string | undefined;
  region?: string | undefined;
  /** The longest an LLM upstream may go without sending a byte before the call is ended (default 30 s). */
  llmIdleTimeoutMs?: number | undefined;
  /** The longest one MCP tool call may take upstream (default 8 s). */
  mcpTimeoutMs?: number | undefined;
  /** The least time between two JWKS fetches forced by a token with an unknown key id (default 30 s). */
  jwksRefetchCooldownMs?: number | undefined;
}

export interface BlacksandGatewayServer {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

const MIN_PROVIDER_KEY_LENGTH = 16;

/** Why an in-flight call was aborted. Any other reason is the model upstream gone silent (llm.ts). */
const KILLED = Symbol("killed");
const GONE = Symbol("client-gone");

interface Inflight {
  runId: string;
  sessionId: string;
  controller: AbortController;
}

export async function startBlacksandGateway(options: BlacksandGatewayOptions): Promise<BlacksandGatewayServer> {
  if (options.controlToken.trim().length < 16) throw new Error("The gateway needs a control token of at least 16 characters (BLACKSAND_CONTROL_TOKEN).");
  const policy = options.policy ?? loadGatewayPolicy();
  const aiGatewayApiKey = (options.aiGatewayApiKey ?? "").trim();
  // A key too short to tell from ordinary text cannot be scrubbed from responses without mangling them, so it is not accepted.
  if (aiGatewayApiKey && aiGatewayApiKey.length < MIN_PROVIDER_KEY_LENGTH) throw new Error(`The provider key must be at least ${MIN_PROVIDER_KEY_LENGTH} characters (AI_GATEWAY_API_KEY).`);
  // The issuer and audience a token must carry are the gateway's configuration. A policy that still names them would be ignored, and
  // the gateway would trust an audience its operator did not choose, so it does not start.
  if (Object.hasOwn(policy, "auth")) throw new Error(`The policy ${policy.policyId} carries an auth block. Set the token issuer and audience with BLACKSAND_TOKEN_ISSUER and BLACKSAND_TOKEN_AUDIENCE, and remove the block.`);
  const tokenIssuer = (options.tokenIssuer ?? "").trim();
  const tokenAudience = options.tokenAudience?.trim() || undefined;
  if (!options.authority && !tokenIssuer) throw new Error("The gateway needs the issuer its run tokens carry (BLACKSAND_TOKEN_ISSUER).");
  if (options.authority) {
    // An authority in this process verifies with its own issuer and audience. One configured differently is a mistake, not a choice.
    const { issuer, audience } = options.authority;
    if (typeof issuer !== "string" || !issuer.trim()) throw new Error("The authority given to the gateway has no issuer.");
    if (tokenIssuer && tokenIssuer !== issuer) throw new Error(`The authority signs as "${issuer}", but the gateway is configured for the issuer "${tokenIssuer}".`);
    if (tokenAudience && tokenAudience !== audience) throw new Error(`The authority signs for "${audience}", but the gateway is configured for the audience "${tokenAudience}".`);
  }

  const tracesUrl = otlpTracesUrl(options.otlpEndpoint);

  const kills = new KillState(options.killStateFile);
  const audit = new GatewayAudit({ policyId: policy.policyId, region: options.region ?? "us-east-2", tracesUrl });
  const inflight = new Set<Inflight>();
  /** Per-run budgets, dropped once the run's token has expired. */
  const runBudgets = new Map<string, RunBudget>();
  /** Which session a run belongs to, learned from its token. */
  const runSessions = new Map<string, string>();

  const sweep = setInterval(() => {
    const now = Date.now() / 1000;
    for (const [runId, budget] of runBudgets) {
      if (budget.expiresAt + 600 < now) {
        runBudgets.delete(runId);
        runSessions.delete(runId);
      }
    }
  }, 60_000);
  sweep.unref();

  const verifyRunToken = createRunTokenVerifier(
    options.authority
      ? { authority: options.authority }
      : { issuer: tokenIssuer, audience: tokenAudience ?? DEFAULT_AUDIENCE, jwksUrl: options.jwksUrl, jwks: options.jwks, refetchCooldownMs: options.jwksRefetchCooldownMs ?? 30_000 },
  );
  const mcp = createMcpProxy({
    policy,
    upstreamUrl: options.upstreamMcpUrl.replace(/\/$/, ""),
    upstreamToken: options.upstreamMcpToken,
    timeoutMs: options.mcpTimeoutMs ?? 8_000,
    providerKey: aiGatewayApiKey,
    budgets: runBudgets,
    audit,
  });
  const llm = createLlmProxy({
    policy,
    upstreamBaseUrl: (options.upstreamLlmBaseUrl ?? "https://ai-gateway.vercel.sh/v4/ai").replace(/\/$/, ""),
    providerKey: aiGatewayApiKey,
    idleTimeoutMs: options.llmIdleTimeoutMs ?? 30_000,
    budgets: runBudgets,
    audit,
  });
  const control = createControlPlane({
    controlToken: options.controlToken,
    kills,
    audit,
    runSessions,
    cut(match) {
      for (const call of inflight) if (match(call)) call.controller.abort(KILLED);
    },
  });

  const handle = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const started = performance.now();
    const url = new URL(request.url ?? "/", "http://blacksand-gateway.internal");

    // Every caller is a service. A request that carries an Origin came from a browser page, which has no business here.
    if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call the gateway.");

    if (url.pathname === "/healthz") {
      if (request.method !== "GET" && request.method !== "HEAD") throw new Refusal(405, "method_not_allowed", "Use GET.");
      return sendJson(response, 200, { status: "ok", service: SERVICE_NAME, protocol: MCP_PROTOCOL_VERSION, authScheme: "ed25519-jwks", policyId: policy.policyId, zeroKeyAgent: true });
    }
    if (url.pathname.startsWith("/control/v1/")) return control(request, response, url, started);

    const route = url.pathname === "/mcp" ? "mcp" : url.pathname === "/llm/v1/language-model" ? "llm" : null;
    if (!route) throw new Refusal(404, "not_found", "Route not found.");
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      throw new Refusal(405, "method_not_allowed", "Use POST.");
    }

    const claims = await verifyRunToken(request.headers.authorization);
    const known = runBudgets.get(claims.runId);
    if (known) known.expiresAt = Math.max(known.expiresAt, claims.exp);
    else runBudgets.set(claims.runId, { tools: 0, llm: 0, expiresAt: claims.exp });
    runSessions.set(claims.runId, claims.sessionId);

    const killedRecord = (reason: string): void => {
      audit.record({
        runId: claims.runId,
        sessionId: claims.sessionId,
        traceId: traceIdOf(request),
        mcpMethod: route === "mcp" ? "tools/call" : "llm/invoke",
        mcpName: route === "mcp" ? (typeof request.headers["mcp-name"] === "string" ? request.headers["mcp-name"].slice(0, 120) : "unknown") : "language-model",
        decision: "killed",
        reason,
        durationMs: Math.max(1, Math.round(performance.now() - started)),
      });
    };
    const killedRefusal = new Refusal(403, "run_killed", route === "mcp" ? "Tool execution severed by Blacksand Kill Switch." : "LLM access severed by Blacksand Kill Switch.");

    if (kills.isKilled(claims.runId, claims.sessionId)) {
      killedRecord("run_killed: Blacksand Kill Switch active");
      throw killedRefusal;
    }

    // From here the call is in flight. A kill or a silent upstream ends it at once, whatever the handler is waiting on: with a
    // refusal while the status line is unsent, and by breaking the connection after it, so the caller sees a failed stream and
    // not one that never ends.
    const call: Inflight = { runId: claims.runId, sessionId: claims.sessionId, controller: new AbortController() };
    inflight.add(call);
    const { signal } = call.controller;
    signal.addEventListener(
      "abort",
      () => {
        if (signal.reason === KILLED) killedRecord("run_killed: in-flight call aborted by Blacksand Kill Switch");
        if (signal.reason === GONE) return;
        if (response.headersSent) response.destroy();
        else sendRefusal(response, signal.reason === KILLED ? killedRefusal : new Refusal(504, "upstream_timeout", "The model provider stopped sending."));
      },
      { once: true },
    );
    const gone = (): void => {
      if (!response.writableFinished) call.controller.abort(GONE);
    };
    response.on("close", gone);
    try {
      if (route === "mcp") await mcp(request, response, claims, signal, started);
      else await llm(request, response, claims, call.controller, started);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      response.off("close", gone);
      inflight.delete(call);
    }
  };

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      // Once the status line has gone out the only honest signal left is to break the connection.
      if (response.headersSent) return void response.destroy();
      if (error instanceof Refusal) return sendRefusal(response, error);
      sendRefusal(response, new Refusal(500, "internal_error", "The gateway failed to handle the request."));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const host = options.host ?? "127.0.0.1";

  return {
    port,
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
    async close() {
      clearInterval(sweep);
      for (const call of inflight) call.controller.abort(GONE);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
