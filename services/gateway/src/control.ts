// The control plane (spec §8.3, addendum §2): one issuer's orchestrator, authenticated by its own bearer on its own path's control
// bind before any lookup. It admits, renews and closes that issuer's runs, reads their receipts, kills its runs and sessions, and
// reads its sessions' status, records and usage. Every run and session route checks the raw ID (400 invalid_id), then that the ID
// carries the authenticated issuer's prefix (403 policy_denied), then a run ID's deadline grammar and expiry, before any lookup;
// what it reads is scoped to the issuer first, and login limits to the providers its billing ceiling names. It cannot restore
// anything: only the owner can, on the admin plane. Where its protection ends: an issuer bearer can admit new sessions within
// that issuer's ceiling, and read every record of its own runs.
import type http from "node:http";
import { ID_PATTERN } from "./ed25519-jwt.ts";
import { Refusal, readBody, sendJson } from "./http.ts";
import type { Journal, KillReason } from "./journal.ts";
import { parseStrictJson } from "./json.ts";
import type { Principal } from "./policy.ts";
import type { ParsedRecord, Records } from "./records.ts";
import { OWNER_READABLE_FIELDS, PRIVATE_FIELDS, type RunRegistry } from "./runs.ts";
import { normalize, type NativeUsage } from "./usage.ts";

/** The reasons a caller may give a kill. Free text never enters the journal or records. */
export const KILL_REASONS = new Set(["operator", "compromise"]);

export interface PageQuery { after: number; through: number | undefined; limit: number }

export function pageQuery(url: URL): PageQuery {
  const num = (name: string, fallback: number | undefined): number | undefined => {
    const raw = url.searchParams.get(name);
    if (raw === null) return fallback;
    if (!/^(0|[1-9][0-9]{0,15})$/.test(raw)) throw new Refusal(400, "invalid_request", `${name} must be a non-negative integer.`);
    return Number(raw);
  };
  for (const name of url.searchParams.keys()) if (!["after", "through", "limit", "issuer", "run", "session", "provider"].includes(name)) throw new Refusal(400, "invalid_request", `Unknown query parameter ${name}.`);
  const limit = num("limit", 100)!;
  if (limit < 1 || limit > 500) throw new Refusal(400, "invalid_request", "limit must be 1–500.");
  return { after: num("after", 0)!, through: num("through", undefined), limit };
}

/**
 * A record line as a query returns it: private fields removed. `includePrivate` (the owner's opt-in only) keeps the fetch URL;
 * the admission digests never leave.
 */
export function projection(record: ParsedRecord, includePrivate = false): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !PRIVATE_FIELDS.has(k) || (includePrivate && OWNER_READABLE_FIELDS.has(k))));
}

/** One page of records matching `filter`, scoped before aggregation, with its continuation and the head. */
export function recordsPage(records: Records, q: PageQuery, filter: (r: ParsedRecord) => boolean, includePrivate = false) {
  const page = records.scan({ after: q.after, ...(q.through === undefined ? {} : { through: q.through }), limit: q.limit, filter });
  return { records: page.records.map((r) => projection(r, includePrivate)), next: page.next, through: page.through, head: page.head };
}

/**
 * One page of the usage view: each attempt end with its native usage, the usage normalized at query time, the returned model
 * (or the requested one when none came back), and each attempt a crash left without an end, shown as `unknown` (S §7.1, §8.2).
 */
export function usagePage(records: Records, q: PageQuery, filter: (r: ParsedRecord) => boolean, orphans: ReadonlySet<string> = new Set()) {
  const counted = (r: ParsedRecord): boolean =>
    ((r.kind === "call" || r.kind === "credential") && r.event === "end") || r.kind === "quota" || ((r.kind === "call" || r.kind === "credential") && r.event === "accept" && typeof r.id === "string" && orphans.has(r.id));
  const page = records.scan({ after: q.after, ...(q.through === undefined ? {} : { through: q.through }), limit: q.limit, filter: (r) => filter(r) && counted(r) });
  return {
    usage: page.records.map((r) => {
      const orphan = r.event === "accept";
      const usage = (r.usage ?? null) as NativeUsage | null;
      return {
        seq: r.seq, t: r.t, iss: r.iss, run: r.run, session: r.session, id: r.id, requestId: r.requestId, kind: r.kind, operation: r.operation, opKind: r.opKind ?? null, provider: r.provider,
        label: r.label, billing: r.billing, model: r.returned_model ?? r.model ?? null, requestedModel: r.model ?? null, result: orphan ? "unknown" : (r.result ?? null),
        usage, normalized: usage ? normalize(usage) : null, quota: r.quota ?? null,
      };
    }),
    next: page.next, through: page.through, head: page.head,
  };
}

export async function jsonBody(request: http.IncomingMessage, optional: boolean): Promise<unknown> {
  const raw = await readBody(request, 65_536, 5_000, AbortSignal.timeout(5_000));
  if (raw.length === 0 && optional) return {};
  try {
    return parseStrictJson(raw, { maxBytes: 65_536, maxDepth: 16 });
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new Refusal(code === "invalid_utf8" ? 400 : 400, code === "invalid_utf8" ? "invalid_utf8" : "invalid_request", "The body is not strict JSON.");
  }
}

/** The fixed reason a kill body names, `operator` when it names none. */
export function killReason(body: unknown): KillReason {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Refusal(400, "invalid_request", "The body must be an object.");
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (k !== "reason") throw new Refusal(400, "invalid_request", `Unknown field ${k}.`);
  if (b.reason === undefined) return "operator";
  if (typeof b.reason !== "string" || !KILL_REASONS.has(b.reason)) throw new Refusal(400, "invalid_request", `reason is one of ${[...KILL_REASONS].join(", ")}.`);
  return b.reason as KillReason;
}

export const idParam = (raw: string, what: string): string => {
  // IDs are never decoded: a percent sign is simply not a valid ID character.
  if (!ID_PATTERN.test(raw)) throw new Refusal(400, "invalid_id", `The ${what} id is not valid.`);
  return raw;
};

export interface ControlOptions {
  runs: RunRegistry;
  journal: Journal;
  records: Records;
  /** The login limits of these providers: `limits:[{provider,label,state,reset_at}]`. */
  limits: (providers: ReadonlySet<string>) => { provider: string; label: string; state: string; reset_at: string | null }[];
}

/** The providers an issuer's billing ceiling names (`subscription:<p>`, `credit:<p>`): the only logins its status shows. */
export const ceilingProviders = (principal: Principal): ReadonlySet<string> => new Set(principal.grants.billing.map((b) => b.split(":")[1]!));

/** Handle one control-plane request for the authenticated issuer `principal`. */
export async function handleControl(o: ControlOptions, principal: Principal, request: http.IncomingMessage, response: http.ServerResponse, url: URL): Promise<void> {
  const iss = principal.iss;
  const method = request.method ?? "";
  const run = /^\/control\/v1\/runs\/([^/]+)(?:\/(receipt|kill))?$/.exec(url.pathname);
  if (run) {
    const action = run[2];
    if (action === undefined && method === "PUT") {
      // The route's own refusals are counted with the registry's (R4); one that reaches `admit` is counted there, once.
      let runId: string;
      let body: unknown;
      try {
        runId = idParam(run[1]!, "run");
        body = await jsonBody(request, false);
      } catch (error) {
        if (error instanceof Refusal) o.runs.countControlRefusal(error);
        throw error;
      }
      return sendJson(response, 200, await o.runs.admit(iss, runId, body));
    }
    const runId = idParam(run[1]!, "run");
    if (action === undefined && method === "DELETE") return sendJson(response, 200, { receipt: await o.runs.close(iss, runId, "delete") });
    if (action === "receipt" && method === "GET") {
      const q = pageQuery(url);
      return sendJson(response, 200, o.runs.receiptPage(iss, runId, q.after, q.limit));
    }
    if (action === "kill" && method === "POST") {
      o.runs.checkId(iss, runId);
      const durable = o.runs.killRun(iss, runId, "issuer", killReason(await jsonBody(request, true)));
      return sendJson(response, durable ? 200 : 503, durable ? { ok: true, killed: true } : { error: { code: "state_unavailable", message: "The kill is in force in memory but could not be made durable." } }, durable ? {} : { "x-blacksand-refusal": "state_unavailable" });
    }
    throw new Refusal(405, "method_not_allowed", "Not a method this route takes.");
  }
  const session = /^\/control\/v1\/sessions\/([^/]+)\/(kill|status|records|usage)$/.exec(url.pathname);
  if (session) {
    const sessionId = o.runs.checkSession(iss, idParam(session[1]!, "session"));
    const action = session[2]!;
    if (action === "kill") {
      if (method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
      const durable = o.runs.killSession(iss, sessionId, "issuer", killReason(await jsonBody(request, true)));
      return sendJson(response, durable ? 200 : 503, durable ? { ok: true, killed: true } : { error: { code: "state_unavailable", message: "The kill is in force in memory but could not be made durable." } }, durable ? {} : { "x-blacksand-refusal": "state_unavailable" });
    }
    if (method !== "GET") throw new Refusal(405, "method_not_allowed", "Use GET.");
    const scoped = (r: ParsedRecord): boolean => r.iss === iss && r.session === sessionId;
    if (action === "status") return sendJson(response, 200, { ...o.journal.status(iss, sessionId), limits: o.limits(ceilingProviders(principal)) });
    const q = pageQuery(url);
    if (action === "records") return sendJson(response, 200, recordsPage(o.records, q, scoped));
    return sendJson(response, 200, usagePage(o.records, q, scoped, o.runs.orphans));
  }
  throw new Refusal(404, "not_found", "Unknown control route.");
}
