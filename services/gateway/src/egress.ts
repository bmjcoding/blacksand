// The standing egress role (addendum v2 §1 B3, §3.4–3.5 egress side, §4 fetch egress side, §6): `node src/egress.ts init|serve`.
//
//   egress serve                                       bind, verify its state, then serve CONNECT (and in production suspend + fetch)
//   egress init --volume <id> --policy-sha256 <hex>    offline: the first production watermark in an empty private directory
//
// It runs as `_blacksand-egress` with its own pinned policy (egress-policy.ts) and private state (egress-state.ts), takes exactly
// BLACKSAND_POLICY_FILE, BLACKSAND_POLICY_SHA256 and BLACKSAND_STATE_DIR (lifecycle.ts), and never loads the gateway's policy, state
// or credentials: it imports shared primitives only. Clients reach it over Unix sockets bound with listen.ts (shared 0660 in each
// connector's group); there is no TCP bind, model, admin, HTTP health or agent control endpoint: any request other than CONNECT
// gets 405 `method_not_allowed`.
//
// A CONNECT, in order (each refusal is a status line with `x-blacksand-refusal`, no dial):
//   Origin (403 `origin_forbidden`); credentials, framing bodies or upgrade headers (400 `invalid_request`); the exact `name:port`
//   with matching Host (names.ts, 400 `invalid_request`); production permission (503 `suspend_unavailable` until a snapshot applies
//   on a live channel, 403 `issuer_suspended` on a path any suspended issuer uses); scratch blocked listener (403 `policy_denied`);
//   the log (503 `records_unavailable`); exactly in this listener's list and not excluded (403 `policy_denied`); open work under the
//   global and per-listener caps and accepts under the per-listener rolling-minute cap (429 `capacity_exceeded`); resolve once
//   through the configured resolvers, every answer public, unprotected and off-link (transport.ts, 403 `policy_denied`), DNS through
//   dial within `connectMs` (504 `upstream_timeout`); a synced accept line; each numeric dial rechecked (403 `policy_denied` when an answer stopped being eligible, no further address
//   dialed; 502 `upstream_error` when none connects); then
//   tunnel.ts pumps with `idleMs`, `totalMs` and `tunnelBytes` (head included). The address is polled every second while the tunnel
//   is open; lost eligibility, a suspension of its path, the channel closing or the sink failing cut both ends. The end line is
//   synced at close. Refusals are aggregated by listener and code and written once a minute and at shutdown.
// Where protection ends: tunnels are opaque (no path, upload or tenant constraint on an approved host); caller identity is the
// socket's group; tightening means stop (cutting all), verify the new pins, restart.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type FsOps, realFs } from "./atomic.ts";
import { EgressFetch } from "./egress-fetch.ts";
import { EgressLog, LogFull, type Ticket } from "./egress-log.ts";
import { excluded, loadEgressPolicy, type EgressPolicy } from "./egress-policy.ts";
import { initEgressState, openEgressState, persistWatermark } from "./egress-state.ts";
import { Refusal, sendRefusal } from "./http.ts";
import { Fatal, checkRoleEnv, createLifecycle, fatalCode } from "./lifecycle.ts";
import { BindUnsafe, bindHeld, realSystem, type BindSpec, type BindSystem, type Bound } from "./listen.ts";
import { parseConnectTarget } from "./names.ts";
import { SuspendReceiver } from "./suspend.ts";
import { AddressRefused, type AddressRules, EligibilityWatch, type Resolve, dial, dialFirst, resolveChecked, resolverFor } from "./transport.ts";
import { Tunnel } from "./tunnel.ts";

/** "Poll locally every second while tunnels or fetches are active" (addendum §1 On-link). */
export const INTERFACE_POLL_MS = 1000;
const MINUTE = 60_000;

export interface EgressOptions {
  policy: EgressPolicy;
  policySha256: string;
  stateDir: string;
  /** Readiness transitions, for lifecycle.ts. */
  report?: { ready(listeners: string[]): void; unavailable(code: string): void };
  // Test seams; the service uses the defaults.
  resolve?: Resolve;
  rules?: AddressRules;
  fetchCa?: Buffer;
  /** Tests only: stands in for the host's system trust store (fetch trusts bundled roots plus it, run fix F2). */
  fetchSystemRoots?: () => readonly string[];
  /** Test seam: a dial double (loopback stand-ins listen on ports other than the listed one); it must call transport.ts dial. */
  dial?: typeof dial;
  /** Test seam: the port the fetch stand-in listens on. */
  fetchPort?: number;
  now?: () => number;
  system?: BindSystem;
  fs?: FsOps;
  pollMs?: number;
}

interface Work {
  listener: string;
  abort(refusal: Refusal): void;
}

export interface Egress {
  bound: Bound[];
  /** Production: the suspension channel's receiver. */
  receiver: SuspendReceiver | null;
  fetch: EgressFetch | null;
  /** Open tunnels and pending CONNECTs. */
  readonly work: number;
  close(): Promise<void>;
}

export async function startEgress(o: EgressOptions): Promise<Egress> {
  const { policy } = o;
  const system = o.system ?? realSystem;
  const fsOps = o.fs ?? realFs;
  const now = o.now ?? Date.now;
  if (system.uid() !== policy.uid) throw new BindUnsafe(`egress runs as uid ${policy.uid}, not ${system.uid()}`);
  // Opened only once every socket is bound (run fix F1): see the bind below.
  let log!: EgressLog;
  const rules: AddressRules = o.rules ?? { private: false, internalCidrs: [], protectedCidrs: policy.network.protectedCidrs };
  const resolve = o.resolve ?? resolverFor(policy.network.resolver, { timeoutMs: policy.limits.connectMs });
  const watch = new EligibilityWatch(o.pollMs ?? INTERFACE_POLL_MS);
  const dialer = o.dial ?? dial;
  const works = new Set<Work>();
  const perListener = new Map<string, number>();
  const accepts = new Map<string, number[]>();
  const refusals = new Map<string, Map<string, number>>();
  const sockets = new Set<net.Socket>();
  let closing = false;
  let sinkFailed = false;

  const count = (listener: string, code: string): void => {
    const byCode = refusals.get(listener) ?? new Map<string, number>();
    byCode.set(code, (byCode.get(code) ?? 0) + 1);
    refusals.set(listener, byCode);
  };
  // Each aggregate leaves memory only once written; while retention is full (LogFull) it stays and keeps counting.
  const flushRefusals = (): void => {
    for (const [listener, byCode] of refusals) {
      try {
        log.note("refusals", { listener, counts: Object.fromEntries(byCode) });
      } catch {
        return;
      }
      refusals.delete(listener);
    }
  };
  let flusher: NodeJS.Timeout | undefined;
  const cutAll = (refusal: Refusal): void => {
    for (const w of [...works]) w.abort(refusal);
    fetch?.cutAll(refusal);
  };

  // Production: the receiver owns permission. Scratch: open from the start, blocked listeners from the pinned scratch state.
  let receiver: SuspendReceiver | null = null;
  let fetch: EgressFetch | null = null;
  const blockedListeners = (): Set<string> => {
    if (!receiver) return new Set(policy.scratchState!.blocked);
    return new Set([...receiver.suspended].map((iss) => policy.suspend!.paths.get(iss) ?? null).filter((l): l is string => l !== null));
  };
  const generation = (): number => (receiver ? receiver.generation : policy.scratchState!.generation);
  const permission = (): Refusal | null => {
    if (closing) return new Refusal(503, "state_unavailable", "Egress is stopping.");
    if (sinkFailed || !log.healthy) return new Refusal(503, "records_unavailable", "Egress cannot record.");
    // No room for the next accept: unavailable until tickets end or retention rotates (round 2 F5), a state apart from a failed sink.
    if (!log.hasRoom) return new Refusal(503, "records_unavailable", "Egress's log retention is full.");
    if (receiver && receiver.fenced) return new Refusal(503, "state_unavailable", "Egress state is uncertain.");
    if (receiver && !receiver.open) return new Refusal(503, "suspend_unavailable", "Egress has no live suspension snapshot.");
    return null;
  };
  // The one readiness calculation (addendum §6), used by every transition: ready exactly when permission() admits work, so a failed
  // sink stays unavailable whatever the channel does, until a healthy restart. Only changes are reported.
  let bound: Bound[] = [];
  let reported: string | null = null;
  const reportReadiness = (): void => {
    const state = permission()?.code ?? "ready";
    if (state === reported) return;
    reported = state;
    if (state === "ready") o.report?.ready(bound.map((b) => b.id));
    else o.report?.unavailable(state);
  };
  const connect = async (listener: string, request: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> => {
    const l = policy.listeners.get(listener)!;
    const controller = new AbortController();
    let ticket: Ticket | null = null;
    let host = "";
    let port = 0;
    let started = now();
    let work: Work | null = null;
    let unwatch: (() => void) | null = null;
    const tunnel = new Tunnel(client, policy.limits.tunnelBytes, ({ result, refusal, up, down }) => {
      // A client gone mid-lookup or mid-dial cancels that work, so no accept is synced after its end.
      if (!controller.signal.aborted) controller.abort(new Refusal(499, "cancel", "The client went away."));
      if (work) {
        works.delete(work);
        perListener.set(listener, perListener.get(listener)! - 1);
      }
      unwatch?.();
      if (refusal && !ticket) count(listener, refusal.code);
      if (!ticket) return null;
      try {
        log.end(ticket, { listener, generation: generation(), host, port, up, down, ms: now() - started, result });
      } catch {
        // The sink's failure cuts everything through onFail.
      }
      return null;
    });
    const refuse = (refusal: Refusal): void => tunnel.refuse(refusal);
    try {
      if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not use egress.");
      const h = request.headers;
      if (h["proxy-authorization"] !== undefined || h.authorization !== undefined || h.cookie !== undefined || h["content-length"] !== undefined || h["transfer-encoding"] !== undefined || h.upgrade !== undefined) {
        throw new Refusal(400, "invalid_request", "CONNECT takes no credentials, body or upgrade.");
      }
      const target = parseConnectTarget(request.url ?? "", request.headersDistinct.host);
      if (!target) throw new Refusal(400, "invalid_request", "CONNECT names an exact DNS name and port.");
      ({ host, port } = target);
      const denied = permission();
      if (denied) throw denied;
      if (blockedListeners().has(listener)) throw receiver ? new Refusal(403, "issuer_suspended", "The path's issuer is suspended.") : new Refusal(403, "policy_denied", "This listener is blocked.");
      if (!policy.lists.get(l.list)!.some((d) => d.host === host && d.port === port) || excluded(policy, host)) throw new Refusal(403, "policy_denied", "That destination is not on this listener's list.");
      if (works.size >= policy.limits.connections || (perListener.get(listener) ?? 0) >= policy.limits.perListener) throw new Refusal(429, "capacity_exceeded", "Egress has all the work it may hold.");
      const at = now();
      const recent = (accepts.get(listener) ?? []).filter((t) => t > at - MINUTE);
      accepts.set(listener, recent);
      if (recent.length >= policy.limits.acceptsPerMinute) throw new Refusal(429, "capacity_exceeded", "This listener has accepted all it may this minute.");
      recent.push(at);
      work = { listener, abort: (refusal) => controller.abort(refusal) };
      works.add(work);
      perListener.set(listener, (perListener.get(listener) ?? 0) + 1);
      controller.signal.addEventListener("abort", () => tunnel.close(tunnel.established ? "cut" : "refused", controller.signal.reason as Refusal), { once: true });
      // DNS through dial share one connect bound.
      const budget = setTimeout(() => controller.abort(new Refusal(504, "upstream_timeout", "The destination did not connect in time.")), policy.limits.connectMs);
      let upstream: net.Socket | null = null;
      try {
        let addresses: string[];
        try {
          addresses = await resolveChecked(host, rules, resolve, controller.signal);
        } catch {
          controller.signal.throwIfAborted();
          throw new Refusal(403, "policy_denied", "The destination did not resolve to an allowed address.");
        }
        controller.signal.throwIfAborted();
        try {
          ticket = log.accept({ listener, generation: generation(), host, port });
        } catch (error) {
          throw new Refusal(503, "records_unavailable", error instanceof LogFull ? "Egress's log retention is full." : "Egress cannot record.");
        }
        started = now();
        const dialed = await dialFirst(addresses, port, policy.limits.connectMs, controller.signal, rules, dialer);
        upstream = dialed?.socket ?? null;
        controller.signal.throwIfAborted();
        if (!upstream || !dialed) throw new Refusal(502, "upstream_error", "The destination could not be reached.");
        unwatch = watch.watch(dialed.address, rules, () => controller.abort(new Refusal(403, "policy_denied", "The destination stopped being eligible.")));
      } catch (error) {
        upstream?.destroy();
        if (controller.signal.aborted && controller.signal.reason instanceof Refusal) throw controller.signal.reason;
        throw error instanceof AddressRefused ? new Refusal(403, "policy_denied", "The destination stopped being eligible.") : error;
      } finally {
        clearTimeout(budget);
      }
      tunnel.open(upstream, head, { idleMs: policy.limits.idleMs, lifetimeMs: policy.limits.totalMs, bytes: policy.limits.tunnelBytes });
    } catch (error) {
      refuse(error instanceof Refusal ? error : new Refusal(502, "upstream_error", "The tunnel failed."));
    }
  };

  const track = (server: net.Server): void => {
    server.on("connection", (socket: net.Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
  };
  const standing = (id: string): http.Server => {
    // Node checks header deadlines every connectionsCheckingInterval: at headersMs, a slow sender is cut within twice that.
    const server = http.createServer({ headersTimeout: policy.limits.headersMs, requestTimeout: policy.limits.headersMs, connectionsCheckingInterval: policy.limits.headersMs }, (request, response) => {
      count(id, "method_not_allowed");
      request.resume();
      sendRefusal(response, new Refusal(405, "method_not_allowed", "Egress takes CONNECT only."));
    });
    server.maxConnections = policy.limits.connections;
    server.on("connect", (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
      client.on("error", () => client.destroy());
      void connect(id, request, client, head);
    });
    server.on("upgrade", (_request: http.IncomingMessage, socket: net.Socket) => {
      count(id, "method_not_allowed");
      socket.end("HTTP/1.1 405 method_not_allowed\r\nx-blacksand-refusal: method_not_allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    server.on("clientError", (_error: Error, socket: net.Socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 invalid_request\r\nx-blacksand-refusal: invalid_request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      else socket.destroy();
    });
    track(server);
    return server;
  };

  const specs: BindSpec[] = [...policy.listeners.values()].map((l) => ({ id: l.id, server: standing(l.id), at: { socket: l.socket, access: "shared", gid: l.gid }, tls: false }));
  if (policy.mode === "production") {
    const suspendServer = net.createServer((socket) => receiver!.accept(socket));
    track(suspendServer);
    specs.push({ id: "suspend", server: suspendServer, at: { socket: policy.suspend!.socket, access: "shared", gid: policy.suspend!.gid }, tls: false });
    const fetchServer = http.createServer({ headersTimeout: policy.limits.headersMs, requestTimeout: policy.webFetch!.totalMs + policy.limits.headersMs, connectionsCheckingInterval: policy.limits.headersMs }, (request, response) => void fetch!.handle(request, response));
    fetchServer.on("connect", (_request: http.IncomingMessage, socket: net.Socket) => socket.destroy());
    fetchServer.on("upgrade", (_request: http.IncomingMessage, socket: net.Socket) => socket.destroy());
    track(fetchServer);
    specs.push({ id: "fetch", server: fetchServer, at: { socket: policy.webFetch!.socket, access: "shared", gid: policy.webFetch!.gid }, tls: false });
  }
  // Bind early, serve late (run fix F1): every socket is bound before the watermark, scratch state or log is read or written, so a
  // second start against a live egress exits `bind_unsafe` having opened no segment and evicted nothing. Work waits until ready.
  const binds = await bindHeld(specs, { soleBinder: true, system });
  bound = binds.bound;
  try {
    const watermark = openEgressState(o.stateDir, policy, fsOps);
    try {
      log = EgressLog.open(o.stateDir, { ...policy.log, fs: fsOps, now });
    } catch (error) {
      throw new Fatal("state_unavailable", (error as Error).message);
    }
    flusher = setInterval(flushRefusals, MINUTE);
    flusher.unref();
    if (policy.mode === "production") {
      receiver = new SuspendReceiver({
        config: policy.suspend!, policySha256: o.policySha256, watermark: watermark!,
        persist: (w) => persistWatermark(o.stateDir, w, fsOps),
        hooks: {
          block: (suspended) => {
            const listeners = new Set([...suspended].map((iss) => policy.suspend!.paths.get(iss) ?? null));
            for (const w of [...works]) if (listeners.has(w.listener)) w.abort(new Refusal(403, "issuer_suspended", "The path's issuer is suspended."));
            for (const iss of suspended) fetch?.cancelIssuer(iss);
          },
          state: (open, code) => {
            if (!open) cutAll(new Refusal(503, code ?? "suspend_unavailable", "Egress has no live suspension snapshot."));
            reportReadiness();
          },
        },
      });
      fetch = new EgressFetch({
        policy, config: policy.webFetch!, log, resolve, rules, watch, now, ...(o.fetchCa ? { ca: o.fetchCa } : {}), ...(o.fetchSystemRoots ? { systemRoots: o.fetchSystemRoots } : {}), ...(o.fetchPort ? { port: o.fetchPort } : {}),
        snapshot: () => (receiver!.open && !receiver!.fenced && log.healthy ? { generation: receiver!.generation, suspended: receiver!.suspended } : null),
      });
    }
    log.onChange(() => reportReadiness());
    log.onFail(() => {
      sinkFailed = true;
      cutAll(new Refusal(503, "records_unavailable", "Egress cannot record."));
      reportReadiness();
    });
  } catch (error) {
    clearInterval(flusher);
    log?.close();
    await binds.abandon();
    throw error;
  }
  binds.open();
  reportReadiness();

  let closed: Promise<void> | null = null;
  return {
    bound,
    receiver,
    fetch,
    get work() {
      return works.size;
    },
    close() {
      closed ??= (async () => {
        closing = true;
        clearInterval(flusher);
        receiver?.close();
        cutAll(new Refusal(503, "state_unavailable", "Egress is stopping."));
        for (const socket of sockets) socket.destroy();
        await Promise.all(bound.map((b) => b.close()));
        flushRefusals();
        log.close();
      })();
      return closed;
    },
  };
}

// ---- command line ----

function arg(args: string[], name: string): string {
  const at = args.indexOf(name);
  if (at === -1 || at + 1 >= args.length) throw new Fatal("invalid_config", `${name} is required`);
  return args[at + 1]!;
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  let mode: EgressPolicy["mode"] = "scratch";
  try {
    const env = checkRoleEnv("egress", process.env);
    const { policy, sha256 } = loadEgressPolicy(env.policyFile, env.policySha256);
    mode = policy.mode;
    if (command === "init") {
      if (args.length !== 4) throw new Fatal("invalid_config", "usage: egress init --volume <id> --policy-sha256 <hex>");
      const volume = arg(args, "--volume");
      if (arg(args, "--policy-sha256") !== sha256) throw new Fatal("pin_mismatch", "--policy-sha256 is not the policy's digest");
      const watermark = initEgressState(env.stateDir, policy, volume);
      process.stdout.write(`${JSON.stringify({ event: "initialized", role: "egress", ...watermark })}\n`);
      return;
    }
    if (command !== "serve" || args.length !== 0) throw new Fatal("invalid_config", "usage: egress serve | egress init --volume <id> --policy-sha256 <hex>");
    const life = createLifecycle({ role: "egress", mode });
    // The handler is in place before anything can report ready, so a SIGTERM never meets the default action.
    let egress: Egress | null = null;
    let stopping = false;
    life.onSigterm({ close: async () => ((stopping = true), await egress?.close()), timeoutMs: 10_000 });
    egress = await startEgress({
      policy, policySha256: sha256, stateDir: env.stateDir,
      report: { ready: (listeners) => life.emitReady({ policySha256: sha256, listeners }), unavailable: (code) => life.emitUnavailable({ code }) },
    });
    if (stopping) await egress.close();
  } catch (error) {
    createLifecycle({ role: "egress", mode }).fatal(fatalCode(error));
  }
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(self)) await main(process.argv.slice(2));
