// The Blacksand gateway: one Node 26 process per installation. Policy v3 (addendum §2) names its listeners; each physical bind
// serves exactly one plane of one logical path, with its own route table and its own connection, handshake and work budget:
//
//   data     admitted runs of the issuers that name this path: native model operations, POST /mcp, /intranet/…, GET /healthz
//   connect  HTTPS proxy (the cluster floor only): CONNECT, Proxy-Authorization Basic with the run key
//   control  the path's issuers' orchestrator bearers: admit, renew, close, receipts, kills, session reads
//   admin    the owner's bearer: catalogue, records, restore, issuer suspension, grant custody, check now
//
// The bind's path and plane are captured when it is created, so every request is checked against them before anything is
// charged or disclosed: a carrier or bearer of an issuer that does not use this path is refused as if unknown. Every bind refuses
// a browser Origin, coded request bodies and upgrades; TLS is exactly `tls === true`, on TCP and Unix alike, and a TCP bind off
// loopback is TLS. Binds go through listen.ts before any state is read, and serve nothing until the gateway is ready. Management
// bearers are compared as SHA-256 digests in constant time. Startup then verifies the state directory, records and journal,
// rebuilds runs from records and finishes interrupted closes before readiness; it makes no call to any vendor. Where its protection ends: a compromised gateway process holds every login of the installation
// (§0), and a path is only as separate as the connector groups and forwarders that reach its sockets.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { handleAdmin } from "./admin.ts";
import type { FsOps } from "./atomic.ts";
import type { GatewayConfig } from "./config.ts";
import type { Gateway } from "./context.ts";
import { handleControl } from "./control.ts";
import { attachConnect } from "./connect.ts";
import type { RefreshTransport } from "./grants.ts";
import { GrantStore } from "./grants.ts";
import { Refusal, bearerDigestMatch, sendJson, sendRefusal } from "./http.ts";
import { handleIntranet } from "./intranet.ts";
import { handleMcp } from "./mcp.ts";
import { handleGit } from "./git.ts";
import { gitCustody } from "./git-wiring.ts";
import type { MintPost } from "./git-custody.ts";
import { NativeRelay, toRefusal } from "./native.ts";
import { bindHeld, type BindSpec, type BindSystem, type Held } from "./listen.ts";
import { Issuers, snapshotOf, type IssuerPublisher, type IssuerSnapshot } from "./issuers.ts";
import { Fatal } from "./lifecycle.ts";
import type { Bind, GatewayPolicy, Plane, Principal, Route, Standing } from "./policy.ts";
import { RunRegistry } from "./runs.ts";
import type { Run } from "./runs.ts";
import { openState } from "./state.ts";
import { SuspendPublisher } from "./suspend.ts";
import { TokenVerifier } from "./tokens.ts";
import type { FetchJwks } from "./tokens.ts";
import type { AddressRules, Resolve } from "./transport.ts";
import { resolverFor } from "./transport.ts";
import { UpstreamFailure, exchange, readAll } from "./upstream.ts";
import { checkRequestFraming } from "./wire.ts";

export interface StartOptions {
  config: GatewayConfig;
  policy: GatewayPolicy;
  policySha256: string;
  now?: () => number;
  /** Tests replace the policy's resolvers with a stub that answers for loopback stand-ins. */
  resolve?: Resolve;
  /** Tests pass rules with `allowLoopback` so loopback stand-ins can be dialed; the service builds its rules from policy and never sets it. */
  rules?: { public: AddressRules; internal: AddressRules };
  /** Tests give the roots that sign their vendor stand-ins; the service uses the system roots. */
  upstreamCa?: Buffer;
  /** The suspend channel to standing egress for a policy with `standing` (addendum §3 step 4); tests pass a stand-in. */
  publisher?: (standing: Standing, snapshot: IssuerSnapshot) => IssuerPublisher;
  /** Tests replace the forge mint call (the stub App); the service mints through the checked transport. */
  gitPost?: MintPost;
  /** Tests pass storage calls that skip the drive flush (test/fixture.ts unflushedFs); the service uses node:fs. */
  fs?: FsOps;
  /** Tests pass a bind system that skips `/bin/ls` ACL checks (test/fixture.ts noAclSystem); the service uses realSystem. */
  system?: BindSystem;
}

/**
 * The service's suspend channel: suspend.ts's publisher on egress's socket with the policy's pins and timing, replaying the
 * committed snapshot on every connect. Reconnects back off from one heartbeat to one lease.
 */
function suspendChannel(standing: Standing, snapshot: IssuerSnapshot): IssuerPublisher {
  const channel = new SuspendPublisher({
    socket: standing.suspend.socket, volume: standing.volume, policySha256: standing.egressPolicySha256, heartbeatMs: standing.heartbeatMs, ackMs: standing.ackMs,
    snapshot, backoff: { minMs: standing.heartbeatMs, maxMs: standing.leaseMs },
  });
  channel.start();
  return {
    publish: (s) => channel.publish(s),
    ready: () => channel.ready(),
    // suspend.ts drops the stream itself when an ACK is overdue and reconnects with backoff.
    disconnect: () => {},
    close: () => void channel.close(),
  };
}

export interface BoundBind {
  id: string;
  listener: string;
  plane: Plane;
  port: number | null;
  socket: string | null;
}

export interface GatewayServer {
  /** Every bind as bound: its TCP port, or its Unix socket. */
  readonly binds: readonly BoundBind[];
  /** The bound TCP port of `listener`'s `plane` (its only plane when omitted). Throws when there is none. */
  port(listener: string, plane?: Plane): number;
  readonly gw: Gateway;
  /** What the supervisor is told (stdio-v1): ready, or the code it is unavailable with. */
  health(): { ready: boolean; code: string | null };
  close(): Promise<void>;
}

/** The connection budget of each management bind (control, admin), apart from data and from each other. */
const MANAGEMENT_CONNECTIONS = 32;
/** The header a privileged Serve forwarder supplies on its data socket: exactly one, equal to the bind's configured login. */
export const LOGIN_HEADER = "tailscale-user-login";

/** Every address this host holds, as /32 or /128: never dialed (S §6.5 "own addresses"). */
function ownCidrs(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((i) => `${i.address.replace(/%.*$/, "")}/${i.family === "IPv4" ? 32 : 128}`));
}

/** The common guards of every listener: Origin, then the wire framing (coded bodies, transfer codings, repeated types). */
function commonChecks(request: http.IncomingMessage): void {
  if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call the gateway.");
  checkRequestFraming(request.headers, request.rawHeaders);
}

/** Start state failures exit `state_unavailable` (addendum §6 "Fatal startup"): a missing or damaged journal, records or volume. */
const stateFatal = (error: unknown): Fatal => (error instanceof Fatal ? error : new Fatal("state_unavailable", error instanceof Error ? error.message : String(error)));

type Handler = (q: http.IncomingMessage, s: http.ServerResponse) => Promise<void>;

/** Every bind's server, made from the policy and the TLS material alone, before any state exists. */
interface Front {
  specs: BindSpec[];
  /** Every open connection, across binds. */
  sockets: Set<Socket>;
  /** Each bind's handler by bind id, set once the state behind it is open. */
  handlers: Map<string, Handler>;
  /** Refusals the gateway wrote itself, by code. */
  refusals: Map<string, number>;
}

function frontServers(policy: GatewayPolicy, config: GatewayConfig): Front {
  const tlsOptions = config.tls ? { cert: config.tls.cert, key: config.tls.key, minVersion: "TLSv1.2" as const } : null;
  const sockets = new Set<Socket>();
  const handlers = new Map<string, Handler>();
  const refusals = new Map<string, number>();
  /** Count every refusal the gateway writes itself, by code, for the catalogue. */
  const counted = (response: http.ServerResponse): void => {
    response.once("finish", () => {
      const code = response.getHeader("x-blacksand-refusal");
      if (typeof code === "string") refusals.set(code, Math.min(Number.MAX_SAFE_INTEGER, (refusals.get(code) ?? 0) + 1));
    });
  };
  const fail = (response: http.ServerResponse, error: unknown): void => {
    if (response.headersSent) return void response.destroy();
    sendRefusal(response, error instanceof Refusal ? error : toRefusal(error));
  };
  const make = (bind: Bind, limits: { connections: number; perSource: number | null }): http.Server => {
    const options: http.ServerOptions = { requireHostHeader: false, headersTimeout: policy.capacity.headersMs, requestTimeout: policy.capacity.totalMs, keepAliveTimeout: policy.capacity.idleMs, maxHeaderSize: 16_384 };
    // Requests are held until the gateway is ready (bindHeld), by which time every bind has its handler.
    const listener = (request: http.IncomingMessage, response: http.ServerResponse): void => {
      counted(response);
      handlers.get(bind.id)!(request, response).catch((error: unknown) => fail(response, error));
    };
    if (bind.tls && !tlsOptions) throw new Error(`listener ${bind.id} is TLS: BLACKSAND_TLS_CERT_FILE and BLACKSAND_TLS_KEY_FILE are required`);
    // TLS exactly when the policy says so, Unix included (addendum §2); listen.ts checks the server matches.
    const server = bind.tls ? https.createServer({ ...options, ...tlsOptions!, handshakeTimeout: policy.capacity.headersMs }, listener) : http.createServer(options, listener);
    // This bind's own pre-authentication budget: sockets (TLS handshakes included) counted before any request is read.
    server.maxConnections = limits.connections;
    const bySource = new Map<string, number>();
    server.on("connection", (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      if (limits.perSource === null) return;
      // Bound connections by source before authentication; refused connections are closed.
      const source = socket.remoteAddress ?? "";
      const n = (bySource.get(source) ?? 0) + 1;
      if (n > limits.perSource) return void socket.destroy();
      bySource.set(source, n);
      socket.once("close", () => {
        const left = (bySource.get(source) ?? 1) - 1;
        if (left <= 0) bySource.delete(source);
        else bySource.set(source, left);
      });
    });
    // No upgrades, and CONNECT only on a connect bind (attachConnect replaces this there).
    server.on("upgrade", (_request: http.IncomingMessage, socket: Socket) => socket.destroy());
    if (bind.plane !== "connect") server.on("connect", (_request: http.IncomingMessage, socket: Socket) => socket.destroy());
    server.on("clientError", (_error: Error, socket: Socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      else socket.destroy();
    });
    return server;
  };

  const dataLimits = (bind: Bind) => ({ connections: policy.capacity.connections, perSource: "port" in bind.at ? policy.capacity.perSource : null });
  const specs: BindSpec[] = policy.binds.map((bind) => {
    const server = make(bind, bind.plane === "data" || bind.plane === "connect" ? dataLimits(bind) : { connections: MANAGEMENT_CONNECTIONS, perSource: null });
    const at = "socket" in bind.at ? (bind.at.gid === null ? { socket: bind.at.socket, access: "private" as const } : { socket: bind.at.socket, access: "shared" as const, gid: bind.at.gid }) : bind.at;
    return { id: bind.id, server, at, tls: bind.tls };
  });
  return { specs, sockets, handlers, refusals };
}

/**
 * Start the gateway. Bind early, serve late (run fix F1): every bind is made before the state directory, records or journal are
 * read or written, so a second start against a live gateway exits `bind_unsafe` having written no `start` record. Requests are
 * held until the state is verified and every handler is in place; a failure after the bind closes every bind and its socket.
 */
export async function startGateway(o: StartOptions): Promise<GatewayServer> {
  const front = frontServers(o.policy, o.config);
  // The gateway is its sockets' fenced sole binder: an owned stale socket is removed only after a refused connection.
  const held = await bindHeld(front.specs, { soleBinder: true, ...(o.system ? { system: o.system } : {}) });
  let gateway: GatewayServer;
  try {
    gateway = await serveGateway(o, front, held);
  } catch (error) {
    await held.abandon();
    throw error;
  }
  held.open();
  return gateway;
}

/** The state behind the binds, and every handler: run once `held` holds every socket. */
async function serveGateway(o: StartOptions, front: Front, held: Held): Promise<GatewayServer> {
  const { config, policy, policySha256 } = o;
  const now = o.now ?? Date.now;
  let state: ReturnType<typeof openState>;
  try {
    state = openState(config.stateDir, { ...policy.records, now, ...(o.fs ? { fs: o.fs } : {}) });
  } catch (error) {
    throw stateFatal(error);
  }
  const { records, journal } = state;
  // Refuse a clock behind the last record before writing anything dated by it (S §2.2).
  if (now() < records.lastTime) {
    records.close();
    throw new Fatal("state_unavailable", `the clock (${new Date(now()).toISOString()}) is behind the last record (${new Date(records.lastTime).toISOString()}): refusing to start`);
  }
  // Standing egress pins this state's volume (addendum §6 "Offline init only"): another volume is another installation.
  if (policy.standing && policy.standing.volume !== state.volumeId) {
    records.close();
    throw new Fatal("state_unavailable", "the policy's standing volume is not this state directory's volume");
  }
  // The journal's next atomic replacement needs a copy beside it: that space is held back from every record claim.
  const journalFile = path.join(config.stateDir, "journal.jsonl");
  records.holdBack(() => {
    try {
      return 2 * fs.statSync(journalFile).size + 65_536;
    } catch {
      return 65_536;
    }
  });
  records.append({ kind: "start", event: "start", volume: state.volumeId, image: config.imageDigest, policy: policySha256, torn: records.torn ?? null });

  const protectedCidrs = ownCidrs();
  const rules = o.rules ?? {
    public: { private: false, internalCidrs: policy.network.internalCidrs, protectedCidrs },
    internal: { private: true, internalCidrs: policy.network.internalCidrs, protectedCidrs },
  };
  const resolve = o.resolve ?? resolverFor(policy.network.resolver);

  const fetchJwks: FetchJwks = async (url, maxBytes, timeoutMs) => {
    const { response } = await exchange(new URL(url), { method: "GET", headers: { host: new URL(url).host, accept: "application/json", "accept-encoding": "identity" }, body: null, rules: rules.public, resolve, signal: AbortSignal.timeout(timeoutMs), connectMs: timeoutMs, totalMs: timeoutMs, ca: o.upstreamCa });
    if (response.statusCode !== 200 || (response.headers["content-encoding"] ?? "identity") !== "identity") {
      response.destroy();
      throw new Error("jwks_fetch_failed");
    }
    const body = await readAll(response, maxBytes, timeoutMs);
    if (!body) throw new Error("jwks_too_large");
    return body;
  };
  const refresh: RefreshTransport = async (url, r) => {
    try {
      const { response } = await exchange(url, { method: "POST", headers: r.headers, body: r.body, rules: rules.public, resolve, signal: AbortSignal.timeout(r.timeoutMs), connectMs: Math.min(r.timeoutMs, policy.capacity.connectMs), totalMs: r.timeoutMs, ca: o.upstreamCa });
      const body = await readAll(response, r.responseBytes, r.timeoutMs).catch(() => undefined);
      if (body === undefined) return { sent: true, status: response.statusCode ?? null, headers: response.headers, body: null, error: "reset" };
      if (body === null) return { sent: true, status: response.statusCode ?? null, headers: response.headers, body: null, error: "too-large" };
      return { sent: true, status: response.statusCode ?? null, headers: response.headers, body, error: null };
    } catch (error) {
      if (error instanceof UpstreamFailure) return { sent: error.stage === "sent", status: null, headers: {}, body: null, error: error.stage === "unsent" ? "unsent" : error.timeout ? "timeout" : "reset" };
      return { sent: true, status: null, headers: {}, body: null, error: "reset" };
    }
  };

  const verifier = new TokenVerifier(policy.principals, { now, fetch: fetchJwks });
  const usableOperation = (iss: string, op: string): boolean => {
    const route = policy.routes.get(op);
    return route !== undefined && (route.route === "on" || (route.route === "qualify" && policy.qualifyIssuer === iss));
  };
  // The grant store writes through the same ordered record writer as everything else; it is set once runs exists.
  let runs: RunRegistry;
  const grants = GrantStore.open(config.stateDir, policy, { now, write: (r, ordinary) => runs.write(r, ordinary), refresh, ...(o.fs ? { fs: o.fs } : {}) });
  runs = new RunRegistry({ policy, policySha256, imageDigest: config.imageDigest, records, journal, verifier, now, usableOperation, grantsBlocked: () => grants.blocked });
  try {
    grants.assertNoUnfinishedLoosening(records.replay());
    runs.rebuild();
    // A suspended issuer's admissions end here, before any bind exists (addendum §3 step 2).
    await runs.finishInterrupted();
  } catch (error) {
    runs.stop();
    records.close();
    throw stateFatal(error);
  }
  const publisher = policy.standing ? (o.publisher ?? suspendChannel)(policy.standing, snapshotOf(journal)) : null;
  const issuers = new Issuers({ policy, runs, journal, write: (r, ordinary) => runs.write(r, ordinary), publisher });

  const hookTokens = new Map<string, string>();
  for (const hook of policy.hooks.values()) hookTokens.set(hook.id, config.hookTokens.get(hook.tokenEnv)!);
  const gw: Gateway = {
    policy, policySha256, imageDigest: config.imageDigest, runs, issuers, journal, records, grants, now, resolve, rules,
    secrets: { mcpToken: config.mcpToken, hookTokens }, upstreamCa: o.upstreamCa ?? null, readCa: (file) => fs.readFileSync(file),
  };
  const native = new NativeRelay(gw);
  // Git custody (addendum §4): the one module the owner's custody choice changes; null while Git is off.
  const custody = policy.git ? gitCustody(gw, policy.git, config.stateDir, o.gitPost, o.fs) : null;
  gw.git = custody;
  const { refusals } = front;
  let ready = true;
  const healthy = (): boolean => ready && records.healthy && !runs.stateBlocked();
  // Admission waits for standing egress's first acknowledged snapshot (round 1 ruling, A6); the channel replays on connect.
  const standingClosed = (): Refusal | null => (issuers.synced ? null : new Refusal(503, "suspend_unavailable", "Standing egress has not acknowledged the issuer snapshot yet."));
  if (publisher) void issuers.sync().catch(() => undefined);
  // A local low-space warning (no outbound call): health reports degraded and one line records the crossing.
  let lowSpace = false;
  const degraded = (): boolean => {
    const available = records.available();
    const low = Number.isFinite(available) && available < 2 * records.reserveBytes;
    if (low && !lowSpace) {
      try {
        runs.write({ kind: "control", event: "low-space", available, reserve: records.reserveBytes }, false);
      } catch {
        // Health still says degraded.
      }
    }
    lowSpace = low;
    return low;
  };

  /**
   * Admin requests that loosen (addendum §3 step 1): imports, activations, session restores, credential and issuer resumes, and
   * the owner's check. Reads, kills, suspensions and deletions are never held back as loosening.
   */
  const loosening = (method: string, pathname: string): boolean =>
    method !== "GET" && method !== "DELETE" && !/\/(kill|suspend)$/.test(pathname);

  // Routes by exact method and request target (path and query): no route ever matches two operations.
  const nativeRoutes = new Map<string, Route>();
  for (const route of policy.routes.values()) if (route.path !== null) nativeRoutes.set(`${route.method} ${route.path}`, route);
  const nativePaths = new Set([...nativeRoutes.values()].map((r) => r.path));

  /** Serve (addendum §2): the forwarder strips identity headers and supplies exactly one login, on data only. */
  const loginCheck = (request: http.IncomingMessage, login: string): void => {
    const values = request.headersDistinct[LOGIN_HEADER];
    if (!values || values.length !== 1 || values[0] !== login) throw new Refusal(401, "unauthorized", "The forwarded login is missing or not allowed.");
  };

  /**
   * In-flight requests, and requests plus open tunnels across both carriers, are bounded per run (S §6.1 step 1), Git included
   * (round 1 N4). A connection counts for the run from its first request until it closes, keep-alive idle time included. Returns
   * the release for the in-flight slot.
   */
  const occupy = (run: Run, request: http.IncomingMessage): (() => void) => {
    const limits = run.effective!.limits;
    const socket = request.socket;
    const fresh = !run.sockets.has(socket);
    // The caller records the denial once (data below, git.ts in its own refusal path): never here as well (round 2 F4).
    if (run.openRequests >= limits.inflight || (fresh && run.sockets.size + run.openTunnels >= limits.connections)) {
      throw new Refusal(429, "capacity_exceeded", "The run has too much work open.");
    }
    if (fresh) {
      run.sockets.add(socket);
      socket.once("close", () => run.sockets.delete(socket));
    }
    run.openRequests++;
    return () => void (run.openRequests = Math.max(0, run.openRequests - 1));
  };

  const data = (bind: Bind) => async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const target = request.url ?? "/";
    // Git has its own framing rule (one gzip coding on upload-pack) and carrier (Basic run:<key>), checked in git.ts.
    const isGit = target.startsWith("/git/");
    if (!isGit) commonChecks(request);
    if (bind.login !== null) loginCheck(request, bind.login);
    if (target === "/healthz") {
      if (request.method !== "GET") throw new Refusal(405, "method_not_allowed", "Use GET.");
      // The same answer the supervisor gets (health() below): down while standing egress's channel is down (round 2 N3).
      const ok = healthy() && issuers.channelReady();
      return sendJson(response, ok ? 200 : 503, { status: ok ? (degraded() ? "degraded" : "ok") : "unavailable", records: records.healthy ? "ok" : "failed", guards: 1 });
    }
    if (!healthy()) throw new Refusal(503, records.healthy ? "state_unavailable" : "records_unavailable", "The gateway is not serving.");
    const closed = standingClosed();
    if (closed) throw closed;
    if (isGit) {
      if (!custody) throw new Refusal(404, "not_found", "Git is off on this gateway.");
      return handleGit({ gw, custody, path: bind.path!, occupy: (run) => occupy(run, request) }, request, response);
    }
    const isMcp = target === "/mcp";
    const isIntranet = target.startsWith("/intranet/");
    const route = nativeRoutes.get(`${request.method} ${target}`);
    if (!isMcp && !isIntranet && !route) {
      if (nativePaths.has(target)) throw new Refusal(405, "method_not_allowed", "Not a method this route takes.");
      throw new Refusal(404, "not_found", "Route not found.");
    }
    if (isMcp && request.method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
    // Only runs of issuers that name this bind's path resolve here (addendum §2).
    const run = await runs.authenticate({ authorization: request.headersDistinct.authorization, "x-api-key": request.headersDistinct["x-api-key"] }, route?.provider === "anthropic", bind.path!);
    let release: () => void;
    try {
      release = occupy(run, request);
    } catch (error) {
      runs.deny(run, "capacity_exceeded", 429, route?.id ?? null);
      throw error;
    }
    try {
      // An operation the run is not granted (an `off` route included) is charged and refused inside the handler (S §6.1 step 3).
      if (route) return await native.handle(run, route, request, response);
      if (isMcp) return await handleMcp(gw, run, request, response);
      return await handleIntranet(gw, run, request, response);
    } finally {
      release();
    }
  };

  const control = (bind: Bind) => {
    // Only the issuers of this bind's path, and only their digests, are compared here (addendum §2).
    const issuers: Principal[] = [...policy.principals.values()].filter((p) => p.listener === bind.path);
    return async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
      commonChecks(request);
      const which = bearerDigestMatch(request, issuers.map((p) => p.controlSha256));
      if (which === null) throw new Refusal(401, "unauthorized", "The control bearer is missing or wrong.");
      // No blanket health gate: a kill must work while the record sink is failing (S §8.1). Admissions check health themselves.
      const url = new URL(request.url ?? "/", "https://control.invalid");
      if (!url.pathname.startsWith("/control/v1/")) throw new Refusal(404, "not_found", "Unknown control route.");
      // An admission (PUT) waits for standing egress's first snapshot; kills, closes and reads never do.
      const closed = request.method === "PUT" ? standingClosed() : null;
      if (closed) throw closed;
      return handleControl({ runs, journal, records, limits: (providers) => native.limits(providers) }, issuers[which]!, request, response, url);
    };
  };

  const admin = () => async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    commonChecks(request);
    if (bearerDigestMatch(request, [policy.adminSha256]) === null) throw new Refusal(401, "unauthorized", "The admin bearer is missing or wrong.");
    const url = new URL(request.url ?? "/", "https://admin.invalid");
    if (!url.pathname.startsWith("/admin/v1/")) throw new Refusal(404, "not_found", "Unknown admin route.");
    // Reads, kills, suspensions and deletions stay open; a loosening waits for the owner's recovery of blocked state.
    if (loosening(request.method ?? "", url.pathname) && runs.stateBlocked()) throw new Refusal(503, "state_unavailable", "Unfinished loosening or a rolled-back clock: recover the state before changing it.");
    return handleAdmin({ gw, native, refusals }, request, response, url);
  };

  // Every bind's handler, now that the state behind it is open; requests held since the bind reach them at open().
  policy.binds.forEach((bind, i) => {
    if (bind.plane === "data") front.handlers.set(bind.id, data(bind));
    else if (bind.plane === "connect") {
      front.handlers.set(bind.id, async () => {
        throw new Refusal(405, "method_not_allowed", "This listener takes CONNECT only.");
      });
      attachConnect(gw, front.specs[i]!.server as http.Server, bind.path!);
    } else if (bind.plane === "control") front.handlers.set(bind.id, control(bind));
    else front.handlers.set(bind.id, admin());
  });
  const { bound } = held;
  const { sockets } = front;
  const binds: BoundBind[] = bound.map((b, i) => ({ id: b.id, listener: policy.binds[i]!.listener, plane: policy.binds[i]!.plane, port: b.port, socket: b.socket }));

  let closing: Promise<void> | null = null;
  return {
    binds,
    port(listener, plane) {
      const found = binds.find((b) => b.listener === listener && (plane === undefined || b.plane === plane) && b.port !== null);
      if (!found) throw new Error(`no TCP bind for ${listener}${plane ? ` ${plane}` : ""}`);
      return found.port!;
    },
    gw,
    health() {
      if (!records.healthy) return { ready: false, code: "records_unavailable" };
      if (runs.stateBlocked()) return { ready: false, code: "state_unavailable" };
      if (!issuers.channelReady()) return { ready: false, code: "suspend_unavailable" };
      return { ready: true, code: null };
    },
    close() {
      closing ??= (async () => {
        ready = false;
        publisher?.close();
        runs.stop();
        for (const run of runs.runs()) run.cut(new Refusal(503, "state_unavailable", "The gateway is stopping."));
        for (const socket of sockets) socket.destroy();
        // Close every bind and remove the sockets this process bound (only if still the ones it bound).
        await Promise.all(bound.map((b) => b.close().catch(() => undefined)));
        try {
          // Best effort, and never dated before the last line: a rolled-back clock writes no stop.
          if (!runs.clockBehind()) records.append({ kind: "stop", event: "stop", volume: state.volumeId, image: config.imageDigest, policy: policySha256 });
        } catch {
          // A stop line that cannot be written leaves the records as they were; the next start verifies them.
        }
        records.close();
      })();
      return closing;
    },
  };
}
