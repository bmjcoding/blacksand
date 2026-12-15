// The standing egress policy (addendum v2 §1, §3 production fragment, §4 webFetch; fixture `listeners`, `lists`, `scratchState`,
// `egress`, `modes`): the one loader for the `egress` role, which never reads the gateway's policy, state or credentials.
//
// Shape (strict keys at every level, `version: 1`):
//   mode          "scratch" | "production"
//   uid           the numeric uid egress runs as (`_blacksand-egress`)
//   listeners     { id: { socket, gid, caller, list } }  Unix CONNECT only; absolute socket path, numeric connector gid
//   lists         { name: [{ host, port }] }             exact DNS names (names.ts) and ports; every list used, no entry twice
//   scratchState  scratch only: { version: 1, scope: "scratch", generation ≥ 1, blocked: [listener id…] } (sorted, unique)
//   suspend       production only: { socket, gid, volume, heartbeatMs < ackMs < leaseMs, paths: { issuer: listener id | null } }
//   webFetch      production only: { socket, gid, urlBytes, responseBytes, perRunPerMinute, perIssuerPerMinute, inflight, totalMs }
//   network       { resolver: [IP or IP:port…] (≥1), protectedCidrs: [CIDR…], excludedHosts: [DNS name…] }
//   limits        { connections, perListener ≤ connections, acceptsPerMinute, headersMs, connectMs, idleMs, totalMs, tunnelBytes }
//   log           { segmentBytes, segments ≥ 2 }
// Rules: listener, suspend and fetch ids, socket paths and connector gids are each unique; a listener whose caller is `build` is
// scratch only (image construction); in production every listener is some issuer's path, so a suspension can reach it; scratch
// blocked ids are listener ids; no list entry is an excluded host or under one. No defaults: every field is required.
//
// Where protection ends: this checks the file. Whether the sockets may be bound safely is listen.ts's, whether a target resolves
// to an eligible address transport.ts's. The policy's digest is pinned outside it (BLACKSAND_POLICY_SHA256).
import { createHash } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import { ID_PATTERN } from "./ed25519-jwt.ts";
import { JsonError, parseStrictJson } from "./json.ts";
import { Fatal } from "./lifecycle.ts";
import { checkSocketPathAnywhere } from "./listen.ts";
import { isDnsName, isPort } from "./names.ts";
import { cidrLists } from "./transport.ts";

export interface StandingListener {
  id: string;
  socket: string;
  gid: number;
  caller: string;
  list: string;
}

export interface Destination {
  host: string;
  port: number;
}

export interface SuspendConfig {
  socket: string;
  gid: number;
  volume: string;
  heartbeatMs: number;
  ackMs: number;
  leaseMs: number;
  /** Issuer id → the standing listener it uses, or null for no standing access. */
  paths: Map<string, string | null>;
}

export interface WebFetchConfig {
  socket: string;
  gid: number;
  urlBytes: number;
  responseBytes: number;
  perRunPerMinute: number;
  perIssuerPerMinute: number;
  inflight: number;
  totalMs: number;
}

export interface ScratchState {
  version: 1;
  scope: "scratch";
  generation: number;
  blocked: string[];
}

export interface EgressLimits {
  connections: number;
  perListener: number;
  acceptsPerMinute: number;
  headersMs: number;
  connectMs: number;
  idleMs: number;
  totalMs: number;
  tunnelBytes: number;
}

export interface EgressPolicy {
  version: 1;
  mode: "scratch" | "production";
  uid: number;
  listeners: Map<string, StandingListener>;
  lists: Map<string, Destination[]>;
  scratchState: ScratchState | null;
  suspend: SuspendConfig | null;
  webFetch: WebFetchConfig | null;
  network: { resolver: string[]; protectedCidrs: string[]; excludedHosts: string[] };
  limits: EgressLimits;
  log: { segmentBytes: number; segments: number };
}

/** An invalid egress policy: the role exits 1 `invalid_config`. */
export class EgressPolicyError extends Fatal {
  constructor(at: string, message: string) {
    super("invalid_config", `${at}: ${message}`);
  }
}

type Json = Record<string, unknown>;

const fail = (at: string, message: string): never => {
  throw new EgressPolicyError(at, message);
};
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function shape(value: unknown, at: string, keys: readonly string[]): Json {
  if (!isObject(value)) return fail(at, "must be an object");
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${at}.${key}`, "is not a known key");
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(`${at}.${key}`, "is required");
  return value;
}

const positive = (v: unknown, at: string): number => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : fail(at, "must be a positive integer"));
const numericId = (v: unknown, at: string): number => (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) < 2 ** 32 ? (v as number) : fail(at, "must be a numeric id"));
const LOCAL_ID = /^[a-z][a-z0-9-]{0,31}$/;
const VOLUME = /^[0-9a-f]{64}$/;

function socketPath(v: unknown, at: string): string {
  if (typeof v !== "string" || /[\0-\x1f\x7f]/.test(v)) return fail(at, "must be an absolute, normalized path");
  // listen.ts's own path rules, offline: absolute, normalized, in a leaf, within every supported platform's `sun_path`.
  try {
    checkSocketPathAnywhere(v);
  } catch (error) {
    fail(at, (error as Error).message);
  }
  return v;
}

function array(v: unknown, at: string): unknown[] {
  return Array.isArray(v) ? v : fail(at, "must be an array");
}

function resolverEntry(v: unknown, at: string): string {
  if (typeof v !== "string") return fail(at, "must be an IP address, optionally with :port");
  const bracketed = /^\[([0-9a-f:]+)\]:([1-9][0-9]{0,4})$/.exec(v);
  const withPort = /^([0-9.]+):([1-9][0-9]{0,4})$/.exec(v);
  const host = bracketed?.[1] ?? withPort?.[1] ?? v;
  const port = bracketed?.[2] ?? withPort?.[2];
  if (isIP(host) === 0 || (port !== undefined && !isPort(Number(port)))) fail(at, "must be an IP address, optionally with :port");
  return v as string;
}

/** Parse an egress policy's bytes. Throws EgressPolicyError (`invalid_config`). */
export function parseEgressPolicy(bytes: Buffer): EgressPolicy {
  let top: unknown;
  try {
    top = parseStrictJson(bytes, { maxBytes: 1 << 20, maxDepth: 8 });
  } catch (error) {
    return fail("policy", error instanceof JsonError ? error.message : "is not JSON");
  }
  const t = isObject(top) ? top : fail("policy", "must be an object");
  const mode = t.mode === "scratch" || t.mode === "production" ? t.mode : fail("mode", 'must be "scratch" or "production"');
  const keys = ["version", "mode", "uid", "listeners", "lists", "network", "limits", "log", ...(mode === "scratch" ? ["scratchState"] : ["suspend", "webFetch"])];
  shape(t, "policy", keys);
  if (t.version !== 1) fail("version", "must be 1");
  const uid = numericId(t.uid, "uid");

  const sockets = new Set<string>();
  const gids = new Set<number>();
  const claim = (socket: string, gid: number, at: string): void => {
    if (sockets.has(socket)) fail(`${at}.socket`, "is used twice");
    if (gids.has(gid)) fail(`${at}.gid`, "is used twice: each connector has its own group");
    sockets.add(socket);
    gids.add(gid);
  };

  const network = shape(t.network, "network", ["resolver", "protectedCidrs", "excludedHosts"]);
  const resolver = array(network.resolver, "network.resolver").map((r, i) => resolverEntry(r, `network.resolver[${i}]`));
  if (resolver.length === 0) fail("network.resolver", "needs at least one resolver");
  const protectedCidrs = array(network.protectedCidrs, "network.protectedCidrs").map((c, i) => (typeof c === "string" ? c : fail(`network.protectedCidrs[${i}]`, "must be a CIDR")));
  try {
    cidrLists(protectedCidrs);
  } catch (error) {
    fail("network.protectedCidrs", (error as Error).message);
  }
  const excludedHosts = array(network.excludedHosts, "network.excludedHosts").map((h, i) => (isDnsName(h) ? h : fail(`network.excludedHosts[${i}]`, "must be a DNS name")));

  const listRaw = isObject(t.lists) ? t.lists : fail("lists", "must be an object");
  const lists = new Map<string, Destination[]>();
  for (const [name, entries] of Object.entries(listRaw)) {
    if (!LOCAL_ID.test(name)) fail(`lists.${name}`, "is not a valid list name");
    const seen = new Set<string>();
    lists.set(name, array(entries, `lists.${name}`).map((entry, i) => {
      const at = `lists.${name}[${i}]`;
      const e = shape(entry, at, ["host", "port"]);
      if (!isDnsName(e.host)) fail(`${at}.host`, "must be a canonical DNS name");
      if (!isPort(e.port)) fail(`${at}.port`, "must be a port");
      const host = e.host as string;
      if (excludedHosts.some((x) => host === x || host.endsWith(`.${x}`))) fail(`${at}.host`, "is an excluded host");
      const key = `${host}:${e.port as number}`;
      if (seen.has(key)) fail(at, "appears twice");
      seen.add(key);
      return { host, port: e.port as number };
    }));
  }

  const listenerRaw = isObject(t.listeners) ? t.listeners : fail("listeners", "must be an object");
  if (Object.keys(listenerRaw).length === 0) fail("listeners", "needs at least one listener");
  const listeners = new Map<string, StandingListener>();
  const used = new Set<string>();
  for (const [id, entry] of Object.entries(listenerRaw)) {
    const at = `listeners.${id}`;
    if (!LOCAL_ID.test(id)) fail(at, "is not a valid listener id");
    const e = shape(entry, at, ["socket", "gid", "caller", "list"]);
    const socket = socketPath(e.socket, `${at}.socket`);
    const gid = numericId(e.gid, `${at}.gid`);
    const caller = typeof e.caller === "string" && LOCAL_ID.test(e.caller) ? e.caller : fail(`${at}.caller`, "must be a caller id");
    if (caller === "build" && mode !== "scratch") fail(`${at}.caller`, "the build forwarder is scratch image construction only");
    const list = typeof e.list === "string" && lists.has(e.list) ? e.list : fail(`${at}.list`, "must name a list");
    claim(socket, gid, at);
    used.add(list);
    listeners.set(id, { id, socket, gid, caller, list });
  }
  for (const name of lists.keys()) if (!used.has(name)) fail(`lists.${name}`, "is not used by any listener");

  let scratchState: ScratchState | null = null;
  let suspend: SuspendConfig | null = null;
  let webFetch: WebFetchConfig | null = null;
  if (mode === "scratch") {
    const s = shape(t.scratchState, "scratchState", ["version", "scope", "generation", "blocked"]);
    if (s.version !== 1) fail("scratchState.version", "must be 1");
    if (s.scope !== "scratch") fail("scratchState.scope", 'must be "scratch"');
    const blocked = array(s.blocked, "scratchState.blocked").map((b, i) => (typeof b === "string" && listeners.has(b) ? b : fail(`scratchState.blocked[${i}]`, "must be a listener id")));
    if (blocked.join("\n") !== [...new Set(blocked)].sort().join("\n")) fail("scratchState.blocked", "must be sorted and unique");
    scratchState = { version: 1, scope: "scratch", generation: positive(s.generation, "scratchState.generation"), blocked };
  } else {
    const s = shape(t.suspend, "suspend", ["socket", "gid", "volume", "heartbeatMs", "ackMs", "leaseMs", "paths"]);
    const socket = socketPath(s.socket, "suspend.socket");
    const gid = numericId(s.gid, "suspend.gid");
    claim(socket, gid, "suspend");
    const volume = typeof s.volume === "string" && VOLUME.test(s.volume) ? s.volume : fail("suspend.volume", "must be 64 lowercase hex digits");
    const heartbeatMs = positive(s.heartbeatMs, "suspend.heartbeatMs");
    const ackMs = positive(s.ackMs, "suspend.ackMs");
    const leaseMs = positive(s.leaseMs, "suspend.leaseMs");
    if (!(heartbeatMs < ackMs && ackMs < leaseMs)) fail("suspend", "needs heartbeatMs < ackMs < leaseMs");
    const pathRaw = isObject(s.paths) ? s.paths : fail("suspend.paths", "must be an object");
    const paths = new Map<string, string | null>();
    for (const [iss, target] of Object.entries(pathRaw)) {
      if (!ID_PATTERN.test(iss)) fail(`suspend.paths.${iss}`, "is not a valid issuer id");
      if (target !== null && !(typeof target === "string" && listeners.has(target))) fail(`suspend.paths.${iss}`, "must be a listener id or null");
      paths.set(iss, target as string | null);
    }
    if (paths.size === 0) fail("suspend.paths", "must name every issuer");
    for (const id of listeners.keys()) if (![...paths.values()].includes(id)) fail(`listeners.${id}`, "is no issuer's path, so no suspension could reach it");
    suspend = { socket, gid, volume, heartbeatMs, ackMs, leaseMs, paths };
    const w = shape(t.webFetch, "webFetch", ["socket", "gid", "urlBytes", "responseBytes", "perRunPerMinute", "perIssuerPerMinute", "inflight", "totalMs"]);
    const fetchSocket = socketPath(w.socket, "webFetch.socket");
    const fetchGid = numericId(w.gid, "webFetch.gid");
    claim(fetchSocket, fetchGid, "webFetch");
    webFetch = {
      socket: fetchSocket, gid: fetchGid, urlBytes: positive(w.urlBytes, "webFetch.urlBytes"), responseBytes: positive(w.responseBytes, "webFetch.responseBytes"),
      perRunPerMinute: positive(w.perRunPerMinute, "webFetch.perRunPerMinute"), perIssuerPerMinute: positive(w.perIssuerPerMinute, "webFetch.perIssuerPerMinute"),
      inflight: positive(w.inflight, "webFetch.inflight"), totalMs: positive(w.totalMs, "webFetch.totalMs"),
    };
  }

  const l = shape(t.limits, "limits", ["connections", "perListener", "acceptsPerMinute", "headersMs", "connectMs", "idleMs", "totalMs", "tunnelBytes"]);
  const limits = Object.fromEntries(Object.keys(l).map((k) => [k, positive(l[k], `limits.${k}`)])) as unknown as EgressLimits;
  if (limits.perListener > limits.connections) fail("limits.perListener", "must not exceed limits.connections");
  const g = shape(t.log, "log", ["segmentBytes", "segments"]);
  const log = { segmentBytes: positive(g.segmentBytes, "log.segmentBytes"), segments: positive(g.segments, "log.segments") };
  if (log.segments < 2) fail("log.segments", "must keep at least two segments (the active one and one completed)");
  if (log.segmentBytes < 4096) fail("log.segmentBytes", "must hold at least 4096 bytes");
  // Every open tunnel and fetch reserves one end line (1024 bytes) in the active segment (egress-log.ts): a segment that cannot
  // hold them all, plus the line being written, would refuse work at run time that the limits allow (round 1 A7 follow-up).
  const open = limits.connections + (webFetch?.inflight ?? 0) + 1;
  if (log.segmentBytes < open * 1024) fail("log.segmentBytes", `must hold ${open} end lines of 1024 bytes (limits.connections + webFetch.inflight + 1)`);

  return { version: 1, mode, uid, listeners, lists, scratchState, suspend, webFetch, network: { resolver, protectedCidrs, excludedHosts }, limits, log };
}

/**
 * Read the policy at `file`, check its SHA-256 against the pin (`pin_mismatch` otherwise) and parse it (`invalid_config`).
 * Returns the policy and its digest.
 */
export function loadEgressPolicy(file: string, pinnedSha256: string): { policy: EgressPolicy; sha256: string } {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new Fatal("invalid_config", "the egress policy file cannot be read");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== pinnedSha256) throw new Fatal("pin_mismatch", "the egress policy does not match its pinned digest");
  return { policy: parseEgressPolicy(bytes), sha256 };
}

/** Whether `host` is excluded before DNS (the host itself or a name under it). */
export function excluded(policy: EgressPolicy, host: string): boolean {
  return policy.network.excludedHosts.some((x) => host === x || host.endsWith(`.${x}`));
}
