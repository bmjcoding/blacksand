// Run grants use the one DNS-name validator (addendum v2 §1 "Names: share one validator across egress lists, run grants, both
// CONNECT parsers and fetch"). Breaks if a grant can name an IP literal, an alternate numeric spelling, a single label, a trailing
// dot or uppercase that the CONNECT parsers would refuse.

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkGrants } from "../src/ed25519-jwt.ts";

const grants = (host: string) => ({ allowedTools: [], allowedModels: [], billing: [], operations: [], egress: [{ host, port: 443, private: false }], intranet: [], creditFallback: false, repos: {} });

test("an egress grant names a canonical DNS name only, as the CONNECT parsers do", () => {
  assert.equal(checkGrants(grants("cache.example")).egress[0]!.host, "cache.example");
  for (const bad of ["127.0.0.1", "0177.0.0.1", "0x7f.1", "2130706433", "localhost", "cache.example.", "Cache.example", "*.example", "xn--a.example", "a_b.example"]) {
    assert.throws(() => checkGrants(grants(bad)), /jwt_invalid_grants/, bad);
  }
});
