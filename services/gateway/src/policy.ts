// The gateway's one configuration contract (spec §3): the owner-signed policy.json, read once from the verified release and held
// to every field rule before anything listens. The loader refuses unknown or duplicate keys at every level, dangling references,
// ambiguous routes, invalid types, empty required values, noncanonical destinations, missing pins and malformed state. It never
// fills in an environment value: every address, port, origin and range is in the file. Where its protection ends: the policy is
// only as good as the owner's review of it; a signed policy that grants too much is enforced as written.
import { checkSocketPathAnywhere } from "./listen.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { BlockList, isIP } from "node:net";
import type { KeyObject } from "node:crypto";
import type { RunGrants, RunLimits } from "./ed25519-jwt.ts";
import { ID_PATTERN, LIMIT_NAMES, checkGrants, parseJwks } from "./ed25519-jwt.ts";
import { parseStrictJson } from "./json.ts";
import { OPERATION_TABLE, operationShape, type OperationShape } from "./providers.ts";

export const PROVIDERS = ["anthropic", "openai", "grok", "meta", "antigravity"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** S §3.4: the approved custody mode and owner record per provider. A different mode needs a new signed approval. */
export const ACKNOWLEDGEMENTS: Record<Provider, { mode: string; record: string }> = {
  anthropic: { mode: "setup-token-substitution", record: "owner-prior" },
  openai: { mode: "chatgpt-cli-import-refresh-substitution", record: "owner-2026-12-12" },
  grok: { mode: "grok-cli-import-refresh-substitution", record: "owner-2026-12-12" },
  meta: { mode: "muse-onboarding-key-substitution", record: "owner-prior" },
  antigravity: { mode: "agy-native-custody", record: "owner-prior" },
};
export const CREDIT_ACKNOWLEDGEMENT = { mode: "api-credit-key", record: "owner-2026-12-12" } as const;

/** The one subscription grant kind per provider (S §3.3, §4.1). Anthropic also takes one `credit` key. */
export const SUBSCRIPTION_KIND: Record<Provider, string> = {
  anthropic: "setup",
  openai: "chatgpt",
  grok: "grok-session",
  meta: "muse-subscription",
  antigravity: "agy-oauth",
};

/** Bumped whenever a body parser, header rule or meter changes meaning: part of every route's contract hash (S §9 step 6). */
export const PARSER_VERSION = "blacksand-gateway-wire/1";

/** What a bind serves. Each physical bind serves exactly one plane (addendum §2). */
export const PLANES = ["data", "connect", "control", "admin"] as const;
export type Plane = (typeof PLANES)[number];
/** A Unix socket (shared with a connector group when `gid` is set, else private to the binder) or a TCP address. */
export type BindAt = { socket: string; gid: number | null } | { host: string; port: number };

/** One physical bind: one listener's one plane at one address. */
export interface Bind {
  /** `<listener>` for a single-plane listener, `<listener>.<plane>` for a plane of a multi-plane one: unique. */
  id: string;
  listener: string;
  plane: Plane;
  /** The logical path (the data listener's name) this bind serves; null for admin. */
  path: string | null;
  at: BindAt;
  /** TLS exactly when the policy says `tls: true`, on TCP and Unix alike. */
  tls: boolean;
  /** The one login a privileged forwarder supplies on this data bind (Serve), required with data authentication. */
  login: string | null;
}

/** One named listener of policy v3: its planes, its bind(s), and for a control-only listener the data path it serves. */
export interface Listener {
  name: string;
  planes: Plane[];
  /** A control-only listener's data path; null otherwise. */
  for: string | null;
  binds: Bind[];
}

export interface Capacity {
  runs: number; connections: number; perSource: number; headersMs: number; uploadMs: number; idleMs: number; totalMs: number;
  connectMs: number; errorBytes: number;
}
export interface RecordsConfig { segmentBytes: number; reserveBytes: number; lineBytes: number; acceptP95Ms: number }

export interface Principal {
  iss: string;
  audience: string;
  prefix: string;
  jwksUrl: string | null;
  /** Static keys, already checked (S §2.1). Null when `jwksUrl` is set. */
  jwks: Map<string, KeyObject> | null;
  controlSha256: string;
  /** The one data listener (logical path) this issuer's runs use; its control plane is the path's control bind. */
  listener: string;
  grants: RunGrants;
  limits: RunLimits;
}

export type AddSource = "grantBearer" | "grantApiKey" | "grantAccountId" | "authority" | "bodyBytes" | "identity" | "constant" | "lastCliUserAgent";
export const ADD_SOURCES: readonly AddSource[] = ["grantBearer", "grantApiKey", "grantAccountId", "authority", "bodyBytes", "identity", "constant", "lastCliUserAgent"];
export interface HeaderAddition { source: AddSource; reason: string; value?: string }

export interface Qualified {
  date: string; version: string; imageDigest: string; profileSha256: string; contractSha256: string; artifact: string; sha256: string;
  userAgent?: string;
}

export interface Route {
  id: string;
  provider: Provider;
  route: "off" | "qualify" | "on";
  class: "subscription" | "credit";
  client: string;
  method: "GET" | "POST";
  /** Exact local path and query. Null for internal fallback and owner reads. */
  path: string | null;
  url: string;
  requestBytes: number;
  responseBytes: number;
  pass: string[];
  betas: string[];
  return: string[];
  planWindowClaims: { claim: string; models: string[] }[];
  add: Record<string, HeaderAddition>;
  qualified: Qualified | null;
  /** A Responses route whose client omits `max_output_tokens`: the qualified maximum reserved per call. Null: the field is required. */
  maxOutputTokens: number | null;
  fixtures: { qualificationUserAgent?: string; forceRefreshOnce?: boolean } | null;
  /** What the compiled table says this operation is. */
  shape: OperationShape;
  /** `subscription:<p>` or `credit:anthropic`. */
  billing: string;
  /** The grant kind it dispatches with. */
  kind: string;
  /** host:port of `url`. */
  authority: string;
}

export interface Refresh {
  issuer: string; clientId: string; url: string; encoding: "json" | "form"; leadSeconds: number; timeoutMs: number; responseBytes: number;
  add: Record<string, HeaderAddition>;
}

export interface ProviderConfig {
  provider: Provider;
  acknowledgement: { mode: string; record: string };
  creditAcknowledgement: { mode: string; record: string } | null;
  credentials: { label: string; kind: string }[];
  models: string[];
  refresh: Refresh | null;
  quotaCheck: { enabled: boolean; operation: string | null };
  creditFallback: { enabled: boolean; operation: string | null };
  routes: Map<string, Route>;
  /** A reserved entry: acknowledgement, no routes, check off. */
  reserved: boolean;
}

export interface Tool {
  effect: "allow" | "deny";
  risk: "low" | "medium" | "high" | "critical";
  displayName?: string;
  description?: string;
  outputTrust: "trusted" | "untrusted";
  whenTainted: "allow" | "deny";
  whenFlagged: "allow" | "deny";
  postHooks: string[];
}

export interface Hook { id: string; url: string; internal: boolean; timeoutMs: number; mode: "audit" | "enforce"; failMode: "taint" | "closed"; detectors: string[]; tokenEnv: string }

export interface IntranetOperation { name: string; method: string; path: string; query: boolean; pass: string[]; return: string[]; requestBytes: number; responseBytes: number }
export interface IntranetEndpoint { name: string; origin: string; basePath: string; audience: string; internal: boolean; caFile: string | null; operations: IntranetOperation[] }

export interface Network { resolver: string[]; internalCidrs: string[]; destinations: { host: string; port: number }[] }

/**
 * The gateway's view of standing egress (addendum §3 "Gateway standing"): the egress policy it pins, the shared state volume, the
 * suspend socket it publishes on, the channel timing, and every issuer's standing path (null: none). Null for the cluster.
 */
export interface Standing {
  egressPolicySha256: string;
  volume: string;
  suspend: { socket: string };
  heartbeatMs: number;
  ackMs: number;
  leaseMs: number;
  paths: Map<string, string | null>;
}

export interface GatewayPolicy {
  version: 3;
  policyId: string;
  qualifyIssuer: string | null;
  listeners: Map<string, Listener>;
  /** Every physical bind, resolved at load: each serves one plane of one logical path (or admin). */
  binds: Bind[];
  adminSha256: string;
  capacity: Capacity;
  records: RecordsConfig;
  principals: Map<string, Principal>;
  providers: Map<Provider, ProviderConfig>;
  /** Every route by its globally unique id. */
  routes: Map<string, Route>;
  mcp: { url: string; internal: boolean; bearer: boolean; timeoutMs: number } | null;
  tools: Map<string, Tool>;
  hooks: Map<string, Hook>;
  intranet: Map<string, IntranetEndpoint>;
  network: Network;
  /** Git repository keys the policy catalogues (addendum §4 Git): the keys of `git.repositories`, none without Git. */
  repositories: ReadonlySet<string>;
  /** The local `web_fetch` tool's channel to egress and its caps (addendum §4 web_fetch); null: no fetch. */
  webFetch: WebFetch | null;
  /** Git smart HTTP (addendum §4 Git); null: Git is off (the default until the owner picks a custody method). */
  git: GitConfig | null;
  /** Standing egress and its suspend channel; null (the cluster) disables fetch and cuts per-run tunnels locally. */
  standing: Standing | null;
  /**
   * S §6.5, derived once at load: every `host:port` the gateway calls (routes, refresh, hooks, MCP, intranet, JWKS, the Git
   * apps' API and Git origins) or listens on (TCP binds). No grant names one, no tunnel reaches one.
   */
  protectedAuthorities: ReadonlySet<string>;
  /** The hosts of `protectedAuthorities` (DNS names, or the binds' numeric addresses): what standing egress must exclude. */
  protectedHosts: ReadonlySet<string>;
  /** The protected hosts the gateway resolves while serving (an `off` route is never looked up): CONNECT's private-alias check. */
  dialedHosts: ReadonlySet<string>;
}

/** The reserved local tool name: never forwarded upstream, and an upstream entry of that name is refused. */
export const WEB_FETCH = "web_fetch";

/** Addendum §4 web_fetch: the gateway's side of the block egress holds the same of. */
export interface WebFetch {
  socket: string;
  gid: number;
  urlBytes: number;
  responseBytes: number;
  perRunPerMinute: number;
  perIssuerPerMinute: number;
  inflight: number;
  totalMs: number;
}

export interface GitAppConfig { appId: number; installationId: number; apiOrigin: string; gitOrigin: string; refreshLeadSeconds: number }
export interface GitRepositoryConfig {
  /** `<forge>/<owner>/<name>`, the policy key. */
  key: string;
  id: number;
  /** Exactly `<app gitOrigin>/<owner>/<name>.git`. */
  origin: string;
  /** Lowercase `<owner>/<name>`, the full name a mint reply must carry. */
  fullName: string;
  reviewed: string;
  label: string;
  maxPushBytes: number;
}
export interface GitConfig {
  apps: Map<string, GitAppConfig>;
  repositories: Map<string, GitRepositoryConfig>;
  /** Bounds on one Git exchange: reply bytes, idle gap and total time. */
  limits: { responseBytes: number; idleMs: number; totalMs: number };
}

export class PolicyError extends Error {}

/** A Unix socket path every role can bind and dial on every supported platform (listen.ts's one check, round 1 A10). */
function unixSocket(value: unknown, at: string): string {
  const socket = text(value, at, /^\/[A-Za-z0-9._/-]{1,200}$/);
  try {
    checkSocketPathAnywhere(socket);
  } catch (error) {
    fail(at, (error as Error).message);
  }
  return socket;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (at: string, why: string): never => {
  throw new PolicyError(`policy ${at}: ${why}`);
};

/** An object with exactly these required keys and possibly these optional ones. */
function shape(value: unknown, at: string, required: readonly string[], optional: readonly string[] = []): Json {
  if (!isObject(value)) return fail(at, "must be an object");
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) fail(`${at}.${key}`, "is not a known field");
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`${at}.${key}`, "is required");
  return value;
}
const positive = (value: unknown, at: string): number => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fail(at, "must be a positive safe integer"));
const bool = (value: unknown, at: string): boolean => (typeof value === "boolean" ? value : fail(at, "must be true or false"));
const text = (value: unknown, at: string, pattern = /^[\x20-\x7e]{1,256}$/): string => (typeof value === "string" && pattern.test(value) ? value : fail(at, "must be a non-empty valid string"));
const oneOf = <T extends string>(value: unknown, at: string, choices: readonly T[]): T => (typeof value === "string" && (choices as readonly string[]).includes(value) ? (value as T) : fail(at, `must be one of ${choices.join(", ")}`));
const digest = (value: unknown, at: string): string => text(value, at, /^[0-9a-f]{64}$/);
const port = (value: unknown, at: string): number => (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : fail(at, "must be a port 1–65535"));
function strings(value: unknown, at: string, pattern: RegExp, { nonEmpty = false } = {}): string[] {
  if (!Array.isArray(value)) return fail(at, "must be a list");
  if (nonEmpty && value.length === 0) fail(at, "must not be empty");
  const out = value.map((item, i) => text(item, `${at}[${i}]`, pattern));
  if (new Set(out).size !== out.length) fail(at, "has a duplicate");
  return out;
}
const HEADER = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const REASON = /^[a-z][a-z0-9 ,.()-]{0,119}$/;
/** Headers no route may pass through from a caller: carriers, transport fields the gateway rebuilds, identity and forwarding. */
const NEVER_PASS = /^(authorization|x-api-key|proxy-.*|cookie|host|content-length|transfer-encoding|accept-encoding|content-encoding|connection|upgrade|te|trailer|keep-alive|forwarded|x-forwarded-.*|x-real-ip|openai-beta|x-userid|x-email|x-grok-model-override|origin|referer)$/;
const NEVER_RETURN = /^(set-cookie|location|upgrade|connection|transfer-encoding|content-length|content-encoding|keep-alive|proxy-.*)$/;
const RFC1918 = [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const;
const ULA = new BlockList();
ULA.addSubnet("fc00::", 7, "ipv6");

/** Canonical JSON: sorted keys, no whitespace. Used for contract hashes and digests. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** A canonical absolute URL: https (or http only where `internalOk`), no userinfo or fragment, equal to its own serialization. */
function canonicalUrl(value: unknown, at: string, internalOk: boolean): URL {
  const raw = text(value, at, /^[\x21-\x7e]{1,2048}$/);
  if (!URL.canParse(raw)) return fail(at, "is not a URL");
  const url = new URL(raw);
  if (url.href !== raw || url.username || url.password || url.hash) fail(at, "is not a canonical URL");
  if (url.protocol !== "https:" && !(internalOk && url.protocol === "http:")) fail(at, "must be https (http only for an internal cluster service)");
  return url;
}
const authorityOf = (url: URL): string => `${url.hostname.replace(/^\[|\]$/g, "")}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;

/** The canonical hash S §9 step 6 binds a qualification record to. Enablement, fixtures and the evidence itself are excluded. */
export function contractSha256(route: Omit<Route, "route" | "qualified" | "fixtures">, refresh: Refresh | null): string {
  return sha256(canonical({
    parser: PARSER_VERSION, provider: route.provider, id: route.id, client: route.client, class: route.class, kind: route.kind,
    method: route.method, path: route.path, url: route.url, pass: route.pass, return: route.return, betas: route.betas, add: route.add,
    planWindowClaims: route.planWindowClaims, maxOutputTokens: route.maxOutputTokens, requestBytes: route.requestBytes, responseBytes: route.responseBytes, refresh,
  }));
}

const LISTENER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const isLoopback = (host: string): boolean => host === "::1" || (isIP(host) === 4 && host.startsWith("127."));

function tcpHost(value: unknown, at: string): string {
  const host = text(value, at);
  if (!isIP(host)) fail(at, "must be a numeric address");
  return host;
}

/**
 * Policy v3 listeners (addendum §2): named listeners, each physical bind one plane. A single-plane listener is a Unix `socket`
 * (with `gid` it is shared with that connector group, without it private to the binder) or a TCP `host`/`port`; a control-only
 * one names its data path in `for`. A multi-plane listener (the cluster's floor) gives each of its data, connect and control
 * planes its own port on one host. TLS is `tls === true`, on Unix and TCP alike. Resolved here, once: a `for` must name a
 * single-plane data listener (no aliases, chains, missing or duplicate partners), every data path has exactly one control
 * plane, exactly one admin listener exists, and a TCP listener off loopback is TLS.
 */
function parseListeners(value: unknown): { listeners: Map<string, Listener>; binds: Bind[] } {
  if (!isObject(value) || Object.keys(value).length === 0) return fail("listeners", "must name at least one listener");
  const listeners = new Map<string, Listener>();
  const binds: Bind[] = [];
  for (const [name, entry] of Object.entries(value)) {
    const at = `listeners.${name}`;
    if (!LISTENER_NAME.test(name)) fail(at, "listener name is not valid");
    const e0 = isObject(entry) ? entry : fail(at, "must be an object");
    if (!Array.isArray(e0.planes) || e0.planes.length === 0) fail(`${at}.planes`, "must list at least one plane");
    const planes = (e0.planes as unknown[]).map((x, i) => oneOf(x, `${at}.planes[${i}]`, PLANES));
    if (new Set(planes).size !== planes.length) fail(`${at}.planes`, "has a duplicate");
    if (planes.length > 1) {
      // The cluster floor: data, CONNECT and control on separate ports of one host, never one route table.
      const e = shape(entry, at, ["planes", "ports", "host", "tls"]);
      if (!planes.includes("data") || planes.includes("admin")) fail(`${at}.planes`, "a multi-plane listener serves data with connect and/or control, never admin");
      const ports = shape(e.ports, `${at}.ports`, planes);
      const host = tcpHost(e.host, `${at}.host`);
      const tls = bool(e.tls, `${at}.tls`);
      if (!isLoopback(host) && !tls) fail(at, "is a non-loopback TCP listener without TLS");
      const own = planes.map((plane) => ({ id: `${name}.${plane}`, listener: name, plane, path: name, at: { host, port: port(ports[plane], `${at}.ports.${plane}`) }, tls, login: null }));
      binds.push(...own);
      listeners.set(name, { name, planes, for: null, binds: own });
      continue;
    }
    const plane = planes[0]!;
    if (plane === "connect") fail(`${at}.planes`, "connect is served only beside data, in a multi-plane listener");
    const unix = Object.hasOwn(e0, "socket");
    const optional = plane === "data" ? ["login"] : [];
    const e = unix
      ? shape(entry, at, ["planes", "socket", ...(plane === "control" ? ["for"] : [])], ["gid", "tls", ...optional])
      : shape(entry, at, ["planes", "host", "port", "tls", ...(plane === "control" ? ["for"] : [])]);
    const tls = e.tls === undefined ? false : bool(e.tls, `${at}.tls`);
    let where: BindAt;
    if (unix) {
      const socket = unixSocket(e.socket, `${at}.socket`);
      const gid = e.gid === undefined ? null : typeof e.gid === "number" && Number.isSafeInteger(e.gid) && e.gid >= 0 && e.gid <= 0xffffffff ? e.gid : fail(`${at}.gid`, "must be a numeric group id");
      // S §1.2, addendum §2: the owner's admin socket and the Serve forwarder's data socket are private to the binder.
      if (plane === "admin" && gid !== null) fail(`${at}.gid`, "the admin socket is private: no connector group");
      if (e.login !== undefined && gid !== null) fail(`${at}.gid`, "a login data socket is private to its forwarder: no connector group");
      where = { socket, gid };
    } else {
      const host = tcpHost(e.host, `${at}.host`);
      if (!isLoopback(host) && !tls) fail(at, "is a non-loopback TCP listener without TLS");
      if (plane === "admin" && !isLoopback(host)) fail(at, "admin must bind loopback");
      where = { host, port: port(e.port, `${at}.port`) };
    }
    const login = e.login === undefined ? null : text(e.login, `${at}.login`, /^[\x21-\x7e]{1,128}$/);
    const forName = plane === "control" ? text(e.for, `${at}.for`, LISTENER_NAME) : null;
    const bind: Bind = { id: name, listener: name, plane, path: plane === "admin" ? null : plane === "data" ? name : forName, at: where, tls, login };
    binds.push(bind);
    listeners.set(name, { name, planes, for: forName, binds: [bind] });
  }
  // Partners: each control-only listener names a single-plane data listener, and each data path ends up with exactly one control.
  const controlOf = new Map<string, string>();
  for (const l of listeners.values()) if (l.planes.length > 1 && l.planes.includes("control")) controlOf.set(l.name, l.name);
  for (const l of listeners.values()) {
    if (l.for === null) continue;
    const target = listeners.get(l.for) ?? fail(`listeners.${l.name}.for`, `names unknown listener ${l.for}`);
    if (!target.planes.includes("data")) fail(`listeners.${l.name}.for`, `${l.for} is not a data listener (no chains or aliases)`);
    if (controlOf.has(target.name)) fail(`listeners.${l.name}.for`, `${l.for} already has a control plane (${controlOf.get(target.name)})`);
    controlOf.set(target.name, l.name);
  }
  for (const l of listeners.values()) if (l.planes.includes("data") && !controlOf.has(l.name)) fail(`listeners.${l.name}`, "has no control listener naming it in for");
  if ([...listeners.values()].filter((l) => l.planes.includes("admin")).length !== 1) fail("listeners", "exactly one admin listener is required");
  const addresses = binds.map((b) => ("socket" in b.at ? `unix:${b.at.socket}` : `tcp:${b.at.port}`));
  if (new Set(addresses).size !== addresses.length) fail("listeners", "ports and sockets must be unique");
  return { listeners, binds };
}

function additions(value: unknown, at: string): Record<string, HeaderAddition> {
  if (!isObject(value)) return fail(at, "must be an object");
  const out: Record<string, HeaderAddition> = {};
  for (const [name, entry] of Object.entries(value)) {
    text(name, `${at} key`, HEADER);
    const e = shape(entry, `${at}.${name}`, ["source", "reason"], ["value"]);
    const source = oneOf(e.source, `${at}.${name}.source`, ADD_SOURCES);
    const addition: HeaderAddition = { source, reason: text(e.reason, `${at}.${name}.reason`, REASON) };
    if ((source === "constant") !== (e.value !== undefined)) fail(`${at}.${name}.value`, "is required exactly for a constant source");
    if (e.value !== undefined) addition.value = text(e.value, `${at}.${name}.value`, /^[\x20-\x7e]{1,1024}$/);
    out[name] = addition;
  }
  return out;
}

function qualified(value: unknown, at: string): Qualified | null {
  if (value === null) return null;
  const v = shape(value, at, ["date", "version", "imageDigest", "profileSha256", "contractSha256", "artifact", "sha256"], ["userAgent"]);
  const out: Qualified = {
    date: text(v.date, `${at}.date`, /^\d{4}-\d{2}-\d{2}$/),
    version: text(v.version, `${at}.version`, /^[\x21-\x7e]{1,64}$/),
    imageDigest: text(v.imageDigest, `${at}.imageDigest`, /^sha256:[0-9a-f]{64}$/),
    profileSha256: digest(v.profileSha256, `${at}.profileSha256`),
    contractSha256: digest(v.contractSha256, `${at}.contractSha256`),
    artifact: text(v.artifact, `${at}.artifact`, /^[A-Za-z0-9._/-]{1,256}$/),
    sha256: digest(v.sha256, `${at}.sha256`),
  };
  if (v.userAgent !== undefined) out.userAgent = text(v.userAgent, `${at}.userAgent`, /^[\x20-\x7e]{1,512}$/);
  return out;
}

function parseRoute(provider: Provider, id: string, value: unknown, at: string, models: readonly string[]): Route {
  if (!ID_PATTERN.test(id)) fail(at, "route id is not valid");
  const v = shape(value, at, ["route", "class", "client", "method", "path", "url", "requestBytes", "responseBytes", "pass", "betas", "return", "add", "qualified"], ["planWindowClaims", "fixtures", "maxOutputTokens"]);
  const cls = oneOf(v.class, `${at}.class`, ["subscription", "credit"] as const);
  if (cls === "credit" && provider !== "anthropic") fail(`${at}.class`, "credit is Anthropic-only");
  const method = oneOf(v.method, `${at}.method`, ["GET", "POST"] as const);
  const url = canonicalUrl(v.url, `${at}.url`, false);
  const op = operationShape(provider, method, url.pathname, url.search);
  if (!op) fail(`${at}.url`, `has no compiled protocol match for ${provider} ${method} ${url.pathname}${url.search}`);
  const path = v.path === null ? null : text(v.path, `${at}.path`, /^\/[A-Za-z0-9._~!$&'()*+,;=:@/?-]{1,256}$/);
  if (op!.kind !== "usage" && path === null && !(op!.kind === "model" && cls === "credit")) fail(`${at}.path`, "only an owner read or the internal credit fallback has no local path");
  // Each provider's local paths sit under its own prefix. Muse Code also calls `/muse-code/…` at its base's origin root (k3s run).
  const prefixes = provider === "meta" ? ["/meta/", "/muse-code/"] : [`/${provider}/`];
  if (path !== null && !prefixes.some((x) => path.startsWith(x))) fail(`${at}.path`, `must start with ${prefixes.join(" or ")}`);
  const pass = strings(v.pass, `${at}.pass`, HEADER);
  for (const name of pass) if (NEVER_PASS.test(name)) fail(`${at}.pass`, `may not pass ${name}`);
  const ret = strings(v.return, `${at}.return`, HEADER);
  for (const name of ret) if (NEVER_RETURN.test(name)) fail(`${at}.return`, `may not return ${name}`);
  const add = additions(v.add, `${at}.add`);
  for (const name of Object.keys(add)) if (pass.includes(name)) fail(`${at}.add.${name}`, "is also passed from the caller");
  // S §3.3: applicable §5 transport fields on every row.
  if (add.host?.source !== "authority") fail(`${at}.add.host`, "must be rebuilt from the authority");
  if (add["accept-encoding"]?.source !== "identity") fail(`${at}.add.accept-encoding`, "must be identity");
  if (method === "POST" && add["content-length"]?.source !== "bodyBytes") fail(`${at}.add.content-length`, "must be the checked body length");
  const credentialSource = cls === "credit" ? "grantApiKey" : "grantBearer";
  if (!Object.values(add).some((a) => a.source === credentialSource)) fail(`${at}.add`, `must add the grant credential (${credentialSource})`);
  if (cls === "credit" && Object.values(add).some((a) => a.source === "grantBearer")) fail(`${at}.add`, "a credit route sends no subscription bearer");
  const betas = strings(v.betas, `${at}.betas`, /^[a-z0-9][a-z0-9.-]{0,63}$/);
  if (provider !== "anthropic" && betas.length) fail(`${at}.betas`, "only Anthropic routes take betas");
  if (cls === "credit" && betas.includes("oauth-2025-04-20")) fail(`${at}.betas`, "a credit route never sends the OAuth beta");
  let planWindowClaims: Route["planWindowClaims"] = [];
  const isClaudeMessages = provider === "anthropic" && cls === "subscription" && op!.protocol === "messages";
  if (isClaudeMessages) {
    if (!Array.isArray(v.planWindowClaims) || v.planWindowClaims.length === 0) fail(`${at}.planWindowClaims`, "is required on a Claude subscription Messages route");
    planWindowClaims = (v.planWindowClaims as unknown[]).map((entry, i) => {
      const e = shape(entry, `${at}.planWindowClaims[${i}]`, ["claim", "models"]);
      const claim = text(e.claim, `${at}.planWindowClaims[${i}].claim`, /^[a-z0-9_]{1,64}$/);
      if (claim === "overage") fail(`${at}.planWindowClaims[${i}]`, "the overage claim never moves a request");
      const ms = strings(e.models, `${at}.planWindowClaims[${i}].models`, MODEL, { nonEmpty: true });
      for (const m of ms) if (!models.includes(m)) fail(`${at}.planWindowClaims[${i}].models`, `${m} is not one of the provider's models`);
      return { claim, models: ms };
    });
    if (new Set(planWindowClaims.map((c) => c.claim)).size !== planWindowClaims.length) fail(`${at}.planWindowClaims`, "has a duplicate claim");
  } else if (v.planWindowClaims !== undefined) fail(`${at}.planWindowClaims`, "belongs only on a Claude subscription Messages route");
  let fixtures: Route["fixtures"] = null;
  if (v.fixtures !== undefined) {
    const f = shape(v.fixtures, `${at}.fixtures`, [], ["qualificationUserAgent", "forceRefreshOnce"]);
    fixtures = {};
    if (f.qualificationUserAgent !== undefined) fixtures.qualificationUserAgent = text(f.qualificationUserAgent, `${at}.fixtures.qualificationUserAgent`, /^[\x20-\x7e]{1,512}$/);
    if (f.forceRefreshOnce !== undefined) fixtures.forceRefreshOnce = bool(f.forceRefreshOnce, `${at}.fixtures.forceRefreshOnce`);
  }
  return {
    id, provider, route: oneOf(v.route, `${at}.route`, ["off", "qualify", "on"] as const), class: cls,
    client: text(v.client, `${at}.client`, /^[a-z][a-z0-9-]{0,31}$/), method, path, url: url.href,
    requestBytes: positive(v.requestBytes, `${at}.requestBytes`), responseBytes: positive(v.responseBytes, `${at}.responseBytes`),
    pass, betas, return: ret, planWindowClaims, add, qualified: qualified(v.qualified, `${at}.qualified`), fixtures,
    maxOutputTokens: v.maxOutputTokens === undefined ? null : op!.protocol === "responses" ? positive(v.maxOutputTokens, `${at}.maxOutputTokens`) : fail(`${at}.maxOutputTokens`, "only a Responses route takes a qualified output maximum"),
    shape: op!, billing: cls === "credit" ? "credit:anthropic" : `subscription:${provider}`, kind: cls === "credit" ? "credit" : SUBSCRIPTION_KIND[provider],
    authority: authorityOf(url),
  };
}

function parseProvider(provider: Provider, value: unknown, at: string): ProviderConfig {
  const v = isObject(value) ? value : fail(at, "must be an object");
  const ackShape = (a: unknown, where: string, expected: { mode: string; record: string }) => {
    const ack = shape(a, where, ["mode", "record"]);
    if (ack.mode !== expected.mode || ack.record !== expected.record) fail(where, `must be the approved ${expected.mode} / ${expected.record} (S §3.4)`);
    return { mode: expected.mode, record: expected.record };
  };
  // A reserved entry: acknowledgement, empty routes and a disabled quota check only.
  const keys = Object.keys(v);
  if (keys.every((key) => ["acknowledgement", "routes", "quotaCheck"].includes(key)) && keys.length === 3) {
    if (!isObject(v.routes) || Object.keys(v.routes).length) fail(`${at}.routes`, "a reserved entry has no routes");
    const q = shape(v.quotaCheck, `${at}.quotaCheck`, ["enabled"]);
    if (q.enabled !== false) fail(`${at}.quotaCheck`, "a reserved entry has its check off");
    return {
      provider, acknowledgement: ackShape(v.acknowledgement, `${at}.acknowledgement`, ACKNOWLEDGEMENTS[provider]), creditAcknowledgement: null,
      credentials: [], models: [], refresh: null, quotaCheck: { enabled: false, operation: null }, creditFallback: { enabled: false, operation: null },
      routes: new Map(), reserved: true,
    };
  }
  const anthropic = provider === "anthropic";
  shape(v, at, ["acknowledgement", "credentials", "models", "refresh", "quotaCheck", "routes", ...(anthropic ? ["creditFallback"] : [])], anthropic ? ["creditAcknowledgement"] : []);
  const models = strings(v.models, `${at}.models`, MODEL, { nonEmpty: true });
  if (!Array.isArray(v.credentials) || v.credentials.length === 0) fail(`${at}.credentials`, "must list at least one login");
  const credentials = (v.credentials as unknown[]).map((c, i) => {
    const e = shape(c, `${at}.credentials[${i}]`, ["label", "kind"]);
    return { label: text(e.label, `${at}.credentials[${i}].label`, LABEL), kind: oneOf(e.kind, `${at}.credentials[${i}].kind`, [SUBSCRIPTION_KIND[provider], ...(anthropic ? ["credit"] : [])]) };
  });
  if (new Set(credentials.map((c) => c.label)).size !== credentials.length) fail(`${at}.credentials`, "has a duplicate label");
  const subs = credentials.filter((c) => c.kind === SUBSCRIPTION_KIND[provider]).length;
  const credits = credentials.filter((c) => c.kind === "credit").length;
  // One or two Claude setup tokens in failover order; one login elsewhere; at most one credit key.
  if (subs > (anthropic ? 2 : 1) || credits > 1) fail(`${at}.credentials`, "has more logins of a kind than its provider allows");
  let refresh: Refresh | null = null;
  if (v.refresh !== null) {
    if (provider === "anthropic" || provider === "meta") fail(`${at}.refresh`, "this provider's logins are not renewable");
    const r = shape(v.refresh, `${at}.refresh`, ["issuer", "clientId", "url", "encoding", "leadSeconds", "timeoutMs", "responseBytes", "add"]);
    const rurl = canonicalUrl(r.url, `${at}.refresh.url`, false);
    if (rurl.search) fail(`${at}.refresh.url`, "takes no query");
    refresh = {
      issuer: text(r.issuer, `${at}.refresh.issuer`, /^[\x21-\x7e]{1,256}$/), clientId: text(r.clientId, `${at}.refresh.clientId`, /^[\x21-\x7e]{1,256}$/),
      url: rurl.href, encoding: oneOf(r.encoding, `${at}.refresh.encoding`, ["json", "form"] as const), leadSeconds: positive(r.leadSeconds, `${at}.refresh.leadSeconds`),
      timeoutMs: positive(r.timeoutMs, `${at}.refresh.timeoutMs`), responseBytes: positive(r.responseBytes, `${at}.refresh.responseBytes`), add: additions(r.add, `${at}.refresh.add`),
    };
    for (const [name, a] of Object.entries(refresh.add)) if (!["authority", "bodyBytes", "identity", "constant", "lastCliUserAgent"].includes(a.source)) fail(`${at}.refresh.add.${name}`, "a refresh adds only transport fields, constants and the CLI's User-Agent");
  }
  const toggle = (t: unknown, where: string) => {
    const e = shape(t, where, ["enabled"], ["operation"]);
    return { enabled: bool(e.enabled, `${where}.enabled`), operation: e.operation === undefined ? null : text(e.operation, `${where}.operation`, ID_PATTERN) };
  };
  if (!isObject(v.routes)) fail(`${at}.routes`, "must be an object");
  const routes = new Map<string, Route>();
  for (const [id, route] of Object.entries(v.routes as Json)) routes.set(id, parseRoute(provider, id, route, `${at}.routes.${id}`, models));
  return {
    provider, acknowledgement: ackShape(v.acknowledgement, `${at}.acknowledgement`, ACKNOWLEDGEMENTS[provider]),
    creditAcknowledgement: v.creditAcknowledgement === undefined ? null : ackShape(v.creditAcknowledgement, `${at}.creditAcknowledgement`, CREDIT_ACKNOWLEDGEMENT),
    credentials, models, refresh, quotaCheck: toggle(v.quotaCheck, `${at}.quotaCheck`),
    creditFallback: anthropic ? toggle(v.creditFallback, `${at}.creditFallback`) : { enabled: false, operation: null }, routes, reserved: false,
  };
}

/** Whether an IPv4 CIDR lies inside RFC 1918, or an IPv6 one inside fc00::/7 (ULA). */
function privateCidr(cidr: string): boolean {
  const [address, bitsText] = cidr.split("/");
  const bits = Number(bitsText);
  if (!address || !Number.isInteger(bits)) return false;
  if (isIP(address) === 4) {
    if (bits < 0 || bits > 32) return false;
    const n = address.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
    return RFC1918.some(([net, size]) => bits >= size && Math.floor(n / 2 ** (32 - size)) === Math.floor(net.split(".").reduce((acc, part) => acc * 256 + Number(part), 0) / 2 ** (32 - size)));
  }
  if (isIP(address) === 6) {
    if (bits < 7 || bits > 128) return false;
    // The whole range must lie in fc00::/7: its network address, as Node parses it, is inside the ULA block.
    return ULA.check(address, "ipv6");
  }
  return false;
}

export interface LoadContext {
  /** BLACKSAND_IMAGE_DIGEST: a qualified route must name this image. */
  imageDigest: string;
  /** Hook token variables present in the environment, so a missing or unused one is refused (S §3.1). */
  hookTokenEnv: ReadonlySet<string>;
  /** Whether BLACKSAND_UPSTREAM_MCP_TOKEN is set. */
  mcpToken: boolean;
}

/**
 * The `webFetch` block (addendum §4): the egress fetch socket and every cap, no defaults. The worst-case escaped URL in the private
 * accept line plus its envelope must fit one record line.
 */
function parseWebFetch(value: unknown, records: RecordsConfig): WebFetch {
  const e = shape(value, "webFetch", ["socket", "gid", "urlBytes", "responseBytes", "perRunPerMinute", "perIssuerPerMinute", "inflight", "totalMs"]);
  const gid = e.gid;
  if (typeof gid !== "number" || !Number.isSafeInteger(gid) || gid < 0) fail("webFetch.gid", "must be a numeric group id");
  const w: WebFetch = {
    socket: unixSocket(e.socket, "webFetch.socket"), gid: gid as number,
    urlBytes: positive(e.urlBytes, "webFetch.urlBytes"), responseBytes: positive(e.responseBytes, "webFetch.responseBytes"),
    perRunPerMinute: positive(e.perRunPerMinute, "webFetch.perRunPerMinute"), perIssuerPerMinute: positive(e.perIssuerPerMinute, "webFetch.perIssuerPerMinute"),
    inflight: positive(e.inflight, "webFetch.inflight"), totalMs: positive(e.totalMs, "webFetch.totalMs"),
  };
  if (w.urlBytes > 8192) fail("webFetch.urlBytes", "must be at most 8192");
  // Every URL byte may escape to `\u00XX` (6 bytes); the rest of an accept line is bounded by FETCH_ACCEPT_ENVELOPE.
  if (w.urlBytes * 6 + FETCH_ACCEPT_ENVELOPE > records.lineBytes) fail("webFetch.urlBytes", `its escaped worst case does not fit records.lineBytes ${records.lineBytes}`);
  return w;
}
/** The fields of a fetch accept line other than the URL, at their longest (ids, issuer, operation, counters, hashes). */
export const FETCH_ACCEPT_ENVELOPE = 2048;

const GIT_LABEL = /^[a-z][a-z0-9-]{0,30}$/;
const GIT_SEGMENT = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** The `git` block (addendum §4 Git): Apps by label, reviewed repositories bound exactly to their App's Git origin, and bounds. */
function parseGit(value: unknown, listed: (url: URL, at: string) => void): GitConfig {
  const e = shape(value, "git", ["apps", "repositories", "limits"]);
  const apps = new Map<string, GitAppConfig>();
  for (const [label, entry] of Object.entries(isObject(e.apps) ? e.apps : fail("git.apps", "must be an object"))) {
    const at = `git.apps.${label}`;
    if (!GIT_LABEL.test(label)) fail(at, "label is not valid");
    const a = shape(entry, at, ["appId", "installationId", "apiOrigin", "gitOrigin", "refreshLeadSeconds"]);
    // An origin as the policy writes it, without a trailing slash: `https://<host>[:<port>]`, canonical.
    const origin = (v: unknown, where: string): string => {
      if (typeof v !== "string" || v.endsWith("/")) return fail(where, "must be an https origin with no trailing slash");
      const url = canonicalUrl(`${v}/`, where, false);
      if (url.origin !== v) fail(where, "must be an https origin with no trailing slash");
      listed(url, where);
      return url.origin;
    };
    const lead = positive(a.refreshLeadSeconds, `${at}.refreshLeadSeconds`);
    if (lead >= 3600) fail(`${at}.refreshLeadSeconds`, "must be under an hour");
    apps.set(label, { appId: positive(a.appId, `${at}.appId`), installationId: positive(a.installationId, `${at}.installationId`), apiOrigin: origin(a.apiOrigin, `${at}.apiOrigin`), gitOrigin: origin(a.gitOrigin, `${at}.gitOrigin`), refreshLeadSeconds: lead });
  }
  if (apps.size === 0) fail("git.apps", "must name at least one App");
  const repositories = new Map<string, GitRepositoryConfig>();
  const ids = new Set<number>();
  for (const [key, entry] of Object.entries(isObject(e.repositories) ? e.repositories : fail("git.repositories", "must be an object"))) {
    const at = `git.repositories.${key}`;
    const parts = key.split("/");
    if (parts.length !== 3 || !parts.every((p) => GIT_SEGMENT.test(p) && !p.endsWith(".git"))) fail(at, "key must be <forge>/<owner>/<name>, lowercase");
    const r = shape(entry, at, ["id", "origin", "reviewed", "label", "maxPushBytes"]);
    const label = text(r.label, `${at}.label`, GIT_LABEL);
    const app = apps.get(label) ?? fail(`${at}.label`, "names no App");
    const [, owner, name] = parts as [string, string, string];
    if (r.origin !== `${app.gitOrigin}/${owner}/${name}.git`) fail(`${at}.origin`, `must be exactly ${app.gitOrigin}/${owner}/${name}.git`);
    const reviewed = text(r.reviewed, `${at}.reviewed`, /^\d{4}-\d{2}-\d{2}$/);
    if (Number.isNaN(Date.parse(`${reviewed}T00:00:00Z`))) fail(`${at}.reviewed`, "is not a date");
    const id = positive(r.id, `${at}.id`);
    if (ids.has(id)) fail(`${at}.id`, "is listed twice");
    ids.add(id);
    repositories.set(key, { key, id, origin: r.origin as string, fullName: `${owner}/${name}`, reviewed, label, maxPushBytes: positive(r.maxPushBytes, `${at}.maxPushBytes`) });
  }
  if (repositories.size === 0) fail("git.repositories", "must name at least one reviewed repository");
  const l = shape(e.limits, "git.limits", ["responseBytes", "idleMs", "totalMs"]);
  return { apps, repositories, limits: { responseBytes: positive(l.responseBytes, "git.limits.responseBytes"), idleMs: positive(l.idleMs, "git.limits.idleMs"), totalMs: positive(l.totalMs, "git.limits.totalMs") } };
}

/** The `standing` block: the egress pin, volume, suspend socket, `heartbeatMs < ackMs < leaseMs`, and the complete issuer map. */
function parseStanding(value: unknown, principals: ReadonlyMap<string, Principal>): Standing {
  const e = shape(value, "standing", ["egressPolicySha256", "volume", "suspend", "heartbeatMs", "ackMs", "leaseMs", "paths"]);
  const suspend = shape(e.suspend, "standing.suspend", ["socket"]);
  const timing = { heartbeatMs: positive(e.heartbeatMs, "standing.heartbeatMs"), ackMs: positive(e.ackMs, "standing.ackMs"), leaseMs: positive(e.leaseMs, "standing.leaseMs") };
  if (!(timing.heartbeatMs < timing.ackMs && timing.ackMs < timing.leaseMs)) fail("standing", "needs heartbeatMs < ackMs < leaseMs");
  const raw = isObject(e.paths) ? e.paths : fail("standing.paths", "must be an object");
  const paths = new Map<string, string | null>();
  for (const [iss, path] of Object.entries(raw)) {
    if (!principals.has(iss)) fail(`standing.paths.${iss}`, "is not an issuer");
    paths.set(iss, path === null ? null : text(path, `standing.paths.${iss}`, LISTENER_NAME));
  }
  for (const iss of principals.keys()) if (!paths.has(iss)) fail("standing.paths", `must name every issuer: ${iss} is missing`);
  return {
    egressPolicySha256: digest(e.egressPolicySha256, "standing.egressPolicySha256"), volume: digest(e.volume, "standing.volume"),
    suspend: { socket: unixSocket(suspend.socket, "standing.suspend.socket") }, ...timing, paths,
  };
}

/** The environment variable a hook's bearer comes from: its id uppercased, non-alphanumerics as `_` (G §4.1). */
export const hookTokenEnv = (id: string): string => `BLACKSAND_HOOK_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`;

/** Validate a parsed policy object against every §3 rule. Throws PolicyError naming the first problem. */
export function validatePolicy(value: unknown, ctx: LoadContext): GatewayPolicy {
  const top = shape(value, "", ["version", "policyId", "qualifyIssuer", "listeners", "adminSha256", "capacity", "records", "principals", "providers", "mcp", "tools", "hooks", "intranet", "network", "standing", "webFetch", "git"]);
  if (top.version !== 3) fail("version", "must be 3");
  const policyId = text(top.policyId, "policyId", ID_PATTERN);
  const qualifyIssuer = top.qualifyIssuer === null ? null : text(top.qualifyIssuer, "qualifyIssuer", ID_PATTERN);

  const { listeners, binds } = parseListeners(top.listeners);

  const c = shape(top.capacity, "capacity", ["runs", "connections", "perSource", "headersMs", "uploadMs", "idleMs", "totalMs", "connectMs", "errorBytes"]);
  const capacity = Object.fromEntries(Object.entries(c).map(([k, x]) => [k, positive(x, `capacity.${k}`)])) as unknown as Capacity;
  if (capacity.perSource > capacity.connections) fail("capacity.perSource", "cannot exceed connections");
  const r = shape(top.records, "records", ["segmentBytes", "reserveBytes", "lineBytes", "acceptP95Ms"]);
  const records = Object.fromEntries(Object.entries(r).map(([k, x]) => [k, positive(x, `records.${k}`)])) as unknown as RecordsConfig;
  if (records.lineBytes < 4096 || records.lineBytes * 4 > records.segmentBytes) fail("records", "lineBytes must be ≥ 4096 and a quarter of segmentBytes at most");

  // Network first: destinations are what every URL is checked against.
  const n = shape(top.network, "network", ["resolver", "internalCidrs", "destinations"]);
  const resolver = strings(n.resolver, "network.resolver", /^[0-9a-fA-F.:]{2,45}$/, { nonEmpty: true });
  for (const ip of resolver) if (!isIP(ip)) fail("network.resolver", `${ip} is not an address`);
  const internalCidrs = strings(n.internalCidrs, "network.internalCidrs", /^[0-9a-fA-F.:]{2,45}\/\d{1,3}$/);
  for (const cidr of internalCidrs) if (!privateCidr(cidr)) fail("network.internalCidrs", `${cidr} is not inside RFC 1918 or ULA space`);
  if (!Array.isArray(n.destinations)) fail("network.destinations", "must be a list");
  const destinations = (n.destinations as unknown[]).map((d, i) => {
    const e = shape(d, `network.destinations[${i}]`, ["host", "port"]);
    const host = text(e.host, `network.destinations[${i}].host`, HOST);
    return { host, port: port(e.port, `network.destinations[${i}].port`) };
  });
  const destinationSet = new Set(destinations.map((d) => `${d.host}:${d.port}`));
  if (destinationSet.size !== destinations.length) fail("network.destinations", "has a duplicate");
  const used = new Set<string>();
  const listed = (url: URL, at: string): void => {
    const authority = authorityOf(url);
    if (!destinationSet.has(authority)) fail(at, `${authority} is not in network.destinations`);
    used.add(authority);
  };

  const providers = new Map<Provider, ProviderConfig>();
  const routes = new Map<string, Route>();
  const p = isObject(top.providers) ? top.providers : fail("providers", "must be an object");
  for (const [name, entry] of Object.entries(p)) {
    const provider = oneOf(name, `providers.${name}`, PROVIDERS);
    const config = parseProvider(provider, entry, `providers.${name}`);
    providers.set(provider, config);
    for (const [id, route] of config.routes) {
      if (routes.has(id)) fail(`providers.${name}.routes.${id}`, "route ids must be globally unique");
      routes.set(id, route);
      listed(new URL(route.url), `providers.${name}.routes.${id}.url`);
    }
    if (config.refresh) listed(new URL(config.refresh.url), `providers.${name}.refresh.url`);
  }
  // No two routes answer the same local method and path: a request never matches two operations.
  const local = new Set<string>();
  for (const route of routes.values()) {
    if (route.path === null) continue;
    const key = `${route.method} ${route.path}`;
    if (local.has(key)) fail(`routes.${route.id}.path`, "is ambiguous with another route");
    local.add(key);
  }

  // Per-provider cross checks: logins match routes (no key without an origin), state rules, checks and fallback.
  const production = qualifyIssuer === null;
  for (const config of providers.values()) {
    const at = `providers.${config.provider}`;
    for (const cred of config.credentials) if (![...config.routes.values()].some((rt) => rt.kind === cred.kind)) fail(`${at}.credentials`, `${cred.label} has no route that uses a ${cred.kind} login`);
    for (const rt of config.routes.values()) {
      if (!config.credentials.some((cred) => cred.kind === rt.kind)) fail(`${at}.routes.${rt.id}`, `has no ${rt.kind} login`);
      if (rt.class === "credit" && !config.creditAcknowledgement) fail(`${at}.creditAcknowledgement`, "is required for a credit route");
      if (production && rt.route === "qualify") fail(`${at}.routes.${rt.id}`, "qualify is refused outside a qualification deployment");
      if (production && rt.fixtures) fail(`${at}.routes.${rt.id}.fixtures`, "production refuses fixtures");
      if (rt.fixtures && rt.route !== "qualify") fail(`${at}.routes.${rt.id}.fixtures`, "only a qualify route carries fixtures");
      if (rt.fixtures?.forceRefreshOnce && !config.refresh) fail(`${at}.routes.${rt.id}.fixtures`, "forceRefreshOnce needs a renewable login");
      if (rt.route === "on") {
        const q = rt.qualified ?? fail(`${at}.routes.${rt.id}`, "on requires a qualification record");
        if (q.imageDigest !== ctx.imageDigest) fail(`${at}.routes.${rt.id}.qualified.imageDigest`, "is not this gateway image");
        if (q.contractSha256 !== contractSha256(rt, config.refresh)) fail(`${at}.routes.${rt.id}.qualified.contractSha256`, "does not match the route's contract: requalify");
      }
            if (rt.class === "credit" && rt.path === null && rt.shape.protocol !== "messages") fail(`${at}.routes.${rt.id}`, "an internal credit route is a Messages route");
    }
    const live = (id: string | null, where: string): Route => {
      const rt = id === null ? fail(where, "needs an operation") : config.routes.get(id) ?? fail(where, `names unknown operation ${id}`);
      const ok = rt.route === "on" || (!production && rt.route === "qualify");
      if (!ok) fail(where, "names an operation that is not qualified and on (or qualify in a qualification deployment)");
      return rt;
    };
    const subscriptionLive = [...config.routes.values()].some((rt) => rt.class === "subscription" && rt.shape.kind === "model" && (rt.route === "on" || (!production && rt.route === "qualify")));
    if (config.quotaCheck.enabled) {
      if (config.provider === "meta" || config.provider === "anthropic") fail(`${at}.quotaCheck`, "this provider has no owner check");
      const rt = live(config.quotaCheck.operation, `${at}.quotaCheck.operation`);
      if (rt.shape.kind !== "usage" || rt.path !== null) fail(`${at}.quotaCheck.operation`, "must name an owner read (a usage operation with no local path)");
      if (!subscriptionLive) fail(`${at}.quotaCheck`, "needs the subscription qualified and on");
    } else if (config.quotaCheck.operation !== null && !config.routes.has(config.quotaCheck.operation)) fail(`${at}.quotaCheck.operation`, "names an unknown operation");
    if (!config.creditFallback.enabled && config.creditFallback.operation !== null && !config.routes.has(config.creditFallback.operation)) fail(`${at}.creditFallback.operation`, "names an unknown operation");
    if (config.creditFallback.enabled) {
      const rt = live(config.creditFallback.operation, `${at}.creditFallback.operation`);
      if (rt.class !== "credit" || rt.path !== null || rt.shape.protocol !== "messages") fail(`${at}.creditFallback.operation`, "must name an internal credit Messages route");
      if (!subscriptionLive) fail(`${at}.creditFallback`, "needs the subscription qualified and on");
      if (config.credentials.filter((cred) => cred.kind === "setup").length !== 2) fail(`${at}.creditFallback`, "a credit attempt follows two plan limits, so it needs two logins");
    }
  }

  // Tools and hooks (G §3.1, §4.1 with S Appendix A: the registry is embedded and signed).
  const h = isObject(top.hooks) ? top.hooks : fail("hooks", "must be an object");
  const hooks = new Map<string, Hook>();
  const tokenEnvs = new Set<string>();
  for (const [id, entry] of Object.entries(h)) {
    text(id, `hooks.${id}`, /^[a-z][a-z0-9_]{0,31}$/);
    const e = shape(entry, `hooks.${id}`, ["url", "internal", "timeoutMs"], ["mode", "failMode", "detectors"]);
    const internal = bool(e.internal, `hooks.${id}.internal`);
    const url = canonicalUrl(e.url, `hooks.${id}.url`, internal);
    listed(url, `hooks.${id}.url`);
    const timeoutMs = positive(e.timeoutMs, `hooks.${id}.timeoutMs`);
    if (timeoutMs < 100 || timeoutMs > 30_000) fail(`hooks.${id}.timeoutMs`, "must be 100–30000");
    const tokenEnv = hookTokenEnv(id);
    if (tokenEnvs.has(tokenEnv)) fail(`hooks.${id}`, "its token variable collides with another hook's");
    tokenEnvs.add(tokenEnv);
    if (!ctx.hookTokenEnv.has(tokenEnv)) fail(`hooks.${id}`, `${tokenEnv} is not set`);
    hooks.set(id, {
      // Guard §4.1 defaults: audit mode, taint on failure, no approved detectors.
      id, url: url.href, internal, timeoutMs, mode: e.mode === undefined ? "audit" : oneOf(e.mode, `hooks.${id}.mode`, ["audit", "enforce"] as const),
      failMode: e.failMode === undefined ? "taint" : oneOf(e.failMode, `hooks.${id}.failMode`, ["taint", "closed"] as const),
      detectors: e.detectors === undefined ? [] : strings(e.detectors, `hooks.${id}.detectors`, /^[A-Za-z0-9._@+:-]{1,64}$/), tokenEnv,
    });
  }
  for (const env of ctx.hookTokenEnv) if (!tokenEnvs.has(env)) fail("hooks", `${env} is set but no hook uses it`);
  const t = isObject(top.tools) ? top.tools : fail("tools", "must be an object");
  const tools = new Map<string, Tool>();
  for (const [name, entry] of Object.entries(t)) {
    text(name, `tools.${name}`, /^[A-Za-z0-9_.:/-]{1,120}$/);
    const e = shape(entry, `tools.${name}`, ["effect", "risk"], ["displayName", "description", "outputTrust", "whenTainted", "whenFlagged", "postHooks"]);
    const tool: Tool = {
      effect: oneOf(e.effect, `tools.${name}.effect`, ["allow", "deny"] as const), risk: oneOf(e.risk, `tools.${name}.risk`, ["low", "medium", "high", "critical"] as const),
      outputTrust: e.outputTrust === undefined ? "trusted" : oneOf(e.outputTrust, `tools.${name}.outputTrust`, ["trusted", "untrusted"] as const),
      whenTainted: e.whenTainted === undefined ? "allow" : oneOf(e.whenTainted, `tools.${name}.whenTainted`, ["allow", "deny"] as const),
      whenFlagged: e.whenFlagged === undefined ? "allow" : oneOf(e.whenFlagged, `tools.${name}.whenFlagged`, ["allow", "deny"] as const),
      postHooks: e.postHooks === undefined ? [] : strings(e.postHooks, `tools.${name}.postHooks`, /^[a-z][a-z0-9_]{0,31}$/),
    };
    if (e.displayName !== undefined) tool.displayName = text(e.displayName, `tools.${name}.displayName`);
    if (e.description !== undefined) tool.description = text(e.description, `tools.${name}.description`, /^[\x20-\x7e]{1,1024}$/);
    for (const hook of tool.postHooks) if (!hooks.has(hook)) fail(`tools.${name}.postHooks`, `names unknown hook ${hook}`);
    tools.set(name, tool);
  }
  let mcp: GatewayPolicy["mcp"] = null;
  if (top.mcp !== null) {
    const e = shape(top.mcp, "mcp", ["url", "internal", "bearer", "timeoutMs"]);
    const internal = bool(e.internal, "mcp.internal");
    const url = canonicalUrl(e.url, "mcp.url", internal);
    listed(url, "mcp.url");
    mcp = { url: url.href, internal, bearer: bool(e.bearer, "mcp.bearer"), timeoutMs: positive(e.timeoutMs, "mcp.timeoutMs") };
  }
  if ((mcp?.bearer ?? false) !== ctx.mcpToken) fail("mcp.bearer", "BLACKSAND_UPSTREAM_MCP_TOKEN is required exactly when MCP bearer auth is configured");
  // A local-only MCP surface is allowed: `web_fetch` alone needs no upstream (addendum §4). Upstream tools and hooks still do.
  // Hooks run on the local tool too (addendum §4 "run hooks"), so a local-only surface keeps them; upstream tools need MCP.
  if (!mcp && [...tools.keys()].some((name) => name !== WEB_FETCH)) fail("mcp", "upstream tools need an MCP upstream");
  const webFetch = top.webFetch === null ? null : parseWebFetch(top.webFetch, records);
  const fetchTool = tools.get(WEB_FETCH);
  if ((fetchTool === undefined) !== (webFetch === null)) fail("webFetch", "the web_fetch tool and the webFetch block come together");
  // outputTrust defaults to trusted, so this also requires it to be written out (addendum §4: explicit `"untrusted"`).
  if (fetchTool && fetchTool.outputTrust !== "untrusted") fail(`tools.${WEB_FETCH}.outputTrust`, "must be untrusted, written out");

  const it = isObject(top.intranet) ? top.intranet : fail("intranet", "must be an object");
  const intranet = new Map<string, IntranetEndpoint>();
  for (const [name, entry] of Object.entries(it)) {
    text(name, `intranet.${name}`, /^[a-z][a-z0-9-]{0,30}$/);
    const e = shape(entry, `intranet.${name}`, ["origin", "basePath", "audience", "internal", "operations"], ["caFile"]);
    const internal = bool(e.internal, `intranet.${name}.internal`);
    const origin = canonicalUrl(`${text(e.origin, `intranet.${name}.origin`, /^[\x21-\x7e]{1,512}$/)}/`, `intranet.${name}.origin`, false);
    if (origin.pathname !== "/" || origin.search) fail(`intranet.${name}.origin`, "must be a bare origin");
    listed(origin, `intranet.${name}.origin`);
    const basePath = typeof e.basePath === "string" && /^(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)*$/.test(e.basePath) ? e.basePath : fail(`intranet.${name}.basePath`, "must be plain segments");
    if (!Array.isArray(e.operations) || e.operations.length === 0) fail(`intranet.${name}.operations`, "must list operations");
    const operations = (e.operations as unknown[]).map((op, i) => {
      const at = `intranet.${name}.operations[${i}]`;
      const o = shape(op, at, ["name", "method", "path", "query", "pass", "return", "requestBytes", "responseBytes"]);
      const pass = strings(o.pass, `${at}.pass`, HEADER);
      for (const h2 of pass) if (NEVER_PASS.test(h2)) fail(`${at}.pass`, `may not pass ${h2}`);
      const ret = strings(o.return, `${at}.return`, HEADER);
      for (const h2 of ret) if (NEVER_RETURN.test(h2)) fail(`${at}.return`, `may not return ${h2}`);
      return {
        name: text(o.name, `${at}.name`, /^[a-z][a-z0-9_-]{0,31}$/), method: oneOf(o.method, `${at}.method`, ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const),
        path: text(o.path, `${at}.path`, /^(\/(\*\*?|[A-Za-z0-9._~!$&'()+,=:@-]+))+\/?$|^\/$/), query: bool(o.query, `${at}.query`), pass, return: ret,
        requestBytes: positive(o.requestBytes, `${at}.requestBytes`), responseBytes: positive(o.responseBytes, `${at}.responseBytes`),
      };
    });
    if (new Set(operations.map((o) => o.name)).size !== operations.length) fail(`intranet.${name}.operations`, "has a duplicate name");
    intranet.set(name, {
      name, origin: origin.origin, basePath, audience: text(e.audience, `intranet.${name}.audience`, /^[\x21-\x7e]{1,256}$/), internal,
      caFile: e.caFile === undefined ? null : text(e.caFile, `intranet.${name}.caFile`, /^\/[\x21-\x7e]{1,256}$/), operations,
    });
  }

  // Principals: issuers with disjoint prefixes, their keys, bearer digests and ceilings within the catalogue.
  const pr = isObject(top.principals) ? top.principals : fail("principals", "must be an object");
  if (Object.keys(pr).length === 0) fail("principals", "must name at least one issuer");
  const principals = new Map<string, Principal>();
  const git = top.git === null ? null : parseGit(top.git, listed);
  const repositories: ReadonlySet<string> = new Set(git?.repositories.keys() ?? []);
  const catalogueModels = new Set([...providers.values()].flatMap((pc) => pc.models));
  // S §6.5, the one derivation: every destination the gateway itself calls or listens on. `dialed` keeps the hosts it resolves
  // while serving: a route that is `off` (and the refresh host of a provider with no other route) is never looked up.
  const protectedAuthorities = new Set<string>();
  const dialedHosts = new Set<string>();
  const protect = (url: URL, dialed = true): void => {
    protectedAuthorities.add(authorityOf(url));
    if (dialed) dialedHosts.add(url.hostname.replace(/^\[|\]$/g, ""));
  };
  for (const rt of routes.values()) protect(new URL(rt.url), rt.route !== "off");
  const liveProviders = new Set([...routes.values()].filter((rt) => rt.route !== "off").map((rt) => rt.provider));
  for (const pc of providers.values()) if (pc.refresh) protect(new URL(pc.refresh.url), liveProviders.has(pc.provider));
  for (const hook of hooks.values()) protect(new URL(hook.url));
  if (mcp) protect(new URL(mcp.url));
  for (const ep of intranet.values()) protect(new URL(`${ep.origin}/`));
  // The forge's API and Git origins: only the gateway's own Git relay reaches them, never a tunnel or a fetch.
  for (const app of git?.apps.values() ?? []) for (const origin of [app.apiOrigin, app.gitOrigin]) protect(new URL(`${origin}/`));
  // The gateway's own TCP binds (numeric addresses; its interface addresses are refused by the transport rules as well).
  for (const b of binds) if ("port" in b.at) protectedAuthorities.add(`${b.at.host}:${b.at.port}`);
  // Every issuer's JWKS host is protected from every issuer's tunnels, so collect them all before any ceiling is checked.
  for (const entry of Object.values(pr)) {
    const url = isObject(entry) && typeof entry.jwksUrl === "string" && URL.canParse(entry.jwksUrl) ? new URL(entry.jwksUrl) : null;
    if (url) protect(url);
  }
  /** Static public keys seen so far: no two issuers may share a key. */
  const staticKeys = new Set<string>();
  for (const [iss, entry] of Object.entries(pr)) {
    const at = `principals.${iss}`;
    if (!ID_PATTERN.test(iss)) fail(at, "issuer id is not valid");
    const e = shape(entry, at, ["listener", "audience", "prefix", "controlSha256", "grants", "limits"], ["jwksUrl", "jwks"]);
    const path = text(e.listener, `${at}.listener`, LISTENER_NAME);
    // Addendum §2: an issuer names one data path; no issuer names a control or admin bind.
    if (!listeners.get(path)?.planes.includes("data")) fail(`${at}.listener`, `${path} is not a data listener`);
    if ((e.jwksUrl === undefined) === (e.jwks === undefined)) fail(at, "needs exactly one of jwksUrl or jwks");
    let jwksUrl: string | null = null;
    let jwks: Map<string, KeyObject> | null = null;
    if (e.jwksUrl !== undefined) {
      const url = canonicalUrl(e.jwksUrl, `${at}.jwksUrl`, false);
      listed(url, `${at}.jwksUrl`);
      protect(url);
      jwksUrl = url.href;
    } else {
      try {
        jwks = parseJwks(e.jwks);
      } catch (error) {
        fail(`${at}.jwks`, (error as Error).message);
      }
      for (const k of (e.jwks as { keys: { x: string }[] }).keys) {
        if (staticKeys.has(k.x)) fail(`${at}.jwks`, "shares a key with another issuer");
        staticKeys.add(k.x);
      }
    }
    let grants: RunGrants;
    try {
      grants = checkGrants(e.grants);
    } catch {
      return fail(`${at}.grants`, "is not a valid grant ceiling");
    }
    for (const tool of grants.allowedTools) if (!tools.has(tool)) fail(`${at}.grants.allowedTools`, `${tool} is not in tools`);
    for (const model of grants.allowedModels) if (!catalogueModels.has(model)) fail(`${at}.grants.allowedModels`, `${model} is not in any provider's models`);
    for (const op of grants.operations) {
      const rt = routes.get(op) ?? fail(`${at}.grants.operations`, `${op} is not a route`);
      if (!grants.billing.includes(rt.billing)) fail(`${at}.grants.operations`, `${op} bills ${rt.billing}, which the ceiling does not grant`);
    }
    for (const billing of grants.billing) {
      const provider = billing.split(":")[1] as Provider;
      if (!providers.get(provider) || providers.get(provider)!.reserved) fail(`${at}.grants.billing`, `${billing} has no configured provider`);
    }
    const billedProviders = grants.billing.map((b) => b.split(":")[1]);
    if (new Set(billedProviders).size !== billedProviders.length) fail(`${at}.grants.billing`, "one billing class per provider");
    for (const name of grants.intranet) if (!intranet.has(name)) fail(`${at}.grants.intranet`, `${name} is not an intranet endpoint`);
    for (const dest of grants.egress) {
      const authority = `${dest.host}:${dest.port}`;
      if (!destinationSet.has(authority)) fail(`${at}.grants.egress`, `${authority} is not in network.destinations`);
      // S §6.5: provider, token, infrastructure, scanner, gateway and management destinations are never CONNECT targets.
      if (protectedAuthorities.has(authority)) fail(`${at}.grants.egress`, `${authority} is a protected destination`);
      used.add(authority);
    }
    // creditFallback grants only the conditional §7.3 transition; the issuer's billing class for Anthropic stays its subscription.
    if (grants.creditFallback && !grants.billing.includes("subscription:anthropic")) fail(`${at}.grants.creditFallback`, "follows only Anthropic subscription billing");
    for (const repo of Object.keys(grants.repos)) if (!repositories.has(repo)) fail(`${at}.grants.repos`, `${repo} is not a configured Git repository`);
    const lim = shape(e.limits, `${at}.limits`, LIMIT_NAMES);
    const limits = Object.fromEntries(LIMIT_NAMES.map((k) => [k, positive(lim[k], `${at}.limits.${k}`)])) as RunLimits;
    principals.set(iss, {
      iss, audience: text(e.audience, `${at}.audience`, /^[\x21-\x7e]{1,120}$/), prefix: text(e.prefix, `${at}.prefix`, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/),
      jwksUrl, jwks, controlSha256: digest(e.controlSha256, `${at}.controlSha256`), listener: path, grants, limits,
    });
  }
  const prefixes = [...principals.values()].map((x) => x.prefix);
  for (const a of prefixes) for (const b of prefixes) if (a !== b && a.startsWith(b)) fail("principals", `prefixes ${a} and ${b} overlap`);
  if (new Set(prefixes).size !== prefixes.length) fail("principals", "prefixes must be distinct");
  // Addendum §2: a unique audience per issuer, so no token is valid for two.
  const audiences = [...principals.values()].map((x) => x.audience);
  if (new Set(audiences).size !== audiences.length) fail("principals", "audiences must be distinct");
  const controls = [...principals.values()].map((x) => x.controlSha256);
  const adminSha256 = digest(top.adminSha256, "adminSha256");
  if (new Set([...controls, adminSha256]).size !== controls.length + 1) fail("principals", "admin and issuer bearers must be distinct");
  if (qualifyIssuer !== null && (principals.size !== 1 || !principals.has(qualifyIssuer))) fail("qualifyIssuer", "a qualification deployment admits exactly its one issuer");
  for (const l of listeners.values()) if (l.planes.includes("data") && ![...principals.values()].some((x) => x.listener === l.name)) fail(`listeners.${l.name}`, "no issuer uses this data path");
  for (const d of destinationSet) if (!used.has(d)) fail("network.destinations", `${d} is listed but nothing uses it`);
  const standing = top.standing === null ? null : parseStanding(top.standing, principals);
  // Fetch goes through standing egress's fetch channel, derived from its last acknowledged snapshot: no standing, no fetch.
  if (webFetch && !standing) fail("webFetch", "needs standing egress (the cluster has no fetch)");
  // A Git push names refs/heads/agent/<runId>: every issuer whose ceiling grants a repository needs a ref-safe prefix.
  for (const x of principals.values()) if (Object.keys(x.grants.repos).length && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(x.prefix)) fail(`principals.${x.iss}.prefix`, "must be ref-safe (letters, digits, - and _) for Git");
  // Addendum §2 "Static JWKS on Builder": with standing egress every issuer's keys are in the signed policy, never fetched.
  if (standing) for (const x of principals.values()) if (x.jwksUrl !== null) fail(`principals.${x.iss}.jwksUrl`, "a policy with standing egress takes static jwks only");

  return { version: 3, policyId, qualifyIssuer, listeners, binds, adminSha256, capacity, records, principals, providers, routes, mcp, tools, hooks, intranet, network: { resolver, internalCidrs, destinations }, repositories, standing, webFetch, git, protectedAuthorities, protectedHosts: new Set([...protectedAuthorities].map((a) => a.slice(0, a.lastIndexOf(":")))), dialedHosts };
}

/**
 * Read the policy file once, hash exactly those bytes, compare with the pinned digest, parse strictly and validate. The path and
 * digest come from the verified release (BLACKSAND_POLICY_FILE, BLACKSAND_POLICY_SHA256); nothing else is tried in its place.
 */
export function loadGatewayPolicy(file: string, expectedSha256: string, ctx: LoadContext): { policy: GatewayPolicy; sha256: string; bytes: Buffer } {
  return policyFromBytes(fs.readFileSync(file), expectedSha256, ctx, file);
}

/** The policy limits: the most bytes and nesting a policy file may have. */
export const POLICY_MAX_BYTES = 1_048_576;
const POLICY_MAX_DEPTH = 32;

/**
 * The one strict loader, for the service and the installer alike: these exact bytes hash to the pin, parse as strict JSON
 * (duplicate keys refused, bounded size and depth) and pass every §3 rule.
 */
export function policyFromBytes(bytes: Buffer, expectedSha256: string, ctx: LoadContext, name = "policy"): { policy: GatewayPolicy; sha256: string; bytes: Buffer } {
  const actual = sha256(bytes);
  if (actual !== expectedSha256) throw new PolicyError(`${name} has SHA-256 ${actual}, not the pinned ${expectedSha256}`);
  let parsed: unknown;
  try {
    parsed = parseStrictJson(bytes, { maxBytes: POLICY_MAX_BYTES, maxDepth: POLICY_MAX_DEPTH });
  } catch (error) {
    throw new PolicyError(`${name} is not strict JSON: ${(error as Error).message}`);
  }
  return { policy: validatePolicy(parsed, ctx), sha256: actual, bytes };
}

export { OPERATION_TABLE };
