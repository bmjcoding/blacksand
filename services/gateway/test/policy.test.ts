// The configuration contract (spec §3, §10 first bullet): the shipped example — the spec's §3.2 worked policy — loads, and every
// refusal the loader owes stops it before anything listens.
// Breaks if: a field rule is dropped, an unknown key or duplicate is ignored, or a route can go `on` without its evidence.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createEd25519Authority } from "../src/ed25519-jwt.ts";
import { PolicyError, contractSha256, loadGatewayPolicy, validatePolicy, type LoadContext } from "../src/policy.ts";

const EXAMPLE = fileURLToPath(new URL("../policy.example.json", import.meta.url));
const IMAGE = `sha256:${"a".repeat(64)}`;
const ctx: LoadContext = { imageDigest: IMAGE, hookTokenEnv: new Set(["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN"]), mcpToken: true };
const example = (): Record<string, any> => JSON.parse(fs.readFileSync(EXAMPLE, "utf8"));
const refuses = (mutate: (p: Record<string, any>) => void, pattern: RegExp, context: LoadContext = ctx): void => {
  const p = example();
  mutate(p);
  assert.throws(() => validatePolicy(p, context), (e: unknown) => e instanceof PolicyError && pattern.test(e.message));
};
const production = (p: Record<string, any>): void => {
  p.qualifyIssuer = null;
  p.providers.anthropic.routes.messages.route = "off";
  delete p.providers.anthropic.routes.messages.fixtures;
};

test("the §3.2 worked policy loads, read once and hashed as pinned", () => {
  const bytes = fs.readFileSync(EXAMPLE);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const { policy, sha256 } = loadGatewayPolicy(EXAMPLE, sha, ctx);
  assert.equal(sha256, sha);
  assert.equal(policy.policyId, "lab-claude");
  assert.deepEqual([...policy.routes.keys()], ["messages"]);
  assert.equal(policy.routes.get("messages")!.billing, "subscription:anthropic");
  assert.equal(policy.tools.get("read_document")!.whenTainted, "allow"); // defaults applied
  assert.throws(() => loadGatewayPolicy(EXAMPLE, "0".repeat(64), ctx), /not the pinned/); // changed bytes
});

test("strict keys and types at every level: typos, duplicates, wrong types", () => {
  refuses((p) => (p.capacity.runz = 1), /capacity\.runz: is not a known field/);
  refuses((p) => (p.tools.read_document.whenTaintd = "deny"), /whenTaintd/);
  refuses((p) => (p.providers.anthropic.routes.messages.extra = 1), /extra/);
  refuses((p) => (p.capacity.runs = 1.5), /positive safe integer/);
  refuses((p) => (p.records.lineBytes = 0), /positive/);
  refuses((p) => delete p.network, /network: is required/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-dup-"));
  const file = path.join(dir, "p.json");
  fs.writeFileSync(file, fs.readFileSync(EXAMPLE, "utf8").replace('"version": 2,', '"version": 2, "version": 2,'));
  const sha = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  assert.throws(() => loadGatewayPolicy(file, sha, ctx), /not strict JSON/);
});

test("listeners: unique ports, TLS off loopback, admin on loopback", () => {
  refuses((p) => (p.listeners.connect.port = 8080), /ports must be unique/);
  refuses((p) => (p.listeners.data.tls = false), /non-loopback TCP listener without TLS/); // cleartext remote
  refuses((p) => (p.listeners.admin.host = "0.0.0.0"), /admin must bind loopback|without TLS/);
  refuses((p) => (p.listeners.data.port = 70000), /port 1–65535/);
  refuses((p) => (p.listeners.data = { socket: "/run/x.sock", group: "blacksand" }), /must be a TCP listener/);
});

test("destinations: canonical, listed, used, and never a CONNECT target", () => {
  refuses((p) => (p.providers.anthropic.routes.messages.url = "https://API.anthropic.com/v1/messages?beta=true"), /canonical/);
  refuses((p) => (p.providers.anthropic.routes.messages.url = "http://api.anthropic.com/v1/messages?beta=true"), /https/);
  refuses((p) => p.network.destinations.splice(1, 1), /api\.anthropic\.com:443 is not in network\.destinations/);
  refuses((p) => p.network.destinations.push({ host: "unused.example", port: 443 }), /listed but nothing uses it/);
  refuses((p) => (p.principals.lab.grants.egress = [{ host: "api.anthropic.com", port: 443, private: false }]), /protected destination/);
  refuses((p) => (p.network.internalCidrs = ["8.8.8.0/24"]), /RFC 1918 or ULA/);
  refuses((p) => (p.providers.anthropic.routes.messages.url = "https://api.anthropic.com/v1/complete"), /no compiled protocol match/);
});

test("routes: transport fields, carriers, betas, plan-window claims and ambiguity", () => {
  refuses((p) => delete p.providers.anthropic.routes.messages.add.host, /add\.host/);
  refuses((p) => (p.providers.anthropic.routes.messages.pass = ["authorization"]), /may not pass authorization/);
  refuses((p) => (p.providers.anthropic.routes.messages.return = ["set-cookie"]), /may not return set-cookie/);
  refuses((p) => p.providers.anthropic.routes.messages.pass.push("host"), /may not pass host/);
  refuses((p) => (p.providers.anthropic.routes.messages.planWindowClaims = [{ claim: "overage", models: ["demo-model"] }]), /overage claim never moves/);
  refuses((p) => (p.providers.anthropic.routes.messages.planWindowClaims[0].models = ["other-model"]), /not one of the provider's models/);
  refuses((p) => delete p.providers.anthropic.routes.messages.planWindowClaims, /planWindowClaims: is required/);
  refuses((p) => {
    p.providers.anthropic.routes.again = structuredClone(p.providers.anthropic.routes.messages);
  }, /ambiguous/);
  refuses((p) => (p.providers.anthropic.routes.messages.add["x-dup"] = { source: "authority", reason: "dup" }, p.providers.anthropic.routes.messages.pass.push("x-dup")), /also passed/); // duplicate sources
});

test("principals: disjoint prefixes, one key source, distinct bearers, ceilings inside the catalogue", () => {
  const second = (p: Record<string, any>, prefix: string): void => {
    p.qualifyIssuer = null;
    p.providers.anthropic.routes.messages.route = "off";
    delete p.providers.anthropic.routes.messages.fixtures;
    p.principals.other = { ...structuredClone(p.principals.lab), prefix, controlSha256: "1".repeat(64) };
  };
  refuses((p) => second(p, "lab-x-"), /overlap/);
  refuses((p) => second(p, "lab-"), /overlap|distinct/);
  refuses((p) => (p.principals.lab.jwks = { keys: [] }), /exactly one of jwksUrl or jwks/);
  refuses((p) => {
    delete p.principals.lab.jwksUrl;
    p.network.destinations.shift();
    p.principals.lab.jwks = { keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: "k", x: "short" }] };
  }, /jwks_malformed/); // invalid JWK
  refuses((p) => (p.principals.lab.controlSha256 = p.adminSha256), /distinct/);
  refuses((p) => p.principals.lab.grants.allowedModels.push("unknown-model"), /not in any provider's models/);
  refuses((p) => p.principals.lab.grants.operations.push("nope"), /not a route/);
  refuses((p) => delete p.principals.lab.limits.tunnels, /limits\.tunnels: is required/);
  const valid = example();
  delete valid.principals.lab.jwksUrl;
  valid.network.destinations.shift();
  valid.principals.lab.jwks = createEd25519Authority({ issuer: "lab", audience: "lab.gateway" }).jwks();
  assert.equal(validatePolicy(valid, ctx).principals.get("lab")!.jwks!.size, 1);
});

test("custody: acknowledgements, login kinds, keys with an origin", () => {
  refuses((p) => (p.providers.anthropic.acknowledgement.mode = "something-else"), /approved setup-token-substitution/);
  refuses((p) => p.providers.anthropic.credentials.push({ label: "ultra-c", kind: "setup" }), /more logins/);
  refuses((p) => p.providers.anthropic.credentials.push({ label: "credit", kind: "credit" }), /has no route that uses a credit login/); // a key without an origin
  refuses((p) => (p.providers.anthropic.refresh = { issuer: "x", clientId: "y", url: "https://api.anthropic.com/oauth", encoding: "json", leadSeconds: 1, timeoutMs: 1, responseBytes: 1, add: {} }), /not renewable/);
  // One Claude login is a valid policy (S §3.3): no move, no credit attempt.
  const one = example();
  one.providers.anthropic.credentials.pop();
  assert.equal(validatePolicy(one, ctx).providers.get("anthropic")!.credentials.length, 1);
});

test("route states: qualify only in a qualification deployment, on only with matching evidence", () => {
  refuses((p) => ((p.qualifyIssuer = null), delete p.providers.anthropic.routes.messages.fixtures), /qualify is refused outside a qualification deployment/);
  refuses((p) => {
    production(p);
    p.providers.anthropic.routes.messages.fixtures = { forceRefreshOnce: false };
  }, /production refuses fixtures/);
  refuses((p) => {
    production(p);
    p.providers.anthropic.routes.messages.route = "on";
  }, /on requires a qualification record/); // missing evidence
  const p = example();
  production(p);
  p.providers.anthropic.routes.messages.route = "on";
  const evidence = { date: "2026-12-12", version: "2.1.309", imageDigest: IMAGE, profileSha256: "b".repeat(64), contractSha256: "c".repeat(64), artifact: "qualifications/anthropic/messages/x.md", sha256: "d".repeat(64), userAgent: "claude-cli/2.1.309 (external, cli)" };
  p.providers.anthropic.routes.messages.qualified = evidence;
  assert.throws(() => validatePolicy(p, ctx), /does not match the route's contract/);
  const loaded = validatePolicy({ ...p, providers: { anthropic: { ...p.providers.anthropic, routes: { messages: { ...p.providers.anthropic.routes.messages, route: "off" } } } } }, ctx);
  evidence.contractSha256 = contractSha256(loaded.routes.get("messages")!, null);
  assert.equal(validatePolicy(p, ctx).routes.get("messages")!.route, "on");
  evidence.imageDigest = `sha256:${"e".repeat(64)}`;
  assert.throws(() => validatePolicy(p, ctx), /is not this gateway image/);
});

test("checks and fallback stay off unless qualified; never for Claude or Muse", () => {
  refuses((p) => (p.providers.anthropic.quotaCheck = { enabled: true, operation: "messages" }), /no owner check/);
  refuses((p) => (p.providers.anthropic.creditFallback = { enabled: true, operation: "messages" }), /internal credit Messages route/);
});

test("hooks and MCP: tokens exactly as configured", () => {
  refuses(() => {}, /BLACKSAND_HOOK_CONTENT_SCAN_TOKEN is not set/, { ...ctx, hookTokenEnv: new Set() });
  refuses(() => {}, /BLACKSAND_HOOK_OTHER_TOKEN is set but no hook uses it/, { ...ctx, hookTokenEnv: new Set(["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN", "BLACKSAND_HOOK_OTHER_TOKEN"]) });
  refuses(() => {}, /BLACKSAND_UPSTREAM_MCP_TOKEN is required exactly/, { ...ctx, mcpToken: false });
  refuses((p) => (p.tools.read_document.postHooks = ["missing"]), /unknown hook missing/);
  refuses((p) => (p.hooks.content_scan.timeoutMs = 50), /100–30000/);
  refuses((p) => (p.hooks.content_scan.internal = false), /must be https/);
});

// Protects (review N8, item 8; A22, item 27): load-time checks across principals and the hook defaults.
// Breaks if: an issuer can tunnel to another issuer's JWKS host, two issuers share a static key, a non-ULA IPv6 range passes as
// private, a disabled fallback names a missing route, or omitted hook fields fail to default.
test("cross-principal JWKS hosts, shared static keys, ULA ranges, dangling fallback, hook defaults", () => {
  const twoIssuers = (p: Record<string, any>) => {
    p.qualifyIssuer = null;
    p.providers.anthropic.routes.messages.route = "off";
    delete p.providers.anthropic.routes.messages.fixtures;
    p.principals.other = { ...structuredClone(p.principals.lab), prefix: "ops-", controlSha256: "1".repeat(64), jwksUrl: "https://keys.example/jwks" };
    p.network.destinations.push({ host: "keys.example", port: 443 });
  };
  refuses((p) => {
    twoIssuers(p);
    p.principals.lab.grants.egress = [{ host: "keys.example", port: 443, private: false }];
  }, /protected destination/);
  const key = createEd25519Authority({ issuer: "lab", audience: "lab.gateway" }).jwks();
  refuses((p) => {
    twoIssuers(p);
    p.network.destinations = p.network.destinations.filter((d: { host: string }) => !["issuer.example", "keys.example"].includes(d.host));
    delete p.principals.lab.jwksUrl;
    delete p.principals.other.jwksUrl;
    p.principals.lab.jwks = key;
    p.principals.other.jwks = key;
  }, /shares a key/);
  refuses((p) => (p.network.internalCidrs = ["fc::1/128"]), /RFC 1918 or ULA/);
  refuses((p) => (p.network.internalCidrs = ["fd0::/16"]), /RFC 1918 or ULA/);
  const ula = example();
  ula.network.internalCidrs = ["fd00:10::/64"];
  assert.doesNotThrow(() => validatePolicy(ula, ctx));
  refuses((p) => (p.providers.anthropic.creditFallback = { enabled: false, operation: "missing" }), /unknown operation/);
  const defaults = example();
  delete defaults.hooks.content_scan.mode;
  delete defaults.hooks.content_scan.failMode;
  delete defaults.hooks.content_scan.detectors;
  const hook = validatePolicy(defaults, ctx).hooks.get("content_scan")!;
  assert.deepEqual([hook.mode, hook.failMode, hook.detectors], ["audit", "taint", []]);
});
