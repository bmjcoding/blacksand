// Ed25519 run tokens with Node's own node:crypto: a JWT (alg "EdDSA") and its RFC 7517 JWKS (spec §2.1).
// The runner signs one token per run and renewal; the gateway verifies it against the issuer's published keys. A token carries
// the run's identity, its absolute deadline and its grants. It authorizes nothing by itself: the gateway acts on a token only
// after the issuer's control plane has admitted it (runs.ts). Where its protection ends: a stolen private key signs new sessions
// within that issuer's ceiling until the key is rotated out of the JWKS.
import { isDnsName } from "./names.ts";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";

export interface Ed25519Jwk {
  kty: "OKP";
  crv: "Ed25519";
  alg: "EdDSA";
  use: "sig";
  kid: string;
  x: string;
}

export interface JwksDocument {
  keys: Ed25519Jwk[];
}

/** One CONNECT destination a run may open: exact host and port, and whether it is meant to be on a private network. */
export interface EgressGrant {
  host: string;
  port: number;
  private: boolean;
}

/** What a run may use. The gateway intersects every field with the issuer's ceiling and the policy's catalogue. */
export interface RunGrants {
  allowedTools: string[];
  allowedModels: string[];
  /** One billing class per provider: `subscription:<provider>` or `credit:anthropic`. */
  billing: string[];
  /** Globally unique operation (route) ids from the policy. */
  operations: string[];
  egress: EgressGrant[];
  /** Intranet endpoint names. */
  intranet: string[];
  /** Opt-in to the one conditional credit attempt after two proven plan limits (spec §7.3). */
  creditFallback: boolean;
  /** Git repositories by policy key (`gh/<owner>/<name>`) and the access granted: `read` (upload-pack) or `write` (also
   *  receive-pack). Required; an empty object grants no repository. */
  repos: Record<string, RepoAccess>;
}

/** Repository access, ordered: absent < read < write. */
export type RepoAccess = "read" | "write";
export const REPO_ACCESS: readonly RepoAccess[] = ["read", "write"];
/** A repository's policy key: forge, owner and name, each a plain lowercase-safe segment (addendum §4 Git). */
export const REPO_KEY = /^[a-z][a-z0-9-]{0,15}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/** The per-run limits a token may lower below the issuer's ceiling. */
export const LIMIT_NAMES = [
  "runSeconds", "connections", "inflight", "calls", "modelCalls", "usageCalls", "intranetCalls", "inputBytes", "outputTokens",
  "maxOutputTokensPerCall", "tunnels", "tunnelBytes", "tunnelSeconds", "gitCalls",
] as const;
export type LimitName = (typeof LIMIT_NAMES)[number];
export type RunLimits = Record<LimitName, number>;

export interface RunClaims {
  iss: string;
  sub: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  nbf?: number;
  runId: string;
  sessionId: string;
  /** Absolute end of the run, integer epoch seconds. Equal to the decimal deadline embedded in the run ID. */
  deadline: number;
  grants: RunGrants;
  limits?: Partial<RunLimits>;
}

/** Identifiers shared by signer, verifier, paths, labels and journal. Never decoded. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
/** `sub` and `jti`: 1–120 printable non-space ASCII. */
const PRINTABLE_ID = /^[\x21-\x7e]{1,120}$/;
/** The longest token the gateway reads. */
export const MAX_JWT_BYTES = 8192;
/** The longest a token may live, and the local lease cap from first acceptance. */
export const MAX_TOKEN_SECONDS = 600;
export const CLOCK_SKEW_SECONDS = 30;
const MAX_JWKS_KEYS = 32;

const HEADER_KEYS = new Set(["alg", "kid", "typ"]);
const CLAIM_KEYS = new Set(["iss", "sub", "aud", "jti", "iat", "exp", "nbf", "runId", "sessionId", "deadline", "grants", "limits"]);
const GRANT_KEYS = ["allowedTools", "allowedModels", "billing", "operations", "egress", "intranet", "creditFallback", "repos"] as const;
const JWK_KEYS = new Set(["kty", "crv", "alg", "use", "kid", "x"]);
const BILLING = /^(subscription:(anthropic|openai|grok|meta|antigravity)|credit:anthropic)$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isEpoch = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const fail = (code: string): never => {
  throw new Error(code);
};

/** A strictly typed list: an array of distinct members each passing `ok`. */
function members<T>(value: unknown, ok: (item: unknown) => item is T): T[] {
  if (!Array.isArray(value)) return fail("jwt_invalid_grants");
  if (!value.every(ok) || new Set(value.map((item) => JSON.stringify(item))).size !== value.length) return fail("jwt_invalid_grants");
  return value;
}
const idString = (item: unknown): item is string => typeof item === "string" && ID_PATTERN.test(item);
const modelString = (item: unknown): item is string => typeof item === "string" && MODEL_ID.test(item);
const egressItem = (item: unknown): item is EgressGrant =>
  isObject(item) && Object.keys(item).length === 3 && isDnsName(item.host) &&
  typeof item.port === "number" && Number.isInteger(item.port) && item.port >= 1 && item.port <= 65535 && typeof item.private === "boolean";

/** The repository map: known keys only, each `read` or `write`; at most 64 entries. */
function repoMap(value: unknown): Record<string, RepoAccess> {
  if (!isObject(value)) return fail("jwt_invalid_grants");
  const entries = Object.entries(value);
  if (entries.length > 64) return fail("jwt_invalid_grants");
  const out: Record<string, RepoAccess> = {};
  for (const [repo, access] of entries) {
    if (!REPO_KEY.test(repo) || repo.split("/").some((part) => part === "." || part === ".." || part.endsWith(".git"))) return fail("jwt_invalid_grants");
    if (!(REPO_ACCESS as readonly unknown[]).includes(access)) return fail("jwt_invalid_grants");
    out[repo] = access as RepoAccess;
  }
  return out;
}

/** Check the grant object's exact shape. Exported for the policy loader, which holds principal ceilings to the same shape. */
export function checkGrants(value: unknown): RunGrants {
  if (!isObject(value) || Object.keys(value).length !== GRANT_KEYS.length || !GRANT_KEYS.every((key) => Object.hasOwn(value, key))) return fail("jwt_invalid_grants");
  if (typeof value.creditFallback !== "boolean") return fail("jwt_invalid_grants");
  return {
    allowedTools: members(value.allowedTools, (item): item is string => typeof item === "string" && /^[A-Za-z0-9_.:/-]{1,120}$/.test(item)),
    allowedModels: members(value.allowedModels, modelString),
    billing: members(value.billing, (item): item is string => typeof item === "string" && BILLING.test(item)),
    operations: members(value.operations, idString),
    egress: members(value.egress, egressItem),
    intranet: members(value.intranet, (item): item is string => typeof item === "string" && /^[a-z][a-z0-9-]{0,30}$/.test(item)),
    creditFallback: value.creditFallback,
    repos: repoMap(value.repos),
  };
}

/** Check a limits object: known names only, each a positive safe integer. */
export function checkLimits(value: unknown, code = "jwt_invalid_limits"): Partial<RunLimits> {
  if (!isObject(value)) return fail(code);
  const limits: Partial<RunLimits> = {};
  for (const [key, limit] of Object.entries(value)) {
    if (!(LIMIT_NAMES as readonly string[]).includes(key) || !isEpoch(limit)) return fail(code);
    limits[key as LimitName] = limit;
  }
  return limits;
}

/** The decimal deadline a run ID embeds after the issuer prefix: `<prefix><deadlineSeconds>.<randomHex>`. Null if it has another form. */
export function runIdDeadline(runId: string, prefix: string): number | null {
  if (!ID_PATTERN.test(runId) || !runId.startsWith(prefix)) return null;
  const match = /^([1-9][0-9]{0,15})\.([0-9a-f]{8,64})$/.exec(runId.slice(prefix.length));
  const deadline = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(deadline) ? deadline : null;
}

/**
 * A JWKS document checked as the gateway requires: at most 32 keys with unique `kid`, each exactly an OKP Ed25519 signing key for
 * EdDSA with no private material. Throws on anything else, so a bad document is refused at load, never half-used.
 */
export function parseJwks(doc: unknown): Map<string, KeyObject> {
  if (!isObject(doc) || Object.keys(doc).length !== 1 || !Array.isArray(doc.keys)) return fail("jwks_malformed");
  if (doc.keys.length === 0 || doc.keys.length > MAX_JWKS_KEYS) return fail("jwks_malformed");
  const keys = new Map<string, KeyObject>();
  for (const jwk of doc.keys) {
    if (!isObject(jwk) || !Object.keys(jwk).every((key) => JWK_KEYS.has(key))) return fail("jwks_malformed");
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.alg !== "EdDSA" || jwk.use !== "sig") return fail("jwks_malformed");
    if (typeof jwk.kid !== "string" || !PRINTABLE_ID.test(jwk.kid) || keys.has(jwk.kid)) return fail("jwks_malformed");
    if (typeof jwk.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x)) return fail("jwks_malformed");
    try {
      keys.set(jwk.kid, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" }));
    } catch {
      return fail("jwks_malformed");
    }
  }
  return keys;
}

function decodePart(part: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return fail("malformed_jwt");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(part, "base64url")));
  } catch {
    return fail("invalid_jwt_json");
  }
  return isObject(value) ? value : fail("invalid_jwt_json");
}

export interface VerifyOptions {
  issuer: string;
  audience: string;
  /** The issuer's ID prefix: both IDs must carry it. */
  prefix: string;
  nowSeconds: number;
}

/**
 * Verify a run JWT against an issuer's checked keys. Every rule in spec §2.1: EdDSA with a known `kid`, no unknown header field or
 * claim, exact issuer and audience, integer times with `iat ≤ now+30`, `now < exp ≤ deadline`, `0 < exp−iat ≤ 600`, no future
 * `nbf`, both IDs under the issuer prefix, and a run ID whose embedded deadline equals the signed one. Throws a fixed code.
 */
export function verifyRunJwt(token: string, keys: ReadonlyMap<string, KeyObject>, options: VerifyOptions): RunClaims {
  if (token.length > MAX_JWT_BYTES) return fail("jwt_too_large");
  const parts = token.split(".");
  if (parts.length !== 3) return fail("malformed_jwt");
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = decodePart(headerB64);
  if (!Object.keys(header).every((key) => HEADER_KEYS.has(key))) return fail("unsupported_jwt_header");
  if (header.alg !== "EdDSA") return fail("unsupported_jwt_alg");
  if (header.typ !== undefined && header.typ !== "JWT") return fail("unsupported_jwt_header");
  if (typeof header.kid !== "string" || !header.kid) return fail("missing_jwt_kid");
  const publicKey = keys.get(header.kid);
  if (!publicKey) return fail("unknown_jwt_kid");
  if (!/^[A-Za-z0-9_-]{86}$/.test(sigB64)) return fail("invalid_jwt_signature");
  const signature = Buffer.from(sigB64, "base64url");
  if (signature.length !== 64 || !verify(null, Buffer.from(`${headerB64}.${payloadB64}`, "utf8"), publicKey, signature)) return fail("invalid_jwt_signature");

  const payload = decodePart(payloadB64);
  if (!Object.keys(payload).every((key) => CLAIM_KEYS.has(key))) return fail("jwt_unknown_claim");
  const { iss, sub, aud, jti, iat, exp, nbf, runId, sessionId, deadline } = payload;
  if (iss !== options.issuer) return fail("jwt_issuer_mismatch");
  if (aud !== options.audience) return fail("jwt_audience_mismatch");
  if (typeof sub !== "string" || !PRINTABLE_ID.test(sub) || typeof jti !== "string" || !PRINTABLE_ID.test(jti)) return fail("jwt_missing_claims");
  if (!isEpoch(iat) || !isEpoch(exp) || !isEpoch(deadline)) return fail("jwt_invalid_time");
  const now = options.nowSeconds;
  if (iat > now + CLOCK_SKEW_SECONDS) return fail("jwt_not_yet_valid");
  if (exp <= now) return fail("jwt_expired");
  if (exp > deadline) return fail("jwt_past_deadline");
  if (!(exp - iat > 0 && exp - iat <= MAX_TOKEN_SECONDS)) return fail("jwt_lifetime_invalid");
  if (nbf !== undefined && (!isEpoch(nbf) || nbf > now)) return fail("jwt_not_yet_valid");
  if (typeof runId !== "string" || typeof sessionId !== "string" || !ID_PATTERN.test(sessionId) || !sessionId.startsWith(options.prefix)) return fail("jwt_invalid_id");
  if (runIdDeadline(runId, options.prefix) !== deadline) return fail("jwt_invalid_id");
  const claims: RunClaims = { iss, sub, aud, jti, iat, exp, runId, sessionId, deadline, grants: checkGrants(payload.grants) };
  if (nbf !== undefined) claims.nbf = nbf;
  if (payload.limits !== undefined) claims.limits = checkLimits(payload.limits);
  return claims;
}

export interface SignRunInput {
  runId: string;
  sessionId: string;
  deadline: number;
  subject: string;
  grants: RunGrants;
  limits?: Partial<RunLimits>;
  /** Lifetime in seconds, capped at 600 and at the deadline (default 300). */
  ttlSeconds?: number;
  nowSeconds?: number;
}

export interface Ed25519Authority {
  readonly kid: string;
  readonly issuer: string;
  readonly audience: string;
  jwks(): JwksDocument;
  sign(input: SignRunInput): string;
}

/**
 * The runner's signer. It holds the private key outside the sandbox and publishes the public key under its issuer. With no PEM it
 * makes a key pair for this process only (tests). Rotation is a second authority with a distinct `kid` published alongside.
 */
export function createEd25519Authority(options: { issuer: string; audience: string; privateKeyPem?: string | undefined; kid?: string | undefined }): Ed25519Authority {
  if (!ID_PATTERN.test(options.issuer)) throw new Error("An Ed25519 authority needs a valid issuer id.");
  if (typeof options.audience !== "string" || !PRINTABLE_ID.test(options.audience)) throw new Error("An Ed25519 authority needs an audience.");
  let privateKey: KeyObject;
  if (options.privateKeyPem?.trim()) privateKey = createPrivateKey(options.privateKeyPem);
  else privateKey = generateKeyPairSync("ed25519").privateKey;
  const exported = createPublicKey(privateKey).export({ format: "jwk" }) as { kty?: string; crv?: string; x?: string };
  if (exported.kty !== "OKP" || exported.crv !== "Ed25519" || !exported.x) throw new Error("Expected an Ed25519 key");
  const kid = options.kid ?? `ed25519-${createHash("sha256").update(exported.x).digest("hex").slice(0, 12)}`;
  if (!PRINTABLE_ID.test(kid)) throw new Error("The key id is not valid.");
  const jwk: Ed25519Jwk = { kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x: exported.x };
  const { issuer, audience } = options;
  return {
    kid,
    issuer,
    audience,
    jwks: () => ({ keys: [{ ...jwk }] }),
    sign(input) {
      const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
      const ttl = Math.max(1, Math.min(MAX_TOKEN_SECONDS, Math.floor(input.ttlSeconds ?? 300)));
      const exp = Math.min(now + ttl, input.deadline);
      if (exp <= now) throw new Error("The run's deadline has passed.");
      const claims: RunClaims = {
        iss: issuer, sub: input.subject, aud: audience, jti: `jti_${randomBytes(12).toString("hex")}`, iat: now, exp,
        runId: input.runId, sessionId: input.sessionId, deadline: input.deadline, grants: input.grants,
        ...(input.limits === undefined ? {} : { limits: input.limits }),
      };
      const headerB64 = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid })).toString("base64url");
      const payloadB64 = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const signature = sign(null, Buffer.from(`${headerB64}.${payloadB64}`, "utf8"), privateKey);
      return `${headerB64}.${payloadB64}.${signature.toString("base64url")}`;
    },
  };
}

/** A new run ID for an issuer prefix and absolute deadline: the deadline is part of the ID, so the ID dies with it. */
export const newRunId = (prefix: string, deadlineSeconds: number): string => `${prefix}${deadlineSeconds}.${randomBytes(16).toString("hex")}`;
/** A run key: 32 random bytes as 64 lowercase hex digits. The sandbox holds only this. */
export const newRunKey = (): string => randomBytes(32).toString("hex");
/** What the gateway is told of a run key: the SHA-256 of its ASCII spelling. */
export const runKeySha256 = (runKey: string): string => createHash("sha256").update(runKey, "ascii").digest("hex");
