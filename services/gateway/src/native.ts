// Native model operations (spec §5, §6.1 steps 3–6, §7.1–§7.3): the genuine CLI's own request, checked, carried to the pinned
// vendor URL with the owner's approved login swapped in, and the answer guarded and metered on the way back.
//
// Order for every attempt: charge before the body read; checked body, model and betas; custody (which may refresh); recheck;
// reserve and commit `accept`; resolve and recheck once more; send. The reply must be scannable, is never a redirect, and is
// guarded against every secret this attempt holds before any byte is released. The `end` line commits before the terminal part of
// a reply goes out; when it cannot, the socket is destroyed. A Claude subscription Messages request may move once from login A to
// login B, and only on positive plan-limit evidence on that attempt; after two proven limits, and only with every signed switch on,
// one credit attempt may follow. Where its protection ends: the gateway cannot prove which process in the sandbox sent a request
// (§0), and a vendor that bills differently from what it signals is caught only by the owner's §9 evidence.
import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { Gateway } from "./context.ts";
import type { GrantLease } from "./grants.ts";
import { guarded, headersReflect, reflects, scannable } from "./guard.ts";
import { Refusal, readBody, sendRefusal } from "./http.ts";
import { JsonError, parseStrictJson } from "./json.ts";
import type { Route } from "./policy.ts";
import { projectSide } from "./projections.ts";
import { projectUsage } from "./quota.ts";
import { RecordsUnavailable } from "./records.ts";
import type { Attempt, Counter, Run } from "./runs.ts";
import { UpstreamFailure, exchange, readAll } from "./upstream.ts";
import type { QuotaObservation, SseEvent } from "./usage.ts";
import { claudePlanLimit, claudeQuota, codexQuota, codexRateLimits, grokQuota, messagesMeter, normalize, responsesMeter, sseEvents } from "./usage.ts";
import type { Checked } from "./wire.ts";
import { WireRefusal, addHeaders, checkBetas, checkCloudCode, checkEmpty, checkMessages, checkRequestFraming, checkResponses, passHeaders, returnHeaders } from "./wire.ts";

const SSE = /^text\/event-stream\b/i;
const JSON_TYPE = /^application\/json\b/i;

/** Map anything thrown inside an attempt to the refusal a caller reads. */
export function toRefusal(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  // The reply names the refused path the caller sent (its own request: nothing leaks); records keep the code only.
  if (error instanceof WireRefusal) return new Refusal(error.status, error.code, `The request was refused: ${error.code}${error.field ? ` at ${error.field}` : ""}.`, error.field || null);
  if (error instanceof JsonError) return new Refusal(error.code === "payload_too_large" ? 413 : 400, error.code === "invalid_utf8" ? "invalid_utf8" : error.code === "payload_too_large" ? "payload_too_large" : "invalid_request", "The body is not strict JSON.");
  if (error instanceof RecordsUnavailable) return new Refusal(503, "records_unavailable", "The gateway cannot record this call, so it does not make it.");
  if (error instanceof UpstreamFailure) return error.timeout ? new Refusal(504, "upstream_timeout", "The vendor did not answer in time.") : new Refusal(502, "upstream_error", "The vendor could not be reached.");
  return new Refusal(502, "upstream_error", "The call failed.");
}

const counterFor = (route: Route): Counter | null => (route.shape.kind === "model" ? "modelCalls" : route.shape.kind === "usage" ? "usageCalls" : null);

interface Prepared {
  route: Route;
  /** The caller's headers, kept for a credit attempt's revalidation under its own pass list. */
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  /** The run's granted native models for this provider (side-call projections list only these). */
  models: string[];
  checked: Checked;
  body: Buffer | null;
  passed: Record<string, string>;
  betas: string[];
  model: string | null;
}

/** What one attempt left: streamed (already released and ended), or held (a buffered non-2xx reply, its end not yet written). */
type Outcome =
  | { type: "streamed" }
  | { type: "held"; status: number; headers: OutgoingHttpHeaders; body: Buffer; attempt: Attempt; endFields: Record<string, unknown>; limit: boolean; quota: QuotaObservation[]; lease: GrantLease };

export class NativeRelay {
  readonly #gw: Gateway;
  /** The last attempt per Claude login that ended `limit`, with its grant generation and recorded reset (S §7.3 "Skip a known limit"). */
  readonly #limits = new Map<string, { generation: number; resetAt: number | null }>();

  constructor(gw: Gateway) {
    this.#gw = gw;
    // Rebuild the known limits from verified records, so a restart does not forget a login it should skip.
    for (const { record } of gw.records.replay()) {
      if (record.kind !== "call" || record.event !== "end" || typeof record.label !== "string" || typeof record.provider !== "string") continue;
      const reset = typeof record.limit_reset_at === "string" ? Date.parse(record.limit_reset_at) : NaN;
      this.#noteAttempt(record.provider, record.label, Number(record.generation), String(record.result), Number.isFinite(reset) ? reset : null);
    }
  }

  /**
   * Each login's state and, when its last attempt was a limit, the recorded reset (session status `limits`). `providers` scopes
   * the list to those providers (an issuer's billing ceiling, addendum §2) before anything is read; omitted, the owner sees all.
   */
  limits(providers?: ReadonlySet<string>): { provider: string; label: string; state: string; reset_at: string | null }[] {
    return this.#gw.grants.catalogue().filter((g) => providers === undefined || providers.has(g.provider)).map((g) => {
      const known = this.#limits.get(`${g.provider}/${g.label}`);
      const reset = known && known.generation === g.generation && known.resetAt !== null && known.resetAt > this.#gw.now() ? new Date(known.resetAt).toISOString() : null;
      return { provider: g.provider, label: g.label, state: g.state, reset_at: reset };
    });
  }

  /** Handle one native request for an authenticated live run. `route` matched the request's exact method and path. */
  async handle(run: Run, route: Route, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const gw = this.#gw;
    const controller = new AbortController();
    /** Whether any attempt of this request was accepted (then no denial line is written for it). */
    const request_ = { accepted: false };
    const untrack = run.track({ abort: (reason) => controller.abort(reason), allowed: (e) => e.grants.operations.includes(route.id) });
    const gone = (): void => {
      if (!response.writableFinished) controller.abort(new Refusal(499, "cancel", "The caller went away."));
    };
    response.on("close", gone);
    try {
      // Charged before anything is refused, refusals included (S §6.1 step 3).
      if (!gw.runs.charge(run, counterFor(route))) throw new Refusal(429, "budget_exhausted", "The run's call budget is spent.");
      if (!run.effective!.grants.operations.includes(route.id)) throw new Refusal(403, "policy_denied", "The run is not granted that operation.");
      const prepared = await this.#prepare(run, route, request, controller.signal);
      await this.#dispatch(run, prepared, response, controller.signal, request_);
    } catch (error) {
      const refusal = controller.signal.aborted && controller.signal.reason instanceof Refusal ? controller.signal.reason : toRefusal(error);
      if (!response.headersSent && !response.destroyed) {
        try {
          // A first denial is a pre-accept refusal only: once an attempt was accepted, its end line is its record (S §8.2).
          // Denied calls also wait for their required line; one that cannot be written answers records_unavailable.
          if (refusal.status !== 499 && !request_.accepted) gw.runs.deny(run, refusal.code, refusal.status, route.id);
          sendRefusal(response, refusal);
        } catch {
          sendRefusal(response, new Refusal(503, "records_unavailable", "The gateway cannot record this refusal."));
        }
      } else response.destroy();
    } finally {
      response.off("close", gone);
      untrack();
    }
  }

  async #prepare(run: Run, route: Route, request: IncomingMessage, signal: AbortSignal): Promise<Prepared> {
    const gw = this.#gw;
    const limits = run.effective!.limits;
    checkRequestFraming(request.headers, request.rawHeaders);
    let raw: Buffer | null = null;
    if (route.method === "POST") {
      if (!JSON_TYPE.test(request.headers["content-type"] ?? "")) throw new Refusal(415, "invalid_request", "The body must be application/json.");
      raw = await readBody(request, route.requestBytes, gw.policy.capacity.uploadMs, signal);
    } else raw = await readBody(request, 0, gw.policy.capacity.uploadMs, signal);
    const models = gw.policy.providers.get(route.provider)!.models.filter((m) => run.effective!.grants.allowedModels.includes(m));
    let checked: Checked;
    const protocol = route.shape.protocol;
    if (protocol === "empty") checked = checkEmpty(raw ?? Buffer.alloc(0));
    else {
      const parsed = parseStrictJson(raw!, { maxBytes: route.requestBytes, maxDepth: 64 });
      if (protocol === "messages") checked = checkMessages(parsed, { models, maxOutputTokensPerCall: limits.maxOutputTokensPerCall });
      else if (protocol === "responses") checked = checkResponses(parsed, { provider: route.provider as "openai" | "grok" | "meta", models, maxOutputTokensPerCall: limits.maxOutputTokensPerCall, qualifiedMaxOutput: route.maxOutputTokens });
      else checked = checkCloudCode(parsed, { models, requireModel: route.shape.kind === "model" });
    }
    const betas = route.provider === "anthropic" ? checkBetas(request.headers["anthropic-beta"], route.betas) : [];
    const passed = passHeaders(request.headers, route.pass, { rawHeaders: request.rawHeaders });
    // S §4.3: observe the genuine CLI's User-Agent on subscription routes only (never SDK, admin or arbitrary values).
    const ua = request.headers["user-agent"];
    if (route.class === "subscription" && typeof ua === "string") gw.grants.observeUserAgent(route.provider, ua);
    const body = checked.body === null ? null : Buffer.from(JSON.stringify(checked.body));
    return { route, headers: request.headers, rawHeaders: request.rawHeaders, checked, body, passed, betas, model: checked.model, models };
  }

  /** The Claude move applies to subscription Messages with two registered logins; every other route has one login. */
  #order(route: Route): string[] {
    const provider = this.#gw.policy.providers.get(route.provider)!;
    const labels = provider.credentials.filter((c) => c.kind === route.kind).map((c) => c.label);
    if (labels.length !== 2 || route.provider !== "anthropic" || route.shape.protocol !== "messages" || route.class !== "subscription") return labels.slice(0, 1);
    const [a, b] = labels as [string, string];
    const known = this.#limits.get(`anthropic/${a}`);
    const generation = this.#gw.grants.catalogue().find((g) => g.provider === "anthropic" && g.label === a)?.generation;
    // Skip a known limit: A's last attempt on its current generation ended `limit` with a recorded reset still in the future.
    if (known && known.generation === generation && known.resetAt !== null && known.resetAt > this.#gw.now()) return [b, a];
    return [a, b];
  }

  async #dispatch(run: Run, p: Prepared, response: ServerResponse, signal: AbortSignal, request: { accepted: boolean }): Promise<void> {
    const gw = this.#gw;
    const order = this.#order(p.route);
    const movable = order.length === 2;
    const requestId = `r${randomBytes(8).toString("hex")}`;
    const held: Extract<Outcome, { type: "held" }>[] = [];
    for (const [i, label] of order.entries()) {
      // Each attempt after the first is its own charge; a spent budget stops the move and the last reply stands.
      if (i > 0 && !gw.runs.charge(run, "modelCalls")) break;
      const state = { accepted: false };
      let outcome: Outcome;
      try {
        outcome = await this.#attempt(run, p, p.route, label, requestId, response, signal, movable, null, state);
      } catch (error) {
        request.accepted ||= state.accepted;
        // Only a second login that could not take the request at all (unusable, or no budget, before its accept) lets the
        // first reply stand. Once the second attempt is accepted, its own outcome is final (S §7.3).
        const unavailable = error instanceof Refusal && (error.code === "credential_needs_owner" || error.code === "budget_exhausted");
        if (held.length && !state.accepted && unavailable) break;
        throw error;
      }
      request.accepted = true;
      if (outcome.type === "streamed") return;
      held.push(outcome);
      if (!movable || !outcome.limit) break;
      // End the limited attempt before trying the next login.
      this.#endHeld(outcome);
      gw.runs.assertLive(run);
    }
    const last = held[held.length - 1];
    if (!last) throw new Refusal(503, "credential_needs_owner", "No login could take the request.");
    // Two proven plan limits on active generations of this request: one credit attempt, only with every switch on.
    const credit = held.length === 2 && held.every((h) => h.limit) ? this.#creditRoute(run, p, held) : null;
    if (credit && gw.runs.charge(run, "modelCalls")) {
      // Revalidated under the credit route's own contract: its pass list, its size cap, its betas.
      const passed = passHeaders(p.headers, credit.pass, { rawHeaders: p.rawHeaders });
      const label = gw.policy.providers.get("anthropic")!.credentials.find((c) => c.kind === "credit")!.label;
      const state = { accepted: false };
      try {
        const outcome = await this.#attempt(run, { ...p, route: credit, passed }, credit, label, requestId, response, signal, false, held.map((h) => h.attempt.id), state);
        if (outcome.type === "streamed") return;
        return this.#release(outcome, response);
      } catch (error) {
        // As for login B: a credit attempt that could not be accepted (unusable key, no budget) leaves B's limit as the answer;
        // anything after its accept, and any record failure, is final.
        const unavailable = error instanceof Refusal && (error.code === "credential_needs_owner" || error.code === "budget_exhausted");
        if (state.accepted || !unavailable) throw error;
      }
    }
    return this.#release(last, response);
  }

  /** The credit route for the one conditional attempt, or null when any prerequisite fails (then the second limit stands). */
  #creditRoute(run: Run, p: Prepared, held: Extract<Outcome, { type: "held" }>[]): Route | null {
    const gw = this.#gw;
    const anthropic = gw.policy.providers.get("anthropic")!;
    const principal = gw.policy.principals.get(run.iss)!;
    const op = anthropic.creditFallback.operation;
    const credit = op ? gw.policy.routes.get(op) : undefined;
    const usable = credit && (credit.route === "on" || (credit.route === "qualify" && gw.policy.qualifyIssuer === run.iss));
    // Both limit results must match the logins' active generations now.
    const current = gw.grants.catalogue();
    const generationsCurrent = held.every((h) => current.some((g) => g.provider === h.lease.provider && g.label === h.lease.label && g.generation === h.lease.generation && g.state === "active"));
    const ok = Boolean(
      anthropic.creditFallback.enabled && principal.grants.creditFallback && run.effective!.grants.creditFallback && usable &&
      run.effective!.grants.billing.includes("subscription:anthropic") && p.model !== null && anthropic.models.includes(p.model) &&
      anthropic.credentials.some((c) => c.kind === "credit" && gw.grants.usable("anthropic", c.label)) && generationsCurrent && (p.body?.length ?? 0) <= credit!.requestBytes,
    );
    return ok ? credit! : null;
  }

  /**
   * The skip rule's state is the login's last attempt (S §7.3): every end updates it, the same way live and on replay. A limit
   * with a resolved window reset sets it; any other end — success, error, timeout, transport failure — clears it.
   */
  #noteAttempt(provider: string, label: string, generation: number, result: string, limitResetAt: number | null): void {
    if (provider !== "anthropic") return;
    const key = `${provider}/${label}`;
    if (result === "limit") this.#limits.set(key, { generation, resetAt: limitResetAt });
    else this.#limits.delete(key);
  }

  #endHeld(h: Extract<Outcome, { type: "held" }>): void {
    const limitResetAt = h.limit ? limitReset(h.quota) : null;
    h.attempt.end(h.limit ? "limit" : "error", { ...h.endFields, ...(h.limit ? { limit_reset_at: limitResetAt === null ? null : new Date(limitResetAt).toISOString() } : {}) });
    this.#noteAttempt(h.lease.provider, h.lease.label, h.lease.generation, h.limit ? "limit" : "error", limitResetAt);
  }

  /** Release a held reply: its end line first, then the guarded bytes. */
  #release(h: Extract<Outcome, { type: "held" }>, response: ServerResponse): void {
    this.#endHeld(h);
    if (response.destroyed) return;
    response.writeHead(h.status, { ...h.headers, "content-length": String(h.body.length) });
    response.end(h.body);
  }

  /** One attempt on one login. `sources` names the two limit attempts a credit attempt follows. */
  async #attempt(run: Run, p: Prepared, route: Route, label: string, requestId: string, response: ServerResponse, signal: AbortSignal, holdErrors: boolean, sources: string[] | null, state: { accepted: boolean }): Promise<Outcome> {
    const gw = this.#gw;
    const provider = route.provider;
    const recheck = (): void => {
      gw.runs.assertLive(run);
      if (!gw.records.healthy) throw new RecordsUnavailable("records are unavailable");
      signal.throwIfAborted();
    };
    if ((p.body?.length ?? 0) > route.requestBytes) throw new Refusal(413, "payload_too_large", "The request is larger than this route takes.");
    const lease = await gw.grants.acquire(provider, label, { recheck, signal, forceRefreshRoute: route.id, userAgent: () => gw.grants.userAgent(provider) });
    recheck();
    const url = new URL(route.url);
    const bodyBytes = p.body?.length ?? 0;
    const added = addHeaders(route.add, {
      ...(lease.bearer ? { grantBearer: lease.bearer } : {}), ...(lease.apiKey ? { grantApiKey: lease.apiKey } : {}), ...(lease.accountId ? { grantAccountId: lease.accountId } : {}),
      authority: url.host, bodyBytes, lastCliUserAgent: gw.grants.userAgent(provider),
    });
    // A credit attempt sends the same body with the credit route's signed betas: the OAuth beta never goes with a key.
    const betas = p.betas.filter((b) => route.betas.includes(b));
    const headers: OutgoingHttpHeaders = { ...p.passed, ...(betas.length ? { "anthropic-beta": betas.join(",") } : {}), ...added };
    const snapshot = [gw.secrets.mcpToken, ...gw.secrets.hookTokens.values(), ...lease.secrets, ...run.delegations.values()].filter((s): s is string => typeof s === "string" && s.length > 0);
    // Usage reads reserve their quota lines with the end line, so the attempt can always settle.
    const linkedLines = route.shape.kind === "usage" ? MAX_READ_OBSERVATIONS : 0;
    const reserve = { inputBytes: bodyBytes, outputTokens: route.shape.kind === "model" ? p.checked.outputCap : null, model: route.shape.kind === "model", linkedLines };
    const attempt = gw.runs.accept(run, "call", {
      operation: route.id, opKind: route.shape.kind, provider, label, generation: lease.generation, billing: route.billing, ...(p.model ? { model: p.model } : {}), ...(sources ? { sources } : {}),
    }, reserve, requestId);
    state.accepted = true;
    const started = gw.now();
    const deadline = started + gw.policy.capacity.totalMs;
    const remaining = (): number => Math.max(1, deadline - gw.now());
    const base = { provider, label, generation: lease.generation, billing: route.billing, bytes_up: bodyBytes, ...(p.model ? { model: p.model } : {}) };
    /** What an abort or failure means for the record, from the signal first (S §8.2 result set). */
    const resultOf = (error: unknown): "killed" | "cancel" | "timeout" | "error" => {
      const reason = signal.aborted && signal.reason instanceof Refusal ? signal.reason : null;
      if (reason) return reason.code === "run_killed" ? "killed" : reason.code === "expired" || reason.code === "upstream_timeout" ? "timeout" : "cancel";
      return error instanceof UpstreamFailure && error.timeout ? "timeout" : "error";
    };
    // One guaranteed settlement: whatever happens after accept, the attempt ends once.
    try {
      return await this.#exchangeAttempt(run, p, route, lease, attempt, url, headers, snapshot, base, started, remaining, resultOf, response, signal, holdErrors, recheck);
    } catch (error) {
      const result = resultOf(error);
      attempt.end(result, { ...base, status: null, usage: null, elapsed_ms: gw.now() - started, refusal: error instanceof Refusal ? error.code : "upstream_error" });
      this.#noteAttempt(provider, label, lease.generation, result, null);
      throw error;
    }
  }

  async #exchangeAttempt(
    run: Run, p: Prepared, route: Route, lease: GrantLease, attempt: Attempt, url: URL, headers: OutgoingHttpHeaders, snapshot: string[], base: Record<string, unknown>,
    started: number, remaining: () => number, resultOf: (error: unknown) => "killed" | "cancel" | "timeout" | "error", response: ServerResponse, signal: AbortSignal, holdErrors: boolean, recheck: () => void,
  ): Promise<Outcome> {
    const gw = this.#gw;
    const provider = route.provider;
    const label = lease.label;
    const upstream = await exchange(url, {
      method: route.method, headers, body: p.body, rules: gw.rules.public, resolve: gw.resolve, signal, connectMs: gw.policy.capacity.connectMs,
      totalMs: remaining(), beforeSend: recheck, ca: gw.upstreamCa ?? undefined,
    });
    const answer = upstream.response;
    const status = answer.statusCode ?? 502;
    const ttfb = gw.now() - started;
    const observedAt = new Date(gw.now()).toISOString();
    const quota = route.shape.quota === "claude" ? claudeQuota(answer.headers, observedAt) : route.shape.quota === "codex" ? codexQuota(answer.headers, observedAt, undefined, status) : route.shape.quota === "grok" ? grokQuota(answer.headers, observedAt) : [];
    const endFields = (extra: Record<string, unknown>): Record<string, unknown> => ({ ...base, status, ttfb_ms: ttfb, elapsed_ms: gw.now() - started, ...(quota.length ? { quota } : {}), ...extra });
    const fail = (refusal: Refusal, result: "error" | "timeout" | "killed" | "cancel" = "error"): never => {
      upstream.destroy();
      attempt.end(result, endFields({ usage: null, refusal: refusal.code }));
      this.#noteAttempt(provider, label, lease.generation, result, null);
      throw refusal;
    };
    const failRead = (error: unknown): never => fail(signal.aborted && signal.reason instanceof Refusal ? signal.reason : toRefusal(error), resultOf(error));
    // The reply must be one the guard can read as it is, and never a redirect.
    if (status >= 300 && status < 400) fail(new Refusal(502, "upstream_error", "The vendor answered with a redirect."));
    if (!scannable(answer.headers, ["utf-8"])) fail(new Refusal(502, "encoded_response", "The vendor's reply is coded or not UTF-8."));
    const back = returnHeaders(answer.headers, route.return);
    if (headersReflect(back, snapshot)) fail(new Refusal(502, "secret_in_response", "The vendor's reply headers spell a secret."));
    const contentType = String(answer.headers["content-type"] ?? "");

    // Non-2xx: buffer under errorBytes before releasing anything, so a plan limit can still move the request.
    if (status < 200 || status >= 300) {
      const body = await readAll(answer, gw.policy.capacity.errorBytes, gw.policy.capacity.idleMs, remaining()).catch(failRead);
      if (body === null) fail(new Refusal(502, "upstream_response_too_large", "The vendor's error reply is larger than the gateway passes on."));
      if (reflects(body!.toString("latin1"), snapshot)) fail(new Refusal(502, "secret_in_response", "The vendor's reply spells a secret."));
      if (route.shape.quota === "codex") {
        // A Codex 429 with error.type=usage_limit_reached is exhaustion: the body says so, not the headers.
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(body!.toString("utf8"));
        } catch {
          // No typed error.
        }
        quota.splice(0, quota.length, ...codexQuota(answer.headers, observedAt, parsed, status));
      }
      const limit = route.shape.protocol === "messages" && route.class === "subscription" && p.model !== null && claudePlanLimit(status, answer.headers, body!, p.model, route.planWindowClaims, gw.policy.capacity.errorBytes);
      // A usage read never passes its error body through either: only a bounded error type survives.
      // A usage read's or projected side call's error never passes through either: only a bounded error type survives.
      const projected = route.shape.projection !== null;
      const errorBody = projected ? Buffer.from(JSON.stringify(projectUsage(route.shape.projection === "codex-usage" || route.shape.projection === "grok-billing" ? route.shape.projection : null, status, null, observedAt, gw.now()).reply)) : body!;
      const held: Outcome = { type: "held", status, headers: projected ? { ...back, "content-type": "application/json" } : back, body: errorBody, attempt, endFields: endFields({ usage: null }), limit, quota, lease };
      if (!holdErrors) {
        this.#release(held, response);
        return { type: "streamed" };
      }
      return held;
    }

    const meter = route.shape.meter === "messages" ? messagesMeter() : route.shape.meter === "responses" ? responsesMeter() : null;
    let bytesDown = 0;
    let protocolError = false;
    const settle = (result: "ok" | "error" | "timeout" | "cancel" | "killed"): void => {
      const usage = meter?.usage() ?? null;
      const output = normalize(usage).output;
      // A 2xx whose protocol says it failed (an error event, a failed response) is an error, never a success (S §8.2).
      const final = result === "ok" && (protocolError || meter?.stop() === "error" || meter?.stop() === "failed") ? "error" : result;
      attempt.end(final, endFields({ usage, returned_model: meter?.model() ?? null, bytes_down: bytesDown, ...(output === null ? {} : { output_tokens: output }) }));
      this.#noteAttempt(provider, label, lease.generation, final, null);
    };

    // JSON (and anything not a stream): read whole, guard, meter, commit the end, then release.
    if (!SSE.test(contentType)) {
      const body = await readAll(answer, route.responseBytes, gw.policy.capacity.idleMs, remaining()).catch(failRead);
      if (body === null) fail(new Refusal(502, "upstream_response_too_large", "The vendor's reply is larger than the route passes on."));
      bytesDown = body!.length;
      if (reflects(body!.toString("latin1"), snapshot)) fail(new Refusal(502, "secret_in_response", "The vendor's reply spells a secret."));
      let parsed: unknown = null;
      if (JSON_TYPE.test(contentType)) {
        try {
          parsed = JSON.parse(body!.toString("utf8"));
          meter?.json(parsed);
        } catch {
          // An unparseable body has no usage: recorded as null, never as zero.
        }
      }
      if (typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "error") protocolError = true;
      let out = body!;
      if (route.shape.kind === "usage") {
        // S §7.2 (b): rebuild only the typed quota fields, in the vendor's shape, and record them as `quota` lines.
        const { reply, observations } = projectUsage(route.shape.projection, status, parsed, observedAt, gw.now());
        out = Buffer.from(JSON.stringify(reply));
        // S §6.3: the serialized projection is rechecked too.
        if (reflects(out.toString("latin1"), snapshot)) fail(new Refusal(502, "secret_in_response", "The rebuilt projection spells a secret."));
        for (const o of observations.slice(0, MAX_READ_OBSERVATIONS)) attempt.linked({ kind: "quota", event: "observation", provider, label, generation: lease.generation, quota: o });
      } else if (route.shape.projection !== null && route.shape.projection !== "codex-usage" && route.shape.projection !== "grok-billing") {
        // A side call the client makes before its model call: rebuilt into its typed projection (projections.ts).
        out = Buffer.from(JSON.stringify(projectSide(route.shape.projection, parsed, p.models)));
        if (reflects(out.toString("latin1"), snapshot)) fail(new Refusal(502, "secret_in_response", "The rebuilt projection spells a secret."));
      }
      settle("ok");
      response.writeHead(status, { ...back, ...(route.shape.projection !== null ? { "content-type": "application/json" } : {}), "content-length": String(out.length) });
      response.end(out);
      return { type: "streamed" };
    }

    // SSE: one parser (usage.ts) meters events and hands back each frame's exact bytes. Frames go out as soon as they are
    // complete; from the terminal frame on, bytes wait until the end line is durable.
    return new Promise<Outcome>((resolve, reject) => {
      const scan = guarded(snapshot);
      const heldBack: Buffer[] = [];
      let holding = false;
      let sawTerminal = false;
      let finished = false;
      let idle: NodeJS.Timeout;
      const arm = (): void => {
        clearTimeout(idle);
        idle = setTimeout(() => stop("timeout", new Refusal(504, "upstream_timeout", "The vendor went silent.")), gw.policy.capacity.idleMs);
      };
      const send = (chunk: Buffer): void => {
        if (!response.write(chunk)) {
          // Upstream idle pauses only while the caller drains (S §6.1); the absolute bound keeps running.
          answer.pause();
          clearTimeout(idle);
          response.once("drain", () => {
            if (finished) return;
            arm();
            answer.resume();
          });
        }
      };
      const events = sseEvents((e) => {
        let data: unknown;
        try {
          data = JSON.parse(e.data);
        } catch {
          return; // Pings and non-JSON data carry no usage.
        }
        meter?.event(e.event, data);
        // Codex's own rate-limit event folds into this attempt's passive quota (S §7.2 (a)).
        const type = typeof data === "object" && data !== null ? (data as { type?: unknown }).type : undefined;
        if (route.shape.quota === "codex" && (e.event === "codex.rate_limits" || type === "codex.rate_limits")) quota.push(...codexRateLimits(data, new Date(gw.now()).toISOString()));
      }, 1_048_576, (raw, event) => {
        const kind = event ? terminalKind(event, route.shape.meter) : null;
        if (kind === "error") protocolError = true;
        if (kind !== null) sawTerminal = holding = true;
        if (holding) heldBack.push(raw);
        else send(raw);
      });
      // The absolute bound runs from the attempt's start, through the stream, whatever the caller's pace.
      const total = setTimeout(() => stop("timeout", new Refusal(504, "upstream_timeout", "The stream ran past the total time bound.")), remaining());
      const stop = (result: "error" | "timeout" | "cancel" | "killed", refusal: Refusal): void => {
        if (finished) return;
        finished = true;
        clearTimeout(idle);
        clearTimeout(total);
        upstream.destroy();
        scan.destroy();
        try {
          settle(result);
        } catch {
          // The socket is destroyed below either way.
        }
        if (!response.headersSent) {
          sendRefusal(response, refusal);
          return reject(refusal);
        }
        response.destroy();
        resolve({ type: "streamed" });
      };
      response.writeHead(status, back);
      // Headers go out now: frames follow as the guard releases them.
      response.flushHeaders();
      arm();
      answer.on("data", (chunk: Buffer) => {
        arm();
        bytesDown += chunk.length;
        // Too large is the gateway's cut, an error: never a plan limit (S §7.3 reads `limit` as one).
        if (bytesDown > route.responseBytes) stop("error", new Refusal(502, "upstream_response_too_large", "The vendor's stream is larger than the route passes on."));
      });
      answer.on("error", () => stop("error", new Refusal(502, "upstream_error", "The vendor's stream was cut.")));
      signal.addEventListener("abort", () => {
        const reason = signal.reason instanceof Refusal ? signal.reason : new Refusal(499, "cancel", "cut");
        stop(resultOf(reason), reason);
      }, { once: true });
      scan.on("data", (chunk: Buffer) => {
        events.push(chunk);
        if (events.overflowed) stop("error", new Refusal(502, "upstream_response_too_large", "A vendor event is larger than the gateway parses."));
      });
      scan.on("error", () => stop("error", new Refusal(502, "secret_in_response", "The vendor's stream spelled a secret.")));
      scan.on("end", () => {
        if (finished) return;
        finished = true;
        clearTimeout(idle);
        clearTimeout(total);
        const tail = events.rest();
        events.end();
        // A model protocol that ends every stream with a terminal event, ended without one, is an error (premature EOF).
        if (meter && !sawTerminal) protocolError = true;
        try {
          settle("ok");
        } catch {
          // The end could not commit: the terminal frame is withheld and the socket destroyed. Earlier frames stand.
          response.destroy();
          return resolve({ type: "streamed" });
        }
        response.end(Buffer.concat([...heldBack, tail]));
        resolve({ type: "streamed" });
      });
      answer.pipe(scan);
    });
  }
}

/** The most quota observations a usage read records (each reserved with its end line). */
const MAX_READ_OBSERVATIONS = 4;

/** Each protocol's own success markers (S §7.1): another protocol's marker proves nothing. Error events end any stream. */
const SUCCESS_MARKERS: Record<"messages" | "responses", ReadonlySet<string>> = {
  messages: new Set(["message_stop"]),
  responses: new Set(["response.completed", "response.incomplete"]),
};
const ERROR_MARKERS = new Set(["error", "response.failed"]);

/**
 * "terminal", "error" (also terminal), or null: from the event's `event:` name or its joined data's top-level `type`, judged
 * by the route's own protocol (its meter). A stream with no meter has no success marker; errors still end it.
 */
export function terminalKind(e: SseEvent, meter: "messages" | "responses" | null): "terminal" | "error" | null {
  let type: unknown;
  try {
    const data: unknown = JSON.parse(e.data);
    type = typeof data === "object" && data !== null && !Array.isArray(data) ? (data as { type?: unknown }).type : undefined;
  } catch {
    // Not JSON: only the event name speaks.
  }
  const names = [e.event, typeof type === "string" ? type : null].filter((n): n is string => n !== null);
  if (names.some((n) => ERROR_MARKERS.has(n))) return "error";
  return meter && names.some((n) => SUCCESS_MARKERS[meter].has(n)) ? "terminal" : null;
}

/** The window a representative claim names in the unified headers: `five_hour` → `5h`, `seven_day…` → `7d…`. */
const claimWindow = (claim: string): string => claim.replace(/^five_hour/, "5h").replace(/^seven_day/, "7d");

/**
 * The reset of the window the 429's representative claim names (S §7.3 "Skip a known limit"). A claim whose window the reply
 * did not report, or reported without a reset, gives no deadline: an ambiguous limit is never skipped on a guess.
 */
export function limitReset(quota: QuotaObservation[] | undefined): number | null {
  const claim = (quota ?? []).find((q) => q.window === "representative-claim")?.class;
  if (!claim) return null;
  const window = (quota ?? []).find((q) => q.window === claimWindow(claim));
  const at = window?.resetAt ? Date.parse(window.resetAt) : NaN;
  return Number.isFinite(at) ? at : null;
}

export type { IncomingHttpHeaders };
