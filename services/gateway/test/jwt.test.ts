// Run tokens (spec §2.1): the claim set, times, IDs and key documents the verifier accepts, and the JWKS cache rules.
// Breaks if: an unknown claim, a future nbf, a lifetime over 600 s, an exp past the deadline, a run ID whose embedded deadline
// differs from the signed one, or an ID outside the issuer prefix is accepted; or a JWKS refetch ignores its bounds.

import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";

import { MAX_JWT_BYTES, createEd25519Authority, newRunId, newRunKey, parseJwks, runIdDeadline, runKeySha256, verifyRunJwt, type RunGrants } from "../src/ed25519-jwt.ts";
import { Refusal } from "../src/http.ts";
import type { Principal } from "../src/policy.ts";
import { TokenVerifier } from "../src/tokens.ts";

const NOW = 1_800_000_000;
const grants: RunGrants = { allowedTools: [], allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [], intranet: [], creditFallback: false, repos: {} };
const authority = createEd25519Authority({ issuer: "lab", audience: "lab.gateway" });
const keys = parseJwks(authority.jwks());
const opts = { issuer: "lab", audience: "lab.gateway", prefix: "lab-", nowSeconds: NOW };
const runId = newRunId("lab-", NOW + 3600);
const signed = (over: Partial<Parameters<typeof authority.sign>[0]> = {}): string => authority.sign({ runId, sessionId: "lab-s1", deadline: NOW + 3600, subject: "agent", grants, nowSeconds: NOW, ...over });

/** A token signed by the authority's key with arbitrary header and payload, for the shapes `sign` never makes. */
function forge(header: Record<string, unknown>, payload: Record<string, unknown>, pem: string): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.${sign(null, Buffer.from(`${h}.${p}`), createPrivateKey(pem)).toString("base64url")}`;
}

test("a signed token verifies with every claim it carries", () => {
  const claims = verifyRunJwt(signed(), keys, opts);
  assert.equal(claims.runId, runId);
  assert.equal(claims.deadline, NOW + 3600);
  assert.deepEqual(claims.grants, grants);
  assert.equal(runIdDeadline(runId, "lab-"), NOW + 3600);
  assert.match(newRunKey(), /^[0-9a-f]{64}$/);
  assert.match(runKeySha256(newRunKey()), /^[0-9a-f]{64}$/);
});

test("times: skew, expiry, deadline and lifetime", () => {
  assert.throws(() => verifyRunJwt(signed({ nowSeconds: NOW + 31 }), keys, opts), /jwt_not_yet_valid/);
  assert.doesNotThrow(() => verifyRunJwt(signed({ nowSeconds: NOW + 30 }), keys, opts));
  assert.throws(() => verifyRunJwt(signed({ ttlSeconds: 60 }), keys, { ...opts, nowSeconds: NOW + 60 }), /jwt_expired/);
  // The signer caps exp at the deadline; a run ID's deadline cannot be stretched by a fresh signature.
  const short = newRunId("lab-", NOW + 100);
  const claims = verifyRunJwt(authority.sign({ runId: short, sessionId: "lab-s1", deadline: NOW + 100, subject: "a", grants, nowSeconds: NOW, ttlSeconds: 600 }), keys, opts);
  assert.equal(claims.exp, NOW + 100);
  assert.throws(() => verifyRunJwt(authority.sign({ runId: short, sessionId: "lab-s1", deadline: NOW + 101, subject: "a", grants, nowSeconds: NOW }), keys, opts), /jwt_invalid_id/);
});

test("IDs carry the issuer prefix; the token is bounded", () => {
  assert.throws(() => verifyRunJwt(signed({ sessionId: "other-s1" }), keys, opts), /jwt_invalid_id/);
  assert.throws(() => verifyRunJwt(signed({ runId: newRunId("other-", NOW + 3600) }), keys, opts), /jwt_invalid_id/);
  assert.throws(() => verifyRunJwt("x".repeat(MAX_JWT_BYTES + 1), keys, opts), /jwt_too_large/);
  // An 8 KiB token is within bounds: a long tool list still verifies.
  const big = signed({ grants: { ...grants, allowedTools: Array.from({ length: 150 }, (_, i) => `tool_${i}_${"x".repeat(20)}`) } });
  assert.ok(big.length > 6000 && big.length <= MAX_JWT_BYTES);
  assert.equal(verifyRunJwt(big, keys, opts).grants.allowedTools.length, 150);
});

test("unknown claims, crit, future nbf and bad grants are refused", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const local = createEd25519Authority({ issuer: "lab", audience: "lab.gateway", privateKeyPem: pem, kid: "k1" });
  const localKeys = parseJwks(local.jwks());
  const base = { iss: "lab", sub: "a", aud: "lab.gateway", jti: "j", iat: NOW, exp: NOW + 300, runId, sessionId: "lab-s1", deadline: NOW + 3600, grants };
  assert.doesNotThrow(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, base, pem), localKeys, opts));
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1", crit: ["x"] }, base, pem), localKeys, opts), /unsupported_jwt_header/);
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, extra: 1 }, pem), localKeys, opts), /jwt_unknown_claim/);
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, nbf: NOW + 1 }, pem), localKeys, opts), /jwt_not_yet_valid/);
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, exp: NOW + 601 }, pem), localKeys, opts), /jwt_lifetime_invalid/);
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, iat: NOW + 0.5 }, pem), localKeys, opts), /jwt_invalid_time/);
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, grants: { ...grants, allowedModels: [1] } }, pem), localKeys, opts), /jwt_invalid_grants/);
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, grants: { ...grants, wildcard: true } }, pem), localKeys, opts), /jwt_invalid_grants/);
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, sub: "a b" }, pem), localKeys, opts), /jwt_missing_claims/);
  // Addendum §4 Git: `repos` is required, an object of repository keys to read or write; `gitCalls` is a known limit.
  const { repos: _repos, ...noRepos } = grants;
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, grants: noRepos }, pem), localKeys, opts), /jwt_invalid_grants/);
  for (const repos of [[], { "gh/team/demo": "admin" }, { "gh/team/demo": true }, { "team/demo": "read" }, { "gh/team/../x": "read" }, { "gh/team/demo.git": "read" }, { "GH/team/demo": "read" }, null]) {
    assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, grants: { ...grants, repos } }, pem), localKeys, opts), /jwt_invalid_grants/, JSON.stringify(repos));
  }
  const withRepos = verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, grants: { ...grants, repos: { "gh/team/demo": "write", "gh/team/docs": "read" } }, limits: { gitCalls: 2 } }, pem), localKeys, opts);
  assert.deepEqual(withRepos.grants.repos, { "gh/team/demo": "write", "gh/team/docs": "read" });
  assert.deepEqual(withRepos.limits, { gitCalls: 2 });
  assert.throws(() => verifyRunJwt(forge({ alg: "EdDSA", kid: "k1" }, { ...base, limits: { gitCalls: 0 } }, pem), localKeys, opts), /jwt_invalid_limits/);
  assert.throws(() => verifyRunJwt(forge({ alg: "none", kid: "k1" }, base, pem), localKeys, opts), /unsupported_jwt_alg/);
});

test("JWKS documents: Ed25519 signing keys only, unique kids, no private material", () => {
  const jwk = authority.jwks().keys[0]!;
  assert.throws(() => parseJwks({ keys: [jwk, jwk] }), /jwks_malformed/);
  assert.throws(() => parseJwks({ keys: [{ ...jwk, d: "x" }] }), /jwks_malformed/);
  assert.throws(() => parseJwks({ keys: [{ ...jwk, use: "enc" }] }), /jwks_malformed/);
  assert.throws(() => parseJwks({ keys: Array.from({ length: 33 }, (_, i) => ({ ...jwk, kid: `k${i}` })) }), /jwks_malformed/);
  assert.throws(() => parseJwks({ keys: [jwk], extra: 1 }), /jwks_malformed/);
});

test("the JWKS URL: one fetch in flight, 5 min fresh, 15 min on failure, 30 s cool-down", async () => {
  let clock = NOW * 1000;
  let fetches = 0;
  let failing = false;
  const doc = Buffer.from(JSON.stringify(authority.jwks()));
  const principal = { iss: "lab", audience: "lab.gateway", prefix: "lab-", jwksUrl: "https://issuer.example/keys", jwks: null } as unknown as Principal;
  const verifier = new TokenVerifier(new Map([["lab", principal]]), {
    now: () => clock,
    fetch: async () => {
      fetches++;
      if (failing) throw new Error("down");
      return doc;
    },
  });
  const token = (): string => signed({ nowSeconds: Math.floor(clock / 1000) });
  await Promise.all([verifier.verify("lab", token()), verifier.verify("lab", token())]);
  assert.equal(fetches, 1);
  clock += 4 * 60_000;
  await verifier.verify("lab", token());
  assert.equal(fetches, 1); // fresh
  clock += 2 * 60_000;
  failing = true;
  await verifier.verify("lab", token()); // stale but within 15 min
  assert.equal(fetches, 2);
  await verifier.verify("lab", token()); // cooling down: no second fetch
  assert.equal(fetches, 2);
  clock += 10 * 60_000;
  await assert.rejects(verifier.verify("lab", token()), (e: unknown) => e instanceof Refusal && e.code === "jwks_unavailable");
  // An unknown key id refetches once, within the cool-down.
  failing = false;
  clock += 60_000;
  const other = createEd25519Authority({ issuer: "lab", audience: "lab.gateway" });
  await assert.rejects(verifier.verify("lab", other.sign({ runId, sessionId: "lab-s1", deadline: NOW + 3600 + 7200, subject: "a", grants, nowSeconds: Math.floor(clock / 1000) })), Refusal);
});

// Protects (review N4, item 3): a token signed by a key the issuer just rotated to refetches the JWKS once and verifies; a
// second unknown key within 30 s does not refetch. Breaks if: the cool-down is set before the refetch decision.
test("JWKS rotation: an unknown key id refetches once and verifies; the next one cools down", async () => {
  const clock = NOW * 1000;
  let fetches = 0;
  const k1 = createEd25519Authority({ issuer: "lab", audience: "lab.gateway", kid: "k1" });
  const k2 = createEd25519Authority({ issuer: "lab", audience: "lab.gateway", kid: "k2" });
  const k3 = createEd25519Authority({ issuer: "lab", audience: "lab.gateway", kid: "k3" });
  let published = [k1.jwks().keys[0]!];
  const principal = { iss: "lab", audience: "lab.gateway", prefix: "lab-", jwksUrl: "https://issuer.example/keys", jwks: null } as unknown as Principal;
  const verifier = new TokenVerifier(new Map([["lab", principal]]), { now: () => clock, fetch: async () => (fetches++, Buffer.from(JSON.stringify({ keys: published }))) });
  const sign = (a: typeof k1) => a.sign({ runId, sessionId: "lab-s1", deadline: NOW + 3600, subject: "a", grants, nowSeconds: NOW });
  await verifier.verify("lab", sign(k1));
  published = [...published, k2.jwks().keys[0]!];
  assert.equal((await verifier.verify("lab", sign(k2))).iss, "lab");
  assert.equal(fetches, 2);
  published = [...published, k3.jwks().keys[0]!];
  await assert.rejects(verifier.verify("lab", sign(k3)), Refusal);
  assert.equal(fetches, 2, "within the cool-down, no third fetch");
});
