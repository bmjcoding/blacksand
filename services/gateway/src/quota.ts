// Quota reads (spec §7.2 (b) and (c)). A usage reply is never passed through: only its typed quota fields are rebuilt, in the
// vendor's own shape, so the CLI still reads it; balances unrelated to quota, identity, keys, history and free text are dropped,
// on errors too. (b) is a CLI's own read on a qualified, separately granted operation. (c) is the owner's "check now": off for
// every provider unless a signed commit enables it after that exact read qualifies, admin press only, current access without a
// refresh, one in flight per login, exactly one GET, no retries. Neither runs on a timer, a page load or an inference canary.
// Where its protection ends: the projection is only as right as the §9 capture of each reply's shape [U].
import { randomBytes } from "node:crypto";
import type { Gateway } from "./context.ts";
import { reflects, scannable } from "./guard.ts";
import { Refusal } from "./http.ts";
import type { Provider, Route } from "./policy.ts";
import { UpstreamFailure, exchange, readAll } from "./upstream.ts";
import type { QuotaObservation } from "./usage.ts";
import { addHeaders } from "./wire.ts";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const rfc3339 = (v: unknown): string | null => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)) ? v : null);

/** Codex `wham/usage`: the rate-limit windows only (used percent, window length, reset), in the vendor's shape. */
function codexUsage(body: unknown, observedAt: string, nowMs: number): { reply: Json; observations: QuotaObservation[] } {
  const rate = isObject(body) && isObject(body.rate_limit) ? body.rate_limit : {};
  const reply: Json = { rate_limit: {} };
  const observations: QuotaObservation[] = [];
  for (const name of ["primary_window", "secondary_window"]) {
    const w = rate[name];
    if (!isObject(w)) continue;
    const used = num(w.used_percent);
    const seconds = num(w.limit_window_seconds);
    const after = num(w.reset_after_seconds);
    const resetAt = num(w.reset_at);
    (reply.rate_limit as Json)[name] = { used_percent: used, limit_window_seconds: seconds, reset_after_seconds: after, reset_at: resetAt };
    observations.push({
      mode: "read", source: "codex-usage", window: name, status: used !== null && used >= 100 ? "exhausted" : "window", value: used, unit: "percent", durationSeconds: seconds,
      resetRaw: resetAt !== null ? String(resetAt) : after !== null ? String(after) : null, resetUnit: resetAt !== null ? "epoch-seconds" : after !== null ? "seconds-after" : null,
      resetAt: resetAt !== null ? new Date(resetAt * 1000).toISOString() : after !== null ? new Date(nowMs + after * 1000).toISOString() : null, retrySeconds: null, class: null, observedAt,
    });
  }
  return { reply, observations };
}

/** Grok `/v1/billing?format=credits`: `config.creditUsagePercent` and `currentPeriod.{type,start,end}` (RFC 3339), nothing else. */
function grokBilling(body: unknown, observedAt: string): { reply: Json; observations: QuotaObservation[] } {
  const b = isObject(body) ? body : {};
  const percent = isObject(b.config) ? num(b.config.creditUsagePercent) : null;
  const period = isObject(b.currentPeriod) ? b.currentPeriod : {};
  const type = typeof period.type === "string" && /^[A-Za-z_]{1,32}$/.test(period.type) ? period.type : null;
  const start = rfc3339(period.start);
  const end = rfc3339(period.end);
  return {
    reply: { config: { creditUsagePercent: percent }, currentPeriod: { type, start, end } },
    observations: [{ mode: "read", source: "grok-billing", window: type ?? "period", status: percent !== null && percent >= 100 ? "exhausted" : "credit", value: percent, unit: "percent", durationSeconds: null, resetRaw: end, resetUnit: end ? "rfc3339" : null, resetAt: end ? new Date(end).toISOString() : null, retrySeconds: null, class: null, observedAt }],
  };
}

/** Rebuild a usage reply into its typed projection. An error reply keeps only a bounded error type. */
export function projectUsage(projection: Route["shape"]["projection"], status: number, body: unknown, observedAt: string, nowMs: number): { reply: Json; observations: QuotaObservation[] } {
  if (status < 200 || status >= 300) {
    const type = isObject(body) && isObject(body.error) && typeof body.error.type === "string" && /^[a-z_]{1,64}$/.test(body.error.type) ? body.error.type : "upstream_error";
    return { reply: { error: { type } }, observations: [] };
  }
  if (projection === "codex-usage") return codexUsage(body, observedAt, nowMs);
  if (projection === "grok-billing") return grokBilling(body, observedAt);
  return { reply: {}, observations: [] };
}

/** The most observations a projection yields (Codex: two windows; Grok: one period), each reserved with the check. */
const MAX_CHECK_OBSERVATIONS = 4;

/** One owner "check now" per login at a time, per gateway instance. */
const busyByGateway = new WeakMap<Gateway, Set<string>>();

/** POST /admin/v1/providers/:p/credentials/:label/quota-check. Zero upstream calls on any local refusal; exactly one GET otherwise. */
export async function ownerCheck(gw: Gateway, provider: Provider, label: string): Promise<{ quota: Json; observations: QuotaObservation[] }> {
  const config = gw.policy.providers.get(provider);
  if (!config?.quotaCheck.enabled || !config.quotaCheck.operation) throw new Refusal(403, "policy_denied", "The owner check is off for this provider.");
  const route = gw.policy.routes.get(config.quotaCheck.operation)!;
  if (!config.credentials.some((c) => c.label === label && c.kind === route.kind)) throw new Refusal(404, "not_found", "No such login.");
  const key = `${provider}/${label}`;
  let busy = busyByGateway.get(gw);
  if (!busy) busyByGateway.set(gw, (busy = new Set()));
  if (busy.has(key)) throw new Refusal(409, "check_busy", "A check for this login is already in flight.");
  const lease = gw.grants.currentWithoutRefresh(provider, label);
  if (!lease) throw new Refusal(503, "credential_needs_owner", "The login has no usable current access without a refresh.");
  const userAgent = gw.grants.userAgent(provider);
  const url = new URL(route.url);
  const headers = addHeaders(route.add, { ...(lease.bearer ? { grantBearer: lease.bearer } : {}), ...(lease.accountId ? { grantAccountId: lease.accountId } : {}), authority: url.host, bodyBytes: 0, lastCliUserAgent: userAgent });
  busy.add(key);
  const id = `a${randomBytes(8).toString("hex")}`;
  const base = { provider, label, generation: lease.generation, operation: route.id, id };
  try {
    // The end and every projected observation are reserved with the accept, so the check always settles (S §8.2).
    gw.runs.write({ kind: "credential", event: "accept", ...base, action: "quota-check", actor: "owner", linkedLines: MAX_CHECK_OBSERVATIONS });
    const started = gw.now();
    let status: number | null = null;
    try {
      const { response, destroy } = await exchange(url, { method: "GET", headers, body: null, rules: gw.rules.public, resolve: gw.resolve, signal: AbortSignal.timeout(gw.policy.capacity.totalMs + 1_000), connectMs: gw.policy.capacity.connectMs, totalMs: gw.policy.capacity.totalMs, ca: gw.upstreamCa ?? undefined });
      status = response.statusCode ?? 502;
      if (!scannable(response.headers, ["utf-8"]) || (status >= 300 && status < 400)) {
        destroy();
        throw new Refusal(502, "encoded_response", "The vendor's reply cannot be read.");
      }
      const body = await readAll(response, route.responseBytes, gw.policy.capacity.idleMs, Math.max(1, gw.policy.capacity.totalMs - (gw.now() - started)));
      if (body === null) throw new Refusal(502, "upstream_response_too_large", "The vendor's reply is too large.");
      // Every secret the gateway holds, not only this login's (S §6.3), on the raw reply and on the rebuilt projection.
      const snapshot = [gw.secrets.mcpToken, ...gw.secrets.hookTokens.values(), ...lease.secrets].filter((x): x is string => typeof x === "string" && x.length > 0);
      if (reflects(body.toString("latin1"), snapshot)) throw new Refusal(502, "secret_in_response", "The vendor's reply spells a secret.");
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        // No typed fields.
      }
      const observedAt = new Date(gw.now()).toISOString();
      const { reply, observations } = projectUsage(route.shape.projection, status, parsed, observedAt, gw.now());
      if (reflects(JSON.stringify(reply), snapshot)) throw new Refusal(502, "secret_in_response", "The rebuilt projection spells a secret.");
      for (const o of observations.slice(0, MAX_CHECK_OBSERVATIONS)) gw.runs.write({ kind: "quota", event: "observation", provider, label, generation: lease.generation, id, quota: { ...o, mode: "check" } }, false);
      gw.runs.write({ kind: "credential", event: "end", ...base, action: "quota-check", result: status >= 200 && status < 300 ? "ok" : "error", status, elapsed_ms: gw.now() - started }, false);
      return { quota: reply, observations: observations.map((o) => ({ ...o, mode: "check" as const })) };
    } catch (error) {
      gw.runs.write({ kind: "credential", event: "end", ...base, action: "quota-check", result: error instanceof UpstreamFailure && error.timeout ? "timeout" : "error", status }, false);
      throw error instanceof Refusal ? error : error instanceof UpstreamFailure ? new Refusal(error.timeout ? 504 : 502, error.timeout ? "upstream_timeout" : "upstream_error", "The vendor could not be reached.") : error;
    }
  } finally {
    busy.delete(key);
  }
}
