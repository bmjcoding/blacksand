// A run's network policy as data: the egress allowlist, the model route and
// grant, the intranet endpoints and the user's tokens for them, the proxy's
// limits and config, and the digests the run record pins.

import { createHash } from "node:crypto";

import { claimText, expiresMs, forAudience, jwtClaims, TOKEN_BYTES, type Allow, type IntranetOperation, type Limits, type ProxyConfig, type Route, type RouteName } from "../sandbox/proxy.ts";

export type { Allow, IntranetOperation, Limits, ProxyConfig, Route };

export const PORTS = { connect: 3128, model: 8080 } as const;

export type RouteKind = RouteName;

/** A model route as the caller gives it: which API, the backend, and the Secret holding its credential. */
export interface KeyRouteSpec {
  kind: RouteKind;
  /** The backend's bare origin, e.g. https://api.anthropic.com. */
  origin: string;
  /** "" or a path prefix the provider's API sits under. */
  basePath: string;
  /** Secret (in the egress namespace) whose `key` entry is the backend credential. */
  secret: string;
}

/**
 * A route to Amazon Bedrock, which serves both agents' own API shapes
 * (`/anthropic/v1/messages`, `/openai/v1/responses`). No Secret: the proxy
 * signs each request with its own Pod's role credentials (EKS Pod Identity).
 * `models` maps each model the run may name to its Bedrock id (an inference
 * profile, which also says which Regions may serve it).
 */
export interface BedrockRouteSpec {
  kind: RouteKind;
  origin: string;
  basePath: string;
  bedrock: { region: string; service: "bedrock" | "bedrock-mantle"; models: Record<string, string> };
}

export type RouteSpec = KeyRouteSpec | BedrockRouteSpec;

const MiB = 1024 * 1024;

/** Per-run proxy limits. Generous for one coding task; each is a ceiling the proxy enforces, recorded in the run's policy. */
export const DEFAULT_LIMITS: Limits = {
  tunnels: 32,
  requests_inflight: 8,
  requests_total: 2000,
  intranet_requests_total: 1000,
  request_bytes: 16 * MiB,
  response_bytes: 64 * MiB,
  tunnel_bytes: 512 * MiB,
  tunnel_seconds: 1800,
  request_seconds: 1200,
  // Below the kubelet's default 10 MiB log rotation, so `kubectl logs` always has all of it.
  audit_bytes: 4 * MiB,
};

export class PolicyError extends Error {}

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Plain segments only: no empty, "." or ".." segment can move the path.
const BASE_PATH = /^(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)*$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
/** An AWS Region's name, for a Bedrock route and `eks-nodegroups --region`. Nothing defaults one: the operator always names it. */
const REGION_NAME = "[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}";
export const REGION = new RegExp(`^${REGION_NAME}$`);

/** `host:port`, a DNS name (no wildcards, no IP literals) and a port. `private` marks a host meant to be on a private network. */
export function parseAllow(text: string, isPrivate = false): Allow {
  const at = text.lastIndexOf(":");
  const host = text.slice(0, at).toLowerCase();
  const port = Number(text.slice(at + 1));
  if (at < 1 || !HOST.test(host) || /^[0-9.]+$/.test(host)) throw new PolicyError(`allow ${JSON.stringify(text)}: needs host:port with a DNS name`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PolicyError(`allow ${JSON.stringify(text)}: port must be 1-65535`);
  return { host, port, private: isPrivate };
}

/** An origin and a plain path prefix, from a URL with one of these schemes and no credentials, query or fragment. */
function originAndBase(text: string, at: string, schemes: readonly string[]): { origin: string; basePath: string } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new PolicyError(`${at}: ${JSON.stringify(text)} isn't a URL`);
  }
  if (!schemes.includes(url.protocol)) throw new PolicyError(`${at}: the URL must be ${schemes.map((s) => s.slice(0, -1)).join(" or ")}`);
  if (url.username || url.password || url.search || url.hash) throw new PolicyError(`${at}: the URL can't carry credentials, a query or a fragment`);
  const basePath = url.pathname.replace(/\/$/, "");
  if (!BASE_PATH.test(basePath)) throw new PolicyError(`${at}: the path must be plain segments`);
  return { origin: url.origin, basePath };
}

/**
 * `KIND=URL@SECRET`, e.g. `anthropic=https://api.anthropic.com@anthropic-key`: the URL is an origin and an optional plain path
 * prefix. Or `KIND=bedrock-runtime:REGION`: Amazon Bedrock in that Region, its host and SigV4 service name both following from
 * the endpoint's name (bedrock-mantle too), so they can't disagree; `backendModels` names each granted model's Bedrock id.
 */
export function parseRoute(text: string, backendModels: Record<string, string> = {}): RouteSpec {
  const bedrock = new RegExp(`^(anthropic|openai)=bedrock-(runtime|mantle):(${REGION_NAME})$`).exec(text);
  if (bedrock) {
    const [, kind = "", endpoint, region = ""] = bedrock;
    const runtime = endpoint === "runtime";
    for (const id of [...Object.keys(backendModels), ...Object.values(backendModels)]) assertModel(id);
    return { kind: kind as RouteKind, origin: runtime ? `https://bedrock-runtime.${region}.amazonaws.com` : `https://bedrock-mantle.${region}.api.aws`, basePath: `/${kind}`, bedrock: { region, service: runtime ? "bedrock" : "bedrock-mantle", models: { ...backendModels } } };
  }
  const m = /^(anthropic|openai)=([^@\s]+)@([a-z0-9-]+)$/.exec(text);
  if (!m) throw new PolicyError(`route ${JSON.stringify(text)}: needs KIND=URL@SECRET or KIND=bedrock-runtime:REGION, KIND anthropic or openai`);
  const [, kind, upstream = "", secret = ""] = m;
  const { origin, basePath } = originAndBase(upstream, `route ${kind}`, ["https:", "http:"]);
  if (!NAME.test(secret)) throw new PolicyError(`route ${kind}: ${JSON.stringify(secret)} isn't a Secret name`);
  return { kind: kind as RouteKind, origin, basePath, secret };
}

export function assertModel(model: string): string {
  if (!MODEL.test(model)) throw new PolicyError(`model ${JSON.stringify(model)} isn't a model id`);
  return model;
}

export const secretMount = (kind: RouteKind) => `/secrets/${kind}`;
/** Where the proxy finds the user's tokens: the run's own Secret, one file per endpoint, mounted into its Pod only. */
export const TOKENS_MOUNT = "/run/blacksand/tokens";
/** An endpoint's CA as a file in the proxy's ConfigMap (mounted at /proxy). */
export const caFile = (endpoint: string) => `ca-${endpoint}.pem`;

// ---- Intranet endpoints: what the agent may call as the user ----

/** An intranet endpoint from the policy file, checked: where it is, the audience its token must carry, its CA, and the calls the agent may make. */
export interface IntranetSpec {
  name: string;
  origin: string;
  basePath: string;
  audience: string;
  /** The PEM that replaces the default roots for this endpoint, and its digest; null for the defaults. */
  ca: { pem: string; sha256: string } | null;
  operations: IntranetOperation[];
}

const ENDPOINT = /^[a-z][a-z0-9-]{0,30}$/;
const OPERATION_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const AUDIENCE = /^[\x20-\x7e]{1,256}$/;
// Plain literal segments, `*` (one segment) and, last, `**` (the rest); a trailing slash is literal.
const TEMPLATE = /^(?=\/)(?:\/(?:(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+|\*))*(?:\/\*\*|\/)?$/;

/** An object with these keys only: any other is a typo or a feature this doesn't have, and either way an error. */
function fields(value: unknown, keys: readonly string[], at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new PolicyError(`${at} must be an object`);
  const extra = Object.keys(value).find((k) => !keys.includes(k));
  if (extra !== undefined) throw new PolicyError(`${at}: unknown key ${JSON.stringify(extra)}`);
  return value as Record<string, unknown>;
}

const repeated = (list: readonly string[]) => list.find((x, i) => list.indexOf(x) !== i);

function parseOperation(value: unknown, at: string): IntranetOperation {
  const o = fields(value, ["id", "method", "path", "query"], `${at}: an operation`);
  if (typeof o.id !== "string" || !OPERATION_ID.test(o.id)) throw new PolicyError(`${at}: operation id ${JSON.stringify(o.id)} must match ${OPERATION_ID}`);
  const op = `${at}: operation ${o.id}`;
  if (typeof o.method !== "string" || !METHODS.includes(o.method)) throw new PolicyError(`${op}: the method must be one of ${METHODS.join(" ")}`);
  if (typeof o.path !== "string" || !TEMPLATE.test(o.path)) throw new PolicyError(`${op}: the path must start with / and be plain segments, * and a last **`);
  if (o.query !== undefined && typeof o.query !== "boolean") throw new PolicyError(`${op}: query must be true or false`);
  return { id: o.id, method: o.method, path: o.path, query: o.query === true };
}

function parseEndpoint(value: unknown, readCa: (file: string) => string): IntranetSpec {
  const e = fields(value, ["name", "url", "audience", "ca_file", "operations"], "an intranet endpoint");
  if (typeof e.name !== "string" || !ENDPOINT.test(e.name)) throw new PolicyError(`intranet endpoint ${JSON.stringify(e.name)}: the name must match ${ENDPOINT}`);
  const at = `intranet endpoint ${e.name}`;
  if (typeof e.url !== "string") throw new PolicyError(`${at}: needs a url`);
  const { origin, basePath } = originAndBase(e.url, at, ["https:"]);
  if (typeof e.audience !== "string" || !AUDIENCE.test(e.audience)) throw new PolicyError(`${at}: the audience must be 1 to 256 printable characters`);
  let ca: IntranetSpec["ca"] = null;
  if (e.ca_file !== undefined) {
    if (typeof e.ca_file !== "string" || !e.ca_file) throw new PolicyError(`${at}: ca_file must be a file name`);
    let pem: string;
    try {
      pem = readCa(e.ca_file);
    } catch {
      throw new PolicyError(`${at}: can't read ca_file ${JSON.stringify(e.ca_file)}`);
    }
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) throw new PolicyError(`${at}: ca_file holds no PEM certificate`);
    ca = { pem, sha256: sha256(pem) };
  }
  if (!Array.isArray(e.operations) || e.operations.length < 1 || e.operations.length > 64) throw new PolicyError(`${at}: needs 1 to 64 operations`);
  const operations = e.operations.map((o) => parseOperation(o, at));
  const twice = repeated(operations.map((o) => o.id));
  if (twice !== undefined) throw new PolicyError(`${at}: operation ${twice} is listed twice`);
  return { name: e.name, origin, basePath, audience: e.audience, ca, operations };
}

/** The intranet policy (`--intranet FILE`): 1 to 16 endpoints. `readCa` reads a CA file it names, relative to the policy file. */
export function parseIntranet(text: string, readCa: (file: string) => string): IntranetSpec[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PolicyError("the intranet policy isn't JSON");
  }
  const policy = fields(value, ["endpoints"], "the intranet policy");
  if (!Array.isArray(policy.endpoints) || policy.endpoints.length < 1 || policy.endpoints.length > 16) throw new PolicyError("the intranet policy needs 1 to 16 endpoints");
  const endpoints = policy.endpoints.map((e) => parseEndpoint(e, readCa));
  const twice = repeated(endpoints.map((e) => e.name));
  if (twice !== undefined) throw new PolicyError(`intranet endpoint ${twice} is listed twice`);
  return endpoints;
}

/** What the run record keeps of the user's token for an endpoint: who it's for, whose it is, and when it ends. Never the token. */
export interface Delegation {
  endpoint: string;
  audience: string;
  sub: string | null;
  iss: string | null;
  jti: string | null;
  exp: string;
}

/**
 * The user's token for an endpoint, checked before anything is created: a JWT
 * no larger than the proxy reads, for that endpoint's audience, not expiring
 * within a minute, and not living more than an hour past the run's deadline
 * (short-lived tokens are the promise; a long-lived one is a mistake). Nothing is verified: the endpoint
 * does that. Errors name the endpoint and the check, never the token.
 */
export function checkToken(endpoint: IntranetSpec, token: string, nowMs: number, deadlineMs: number): Delegation {
  const at = `the token for intranet endpoint ${endpoint.name}`;
  if (Buffer.byteLength(token) > TOKEN_BYTES) throw new PolicyError(`${at} is over ${TOKEN_BYTES} bytes, more than the proxy reads`);
  const claims = jwtClaims(token);
  if (!claims) throw new PolicyError(`${at} isn't a JWT (three base64url parts, a JSON object in the middle)`);
  const exp = expiresMs(claims);
  if (exp === null) throw new PolicyError(`${at} has no numeric exp`);
  if (!forAudience(claims, endpoint.audience)) throw new PolicyError(`${at} isn't for audience ${JSON.stringify(endpoint.audience)}`);
  if (exp <= nowMs + 60_000) throw new PolicyError(`${at} has expired, or expires within 60 s`);
  if (exp > deadlineMs + 3_600_000) throw new PolicyError(`${at} lives more than an hour past the run's deadline: give a short-lived one`);
  return { endpoint: endpoint.name, audience: endpoint.audience, sub: claimText(claims.sub), iss: claimText(claims.iss), jti: claimText(claims.jti), exp: new Date(exp).toISOString() };
}

export interface ProxyInputs {
  run: string;
  allow: readonly Allow[];
  /** The one route the run's agent uses; the proxy has no other. Null: no route, so the model listener grants nothing. */
  route: RouteSpec | null;
  /** The model ids the run may name (none without a route). */
  models: readonly string[];
  tokenSha256: string;
  expiresAt: number;
  limits?: Limits;
  /** The run's intranet endpoints; none when it has none. */
  intranet?: readonly IntranetSpec[];
}

export function proxyConfig(p: ProxyInputs): ProxyConfig {
  if (p.route && !p.models.length) throw new PolicyError("a run with a model route needs at least one granted model");
  if (!p.route && p.models.length) throw new PolicyError("a run without a model route can't grant models");
  return {
    run: p.run,
    expires_at: p.expiresAt,
    token_sha256: p.tokenSha256,
    limits: p.limits ?? DEFAULT_LIMITS,
    connect: { port: PORTS.connect, allow: [...p.allow].sort((a, b) => `${a.host}:${a.port}`.localeCompare(`${b.host}:${b.port}`)) },
    model: {
      port: PORTS.model,
      routes: p.route ? [routeConfig(p.route, [...new Set(p.models.map(assertModel))].sort())] : [],
    },
    ...(p.intranet?.length
      ? {
          intranet: {
            endpoints: p.intranet.map((e) => ({ name: e.name, origin: e.origin, base_path: e.basePath, audience: e.audience, token_file: `${TOKENS_MOUNT}/${e.name}`, ca_file: e.ca ? `/proxy/${caFile(e.name)}` : null, operations: e.operations })),
          },
        }
      : {}),
  };
}

/** The proxy's view of a route: a key's header and file, or Bedrock's Region, service and the Bedrock id of each granted model. */
function routeConfig(route: RouteSpec, models: string[]): Route {
  const at = { name: route.kind, origin: route.origin, base_path: route.basePath };
  if (!("bedrock" in route)) return { ...at, header: route.kind === "anthropic" ? "x-api-key" : "authorization", secret_file: `${secretMount(route.kind)}/key`, models };
  const map = route.bedrock.models;
  const missing = models.find((m) => !Object.hasOwn(map, m));
  if (missing !== undefined) throw new PolicyError(`model ${missing} has no Bedrock id: give --backend-model ${missing}=ID (an inference profile)`);
  return { ...at, models, auth: "sigv4", region: route.bedrock.region, service: route.bedrock.service, backend_models: Object.fromEntries(models.map((m) => [m, map[m] ?? ""])) };
}

/** JSON with keys sorted at every level, so equal objects have equal digests. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
