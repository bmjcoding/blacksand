// `/intranet/<endpoint>/<path>[?query]` (S §6.5 bullet 3): a call to a signed intranet endpoint as the run's user, with the latest
// in-memory delegation the runner PUT for that endpoint.
//
// - The target is plain segments only: no "." or ".." segment, no ";", no percent-escape in the path (a server or a proxy in front
//   of it would decode one before routing, so the path it acts on would not be the one checked here). The query is RFC 3986
//   query characters, escapes included, and passes only where the operation allows a query.
// - Exact method, segment template and query permission from the endpoint's operation table; the endpoint granted in the run's
//   effective `intranet`; `intranetCalls` and `calls` charged before the body is read, refusals included.
// - The delegation must name the endpoint's audience and live past now + 5 s at every send. It is never decoded into a record:
//   no subject or token ID is logged.
// - Only the operation's `pass` headers go out and only its `return` headers come back; no cookie or redirect either way.
// - The reply streams back through the response guard (the delegation and the gateway's bearers as the snapshot) and the
//   operation's byte cap; the last chunk waits for the `end` line, which reads `error` for a non-2xx status (the reply passes
//   unchanged). One absolute deadline (`capacity.totalMs` from accept) runs through the body; the idle timer pauses only while
//   the caller has not drained what it was sent.
// Where its protection ends: the gateway routes and bounds; the endpoint verifies the user's identity itself.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { Gateway } from "./context.ts";
import { ASCII_CHARSETS, guarded, headersReflect, scannable } from "./guard.ts";
import { Refusal, readBody, sendRefusal } from "./http.ts";
import { guardSnapshot, refusalOf, resultOf } from "./mcp.ts";
import type { IntranetEndpoint } from "./policy.ts";
import { RecordsUnavailable } from "./records.ts";
import type { Attempt, Run } from "./runs.ts";
import { delegationClaims } from "./runs.ts";
import { exchange } from "./upstream.ts";
import { checkRequestFraming, passHeaders, returnHeaders } from "./wire.ts";

const DELEGATION_MARGIN_MS = 5_000;

// ---- COPIED from proxy.ts:523-552 (6092e20), intranet targets and templates ----
const SEGMENT = "(?!\\.\\.?(?:[/?]|$))[A-Za-z0-9._~!$&'()*+,=:@-]+";
const INTRANET_TARGET = new RegExp(`^/intranet/([a-z][a-z0-9-]{0,30})((?:/${SEGMENT})+/?|/)(?:\\?((?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*))?$`);

/** The endpoint, path and query (null without a "?") an intranet request target names; null unless it has exactly that form. */
export function intranetTarget(target: string): { name: string; path: string; query: string | null } | null {
  const m = INTRANET_TARGET.exec(target);
  return m ? { name: m[1] ?? "", path: m[2] ?? "", query: m[3] ?? null } : null;
}

/** Whether a checked path fits a template: literal segments, `*` one non-empty segment, a last `**` whatever remains; a trailing slash is literal. */
export function matchTemplate(template: string, path: string): boolean {
  const want = template.split("/");
  const got = path.split("/");
  for (const [i, part] of want.entries()) {
    if (part === "**" && i === want.length - 1) return true;
    if (i >= got.length || (part === "*" ? got[i] === "" : part !== got[i])) return false;
  }
  return want.length === got.length;
}
// ---- end of COPIED code ----

/** The backend URL: the endpoint's signed origin and base path, then the checked path and query. Throws if it would leave the origin. */
export function intranetUrl(endpoint: Pick<IntranetEndpoint, "origin" | "basePath">, path: string, query: string | null): URL {
  const url = new URL(`${endpoint.origin}${endpoint.basePath}${path}${query === null ? "" : `?${query}`}`);
  if (url.origin !== endpoint.origin) throw new Refusal(400, "invalid_request", "The target leaves its endpoint.");
  return url;
}

/** The delegation for `endpoint` as it is now, if it is worth sending: its audience, and not expiring within 5 s. */
function currentDelegation(run: Run, endpoint: IntranetEndpoint, nowMs: number): string {
  const jwt = run.delegations.get(endpoint.name);
  if (!jwt) throw new Refusal(403, "policy_denied", "The run holds no delegation for that endpoint.");
  const claims = delegationClaims(jwt);
  if (!claims || !(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(endpoint.audience)) throw new Refusal(403, "policy_denied", "The delegation is not for that endpoint.");
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= nowMs + DELEGATION_MARGIN_MS) throw new Refusal(401, "expired", "The delegation has expired.");
  return jwt;
}

export async function handleIntranet(gw: Gateway, run: Run, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const controller = new AbortController();
  let granted: string | null = null;
  const untrack = run.track({ abort: (reason) => controller.abort(reason), allowed: (e) => granted === null || e.grants.intranet.includes(granted) });
  const gone = (): void => {
    if (!response.writableFinished) controller.abort(new Refusal(499, "cancel", "The caller went away."));
  };
  response.on("close", gone);
  const state: State = { attempt: null, operation: null, started: gw.now(), endFields: {} };
  try {
    await call(gw, run, request, response, controller.signal, state, (name) => (granted = name));
  } catch (error) {
    const refusal = controller.signal.aborted && controller.signal.reason instanceof Refusal ? controller.signal.reason : refusalOf(error);
    try {
      if (state.attempt) state.attempt.end(resultOf(refusal), { ...state.endFields, elapsed_ms: gw.now() - state.started, refusal: refusal.code });
      else if (refusal.status !== 499) gw.runs.deny(run, refusal.code, refusal.status, state.operation);
      if (!response.headersSent && !response.destroyed) sendRefusal(response, refusal);
      else response.destroy();
    } catch {
      if (!response.headersSent && !response.destroyed) sendRefusal(response, new Refusal(503, "records_unavailable", "The gateway cannot record this call."));
      else response.destroy();
    }
  } finally {
    response.off("close", gone);
    untrack();
  }
}

type State = { attempt: Attempt | null; operation: string | null; started: number; endFields: Record<string, unknown> };

async function call(gw: Gateway, run: Run, request: IncomingMessage, response: ServerResponse, signal: AbortSignal, state: State, granted: (name: string) => void): Promise<void> {
  if (!gw.runs.charge(run, "intranetCalls")) throw new Refusal(429, "budget_exhausted", "The run's intranet budget is spent.");
  const target = intranetTarget(request.url ?? "");
  if (!target) throw new Refusal(400, "invalid_request", "The target is /intranet/<endpoint>/<plain segments>[?query].");
  const endpoint = gw.policy.intranet.get(target.name);
  if (!endpoint) throw new Refusal(404, "not_found", "No such intranet endpoint.");
  if (!run.effective!.grants.intranet.includes(endpoint.name)) throw new Refusal(403, "policy_denied", "The run is not granted that endpoint.");
  const operation = endpoint.operations.find((o) => o.method === request.method && matchTemplate(o.path, target.path) && (target.query === null || o.query));
  if (!operation) throw new Refusal(403, "policy_denied", "The endpoint's table has no such operation.");
  state.operation = `intranet.${endpoint.name}.${operation.name}`;
  granted(endpoint.name);
  checkRequestFraming(request.headers, request.rawHeaders);
  const passed = passHeaders(request.headers, operation.pass, { rawHeaders: request.rawHeaders });
  // A declared length over the cap is answered before reading; readBody cuts an undeclared one mid-stream.
  if (Number(request.headers["content-length"] ?? 0) > operation.requestBytes) throw new Refusal(413, "payload_too_large", `The request body is larger than ${operation.requestBytes} bytes.`);
  const body = await readBody(request, operation.requestBytes, gw.policy.capacity.uploadMs, signal);
  if ((operation.method === "GET" || operation.method === "HEAD") && body.length > 0) throw new Refusal(400, "invalid_request", "This operation takes no body.");
  const url = intranetUrl(endpoint, target.path, target.query);

  let delegation = currentDelegation(run, endpoint, gw.now());
  const recheck = (): void => {
    gw.runs.assertLive(run);
    if (!gw.records.healthy) throw new RecordsUnavailable("records are unavailable");
    signal.throwIfAborted();
    if (!run.effective!.grants.intranet.includes(endpoint.name)) throw new Refusal(403, "policy_denied", "A renewal narrowed the run past this endpoint.");
    // The latest delegation at send: a renewal may have replaced it while this call waited.
    delegation = currentDelegation(run, endpoint, gw.now());
  };
  recheck();
  state.attempt = gw.runs.accept(run, "call", { operation: state.operation, opKind: "intranet", endpoint: endpoint.name, op: operation.name }, { inputBytes: body.length, outputTokens: null, model: false });
  state.started = gw.now();
  state.endFields = { status: null, bytes_up: body.length };
  const headers: OutgoingHttpHeaders = { ...passed, host: url.host, "accept-encoding": "identity", "content-length": String(body.length) };
  const ca = gw.upstreamCa ?? (endpoint.caFile === null ? undefined : gw.readCa(endpoint.caFile));
  const { response: answer } = await exchange(url, {
    method: operation.method,
    // Read after `beforeSend`, so the bearer is the delegation that recheck found current.
    get headers() {
      return { ...headers, authorization: `Bearer ${delegation}` };
    },
    body: body.length > 0 ? body : null, rules: endpoint.internal ? gw.rules.internal : gw.rules.public, resolve: gw.resolve, signal, ca,
    connectMs: gw.policy.capacity.connectMs, totalMs: gw.policy.capacity.totalMs, beforeSend: recheck,
  });
  const status = answer.statusCode ?? 502;
  state.endFields = { status, bytes_up: body.length, ttfb_ms: gw.now() - state.started };
  // The snapshot holds the delegation actually sent, and the gateway's own bearers.
  const snapshot = [...new Set([...guardSnapshot(gw, run), delegation])];
  if (status >= 300 && status < 400) throw (answer.destroy(), new Refusal(502, "upstream_error", "The endpoint answered with a redirect."));
  if (!scannable(answer.headers, ASCII_CHARSETS)) throw (answer.destroy(), new Refusal(502, "encoded_response", "The endpoint's reply is coded or in a charset the guard cannot read."));
  const back = { ...returnHeaders(answer.headers, operation.return), "cache-control": "no-store" };
  if (headersReflect(back, snapshot)) throw (answer.destroy(), new Refusal(502, "secret_in_response", "The endpoint's reply headers spell a secret."));
  await relay(gw, state.attempt, answer, response, status, back, snapshot, operation.responseBytes, signal, state);
}

/** Stream the guarded reply: headers with the first released bytes, the last chunk only after the end line commits. Exported for tests. */
export function relay(gw: Gateway, attempt: Attempt, answer: IncomingMessage, response: ServerResponse, status: number, back: OutgoingHttpHeaders, snapshot: readonly string[], maxBytes: number, signal: AbortSignal, state: State): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const scan = guarded(snapshot);
    let received = 0;
    let pending: Buffer | null = null;
    let finished = false;
    const total = setTimeout(() => stop(new Refusal(504, "upstream_timeout", "The endpoint took too long.")), Math.max(1, gw.policy.capacity.totalMs - (gw.now() - state.started)));
    const silent = (): void => stop(new Refusal(504, "upstream_timeout", "The endpoint went silent."));
    let idle: NodeJS.Timeout | undefined = setTimeout(silent, gw.policy.capacity.idleMs);
    const cleanup = (): void => {
      finished = true;
      clearTimeout(total);
      clearTimeout(idle);
      signal.removeEventListener("abort", onAbort);
      answer.destroy();
      scan.destroy();
    };
    // Before the head goes out a refusal is answered (handleIntranet ends the attempt); after it the stream is cut.
    const stop = (failure: Refusal): void => {
      if (finished) return;
      // A cut destroys the upstream reply too (exchange listens on the same signal): the cut's reason is the one that counts.
      const refusal = signal.aborted ? (signal.reason instanceof Refusal ? signal.reason : new Refusal(499, "cancel", "The call was cut.")) : failure;
      cleanup();
      if (!response.headersSent) return reject(refusal);
      try {
        attempt.end(resultOf(refusal), { ...state.endFields, bytes_down: received, elapsed_ms: gw.now() - state.started, refusal: refusal.code });
      } catch {
        // The socket is destroyed either way.
      }
      response.destroy();
      resolve();
    };
    const onAbort = (): void => stop(signal.reason instanceof Refusal ? signal.reason : new Refusal(499, "cancel", "The call was cut."));
    signal.addEventListener("abort", onAbort, { once: true });
    answer.on("data", (chunk: Buffer) => {
      clearTimeout(idle);
      idle = setTimeout(silent, gw.policy.capacity.idleMs);
      received += chunk.length;
      if (received > maxBytes) return stop(new Refusal(502, "upstream_response_too_large", "The endpoint's reply is larger than the operation passes on."));
      scan.write(chunk);
    });
    answer.on("end", () => scan.end());
    answer.on("error", () => stop(new Refusal(502, "upstream_error", "The endpoint's reply was cut.")));
    answer.on("aborted", () => stop(new Refusal(502, "upstream_error", "The endpoint's reply was cut.")));
    scan.on("error", (error) => stop(refusalOf(error)));
    scan.on("data", (chunk: Buffer) => {
      if (!response.headersSent) response.writeHead(status, back);
      if (pending && !response.write(pending)) {
        // The caller is slow, not the endpoint: idle stops until the caller drains; the absolute deadline keeps running.
        answer.pause();
        clearTimeout(idle);
        idle = undefined;
        response.once("drain", () => {
          if (finished) return;
          idle = setTimeout(silent, gw.policy.capacity.idleMs);
          answer.resume();
        });
      }
      pending = chunk;
    });
    scan.on("end", () => {
      if (finished) return;
      cleanup();
      try {
        attempt.end(status >= 200 && status < 300 ? "ok" : "error", { ...state.endFields, bytes_down: received, elapsed_ms: gw.now() - state.started });
      } catch (error) {
        // The end could not commit: the terminal part is withheld. Before the head that is a refusal; after it, a cut.
        if (!response.headersSent) return reject(error);
        response.destroy();
        return resolve();
      }
      if (!response.headersSent) response.writeHead(status, back);
      response.end(pending ?? undefined);
      resolve();
    });
  });
}
