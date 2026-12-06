// Run tokens at the gateway's data plane, verified from a JWKS URL as a deployed gateway verifies them.

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, test } from "node:test";

import { createEd25519Authority } from "../src/ed25519-jwt.ts";
import { startBlacksandGateway } from "../src/server.ts";
import { CLAUDE, CONTROL_TOKEN, ISSUER, callTool, closeAll, errorCode, examplePolicy, fakeTools, listen, tracked } from "./harness.ts";

afterEach(closeAll);

// Protects: what makes a run token good. The signature, the configured issuer, the audience, an `iat`, an unexpired `exp` and a
// bounded lifetime are each required; a token naming an unknown key makes the gateway fetch the JWKS again once, not on every
// request, and a key the signer rotated to is then accepted; when the JWKS goes down the last good keys are used for 15 minutes
// after they were fetched and no longer; and a gateway that cannot load the keys refuses, it does not let a token through
// unverified.
// Breaks if: only the audience is checked when keys come from a JWKS URL, the issuer is no longer the one configured, a token
// without `iat` passes, each bad token costs a fetch, a refetched document is not used, cached keys outlive the stale window,
// or a failed JWKS fetch is treated as "no keys to check against".
// Why existing tests miss it: the other tests verify with the authority in process and only ever present good tokens.
test("the gateway verifies run tokens against the JWKS: issuer, audience, iat, lifetime, a bounded refetch, rotation and the stale window", async (t) => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const signer = createEd25519Authority({ privateKeyPem: pem, issuer: ISSUER });
  let jwksFetches = 0;
  const jwks = await listen((_request, response) => {
    jwksFetches += 1;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(signer.jwks()));
  });
  const tools = await fakeTools();
  const gateway = tracked(await startBlacksandGateway({ upstreamMcpUrl: tools.url, jwksUrl: jwks.url, tokenIssuer: ISSUER, controlToken: CONTROL_TOKEN, policy: examplePolicy() }));

  const claims = { runId: "run_1", sessionId: "ses_1", allowedTools: ["search_documents"], allowedModels: [CLAUDE] };
  const now = Math.floor(Date.now() / 1000);
  /** A token signed by the signer's real key with exactly these claims, for the claims its own signer would never write. */
  const handSigned = (payload: Record<string, unknown>, kid = signer.kid): string => {
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
  };
  const full = { iss: "test-issuer", aud: "blacksand-mcp-gateway", sub: "agent:ses_1", jti: "cap_1", iat: now, exp: now + 120, ...claims };
  const good = signer.signCapability(claims);
  const refusal = async (authorization: string): Promise<unknown[]> => {
    const response = await callTool(gateway.url, "", "search_documents", {}, { authorization });
    return [response.status, response.status === 200 ? null : await errorCode(response)];
  };
  const bearer = (token: string): Promise<unknown[]> => refusal(`Bearer ${token}`);

  assert.deepEqual(await bearer(good), [200, null]);
  assert.deepEqual(await bearer(handSigned(full)), [200, null], "the hand-signed form is accepted when every claim is right");
  assert.deepEqual(await refusal(""), [401, "missing_bearer_jwt"]);
  assert.deepEqual(await refusal(`Basic ${good}`), [401, "missing_bearer_jwt"]);
  assert.deepEqual(await bearer(`${good.slice(0, -4)}AAAA`), [401, "invalid_jwt_signature"]);
  assert.deepEqual(await bearer(createEd25519Authority({ privateKeyPem: pem, issuer: "someone-else" }).signCapability(claims)), [401, "jwt_issuer_mismatch"]);
  assert.deepEqual(await bearer(createEd25519Authority({ privateKeyPem: pem, issuer: ISSUER, audience: "another-service" }).signCapability(claims)), [401, "jwt_audience_mismatch"]);
  assert.deepEqual(await bearer(handSigned({ ...full, iat: undefined })), [401, "jwt_missing_iat"]);
  assert.deepEqual(await bearer(handSigned({ ...full, exp: now - 1 })), [401, "jwt_expired"]);
  // The lifetime is exp less iat: 600 seconds is the most, exactly, and the verifier's clock skew adds nothing to it.
  assert.deepEqual(await bearer(handSigned({ ...full, exp: now + 600 })), [200, null]);
  assert.deepEqual(await bearer(handSigned({ ...full, exp: now + 601 })), [401, "jwt_lifetime_invalid"]);
  assert.deepEqual(await bearer(handSigned({ ...full, iat: now + 20, exp: now + 20 })), [401, "jwt_lifetime_invalid"]);
  assert.deepEqual(await bearer("not-a-token"), [401, "malformed_jwt"]);
  assert.equal(jwksFetches, 1, "good keys are fetched once and kept");
  assert.equal(tools.requests.length, 3, "only the three good tokens reached the tools server");

  // Three tokens under a key id the JWKS lacks: one forced refetch, then the cooldown holds.
  for (let i = 0; i < 3; i++) assert.deepEqual(await bearer(handSigned(full, "ed25519-rotated")), [401, "unknown_jwt_kid"]);
  assert.equal(jwksFetches, 2);

  // A gateway told to expect another audience refuses the token the default one accepts.
  const strict = tracked(await startBlacksandGateway({ upstreamMcpUrl: tools.url, jwksUrl: jwks.url, tokenIssuer: ISSUER, tokenAudience: "gateway-two", controlToken: CONTROL_TOKEN, policy: examplePolicy() }));
  const atStrict = async (token: string): Promise<unknown> => (await callTool(strict.url, token, "search_documents")).status;
  assert.deepEqual([await atStrict(good), await atStrict(createEd25519Authority({ privateKeyPem: pem, issuer: ISSUER, audience: "gateway-two" }).signCapability(claims))], [401, 200]);

  // Keys that cannot be loaded: the call is refused as the gateway's own fault, and nothing is forwarded.
  await jwks.close();
  const keyless = tracked(await startBlacksandGateway({ upstreamMcpUrl: tools.url, jwksUrl: jwks.url, tokenIssuer: ISSUER, controlToken: CONTROL_TOKEN, policy: examplePolicy() }));
  const unverified = await callTool(keyless.url, good, "search_documents");
  assert.deepEqual([unverified.status, unverified.headers.get("x-blacksand-refusal"), await errorCode(unverified)], [503, "jwks_unavailable", "jwks_unavailable"]);
  assert.equal(tools.requests.length, 4, "the one call the second gateway allowed is the only one since");

  // One gateway through a key rotation and then an outage. Only the clock is moved, so every token is signed fresh.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const before = createEd25519Authority({ issuer: ISSUER });
  const after = createEd25519Authority({ issuer: ISSUER });
  let published: { keys: unknown[] } | null = before.jwks();
  /** While set, a JWKS request waits for the test, which knows from `arrived` that the gateway's refresh is under way. */
  let hold: { arrived: () => void; released: Promise<void> } | null = null;
  const rotating = await listen(async (_request, response) => {
    if (hold) {
      hold.arrived();
      await hold.released;
    }
    if (!published) return void response.writeHead(500).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(published));
  });
  const rotated = tracked(await startBlacksandGateway({ upstreamMcpUrl: tools.url, jwksUrl: rotating.url, tokenIssuer: ISSUER, controlToken: CONTROL_TOKEN, policy: examplePolicy() }));
  const status = async (signer: typeof before): Promise<unknown> => {
    const response = await callTool(rotated.url, signer.signCapability(claims), "search_documents");
    return response.status === 200 ? 200 : [response.status, await errorCode(response)];
  };
  assert.equal(await status(before), 200);
  published = after.jwks();
  assert.equal(await status(after), 200, "a token under the rotated key makes the gateway refetch, and the new document is used");
  published = null;
  t.mock.timers.tick(6 * 60_000);
  assert.equal(await status(after), 200, "past the fresh window with the JWKS down, the last good keys still verify");
  // A refresh that begins inside the 15 minutes and fails outside them: the keys are judged when it fails, and refused.
  t.mock.timers.tick(8 * 60_000 + 59_000);
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => {
    hold = { arrived: resolve, released: new Promise((done) => (release = done)) };
  });
  const pending = status(after);
  await arrived;
  t.mock.timers.tick(2_000);
  release();
  assert.deepEqual(await pending, [503, "jwks_unavailable"], "15 minutes after the last good fetch they no longer verify");
});
