// Guard hooks v1, `post_tool` only (S §6.4 bullets 2–4, Guard §4 with S Appendix A): after a tool's reply has passed the response
// guard and the session taint is durable, each of the tool's hooks sees the parsed-free reply text in order and answers a verdict.
//
// - The registry is the signed policy's `hooks`; each bearer comes from `BLACKSAND_HOOK_<ID>_TOKEN` (gw.secrets.hookTokens).
// - Every request carries `x-blacksand-hook-version: 1`, a fresh local trace ID and a `traceparent` with a new span ID. Caller
//   trace values are never used: ID generation is all this file keeps of the old telemetry.
// - One signal ends a scan: the run's cut (kill, close, expiry, narrowing) or the hook's own timeout. No redirect is followed.
// - The reply is at most 16 KiB of strict JSON: `{version:1, decision, score?, reason?, detector?}`. A finite score in [0,1] and a
//   detector from the hook's approved `detectors` (none listed: none allowed). Anything else is a failure. `reason` is discarded.
// - `audit` records only. `enforce`: allow passes, flag journals a flag and continues, deny journals a flag and blocks
//   (403 guard_response_blocked). On failure, `taint` flags and continues, `closed` refuses (503 guard_unavailable).
// - Each verdict is one synced `guard` record line: parent attempt, trace ID, tool, hook, mode, verdict, optional score and approved
//   detector, failure code, fail mode and effect. No payload, no hook reason. A flag that cannot be made durable blocks the reply.
// - The call whose hook first flags the session writes one `control/flag` line (actor, reason, by, parent attempt), from the
//   space mcp.ts reserved before accept.
// Where its protection ends: a hook can only tighten. It never sees a reply the guard matched, never kills, grants or rewrites,
// and a compromised scanner that answers `allow` leaves the deterministic taint rules as the backstop (Guard §2).
import { randomBytes } from "node:crypto";
import type { Gateway } from "./context.ts";
import { Refusal } from "./http.ts";
import type { FlagReason } from "./journal.ts";
import { parseStrictJson } from "./json.ts";
import type { Hook, Tool } from "./policy.ts";
import type { Claim } from "./records.ts";
import type { Run } from "./runs.ts";
import { exchange, readAll } from "./upstream.ts";

export const HOOK_VERSION = 1;
export const HOOK_REPLY_MAX_BYTES = 16_384;

export const newTraceId = (): string => randomBytes(16).toString("hex");
export const newSpanId = (): string => randomBytes(8).toString("hex");

export type Verdict = "allow" | "flag" | "deny";
/** Why a hook gave no verdict: no answer in time, not reached or cut, a non-2xx status (redirects included), a reply over 16 KiB, a bad reply. */
export type HookFailure = "timeout" | "unavailable" | "status" | "oversize" | "protocol";
export type Effect = "record" | "pass" | "flag" | "block";

export interface HookOutcome {
  verdict: Verdict | null;
  score: number | null;
  detector: string | null;
  failure: HookFailure | null;
}

export interface PostToolInput {
  run: Run;
  toolName: string;
  tool: Tool;
  /** The call's accepted attempt: each guard line names it as the parent. */
  attemptId: string;
  traceId: string;
  /** The guarded reply: what the agent would see. */
  contentType: string;
  text: string;
  /** The call's cut signal (kill, close, expiry, narrowing, caller gone). */
  signal: AbortSignal;
  /** Space reserved before the call was accepted: one guard line per hook and one control/flag line. */
  claim: Claim;
  /** Rechecks authority after each await; throws the refusal that stops the call. */
  recheck: () => void;
}

/** One hook's verdict, or why there is none. Throws only when `signal` (the run's cut) ends the scan. */
export async function callHook(gw: Gateway, hook: Hook, input: Omit<PostToolInput, "claim" | "recheck" | "tool"> & { risk: Tool["risk"]; recheck: () => void }): Promise<HookOutcome> {
  const fail = (failure: HookFailure): HookOutcome => ({ verdict: null, score: null, detector: null, failure });
  const url = new URL(hook.url);
  const body = Buffer.from(JSON.stringify({
    version: HOOK_VERSION, hookId: hook.id, stage: "post_tool", runId: input.run.runId, sessionId: input.run.sessionId, traceId: input.traceId,
    tool: { name: input.toolName, risk: input.risk }, payload: { contentType: input.contentType, text: input.text },
  }));
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Refusal(504, "upstream_timeout", "The hook did not answer in time.")), hook.timeoutMs);
  const signal = AbortSignal.any([input.signal, timeout.signal]);
  try {
    let response;
    try {
      ({ response } = await exchange(url, {
        method: "POST",
        headers: {
          host: url.host, "content-type": "application/json", "content-length": String(body.length), accept: "application/json", "accept-encoding": "identity",
          authorization: `Bearer ${gw.secrets.hookTokens.get(hook.id) ?? ""}`, "x-blacksand-hook-version": String(HOOK_VERSION),
          traceparent: `00-${input.traceId}-${newSpanId()}-01`,
        },
        body, rules: hook.internal ? gw.rules.internal : gw.rules.public, resolve: gw.resolve, signal, internal: hook.internal, ca: gw.upstreamCa ?? undefined,
        connectMs: Math.min(gw.policy.capacity.connectMs, hook.timeoutMs), totalMs: hook.timeoutMs, beforeSend: input.recheck,
      }));
    } catch (error) {
      input.signal.throwIfAborted();
      if (timeout.signal.aborted || (error instanceof Error && "timeout" in error && error.timeout === true)) return fail("timeout");
      if (error instanceof Refusal) throw error; // the recheck before send refused the run
      return fail("unavailable");
    }
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      response.destroy();
      return fail("status");
    }
    if (Number(response.headers["content-length"] ?? 0) > HOOK_REPLY_MAX_BYTES) {
      response.destroy();
      return fail("oversize");
    }
    let reply: Buffer | null;
    const cut = (): void => void response.destroy();
    signal.addEventListener("abort", cut, { once: true });
    try {
      reply = await readAll(response, HOOK_REPLY_MAX_BYTES, hook.timeoutMs);
    } catch (error) {
      input.signal.throwIfAborted();
      return fail(timeout.signal.aborted || (error instanceof Error && "timeout" in error && error.timeout === true) ? "timeout" : "unavailable");
    } finally {
      signal.removeEventListener("abort", cut);
    }
    input.signal.throwIfAborted();
    if (timeout.signal.aborted) return fail("timeout");
    if (reply === null) return fail("oversize");
    return parseVerdict(reply, hook) ?? fail("protocol");
  } finally {
    clearTimeout(timer);
  }
}

/** The verdict a hook reply carries, or null when the reply breaks the v1 wire rules. */
export function parseVerdict(reply: Buffer, hook: Pick<Hook, "detectors">): HookOutcome | null {
  let value: unknown;
  try {
    value = parseStrictJson(reply, { maxBytes: HOOK_REPLY_MAX_BYTES, maxDepth: 1 });
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some((k) => !["version", "decision", "score", "reason", "detector"].includes(k))) return null;
  if (v.version !== HOOK_VERSION) return null;
  if (v.decision !== "allow" && v.decision !== "flag" && v.decision !== "deny") return null;
  if (v.score !== undefined && (typeof v.score !== "number" || !Number.isFinite(v.score) || v.score < 0 || v.score > 1)) return null;
  if (v.reason !== undefined && typeof v.reason !== "string") return null;
  if (v.detector !== undefined && (typeof v.detector !== "string" || !hook.detectors.includes(v.detector))) return null;
  return { verdict: v.decision, score: v.score === undefined ? null : v.score, detector: v.detector === undefined ? null : (v.detector as string), failure: null };
}

/** What a mode and fail mode make of one outcome (S §6.4 bullet 3, Guard §4.3). */
export function effectOf(hook: Pick<Hook, "mode" | "failMode">, outcome: HookOutcome): { effect: Effect; flag: FlagReason | null } {
  if (hook.mode === "audit") return { effect: "record", flag: null };
  if (outcome.failure !== null) return hook.failMode === "taint" ? { effect: "flag", flag: "hook_failure" } : { effect: "block", flag: null };
  if (outcome.verdict === "flag") return { effect: "flag", flag: "hook_flag" };
  if (outcome.verdict === "deny") return { effect: "block", flag: "hook_deny" };
  return { effect: "pass", flag: null };
}

/**
 * Run the tool's `postHooks` serially. Journals flags and syncs one guard line per hook as each verdict arrives. Returns the
 * refusal that blocks the reply, or null to release it; returns early at the first block. Whether this call flagged the session
 * is reported so the caller can tell its own restriction from a concurrent one.
 */
export async function postHooks(gw: Gateway, input: PostToolInput): Promise<{ blocked: Refusal | null; flagged: boolean }> {
  const { run } = input;
  let flagged = false;
  for (const id of input.tool.postHooks) {
    const hook = gw.policy.hooks.get(id)!;
    const outcome = await callHook(gw, hook, { ...input, risk: input.tool.risk });
    input.recheck();
    const { effect, flag } = effectOf(hook, outcome);
    if (flag) {
      const by = `${input.toolName}:${hook.id}`;
      // Tightening applies in memory even when the write fails; the reply is then withheld.
      const result = gw.journal.flag(run.iss, run.sessionId, by, flag);
      if (result.added) {
        flagged = true;
        gw.runs.write({ kind: "control", event: "flag", iss: run.iss, run: run.runId, session: run.sessionId, parent: input.attemptId, actor: "gateway", reason: flag, by }, false);
        input.claim.use(1);
      }
      if (!result.durable) return { blocked: new Refusal(503, "taint_not_durable", "The session flag could not be made durable."), flagged };
    }
    gw.runs.write({
      kind: "guard", event: "post_tool", iss: run.iss, run: run.runId, session: run.sessionId, parent: input.attemptId, trace: input.traceId, tool: input.toolName,
      hook: hook.id, mode: hook.mode, verdict: outcome.verdict, ...(outcome.score === null ? {} : { score: outcome.score }),
      ...(outcome.detector === null ? {} : { detector: outcome.detector }), failure: outcome.failure, failMode: hook.failMode, effect,
    }, false);
    input.claim.use(1);
    if (effect === "block") {
      return { blocked: outcome.failure === null ? new Refusal(403, "guard_response_blocked", "A guard hook blocked the tool's reply.") : new Refusal(503, "guard_unavailable", "A guard hook failed and fails closed."), flagged };
    }
  }
  return { blocked: null, flagged };
}
