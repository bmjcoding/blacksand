// The control plane: the Kill Switch and the reads of a session's kill state, usage and audit. It takes its own bearer token, which
// no agent holds, so a hijacked run cannot lift its own kill or read another session's audit.
import type http from "node:http";
import type { GatewayAudit } from "./audit.ts";
import { Refusal, checkBearer, readBody, sendJson } from "./http.ts";
import type { KillState } from "./kills.ts";
import { traceIdOf } from "./telemetry.ts";

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;

export interface ControlPlaneOptions {
  controlToken: string;
  kills: KillState;
  audit: GatewayAudit;
  /** Which session a run belongs to, as learned from run tokens, so a run kill sent without a session still lands in the right audit. */
  runSessions: ReadonlyMap<string, string>;
  /** End, as killed, every call in flight that the predicate picks. */
  cut(match: (call: { runId: string; sessionId: string }) => boolean): void;
}

/** `started` is when the request arrived (performance.now()). */
export type ControlPlane = (request: http.IncomingMessage, response: http.ServerResponse, url: URL, started: number) => Promise<void>;

export function createControlPlane(options: ControlPlaneOptions): ControlPlane {
  const { kills, audit } = options;

  return async (request, response, url, started) => {
    if (!checkBearer(options.controlToken, request.headers.authorization)) {
      throw new Refusal(401, "unauthorized", "The control token is missing or wrong.");
    }
    const ms = (): number => Math.max(1, Math.round(performance.now() - started));
    const optionalBody = async (): Promise<Record<string, unknown>> => {
      const raw = await readBody(request, 16_384, AbortSignal.timeout(5_000));
      if (raw.length === 0) return {};
      try {
        const parsed: unknown = JSON.parse(raw.toString("utf8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        // Falls through to the refusal.
      }
      throw new Refusal(400, "invalid_json", "The body must be a JSON object, or empty.");
    };
    // A kill is applied even when its journal write fails, since refusing is the safe direction. The caller is told it is not
    // durable, and reads the session's status for what is in force.
    const notDurable = new Refusal(500, "kill_not_durable", "The kill is in force in this gateway process but could not be written to its journal. Read the session's status.");
    const reasonOf = (body: Record<string, unknown>): string =>
      typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 240) : "Blacksand Kill Switch pulled";
    const idOf = (raw: string, what: string): string => {
      let id = "";
      try {
        id = decodeURIComponent(raw);
      } catch {
        // Falls through to the refusal.
      }
      if (!ID_PATTERN.test(id)) throw new Refusal(400, "invalid_id", `The ${what} id is not valid.`);
      return id;
    };

    const session = /^\/control\/v1\/sessions\/([^/]+)\/(kill|restore|status|usage)$/.exec(url.pathname);
    if (session?.[1] && session[2]) {
      const sessionId = idOf(session[1], "session");
      const action = session[2];
      if (action === "status" || action === "usage") {
        if (request.method !== "GET") throw new Refusal(405, "method_not_allowed", "Use GET.");
        return sendJson(response, 200, action === "status" ? kills.sessionStatus(sessionId) : audit.usage(sessionId));
      }
      if (request.method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
      if (action === "restore") {
        await optionalBody();
        // A restore that cannot be written is not applied: the session stays killed.
        try {
          kills.restoreSession(sessionId);
        } catch {
          throw new Refusal(500, "restore_failed", "The restore could not be written, so the session is still killed.");
        }
        return sendJson(response, 200, { ok: true, killed: false });
      }
      const reason = reasonOf(await optionalBody());
      const durable = kills.killSession(sessionId, reason);
      options.cut((call) => call.sessionId === sessionId);
      audit.record({ runId: "session_kill", sessionId, traceId: traceIdOf(request), mcpMethod: "control/kill", mcpName: `session:${sessionId}`, decision: "killed", reason, durationMs: ms() });
      if (!durable) throw notDurable;
      return sendJson(response, 200, { ok: true, killed: true });
    }

    const run = /^\/control\/v1\/runs\/([^/]+)\/kill$/.exec(url.pathname);
    if (run?.[1]) {
      if (request.method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
      const runId = idOf(run[1], "run");
      const body = await optionalBody();
      const named = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      if (named && !ID_PATTERN.test(named)) throw new Refusal(400, "invalid_id", "The session id is not valid.");
      const sessionId = named || options.runSessions.get(runId) || null;
      const reason = reasonOf(body);
      const durable = kills.killRun(runId, sessionId, reason);
      options.cut((call) => call.runId === runId);
      if (sessionId) audit.record({ runId, sessionId, traceId: traceIdOf(request), mcpMethod: "control/kill", mcpName: `run:${runId}`, decision: "killed", reason, durationMs: ms() });
      if (!durable) throw notDurable;
      return sendJson(response, 200, { ok: true, killed: true });
    }

    if (url.pathname === "/control/v1/audit") {
      if (request.method !== "GET") throw new Refusal(405, "method_not_allowed", "Use GET.");
      const sessionId = url.searchParams.get("sessionId") ?? "";
      if (!ID_PATTERN.test(sessionId)) throw new Refusal(400, "session_required", "The sessionId query parameter is required.");
      return sendJson(response, 200, audit.snapshot(sessionId, kills.sessionStatus(sessionId)));
    }

    throw new Refusal(404, "not_found", "Unknown control route.");
  };
}
