// The model upstream: POST /llm/v1/language-model, held to the model allowlists, the request-body rules and the run's budget, then
// forwarded to the model provider gateway with this process's key. The answer is streamed back scrubbed, and its usage metered.
import type http from "node:http";
import type { GatewayAudit, GatewayAuditRecord } from "./audit.ts";
import type { RunCapabilityClaims } from "./ed25519-jwt.ts";
import { Refusal, readBody } from "./http.ts";
import type { GatewayPolicy, RunBudget } from "./policy.ts";
import { createSecretScrubber } from "./scrub.ts";
import { traceIdOf } from "./telemetry.ts";

/** The request fields the LLM route accepts: what the AI SDK sends for a language-model call, and nothing else. */
const LLM_BODY_FIELDS = new Set(["model", "prompt", "tools", "toolChoice", "maxOutputTokens", "temperature", "topP", "topK", "presencePenalty", "frequencyPenalty", "stopSequences", "seed", "includeRawChunks"]);

/** Why this module aborts a call: the upstream went longer than the idle limit without sending a byte. */
const IDLE = Symbol("idle");

/**
 * Whether any object in the body carries a non-empty `providerOptions`. A body nested deeper than the check goes counts as
 * carrying them: what cannot be checked is refused.
 */
function carriesProviderOptions(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") return false;
  if (depth > 64) return true;
  if (Array.isArray(value)) return value.some((item) => carriesProviderOptions(item, depth + 1));
  for (const [key, inner] of Object.entries(value)) {
    if (key === "providerOptions" ? inner !== null && typeof inner === "object" && Object.keys(inner).length > 0 : carriesProviderOptions(inner, depth + 1)) return true;
  }
  return false;
}

/**
 * Reads the token usage out of a provider response as it passes through, without holding the response: the `finish` part of an
 * event stream, or the `usage` member of a JSON answer. Null when the response ended without either.
 */
function createUsageReader(eventStream: boolean): { push(text: string): void; end(): { inputTokens: number; outputTokens: number } | null } {
  let pending = "";
  let found: { inputTokens: number; outputTokens: number } | null = null;
  const tokens = (value: unknown): number => {
    const total = value !== null && typeof value === "object" ? (value as { total?: unknown }).total : value;
    return typeof total === "number" && Number.isFinite(total) && total >= 0 ? Math.floor(total) : 0;
  };
  const read = (raw: string): void => {
    try {
      const usage = (JSON.parse(raw) as { usage?: { inputTokens?: unknown; outputTokens?: unknown } } | null)?.usage;
      if (usage) found = { inputTokens: tokens(usage.inputTokens), outputTokens: tokens(usage.outputTokens) };
    } catch {
      // Not a usage record.
    }
  };
  return {
    push(text) {
      pending += text;
      if (!eventStream) {
        // A JSON answer is read whole at the end; one too large to keep is left unmetered.
        if (pending.length > 2_097_152) pending = "";
        return;
      }
      const events = pending.split(/\r?\n\r?\n/);
      pending = (events.pop() ?? "").slice(-262_144);
      for (const event of events) {
        if (!event.includes('"finish"')) continue;
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("");
        read(data);
      }
    },
    end() {
      if (!eventStream && pending) read(pending);
      return found;
    },
  };
}

export interface LlmProxyOptions {
  policy: GatewayPolicy;
  /** The model provider gateway, without a trailing slash. */
  upstreamBaseUrl: string;
  /** The provider key. It stays in this process; no response carries it. Empty when the gateway holds none. */
  providerKey: string;
  /** The longest the upstream may go without sending a byte before the call is ended. */
  idleTimeoutMs: number;
  budgets: ReadonlyMap<string, RunBudget>;
  audit: GatewayAudit;
}

/**
 * `controller` ends the call when the run is killed or its caller goes away, and this module aborts it when the upstream goes
 * silent; `started` is when the request arrived (performance.now()).
 */
export type LlmProxy = (request: http.IncomingMessage, response: http.ServerResponse, claims: RunCapabilityClaims, controller: AbortController, started: number) => Promise<void>;

export function createLlmProxy(options: LlmProxyOptions): LlmProxy {
  const { policy, audit, providerKey } = options;
  const allowedModels = new Set(policy.allowedModels);

  return async (request, response, claims, controller, started) => {
    const { signal } = controller;
    const ms = (): number => Math.max(1, Math.round(performance.now() - started));
    const traceId = traceIdOf(request);
    const record = (decision: GatewayAuditRecord["decision"], model: string, reason?: string): void => {
      audit.record({ runId: claims.runId, sessionId: claims.sessionId, traceId, mcpMethod: "llm/invoke", mcpName: model.slice(0, 120), decision, ...(reason === undefined ? {} : { reason }), durationMs: ms() });
    };
    const deny = (status: number, code: string, model: string, message: string): never => {
      record("denied", model, code);
      throw new Refusal(status, code, message);
    };

    if (!providerKey) throw new Refusal(503, "gateway_llm_unconfigured", "This gateway holds no model provider key.");

    const rawBody = await readBody(request, 1_048_576, signal);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      // Falls through to the refusal.
    }
    if (!body) throw new Refusal(400, "invalid_json", "The body must be a JSON object.");

    // The model the upstream will use is the one in the header. A model named in the body has to be the same one, and any fallback
    // models the body asks the upstream to route to are held to the same allowlists.
    const headerModel = typeof request.headers["ai-language-model-id"] === "string" ? request.headers["ai-language-model-id"].trim() : "";
    if (!headerModel) return deny(400, "model_required", "unknown", "The ai-language-model-id header is required.");
    if (body.model !== undefined && body.model !== headerModel) return deny(400, "model_mismatch", headerModel, "The model in the body is not the model in the ai-language-model-id header.");
    if (!allowedModels.has(headerModel) || !claims.allowedModels.includes(headerModel)) {
      return deny(403, "model_denied", headerModel, `Model "${headerModel.slice(0, 120)}" is not allowed for this run.`);
    }

    // The body goes upstream byte for byte, so everything in it is held to the fields listed above. A field outside them is
    // refused, not dropped; provider options (which can name other models, keys or routing) are refused wherever they appear;
    // and a tool the provider would execute itself is refused, because it would run outside the MCP policy, its budget and its audit.
    const unknownField = Object.keys(body).find((key) => !LLM_BODY_FIELDS.has(key));
    if (unknownField !== undefined) return deny(400, "body_field_denied", headerModel, `The request field "${unknownField.slice(0, 60)}" is not accepted.`);
    if (carriesProviderOptions(body)) return deny(400, "provider_options_denied", headerModel, "Provider options are not accepted, and neither is a body nested too deeply to check for them.");
    if (body.tools !== undefined) {
      const declared: unknown[] = Array.isArray(body.tools) ? body.tools : [null];
      if (declared.length > 64 || declared.some((tool) => tool === null || typeof tool !== "object" || (tool as { type?: unknown }).type !== "function")) {
        return deny(403, "provider_tool_denied", headerModel, "Only function tools the caller executes itself are accepted: at most 64, and none the provider executes.");
      }
    }

    const maxOutputTokens = body.maxOutputTokens;
    if (typeof maxOutputTokens !== "number" || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > policy.maxOutputTokensPerCall) {
      return deny(400, "max_output_tokens_invalid", headerModel, `maxOutputTokens is required and may be at most ${policy.maxOutputTokensPerCall}.`);
    }

    const budget = options.budgets.get(claims.runId);
    if (budget) budget.llm += 1;
    if ((budget?.llm ?? 0) > policy.maxLlmCallsPerRun) {
      return deny(429, "llm_rate_limit", headerModel, `This run has made its ${policy.maxLlmCallsPerRun} LLM calls.`);
    }

    // Only these headers travel upstream. Anything else the caller sent, any other ai-* header included, stops here.
    const forward: Record<string, string> = {
      "content-type": "application/json",
      accept: typeof request.headers.accept === "string" ? request.headers.accept : "*/*",
      "ai-language-model-id": headerModel,
      "ai-gateway-auth-method": "api-key",
      "user-agent": "blacksand-gateway/0.1",
      authorization: `Bearer ${providerKey}`,
    };
    for (const name of ["ai-language-model-specification-version", "ai-language-model-streaming", "ai-gateway-protocol-version"]) {
      const value = request.headers[name];
      if (typeof value === "string" && /^[A-Za-z0-9._-]{1,40}$/.test(value)) forward[name] = value;
    }

    // An idle timer in place of a whole-body deadline: a long answer may take minutes, a silent upstream may not.
    let idle: NodeJS.Timeout | undefined;
    const touch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(IDLE), options.idleTimeoutMs);
    };
    touch();
    try {
      let upstream: Response;
      try {
        upstream = await fetch(`${options.upstreamBaseUrl}/language-model`, { method: "POST", headers: forward, body: new Uint8Array(rawBody), signal, redirect: "error" });
      } catch (error) {
        signal.throwIfAborted();
        record("allowed", headerModel, "upstream_unavailable");
        throw new Refusal(502, "upstream_unavailable", `The model provider could not be reached${error instanceof Error && error.name ? ` (${error.name})` : ""}.`);
      }
      touch();
      record("allowed", headerModel, upstream.ok ? undefined : `upstream_status_${upstream.status}`);

      // Of the upstream's headers only the content type is passed on, and it is scrubbed like the body.
      const scrubber = createSecretScrubber(providerKey);
      const contentType = createSecretScrubber(providerKey);
      const upstreamType = upstream.headers.get("content-type") ?? "application/json";
      // The status line is not sent until there is a first byte to follow it (or the answer ends). Until then a kill, a silent
      // upstream or an upstream that breaks off can still be answered with a refusal the caller can read.
      const head = (): void => {
        if (response.headersSent) return;
        response.writeHead(upstream.status, {
          "content-type": (contentType.push(upstreamType) + contentType.flush()).slice(0, 200),
          "cache-control": "no-store",
          "x-accel-buffering": "no",
        });
      };
      const write = async (text: string): Promise<void> => {
        signal.throwIfAborted();
        if (!text) return;
        head();
        if (!response.write(text)) {
          await new Promise<void>((resolve, reject) => {
            const done = (): void => {
              response.off("drain", done);
              signal.removeEventListener("abort", stop);
              resolve();
            };
            const stop = (): void => {
              response.off("drain", done);
              reject(new Error("aborted"));
            };
            response.once("drain", done);
            signal.addEventListener("abort", stop, { once: true });
          });
        }
      };
      // What the provider says the call used is read off the stream as it passes, so the session's spend is known here whatever
      // the caller reports. A call that ends before its usage arrives is counted as unmetered.
      const reader = upstream.ok ? createUsageReader(upstreamType.toLowerCase().startsWith("text/event-stream")) : null;
      try {
        if (upstream.body) {
          const decoder = new TextDecoder();
          for await (const chunk of upstream.body as AsyncIterable<Uint8Array>) {
            touch();
            const text = decoder.decode(chunk, { stream: true });
            reader?.push(text);
            await write(scrubber.push(text));
          }
          const tail = decoder.decode();
          reader?.push(tail);
          await write(scrubber.push(tail));
        }
        await write(scrubber.flush());
        signal.throwIfAborted();
        head();
        response.end();
      } catch (error) {
        // The provider broke off before anything was passed on: that is still a refusal the caller can read.
        if (!signal.aborted && !response.headersSent) throw new Refusal(502, "upstream_unavailable", "The model provider broke off its answer.");
        throw error;
      } finally {
        if (reader) audit.meter(claims.sessionId, headerModel, reader.end());
      }
    } finally {
      clearTimeout(idle);
    }
  };
}
