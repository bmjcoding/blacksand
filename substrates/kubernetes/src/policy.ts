// A run's grants as data: the egress destinations, the user's intranet tokens
// (delegations) checked before anything is created, the floor's two ports, and
// the digests the run record pins. What each grant means (routes, models,
// endpoints, their upstreams) is the gateway's signed policy, not the runner's:
// the runner only names what it asks for, and the gateway intersects it with
// the issuer's ceiling.

import { createHash } from "node:crypto";

import type { EgressGrant } from "../../../services/gateway/src/ed25519-jwt.ts";
import type { Limits } from "../sandbox/proxy.ts";

export type { EgressGrant, Limits };

/**
 * The floor's two ports: the only TCP ports a sandbox may reach on the gateway's range (node.ts renders them into the floor's
 * rules). The gateway's data and CONNECT listeners must use exactly these; any other pair is refused, never widened.
 */
export const PORTS = { connect: 3128, model: 8080 } as const;

const MiB = 1024 * 1024;

/** The service proxy's limits (service-policy.ts): run limits are the gateway's, from its policy and the token. */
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
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
/** An AWS Region's name, for `eks-nodegroups --region`. Nothing defaults one: the operator always names it. */
const REGION_NAME = "[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}";
export const REGION = new RegExp(`^${REGION_NAME}$`);
/** An intranet endpoint's name as the gateway's policy gives it. */
export const ENDPOINT = /^[a-z][a-z0-9-]{0,30}$/;

/** `host:port`, a DNS name (no wildcards, no IP literals) and a port. `private` marks a host meant to be on a private network. */
export function parseAllow(text: string, isPrivate = false): EgressGrant {
  const at = text.lastIndexOf(":");
  const host = text.slice(0, at).toLowerCase();
  const port = Number(text.slice(at + 1));
  if (at < 1 || !HOST.test(host) || /^[0-9.]+$/.test(host)) throw new PolicyError(`allow ${JSON.stringify(text)}: needs host:port with a DNS name`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PolicyError(`allow ${JSON.stringify(text)}: port must be 1-65535`);
  return { host, port, private: isPrivate };
}

export function assertModel(model: string): string {
  if (!MODEL.test(model)) throw new PolicyError(`model ${JSON.stringify(model)} isn't a model id`);
  return model;
}

/** The longest delegation the runner sends: the whole PUT body must stay under the gateway's 64 KiB. */
export const DELEGATION_BYTES = 16384;

/** A JWT's claims, unverified (three base64url parts, a JSON object in the middle); null for anything else. */
export function jwtClaims(token: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(token)) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof claims === "object" && claims !== null && !Array.isArray(claims) ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A claim fit to record: printable ASCII, 1 to 256 characters; else null. */
const claimText = (value: unknown): string | null => (typeof value === "string" && /^[\x20-\x7e]{1,256}$/.test(value) ? value : null);

/** What the run record keeps of the user's token for an endpoint: who it's for, whose it is, and when it ends. Never the token. */
export interface Delegation {
  endpoint: string;
  /** The token's own `aud`, as it says; the gateway checks it against the endpoint's audience. */
  audience: string | null;
  sub: string | null;
  iss: string | null;
  jti: string | null;
  exp: string;
}

/**
 * The user's token for an endpoint, checked before anything is created: a JWT no larger than the runner sends, not expiring
 * within a minute, and not living more than an hour past the run's deadline (short-lived tokens are the promise). Nothing is
 * verified here: the gateway checks its audience against the endpoint and its expiry on every call, and the endpoint verifies
 * it. Errors name the endpoint and the check, never the token.
 */
export function checkToken(endpoint: string, token: string, nowMs: number, deadlineMs: number): Delegation {
  const at = `the token for intranet endpoint ${endpoint}`;
  if (!ENDPOINT.test(endpoint)) throw new PolicyError(`intranet endpoint ${JSON.stringify(endpoint)}: the name must match ${ENDPOINT}`);
  if (Buffer.byteLength(token) > DELEGATION_BYTES) throw new PolicyError(`${at} is over ${DELEGATION_BYTES} bytes, more than the runner sends`);
  const claims = jwtClaims(token);
  if (!claims) throw new PolicyError(`${at} isn't a JWT (three base64url parts, a JSON object in the middle)`);
  const exp = typeof claims.exp === "number" && claims.exp > 0 && claims.exp < 253_402_300_800 ? claims.exp * 1000 : null;
  if (exp === null) throw new PolicyError(`${at} has no numeric exp`);
  if (exp <= nowMs + 60_000) throw new PolicyError(`${at} has expired, or expires within 60 s`);
  if (exp > deadlineMs + 3_600_000) throw new PolicyError(`${at} lives more than an hour past the run's deadline: give a short-lived one`);
  const aud = Array.isArray(claims.aud) ? claims.aud.map(claimText).filter((a) => a !== null).join(" ") || null : claimText(claims.aud);
  return { endpoint, audience: aud, sub: claimText(claims.sub), iss: claimText(claims.iss), jti: claimText(claims.jti), exp: new Date(exp).toISOString() };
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
