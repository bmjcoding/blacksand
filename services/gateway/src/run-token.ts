// Run-token verification for the data plane: the bearer a request carries, checked against the signer's keys. The keys come from a
// JWKS URL (fetched, cached and refetched within bounds), a fixed JWKS document, or the signing authority itself when it is in
// this process.
import type { Ed25519Authority, JwksDocument, RunCapabilityClaims } from "./ed25519-jwt.ts";
import { verifyCapabilityWithJwks } from "./ed25519-jwt.ts";
import { Refusal } from "./http.ts";

const JWKS_FRESH_MS = 5 * 60_000;
const JWKS_MAX_STALE_MS = 15 * 60_000;

/** Where a run token's keys come from. With an authority, its own issuer and audience are the ones checked. */
export type RunTokenKeys =
  | { authority: Ed25519Authority }
  | {
      /** The `iss` and `aud` a token must carry. */
      issuer: string;
      audience: string;
      jwksUrl?: string | undefined;
      jwks?: JwksDocument | undefined;
      /** The least time between two JWKS fetches forced by a token with an unknown key id. */
      refetchCooldownMs: number;
    };

/** A function that takes a request's Authorization header and returns the run's claims, or throws the 401 or 503 to answer with. */
export function createRunTokenVerifier(keys: RunTokenKeys): (authHeader: string | undefined) => Promise<RunCapabilityClaims> {
  let cachedJwks: JwksDocument | null = null;
  let jwksFetchedAt = 0;
  let jwksForcedAt = 0;
  let jwksLoading: Promise<JwksDocument> | null = null;

  const fetchJwks = (jwksUrl: string | undefined): Promise<JwksDocument> => {
    jwksLoading ??= (async () => {
      try {
        if (!jwksUrl) throw new Error("jwks_unconfigured");
        const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(2_500), redirect: "error" });
        if (!res.ok) throw new Error(`jwks_fetch_failed_${res.status}`);
        const doc = (await res.json()) as JwksDocument;
        if (!doc || !Array.isArray(doc.keys)) throw new Error("jwks_malformed");
        cachedJwks = doc;
        jwksFetchedAt = Date.now();
        return doc;
      } finally {
        jwksLoading = null;
      }
    })();
    return jwksLoading;
  };

  /** The JWKS to verify against. A fetch that fails falls back to the last good document for a bounded time, then fails closed. */
  const loadJwks = async (fixed: JwksDocument | undefined, jwksUrl: string | undefined): Promise<JwksDocument> => {
    if (fixed) return fixed;
    if (cachedJwks && Date.now() - jwksFetchedAt < JWKS_FRESH_MS) return cachedJwks;
    try {
      return await fetchJwks(jwksUrl);
    } catch {
      // The age is taken now, after the failed refresh: one that began inside the window may have ended outside it.
      if (cachedJwks && Date.now() - jwksFetchedAt < JWKS_MAX_STALE_MS) return cachedJwks;
      throw new Refusal(503, "jwks_unavailable", "The gateway could not load the keys that verify run tokens.");
    }
  };

  const verify = async (token: string): Promise<RunCapabilityClaims> => {
    if ("authority" in keys) return keys.authority.verifyCapability(token);
    const { issuer, audience, jwksUrl } = keys;
    const verifyWith = (jwks: JwksDocument): RunCapabilityClaims => verifyCapabilityWithJwks(token, jwks, { audience, issuer });
    const jwks = await loadJwks(keys.jwks, jwksUrl);
    try {
      return verifyWith(jwks);
    } catch (error) {
      // A key id this document lacks may be a key the signer rotated to. Fetch again, but not on every such token.
      const unknownKid = error instanceof Error && error.message === "unknown_jwt_kid";
      if (!unknownKid || !jwksUrl || Date.now() - jwksForcedAt < keys.refetchCooldownMs) throw error;
      jwksForcedAt = Date.now();
      return verifyWith(await fetchJwks(jwksUrl).catch(() => jwks));
    }
  };

  return async (authHeader) => {
    const raw = (authHeader ?? "").trim();
    if (!raw.toLowerCase().startsWith("bearer ")) throw new Refusal(401, "missing_bearer_jwt", "A run token is required.");
    const token = raw.slice(7).trim();
    try {
      return await verify(token);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "invalid_jwt";
      throw new Refusal(401, code, `The run token was refused: ${code}.`);
    }
  };
}
