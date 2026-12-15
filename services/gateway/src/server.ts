// The Blacksand gateway: one Node 24 process per installation with four listeners, each with its own route table (spec §1.1).
//
//   data     admitted runs: native model operations, POST /mcp, /intranet/…, and the only public route, GET /healthz
//   connect  HTTPS proxy: CONNECT only, Proxy-Authorization Basic with the run key
//   control  one issuer's orchestrator bearer: admit, renew, close, receipts, kills, session reads
//   admin    the owner's bearer: catalogue, records, restore, grant custody, check now
//
// Every listener refuses a browser Origin, coded request bodies and upgrades. Every non-loopback TCP listener is TLS. Management
// bearers are compared as SHA-256 digests in constant time. Startup verifies the state directory, records and journal, rebuilds
// runs from records and finishes interrupted closes before readiness; it makes no call to any vendor. Where its protection ends:
// a compromised gateway process holds every login of the installation (§0).
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { handleAdmin } from "./admin.ts";
import type { GatewayConfig } from "./config.ts";
import type { Gateway } from "./context.ts";
import { handleControl } from "./control.ts";
import { attachConnect } from "./connect.ts";
import type { RefreshTransport } from "./grants.ts";
import { GrantStore } from "./grants.ts";
import { Refusal, bearerDigestMatch, sendJson, sendRefusal } from "./http.ts";
import { handleIntranet } from "./intranet.ts";
import { handleMcp } from "./mcp.ts";
import { NativeRelay, toRefusal } from "./native.ts";
import type { GatewayPolicy, Listener, Route } from "./policy.ts";
import { RunRegistry } from "./runs.ts";
import type { Run } from "./runs.ts";
import { openState } from "./state.ts";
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
}

export interface GatewayServer {
  readonly ports: { data: number; connect: number; control: number | null; admin: number | null };
  readonly gw: Gateway;
  close(): Promise<void>;
}

/** Numeric gid of a group name from /etc/group, or the name itself when it is numeric. */
function groupId(group: string): number {
  if (/^[0-9]+$/.test(group)) return Number(group);
  for (const line of fs.readFileSync("/etc/group", "utf8").split("\n")) {
    const [name, , gid] = line.split(":");
    if (name === group && gid !== undefined && /^[0-9]+$/.test(gid)) return Number(gid);
  }
  throw new Error(`group ${group} is not known`);
}

/** Every address this host holds, as /32 or /128: never dialed (S §6.5 "own addresses"). */
function ownCidrs(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((i) => `${i.address.replace(/%.*$/, "")}/${i.family === "IPv4" ? 32 : 128}`));
}

/** The common guards of every listener: Origin, then the wire framing (coded bodies, transfer codings, repeated types). */
function commonChecks(request: http.IncomingMessage): void {
  if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call the gateway.");
  checkRequestFraming(request.headers, request.rawHeaders);
}

export async function startGateway(o: StartOptions): Promise<GatewayServer> {
  const { config, policy, policySha256 } = o;
  const now = o.now ?? Date.now;
  const state = openState(config.stateDir, { ...policy.records, now });
  const { records, journal } = state;
  // Refuse a clock behind the last record before writing anything dated by it (S §2.2).
  if (now() < records.lastTime) {
    records.close();
    throw new Error(`the clock (${new Date(now()).toISOString()}) is behind the last record (${new Date(records.lastTime).toISOString()}): refusing to start`);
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
  const grants = GrantStore.open(config.stateDir, policy, { now, write: (r, ordinary) => runs.write(r, ordinary), refresh });
  runs = new RunRegistry({ policy, policySha256, imageDigest: config.imageDigest, records, journal, verifier, now, usableOperation, grantsBlocked: () => grants.blocked });
  grants.assertNoUnfinishedLoosening(records.replay());
  runs.rebuild();
  await runs.finishInterrupted();

  const hookTokens = new Map<string, string>();
  for (const hook of policy.hooks.values()) hookTokens.set(hook.id, config.hookTokens.get(hook.tokenEnv)!);
  const gw: Gateway = {
    policy, policySha256, imageDigest: config.imageDigest, runs, journal, records, grants, now, resolve, rules,
    secrets: { mcpToken: config.mcpToken, hookTokens }, upstreamCa: o.upstreamCa ?? null, readCa: (file) => fs.readFileSync(file),
  };
  const native = new NativeRelay(gw);
  const refusals = new Map<string, number>();
  let ready = true;
  const healthy = (): boolean => ready && records.healthy && !runs.stateBlocked();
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

  // Routes by exact method and request target (path and query): no route ever matches two operations.
  const nativeRoutes = new Map<string, Route>();
  for (const route of policy.routes.values()) if (route.path !== null) nativeRoutes.set(`${route.method} ${route.path}`, route);
  const nativePaths = new Set([...nativeRoutes.values()].map((r) => r.path));

  const data = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    commonChecks(request);
    const target = request.url ?? "/";
    if (target === "/healthz") {
      if (request.method !== "GET") throw new Refusal(405, "method_not_allowed", "Use GET.");
      const ok = healthy();
      return sendJson(response, ok ? 200 : 503, { status: ok ? (degraded() ? "degraded" : "ok") : "unavailable", records: records.healthy ? "ok" : "failed", guards: 1 });
    }
    if (!healthy()) throw new Refusal(503, records.healthy ? "state_unavailable" : "records_unavailable", "The gateway is not serving.");
    const isMcp = target === "/mcp";
    const isIntranet = target.startsWith("/intranet/");
    const route = nativeRoutes.get(`${request.method} ${target}`);
    if (!isMcp && !isIntranet && !route) {
      if (nativePaths.has(target)) throw new Refusal(405, "method_not_allowed", "Not a method this route takes.");
      throw new Refusal(404, "not_found", "Route not found.");
    }
    if (isMcp && request.method !== "POST") throw new Refusal(405, "method_not_allowed", "Use POST.");
    const run = await runs.authenticate({ authorization: request.headersDistinct.authorization, "x-api-key": request.headersDistinct["x-api-key"] }, route?.provider === "anthropic");
    // In-flight requests, and requests plus open tunnels across both carriers, are bounded per run (S §6.1 step 1).
    const limits = run.effective!.limits;
    // A connection counts for the run from its first request until it closes, keep-alive idle time included.
    const socket = request.socket;
    const fresh = !run.sockets.has(socket);
    if (run.openRequests >= limits.inflight || (fresh && run.sockets.size + run.openTunnels >= limits.connections)) {
      runs.deny(run, "capacity_exceeded", 429, route?.id ?? null);
      throw new Refusal(429, "capacity_exceeded", "The run has too much work open.");
    }
    if (fresh) {
      run.sockets.add(socket);
      socket.once("close", () => run.sockets.delete(socket));
    }
    run.openRequests++;
    try {
      // An operation the run is not granted (an `off` route included) is charged and refused inside the handler (S §6.1 step 3).
      if (route) return await native.handle(run, route, request, response);
      if (isMcp) return await handleMcp(gw, run, request, response);
      return await handleIntranet(gw, run, request, response);
    } finally {
      run.openRequests = Math.max(0, run.openRequests - 1);
    }
  };

  const issuers = [...policy.principals.values()];
  const control = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    commonChecks(request);
    const which = bearerDigestMatch(request, issuers.map((p) => p.controlSha256));
    if (which === null) throw new Refusal(401, "unauthorized", "The control bearer is missing or wrong.");
    // No blanket health gate: a kill must work while the record sink is failing (S §8.1). Admissions check health themselves.
    const url = new URL(request.url ?? "/", "https://control.invalid");
    if (!url.pathname.startsWith("/control/v1/")) throw new Refusal(404, "not_found", "Unknown control route.");
    return handleControl({ runs, journal, records, limits: () => native.limits() }, issuers[which]!.iss, request, response, url);
  };

  const admin = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    commonChecks(request);
    const listener = policy.listeners.admin;
    // A Serve socket: its dedicated peer, the configured login and the bearer. Login headers are never trusted elsewhere.
    if ("socket" in listener && listener.allowedAdminLogin !== undefined) {
      const login = request.headersDistinct["tailscale-user-login"];
      if (!login || login.length !== 1 || login[0] !== listener.allowedAdminLogin) throw new Refusal(401, "unauthorized", "The admin login is not allowed.");
    }
    if (bearerDigestMatch(request, [policy.adminSha256]) === null) throw new Refusal(401, "unauthorized", "The admin bearer is missing or wrong.");
    // Kills and reads stay open; anything that loosens or changes custody waits for the owner's recovery of blocked state.
    const loosening = request.method !== "GET" && !/\/kill$/.test(request.url ?? "");
    if (loosening && runs.stateBlocked()) throw new Refusal(503, "state_unavailable", "Unfinished loosening or a rolled-back clock: recover the state before changing it.");
    const url = new URL(request.url ?? "/", "https://admin.invalid");
    if (!url.pathname.startsWith("/admin/v1/")) throw new Refusal(404, "not_found", "Unknown admin route.");
    return handleAdmin({ gw, native, refusals }, request, response, url);
  };

  const tls = config.tls ? { cert: config.tls.cert, key: config.tls.key, minVersion: "TLSv1.2" as const } : null;
  const servers: http.Server[] = [];
  const sockets = new Set<Socket>();
  const make = (l: Listener, handler: (q: http.IncomingMessage, s: http.ServerResponse) => Promise<void>, limits: { connections: number; perSource: number | null }): http.Server => {
    const options: http.ServerOptions = { requireHostHeader: false, headersTimeout: policy.capacity.headersMs, requestTimeout: policy.capacity.totalMs, keepAliveTimeout: policy.capacity.idleMs, maxHeaderSize: 16_384 };
    const listener = (request: http.IncomingMessage, response: http.ServerResponse): void => {
      counted(response);
      handler(request, response).catch((error: unknown) => fail(response, error));
    };
    const server = "port" in l && l.tls ? https.createServer({ ...options, ...tls!, handshakeTimeout: policy.capacity.headersMs }, listener) : http.createServer(options, listener);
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
    // No upgrades, and CONNECT only on the CONNECT listener (attachConnect replaces this there).
    server.on("upgrade", (_request: http.IncomingMessage, socket: Socket) => socket.destroy());
    server.on("clientError", (_error: Error, socket: Socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      else socket.destroy();
    });
    servers.push(server);
    return server;
  };

  const listen = async (server: http.Server, l: Listener): Promise<number | null> => {
    if ("socket" in l) {
      try {
        if (fs.lstatSync(l.socket).isSocket()) fs.unlinkSync(l.socket);
      } catch {
        // Absent: nothing to remove.
      }
      const gid = groupId(l.group);
      // The socket is created owner/group-only: no window in which it is wider than 0660.
      const umask = process.umask(0o117);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(l.socket, () => resolve());
        });
      } finally {
        process.umask(umask);
      }
      fs.chmodSync(l.socket, 0o660);
      fs.chownSync(l.socket, -1, gid);
      return null;
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(l.port, l.host, () => resolve());
    });
    return (server.address() as AddressInfo).port;
  };

  // Control and admin have their own small connection reserves, apart from data.
  const management = { connections: 32, perSource: null };
  const dataServer = make(policy.listeners.data, data, { connections: policy.capacity.connections, perSource: policy.capacity.perSource });
  dataServer.on("connect", (_request: http.IncomingMessage, socket: Socket) => socket.destroy());
  const connectServer = make(policy.listeners.connect, async () => {
    throw new Refusal(405, "method_not_allowed", "This listener takes CONNECT only.");
  }, { connections: policy.capacity.connections, perSource: policy.capacity.perSource });
  attachConnect(gw, connectServer);
  const controlServer = make(policy.listeners.control, control, management);
  const adminServer = make(policy.listeners.admin, admin, management);
  for (const server of [controlServer, adminServer]) server.on("connect", (_request: http.IncomingMessage, socket: Socket) => socket.destroy());

  let ports: GatewayServer["ports"];
  try {
    ports = {
      data: (await listen(dataServer, policy.listeners.data))!,
      connect: (await listen(connectServer, policy.listeners.connect))!,
      control: await listen(controlServer, policy.listeners.control),
      admin: await listen(adminServer, policy.listeners.admin),
    };
  } catch (error) {
    for (const server of servers) server.close();
    runs.stop();
    records.close();
    throw error;
  }

  let closing: Promise<void> | null = null;
  return {
    ports,
    gw,
    close() {
      closing ??= (async () => {
        ready = false;
        runs.stop();
        for (const run of runs.runs()) run.cut(new Refusal(503, "state_unavailable", "The gateway is stopping."));
        for (const socket of sockets) socket.destroy();
        await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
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
