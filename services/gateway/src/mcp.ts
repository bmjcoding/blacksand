// POST /mcp (S §6.4, §6.1, Guard §3 with S Appendix A): one MCP 2026-07-28 request from an admitted run, held to the protocol, the
// tool policy and the run's grant, carried to the signed tools server, and its reply guarded, tainted and hooked before release.
//
// Order for every request (server.ts has authenticated the run and refused browser Origins):
//  1. charge `calls` before the body is read, refusals included;
//  2. strict JSON (duplicate keys refused), the protocol's header-to-body checks, a string or safe-integer id;
//  3. `tools/call` only: policy `effect: allow` and the run's effective `allowedTools`, then flagged and tainted restrictions;
//  4. reserve a guard line per hook and one `control` line per possible transition (taint, flag), sync `accept`, recheck, send a
//     rebuilt `{jsonrpc,id,method,params}` (never the caller's bytes);
//  5. buffer at most 1 MiB of JSON or SSE, upstream errors included, through the response guard as it arrives;
//  6. an untrusted tool's reply durably taints the session before any hook; the call that makes the transition writes one
//     `control/taint` line linked to its attempt; then the hooks (hooks.ts);
//  7. recheck authority and restrictions made concurrently by other calls; sync `end` (`error` for a non-2xx status or a
//     JSON-RPC error, the reply itself unchanged); release.
// `tools/list` and `server/discover` neither taint nor run hooks (Guard §1 non-goal: description poisoning).
// Where its protection ends: the guard catches a tools server reflecting a credential it was sent, not one it encodes on purpose;
// taint is only as right as each tool's signed `outputTrust`.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { Gateway } from "./context.ts";
import { guarded, isTokenEchoed, scannable } from "./guard.ts";
import { postHooks, newTraceId, newSpanId } from "./hooks.ts";
import { Refusal, readBody, sendJson, sendRefusal } from "./http.ts";
import { JsonError, parseStrictJson } from "./json.ts";
import type { JsonRpcId } from "./mcp-protocol.ts";
import { MCP_ERROR, MCP_PROTOCOL_VERSION, jsonRpcErrorBody, validateMcpRequest } from "./mcp-protocol.ts";
import { toRefusal } from "./native.ts";
import { WEB_FETCH, type Tool } from "./policy.ts";
import type { Claim } from "./records.ts";
import { RecordsUnavailable } from "./records.ts";
import type { Attempt, Result, Run } from "./runs.ts";
import { UpstreamFailure, exchange } from "./upstream.ts";
import { localToolsList, mergedToolsList, webFetchCall } from "./web-fetch.ts";

const MCP_METHODS = new Set(["tools/call", "tools/list", "server/discover"]);
export const MCP_REQUEST_MAX_BYTES = 262_144;
export const MCP_RESPONSE_MAX_BYTES = 1_048_576;
const SSE = /^text\/event-stream\b/i;
const JSON_TYPE = /^application\/json\b/i;

/** The secrets an MCP, hook or intranet dispatch guards against (S §6.3): the MCP bearer, every hook bearer, the run's delegations. Never run keys. */
export function guardSnapshot(gw: Gateway, run: Run): string[] {
  return [gw.secrets.mcpToken, ...gw.secrets.hookTokens.values(), ...run.delegations.values()].filter((s): s is string => typeof s === "string" && s.length > 0);
}

/** The terminal result a refusal ends an accepted attempt with. */
export function resultOf(refusal: Refusal): Result {
  if (refusal.code === "run_killed") return "killed";
  if (refusal.status === 499 || refusal.code === "run_unknown" || refusal.code === "expired" || refusal.code === "policy_denied") return "cancel";
  if (refusal.code === "upstream_timeout") return "timeout";
  if (refusal.code === "upstream_response_too_large" || refusal.code === "budget_exhausted") return "limit";
  return "error";
}

/** Map anything thrown on an MCP, hook or intranet path to the refusal a caller reads. */
export function refusalOf(error: unknown): Refusal {
  if (isTokenEchoed(error)) return new Refusal(502, "secret_in_response", "The upstream's reply spelled a secret the gateway holds.");
  if (error instanceof UpstreamFailure) return error.timeout ? new Refusal(504, "upstream_timeout", "The upstream did not answer in time.") : new Refusal(502, "upstream_error", "The upstream could not be reached.");
  return toRefusal(error);
}

/**
 * Read a whole reply through the response guard: at most `maxBytes` as received, `idleMs` between chunks, until `deadline` (from
 * gw.now()). Throws a Refusal: secret_in_response, upstream_response_too_large, upstream_timeout, upstream_error, or the cut's.
 */
export function collectGuarded(answer: IncomingMessage, snapshot: readonly string[], o: { maxBytes: number; idleMs: number; totalMs: number; signal: AbortSignal }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const scan = guarded(snapshot);
    const out: Buffer[] = [];
    let received = 0;
    let done = false;
    const finish = (failure: Refusal | null): void => {
      if (done) return;
      done = true;
      // A cut destroys the upstream reply too (exchange listens on the same signal): the cut's reason is the one that counts.
      const error = o.signal.aborted ? (o.signal.reason instanceof Refusal ? o.signal.reason : new Refusal(499, "cancel", "The call was cut.")) : failure;
      clearTimeout(idle);
      clearTimeout(total);
      o.signal.removeEventListener("abort", onAbort);
      if (error) {
        answer.destroy();
        scan.destroy();
        reject(error);
      } else resolve(Buffer.concat(out));
    };
    const timedOut = (): void => finish(new Refusal(504, "upstream_timeout", "The upstream went silent."));
    let idle = setTimeout(timedOut, o.idleMs);
    const total = setTimeout(timedOut, o.totalMs);
    const onAbort = (): void => finish(o.signal.reason instanceof Refusal ? o.signal.reason : new Refusal(499, "cancel", "The call was cut."));
    if (o.signal.aborted) return onAbort();
    o.signal.addEventListener("abort", onAbort, { once: true });
    answer.on("data", (chunk: Buffer) => {
      clearTimeout(idle);
      idle = setTimeout(timedOut, o.idleMs);
      received += chunk.length;
      if (received > o.maxBytes) return finish(new Refusal(502, "upstream_response_too_large", "The upstream's reply is larger than the gateway passes on."));
      scan.write(chunk);
    });
    answer.on("end", () => scan.end());
    answer.on("error", () => finish(new Refusal(502, "upstream_error", "The upstream's reply was cut.")));
    answer.on("aborted", () => finish(new Refusal(502, "upstream_error", "The upstream's reply was cut.")));
    scan.on("data", (chunk: Buffer) => out.push(chunk));
    scan.on("error", (error) => finish(refusalOf(error)));
    scan.on("end", () => finish(null));
  });
}

export async function handleMcp(gw: Gateway, run: Run, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const controller = new AbortController();
  let toolName: string | null = null;
  const untrack = run.track({ abort: (reason) => controller.abort(reason), allowed: (e) => toolName === null || e.grants.allowedTools.includes(toolName) });
  const gone = (): void => {
    if (!response.writableFinished) controller.abort(new Refusal(499, "cancel", "The caller went away."));
  };
  response.on("close", gone);
  const state: McpState = { attempt: null, operation: null, claim: null, started: gw.now(), endFields: {} };
  try {
    await mcpCall(gw, run, request, response, controller.signal, state, (name) => (toolName = name));
  } catch (error) {
    const refusal = controller.signal.aborted && controller.signal.reason instanceof Refusal ? controller.signal.reason : refusalOf(error);
    try {
      if (state.attempt) state.attempt.end(resultOf(refusal), { ...state.endFields, elapsed_ms: gw.now() - state.started, refusal: refusal.code });
      else if (refusal.status !== 499) gw.runs.deny(run, refusal.code, refusal.status, state.operation);
      if (!response.headersSent && !response.destroyed) sendRefusal(response, refusal);
    } catch {
      // The required line could not be written: the refusal becomes records_unavailable, never a silent pass.
      if (!response.headersSent && !response.destroyed) sendRefusal(response, new Refusal(503, "records_unavailable", "The gateway cannot record this call."));
      else response.destroy();
    }
  } finally {
    state.claim?.release();
    response.off("close", gone);
    untrack();
  }
}

export type McpState = { attempt: Attempt | null; operation: string | null; claim: Claim | null; started: number; endFields: Record<string, unknown> };

async function mcpCall(gw: Gateway, run: Run, request: IncomingMessage, response: ServerResponse, signal: AbortSignal, state: McpState, named: (tool: string) => void): Promise<void> {
  // S §6.1 step 3: every request to /mcp counts, whatever it asks for and whether or not it is well formed, or answered at all.
  if (!gw.runs.charge(run, null)) throw new Refusal(429, "budget_exhausted", "The run's call budget is spent.");
  const mcp = gw.policy.mcp;
  // A local-only surface (web_fetch with no upstream) still answers; nothing else does without a tools server.
  if (!mcp && !gw.policy.webFetch) throw new Refusal(404, "not_found", "This gateway fronts no tools server.");
  // A declared length over the cap is answered before reading; readBody cuts an undeclared one mid-stream.
  if (Number(request.headers["content-length"] ?? 0) > MCP_REQUEST_MAX_BYTES) throw new Refusal(413, "payload_too_large", `The request body is larger than ${MCP_REQUEST_MAX_BYTES} bytes.`);
  const raw = await readBody(request, MCP_REQUEST_MAX_BYTES, gw.policy.capacity.uploadMs, signal);

  // A protocol error is answered in JSON-RPC, as the specification asks of a server that reads the body. It is still a first denial.
  const rpcError = (status: number, id: JsonRpcId | null, code: number, message: string, refusal: string, data?: unknown): void => {
    gw.runs.deny(run, refusal, status, state.operation);
    sendJson(response, status, jsonRpcErrorBody(id, { code, message, ...(data === undefined ? {} : { data }) }), { "x-blacksand-refusal": refusal });
  };
  let body: unknown;
  try {
    body = parseStrictJson(raw, { maxBytes: MCP_REQUEST_MAX_BYTES, maxDepth: 64 });
  } catch (error) {
    return rpcError(400, null, MCP_ERROR.parse, "Parse error", error instanceof JsonError && error.code === "invalid_utf8" ? "invalid_utf8" : "mcp_invalid_request");
  }
  const checked = validateMcpRequest(request.headers, body);
  if (!checked.ok) return rpcError(checked.status, checked.id, checked.error.code, checked.error.message, "mcp_invalid_request", checked.error.data);
  const { id, method, name, params } = checked.request;
  if (!MCP_METHODS.has(method)) return rpcError(404, id, MCP_ERROR.methodNotFound, "Method not found", "mcp_method_not_found");
  state.operation = `mcp.${method}`;

  let tool: Tool | null = null;
  if (method === "tools/call") {
    const toolName = name!;
    const rule = gw.policy.tools.get(toolName);
    // Policy allow and the run's grant come first: a refused tool never reaches the upstream or a hook (Guard §1).
    if (rule?.effect !== "allow" || !run.effective!.grants.allowedTools.includes(toolName)) throw new Refusal(403, "tool_denied", "The run may not call that tool.");
    tool = rule;
    named(toolName);
    restricted(gw, run, tool, { taint: false, flag: false });
    // The local tool is never forwarded (addendum §4): it goes to standing egress's fetch channel.
    if (toolName === WEB_FETCH) return webFetchCall(gw, run, { id, params, tool }, response, signal, state);
  }
  if (method === "tools/list" && !mcp) return localToolsList(gw, run, id, params, response, state);
  if (!mcp) throw new Refusal(404, "not_found", "This gateway fronts no tools server.");
  const toolName = name;

  const recheck = (): void => {
    gw.runs.assertLive(run);
    if (!gw.records.healthy) throw new RecordsUnavailable("records are unavailable");
    signal.throwIfAborted();
    if (tool && !run.effective!.grants.allowedTools.includes(toolName!)) throw new Refusal(403, "policy_denied", "A renewal narrowed the run past this tool.");
  };
  recheck();
  const out = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  // One guard line per hook, a control/taint line for an untrusted tool and one control/flag line when any hook may flag: a
  // transition can always be recorded once the call is accepted.
  const hookCount = tool?.postHooks.length ?? 0;
  const lines = hookCount + (tool?.outputTrust === "untrusted" ? 1 : 0) + (hookCount > 0 ? 1 : 0);
  if (lines > 0) {
    state.claim = gw.records.claim(lines);
    if (!state.claim) throw new RecordsUnavailable("records are at their reserve");
  }
  state.attempt = gw.runs.accept(run, "call", { operation: state.operation, opKind: "mcp", ...(tool ? { tool: toolName } : {}) }, { inputBytes: out.length, outputTokens: null, model: false });
  state.started = gw.now();
  state.endFields = { status: null, bytes_up: out.length };

  const url = new URL(mcp.url);
  const headers: OutgoingHttpHeaders = {
    host: url.host, "content-type": "application/json", "content-length": String(out.length), accept: "application/json, text/event-stream",
    "accept-encoding": "identity", "mcp-protocol-version": MCP_PROTOCOL_VERSION, "mcp-method": method,
    // A fresh local trace: caller trace values are never forwarded.
    traceparent: `00-${newTraceId()}-${newSpanId()}-01`,
  };
  // Mcp-Name (already checked equal to the body) and Mcp-Param-* travel as sent: the tools server validates them against the body too.
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === "string" && /^[\x20-\x7e]{0,1024}$/.test(value) && (key === "mcp-name" || key.startsWith("mcp-param-"))) headers[key] = value;
  }
  if (mcp.bearer && gw.secrets.mcpToken) headers.authorization = `Bearer ${gw.secrets.mcpToken}`;
  // The snapshot is taken at dispatch and held until the last byte, whatever rotates meanwhile.
  const snapshot = guardSnapshot(gw, run);
  const { response: answer } = await exchange(url, {
    method: "POST", headers, body: out, rules: mcp.internal ? gw.rules.internal : gw.rules.public, resolve: gw.resolve, signal, internal: mcp.internal,
    ca: gw.upstreamCa ?? undefined, connectMs: Math.min(gw.policy.capacity.connectMs, mcp.timeoutMs), totalMs: mcp.timeoutMs, beforeSend: recheck,
  });
  const status = answer.statusCode ?? 502;
  state.endFields = { status, bytes_up: out.length, ttfb_ms: gw.now() - state.started };
  const contentType = String(answer.headers["content-type"] ?? "");
  if (status >= 300 && status < 400) throw (answer.destroy(), new Refusal(502, "upstream_error", "The tools server answered with a redirect."));
  if (!scannable(answer.headers, ["utf-8"])) throw (answer.destroy(), new Refusal(502, "encoded_response", "The tools server's reply is coded or not UTF-8."));
  const sse = SSE.test(contentType);
  if (!sse && !JSON_TYPE.test(contentType)) throw (answer.destroy(), new Refusal(502, "upstream_error", "The tools server's reply is neither JSON nor an event stream."));
  const collected = await collectGuarded(answer, snapshot, { maxBytes: MCP_RESPONSE_MAX_BYTES, idleMs: gw.policy.capacity.idleMs, totalMs: Math.max(1, mcp.timeoutMs - (gw.now() - state.started)), signal });
  state.endFields = { ...state.endFields, bytes_down: collected.length };
  recheck();
  // tools/list is rebuilt (addendum §4): checked, filtered to the run's grant, the local tool added once on the first page.
  if (method === "tools/list" && status >= 200 && status < 300) {
    const rebuilt = mergedToolsList(gw, run, id, params, collected, sse);
    state.attempt.end(rpcFailed(rebuilt, false) ? "error" : "ok", { ...state.endFields, elapsed_ms: gw.now() - state.started });
    if (response.destroyed) return;
    return sendJson(response, 200, rebuilt.toString("utf8"));
  }
  const reply = collected;

  return finishToolReply(gw, run, tool, toolName, state as McpState & { attempt: Attempt }, { reply, sse, status }, response, signal, recheck);
}

/**
 * The end of every tools/call (upstream or local) once its reply is in hand (S §6.4 steps 6–7): an untrusted tool's reply durably
 * taints the session before any hook, then the hooks, then the concurrent-restriction recheck, the synced `end`, and release.
 */
export async function finishToolReply(gw: Gateway, run: Run, tool: Tool | null, toolName: string | null, state: McpState & { attempt: Attempt }, out: { reply: Buffer; sse: boolean; status: number }, response: ServerResponse, signal: AbortSignal, recheck: () => void): Promise<void> {
  const { reply, sse, status } = out;
  const own = { taint: false, flag: false };
  if (tool && reply.length > 0) {
    // Taint before any hook, so a hook failure or an allow still leaves the session tainted. An error body is upstream text too.
    if (tool.outputTrust === "untrusted") {
      const taint = gw.journal.taint(run.iss, run.sessionId, toolName!);
      own.taint = taint.added;
      if (taint.added) {
        gw.runs.write({ kind: "control", event: "taint", iss: run.iss, run: run.runId, session: run.sessionId, parent: state.attempt.id, actor: "gateway", reason: "untrusted_output", by: toolName! }, false);
        state.claim!.use(1);
      }
      if (!taint.durable) throw new Refusal(503, "taint_not_durable", "The session taint could not be made durable.");
    }
    if (tool.postHooks.length > 0) {
      const traceId = newTraceId();
      const { blocked, flagged } = await postHooks(gw, {
        run, toolName: toolName!, tool, attemptId: state.attempt.id, traceId, contentType: sse ? "text/event-stream" : "application/json",
        text: reply.toString("utf8"), signal, claim: state.claim!, recheck,
      });
      own.flag = flagged;
      if (blocked) throw blocked;
    }
    // Restrictions another call made while this one was out apply before release; this call's own do not block it.
    recheck();
    restricted(gw, run, tool, own);
  }
  state.attempt.end(status >= 200 && status < 300 && !rpcFailed(reply, sse) ? "ok" : "error", { ...state.endFields, elapsed_ms: gw.now() - state.started });
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": sse ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8", "cache-control": "no-store", "content-length": String(reply.length) });
  response.end(reply);
}

/**
 * Whether a buffered tools-server reply is a JSON-RPC error (S §6.1 step 6: an error is never recorded as success): the JSON body,
 * or any SSE `data` that parses to a response with an `error` member. A reply that does not parse is an error too. The reply the
 * caller gets is unchanged; only the recorded result reads it.
 */
export function rpcFailed(reply: Buffer, sse: boolean): boolean {
  const failed = (text: string): boolean => {
    try {
      const value: unknown = JSON.parse(text);
      return typeof value !== "object" || value === null || Object.hasOwn(value, "error");
    } catch {
      return true;
    }
  };
  if (!sse) return failed(reply.toString("utf8"));
  // Each event's data lines joined by newlines, as an SSE reader does.
  const events = reply.toString("utf8").replace(/\r\n?/g, "\n").split("\n\n");
  return events.some((event) => {
    const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    return data.length > 0 && failed(data.join("\n"));
  });
}

/** Flagged, then tainted (Guard §3.3 steps 2–3). `own` names the restrictions this call made itself, which do not refuse it. */
export function restricted(gw: Gateway, run: Run, tool: Tool, own: { taint: boolean; flag: boolean }): void {
  const status = gw.journal.status(run.iss, run.sessionId);
  if (status.flagged && tool.whenFlagged === "deny" && !own.flag) throw new Refusal(403, "tool_denied_flagged", "The session is flagged; this tool is refused.");
  if (status.tainted && tool.whenTainted === "deny" && !own.taint) throw new Refusal(403, "tool_denied_tainted", "The session is tainted; this tool is refused.");
}
