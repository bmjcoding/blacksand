// What the gateway refuses to start on.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { createEd25519Authority } from "../src/ed25519-jwt.ts";
import { startBlacksandGateway, type BlacksandGatewayOptions } from "../src/server.ts";
import { otlpTracesUrl } from "../src/telemetry.ts";
import { CONTROL_TOKEN, ISSUER, closeAll, examplePolicy, tracked } from "./harness.ts";

afterEach(closeAll);

// Protects: a gateway that would be unsafe as configured does not start: a control token short enough to guess, a provider key
// too short to scrub from responses without mangling ordinary text, no issuer to hold run tokens to, a policy whose issuer or
// audience would be silently ignored, an in-process authority that signs for another issuer or audience than the one configured,
// and a span export that would leave in the clear or be silently dropped.
// Breaks if: a check is dropped or turned into a warning. Without the issuer check a gateway verifying from a JWKS would hold
// tokens to an empty issuer; without the policy and authority checks it would trust an audience its operator did not choose;
// without the endpoint check spans, which name runs and sessions, would go out over plain HTTP, and an endpoint of "/" would
// start a gateway that exports nothing.
// Why existing tests miss it: every other test starts the gateway with a configuration that is whole.
test("the gateway does not start on a weak control token, a short provider key, a missing issuer, a policy auth block, a mismatched authority or a bad span endpoint", async () => {
  const whole: BlacksandGatewayOptions = { upstreamMcpUrl: "http://127.0.0.1:9", jwksUrl: "http://127.0.0.1:9/jwks.json", tokenIssuer: ISSUER, controlToken: CONTROL_TOKEN, policy: examplePolicy() };
  const start = (options: Partial<BlacksandGatewayOptions>): Promise<unknown> => startBlacksandGateway({ ...whole, ...options }).then(tracked);

  await assert.rejects(start({ controlToken: "fifteen-chars-x" }), /control token of at least 16 characters \(BLACKSAND_CONTROL_TOKEN\)/);
  await assert.rejects(start({ aiGatewayApiKey: "short-key" }), /provider key must be at least 16 characters \(AI_GATEWAY_API_KEY\)/);
  await assert.rejects(start({ tokenIssuer: undefined }), /needs the issuer its run tokens carry \(BLACKSAND_TOKEN_ISSUER\)/);
  await assert.rejects(start({ tokenIssuer: "  " }), /BLACKSAND_TOKEN_ISSUER/);
  await assert.rejects(start({ policy: { ...examplePolicy(), auth: { issuer: ISSUER, audience: "another-service" } } as BlacksandGatewayOptions["policy"] }), /carries an auth block/);
  await assert.rejects(start({ jwksUrl: undefined, authority: createEd25519Authority({ issuer: "someone-else" }) }), /signs as "someone-else", but the gateway is configured for the issuer "test-issuer"/);
  await assert.rejects(start({ jwksUrl: undefined, tokenAudience: "gateway-two", authority: createEd25519Authority({ issuer: ISSUER }) }), /configured for the audience "gateway-two"/);
  assert.throws(() => createEd25519Authority({ issuer: "  " }), /needs the issuer its tokens carry/);
  assert.throws(() => createEd25519Authority({ issuer: ISSUER, audience: "" }), /audience, when given, must not be blank/);
  for (const otlpEndpoint of ["http://collector.example:4318", "collector.example:4318", "ftp://collector.example", "/"]) {
    await assert.rejects(start({ otlpEndpoint }), /OTLP endpoint must be an https:\/\/ URL \(OTEL_EXPORTER_OTLP_ENDPOINT\)/, otlpEndpoint);
  }

  // The same options, whole, do start; so do an https:// endpoint, an empty one (no export), and an authority in place of an issuer.
  await start({});
  await start({ otlpEndpoint: "https://collector.example:4318/" });
  await start({ otlpEndpoint: "" });
  await start({ tokenIssuer: undefined, jwksUrl: undefined, authority: createEd25519Authority({ issuer: ISSUER }) });
  await start({ jwksUrl: undefined, tokenAudience: "gateway-two", authority: createEd25519Authority({ issuer: ISSUER, audience: "gateway-two" }) });
  // One value given to the signer and the gateway is one value, whatever spaces surround it.
  await start({ jwksUrl: undefined, tokenIssuer: ` ${ISSUER} `, tokenAudience: "gateway-two ", authority: createEd25519Authority({ issuer: `${ISSUER} `, audience: " gateway-two" }) });
  // The traces path goes on the endpoint's path; a query the collector needs stays a query.
  assert.equal(otlpTracesUrl("https://collector.example:4318/"), "https://collector.example:4318/v1/traces");
  assert.equal(otlpTracesUrl("https://collector.example/otlp?tenant=demo"), "https://collector.example/otlp/v1/traces?tenant=demo");
});
