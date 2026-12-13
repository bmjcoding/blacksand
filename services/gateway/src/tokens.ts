// Run-token verification per issuer (spec §2.1). Each principal has exactly one key source: a static JWKS checked at load, or one
// pinned HTTPS JWKS URL fetched on demand (never on a timer): at most 64 KiB, one fetch in flight, 2.5 s timeout, fresh for
// 5 min, usable up to 15 min old when a refresh fails, and a 30 s cool-down after an unknown-key or failed refresh. The fetch goes
// through the gateway's checked transport, passed in, so the JWKS host is held to the same destination rules as everything else.
// Where its protection ends: a key the issuer publishes is trusted for that issuer's ceiling; a compromised JWKS host can add keys.
import type { KeyObject } from "node:crypto";
import type { RunClaims } from "./ed25519-jwt.ts";
import { MAX_JWT_BYTES, parseJwks, verifyRunJwt } from "./ed25519-jwt.ts";
import { Refusal } from "./http.ts";
import { parseStrictJson } from "./json.ts";
import type { Principal } from "./policy.ts";

export const JWKS_MAX_BYTES = 65_536;
const FRESH_MS = 5 * 60_000;
const MAX_AGE_MS = 15 * 60_000;
const COOLDOWN_MS = 30_000;

/** Fetch a JWKS URL's body, at most `maxBytes`, within `timeoutMs`. Supplied by the server (checked transport) or a test. */
export type FetchJwks = (url: string, maxBytes: number, timeoutMs: number) => Promise<Buffer>;

interface KeyCache {
  keys: ReadonlyMap<string, KeyObject> | null;
  fetchedAt: number;
  coolUntil: number;
  loading: Promise<ReadonlyMap<string, KeyObject>> | null;
}

export class TokenVerifier {
  readonly #principals: ReadonlyMap<string, Principal>;
  readonly #now: () => number;
  readonly #fetch: FetchJwks;
  readonly #caches = new Map<string, KeyCache>();

  constructor(principals: ReadonlyMap<string, Principal>, options: { now: () => number; fetch: FetchJwks }) {
    this.#principals = principals;
    this.#now = options.now;
    this.#fetch = options.fetch;
  }

  #load(principal: Principal, cache: KeyCache): Promise<ReadonlyMap<string, KeyObject>> {
    cache.loading ??= (async () => {
      try {
        const body = await this.#fetch(principal.jwksUrl!, JWKS_MAX_BYTES, 2_500);
        const doc = parseStrictJson(body, { maxBytes: JWKS_MAX_BYTES, maxDepth: 8 });
        const keys = parseJwks(doc);
        cache.keys = keys;
        cache.fetchedAt = this.#now();
        return keys;
      } catch (error) {
        cache.coolUntil = this.#now() + COOLDOWN_MS;
        throw error;
      } finally {
        cache.loading = null;
      }
    })();
    return cache.loading;
  }

  async #keys(principal: Principal, force: boolean): Promise<ReadonlyMap<string, KeyObject>> {
    if (principal.jwks) return principal.jwks;
    let cache = this.#caches.get(principal.iss);
    if (!cache) this.#caches.set(principal.iss, (cache = { keys: null, fetchedAt: 0, coolUntil: 0, loading: null }));
    const now = this.#now();
    const fresh = cache.keys && now - cache.fetchedAt < FRESH_MS;
    if (fresh && !force) return cache.keys!;
    if (now >= cache.coolUntil) {
      try {
        return await this.#load(principal, cache);
      } catch {
        // Falls through to the stale copy, if it is young enough.
      }
    }
    if (cache.keys && this.#now() - cache.fetchedAt < MAX_AGE_MS) return cache.keys;
    throw new Refusal(503, "jwks_unavailable", "The gateway could not load the keys that verify this issuer's tokens.");
  }

  /** Verify `token` as issued by `iss`. Throws a 401 Refusal with a fixed code, or 503 jwks_unavailable. */
  async verify(iss: string, token: string): Promise<RunClaims> {
    const principal = this.#principals.get(iss);
    if (!principal) throw new Refusal(401, "unauthorized", "Unknown issuer.");
    if (token.length > MAX_JWT_BYTES) throw new Refusal(401, "unauthorized", "The token is too large.");
    const options = { issuer: iss, audience: principal.audience, prefix: principal.prefix, nowSeconds: Math.floor(this.#now() / 1000) };
    const attempt = (keys: ReadonlyMap<string, KeyObject>): RunClaims => verifyRunJwt(token, keys, options);
    const keys = await this.#keys(principal, false);
    try {
      return attempt(keys);
    } catch (error) {
      const code = error instanceof Error ? error.message : "invalid_jwt";
      // A key id the document lacks may be a rotation: refetch once, within the cool-down.
      if (code === "unknown_jwt_kid" && principal.jwksUrl) {
        const cache = this.#caches.get(iss);
        if (cache && this.#now() >= cache.coolUntil) {
          let fresh: ReadonlyMap<string, KeyObject> | null = null;
          try {
            fresh = await this.#load(principal, cache);
          } catch {
            // #load set the cool-down; the token is refused below.
          }
          // The cool-down starts after this refetch decision, so the next unknown key waits 30 s, not this one.
          cache.coolUntil = this.#now() + COOLDOWN_MS;
          if (fresh) {
            try {
              return attempt(fresh);
            } catch {
              // Still unknown or invalid: refused below.
            }
          }
        }
      }
      throw new Refusal(401, "unauthorized", `The run token was refused: ${/^[a-z_]+$/.test(code) ? code : "invalid_jwt"}.`);
    }
  }

  /** The issuer a JWT claims, read without trusting it, to choose which keys verify it. Null if it isn't one. */
  static claimedIssuer(token: string): string | null {
    const payload = token.split(".")[1];
    if (!payload || token.length > MAX_JWT_BYTES || !/^[A-Za-z0-9_-]+$/.test(payload)) return null;
    try {
      const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      return typeof claims === "object" && claims !== null && typeof (claims as { iss?: unknown }).iss === "string" ? (claims as { iss: string }).iss : null;
    } catch {
      return null;
    }
  }
}
