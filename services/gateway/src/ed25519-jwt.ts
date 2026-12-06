// Ed25519 run tokens, with Node's own node:crypto and no dependency: a JWT (alg "EdDSA") and its RFC 7517 JWKS.
// The gateway verifies these tokens. Whoever admits work signs them: that caller holds the private key, publishes the public key
// as a JWKS document, and hands each run a short-lived token, so an agent never holds a provider key or a shared secret.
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

export interface RunCapabilityClaims {
  iss: string;
  sub: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  runId: string;
  sessionId: string;
  allowedTools: string[];
  allowedModels: string[];
}

export interface MintCapabilityInput {
  runId: string;
  sessionId: string;
  subject?: string;
  allowedTools: readonly string[];
  allowedModels: readonly string[];
  ttlSeconds?: number;
}

export interface Ed25519Authority {
  readonly kid: string;
  readonly issuer: string;
  readonly audience: string;
  jwks(): JwksDocument;
  signCapability(input: MintCapabilityInput): string;
  verifyCapability(token: string, nowSeconds?: number): RunCapabilityClaims;
}

function b64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

function jwkFromPublicKey(publicKey: KeyObject, kid?: string): Ed25519Jwk {
  const exported = publicKey.export({ format: "jwk" }) as { kty?: string; crv?: string; x?: string };
  if (exported.kty !== "OKP" || exported.crv !== "Ed25519" || !exported.x) {
    throw new Error("Expected an Ed25519 public key");
  }
  const derivedKid = kid ?? `ed25519-${createHash("sha256").update(exported.x).digest("hex").slice(0, 12)}`;
  return {
    kty: "OKP",
    crv: "Ed25519",
    alg: "EdDSA",
    use: "sig",
    kid: derivedKid,
    x: exported.x,
  };
}

/** The audience a token carries, and the gateway expects, when neither is told another. */
export const DEFAULT_AUDIENCE = "blacksand-mcp-gateway";

/** The longest a capability may live. The signer clamps to it and the verifier refuses a token that claims more. */
const MAX_CAPABILITY_TTL_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 30;

/** Parsed public keys per JWKS document, so a verification does not rebuild a KeyObject from the JWK each time. */
const parsedKeys = new WeakMap<JwksDocument, Map<string, KeyObject>>();

function publicKeyFor(jwks: JwksDocument, kid: string): KeyObject | null {
  let keys = parsedKeys.get(jwks);
  if (!keys) {
    keys = new Map();
    for (const jwk of Array.isArray(jwks.keys) ? jwks.keys : []) {
      if (jwk?.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.kid !== "string" || typeof jwk.x !== "string") continue;
      try {
        keys.set(jwk.kid, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" }));
      } catch {
        // A key that does not parse verifies nothing.
      }
    }
    parsedKeys.set(jwks, keys);
  }
  return keys.get(kid) ?? null;
}

/**
 * Verify an Ed25519 capability JWT against a JWKS document, as the gateway does. The audience and the issuer are always checked;
 * `iat` and `exp` are required, and a token that claims a longer life than the signer mints is refused.
 */
export function verifyCapabilityWithJwks(
  token: string,
  jwks: JwksDocument,
  options: { audience: string; issuer: string; nowSeconds?: number },
): RunCapabilityClaims {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed_jwt");
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let header: { alg?: unknown; typ?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(b64urlDecode(headerB64).toString("utf8")) as { alg?: unknown; typ?: unknown; kid?: unknown };
    payload = JSON.parse(b64urlDecode(payloadB64).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("invalid_jwt_json");
  }
  if (header === null || typeof header !== "object" || payload === null || typeof payload !== "object") throw new Error("invalid_jwt_json");

  if (header.alg !== "EdDSA") throw new Error("unsupported_jwt_alg");
  if (typeof header.kid !== "string" || !header.kid) throw new Error("missing_jwt_kid");

  const publicKey = publicKeyFor(jwks, header.kid);
  if (!publicKey) throw new Error("unknown_jwt_kid");

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
  const signature = b64urlDecode(sigB64);
  if (signature.length !== 64 || !verify(null, signingInput, publicKey, signature)) {
    throw new Error("invalid_jwt_signature");
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const { exp, iat } = payload;
  if (typeof exp !== "number" || !Number.isFinite(exp)) throw new Error("jwt_missing_exp");
  if (typeof iat !== "number" || !Number.isFinite(iat)) throw new Error("jwt_missing_iat");
  if (exp <= now) throw new Error("jwt_expired");
  if (iat > now + CLOCK_SKEW_SECONDS) throw new Error("jwt_not_yet_valid");
  // The lifetime is the token's own claim, exp less iat, so the verifier's clock and its skew allowance have no part in it.
  if (!(exp - iat > 0 && exp - iat <= MAX_CAPABILITY_TTL_SECONDS)) throw new Error("jwt_lifetime_invalid");

  if (payload.aud !== options.audience) throw new Error("jwt_audience_mismatch");
  if (payload.iss !== options.issuer) throw new Error("jwt_issuer_mismatch");

  if (
    typeof payload.sub !== "string" ||
    typeof payload.jti !== "string" ||
    typeof payload.runId !== "string" ||
    typeof payload.sessionId !== "string" ||
    !Array.isArray(payload.allowedTools) ||
    !Array.isArray(payload.allowedModels)
  ) {
    throw new Error("jwt_missing_claims");
  }

  return {
    iss: options.issuer,
    sub: payload.sub,
    aud: options.audience,
    jti: payload.jti,
    iat,
    exp,
    runId: payload.runId,
    sessionId: payload.sessionId,
    allowedTools: payload.allowedTools.filter((item): item is string => typeof item === "string"),
    allowedModels: payload.allowedModels.filter((item): item is string => typeof item === "string"),
  };
}

/**
 * Create an Ed25519 JWT signing and verification authority. With no PEM it makes a key pair of its own, which lasts as long as the
 * process. `issuer` names the signer and is what the gateway is configured to expect; `kid` defaults to one derived from the key.
 */
export function createEd25519Authority(options: {
  issuer: string;
  privateKeyPem?: string | undefined;
  kid?: string | undefined;
  audience?: string | undefined;
}): Ed25519Authority {
  if (typeof options.issuer !== "string" || !options.issuer.trim()) throw new Error("An Ed25519 authority needs the issuer its tokens carry.");
  if (options.audience !== undefined && (typeof options.audience !== "string" || !options.audience.trim())) throw new Error("An Ed25519 authority's audience, when given, must not be blank.");
  let privateKey: KeyObject;
  let publicKey: KeyObject;

  if (options.privateKeyPem && options.privateKeyPem.trim()) {
    privateKey = createPrivateKey(options.privateKeyPem);
    publicKey = createPublicKey(privateKey);
  } else {
    const generated = generateKeyPairSync("ed25519");
    privateKey = generated.privateKey;
    publicKey = generated.publicKey;
  }

  const jwk = jwkFromPublicKey(publicKey, options.kid);
  // Trimmed as the gateway trims its configured issuer and audience, so one value given to both is one value.
  const issuer = options.issuer.trim();
  const audience = options.audience?.trim() ?? DEFAULT_AUDIENCE;
  const doc: JwksDocument = { keys: [jwk] };

  return {
    kid: jwk.kid,
    issuer,
    audience,
    jwks: () => ({ keys: doc.keys.map((k) => ({ ...k })) }),
    signCapability(input) {
      const now = Math.floor(Date.now() / 1000);
      const ttl = Math.max(15, Math.min(MAX_CAPABILITY_TTL_SECONDS, Math.floor(input.ttlSeconds ?? 180)));
      const header = { alg: "EdDSA", typ: "JWT", kid: jwk.kid };
      const claims: RunCapabilityClaims = {
        iss: issuer,
        sub: input.subject ?? `agent:${input.sessionId}`,
        aud: audience,
        jti: `cap_${randomBytes(10).toString("hex")}`,
        iat: now,
        exp: now + ttl,
        runId: input.runId,
        sessionId: input.sessionId,
        allowedTools: [...input.allowedTools],
        allowedModels: [...input.allowedModels],
      };
      const headerB64 = b64urlEncode(JSON.stringify(header));
      const payloadB64 = b64urlEncode(JSON.stringify(claims));
      const sig = sign(null, Buffer.from(`${headerB64}.${payloadB64}`, "utf8"), privateKey);
      return `${headerB64}.${payloadB64}.${sig.toString("base64url")}`;
    },
    verifyCapability(token, nowSeconds) {
      return verifyCapabilityWithJwks(token, doc, { audience, issuer, ...(nowSeconds === undefined ? {} : { nowSeconds }) });
    },
  };
}
