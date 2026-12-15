// The policy rules for the local web_fetch tool (addendum v2 §4): explicit untrusted output, the tool and its block together,
// standing egress required, the worst-case accept line within records.lineBytes; and the contract `trust` case through the
// installer's offline validator.
// Breaks if a trusted or implicit-trust web_fetch loads, a tool without its block (or the reverse) loads, a cluster policy gets
// fetch, or a URL cap that cannot fit one record line loads.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";


import { validatePolicy } from "../src/policy.ts";
import { runValidate } from "../src/validate.ts";
import { contractCase } from "./contract.ts";
import { LOAD, examplePolicy, type RawPolicy } from "./fixture.ts";
import { signer } from "./fixture.ts";
// Skips with the reason when the user has too few supplementary groups (run fix E1; CONTRIBUTING).
import { test } from "./egress-stand.ts";

const STANDING = { egressPolicySha256: "e".repeat(64), volume: "a".repeat(64), suspend: { socket: "/var/run/bs/suspend/s" }, heartbeatMs: 1000, ackMs: 2000, leaseMs: 5000, paths: { lab: "cli-out" } };
const BLOCK = { socket: "/var/run/bs/fetch/s", gid: 5034, urlBytes: 2048, responseBytes: 131072, perRunPerMinute: 6, perIssuerPerMinute: 30, inflight: 4, totalMs: 10000 };

/** The example with static keys (standing egress takes no JWKS URL), standing egress and the local tool. */
function fetchPolicy(change: (p: RawPolicy) => void = () => {}): RawPolicy {
  const p = examplePolicy();
  p.network.destinations = p.network.destinations.filter((d: { host: string }) => d.host !== "issuer.example");
  delete p.principals.lab.jwksUrl;
  p.principals.lab.jwks = signer("lab").jwks();
  p.standing = STANDING;
  p.webFetch = { ...BLOCK };
  p.tools.web_fetch = { effect: "allow", risk: "medium", outputTrust: "untrusted", whenFlagged: "deny" };
  p.principals.lab.grants.allowedTools.push("web_fetch");
  change(p);
  return p;
}

test("web_fetch policy: loads with explicit untrusted output, its block and standing egress", () => {
  const policy = validatePolicy(fetchPolicy(), LOAD);
  assert.equal(policy.webFetch?.perRunPerMinute, 6);
  assert.equal(policy.tools.get("web_fetch")?.outputTrust, "untrusted");
});

test("web_fetch policy refusals: trusted or implicit trust, tool without block and block without tool, no standing, a URL cap past one line", () => {
  const refused = (change: (p: RawPolicy) => void, why: RegExp) => assert.throws(() => validatePolicy(fetchPolicy(change), LOAD), why);
  refused((p) => (p.tools.web_fetch.outputTrust = "trusted"), /web_fetch\.outputTrust: must be untrusted/);
  refused((p) => delete p.tools.web_fetch.outputTrust, /web_fetch\.outputTrust: must be untrusted/);
  refused((p) => (p.webFetch = null), /the web_fetch tool and the webFetch block come together/);
  refused((p) => (delete p.tools.web_fetch, p.principals.lab.grants.allowedTools.pop()), /the web_fetch tool and the webFetch block come together/);
  refused((p) => (p.standing = null), /webFetch: needs standing egress/);
  refused((p) => (p.webFetch.urlBytes = 4096), /escaped worst case does not fit records\.lineBytes/);
  refused((p) => delete p.webFetch.inflight, /webFetch/);
  refused((p) => (p.webFetch.gid = "5034"), /webFetch\.gid/);
});

test("contract trust: the offline validator refuses a trusted web_fetch with exit 1 invalid_config", () => {
  const c = contractCase("trust");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-validate-"));
  try {
    const write = (p: RawPolicy): { file: string; sha: string } => {
      const file = path.join(dir, `g-${Math.random().toString(16).slice(2)}.json`);
      const bytes = JSON.stringify(p);
      fs.writeFileSync(file, bytes);
      return { file, sha: createHash("sha256").update(bytes).digest("hex") };
    };
    const good = write(fetchPolicy());
    const ok = runValidate(["--kind", "gateway", "--config", good.file, "--sha256", good.sha]);
    assert.equal(ok.status, 0, ok.message ?? "");
    const bad = write(fetchPolicy((p) => (p.tools.web_fetch.outputTrust = "trusted")));
    const r = runValidate(["--kind", "gateway", "--config", bad.file, "--sha256", bad.sha]);
    assert.deepEqual([r.status, r.code, r.stdout], [c.exit, c.code, ""]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("validate --kind bundle: the gateway's and egress's webFetch blocks must match field for field", async () => {
  const { policyJson, tempRoot, VOLUME } = await import("./egress-stand.ts");
  const root = tempRoot();
  try {
    const write = (name: string, value: unknown): { file: string; sha256: string } => {
      const file = path.join(root, name);
      const bytes = JSON.stringify(value);
      fs.writeFileSync(file, bytes);
      return { file, sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    const egressJson = policyJson(root, { mode: "production", excludedHosts: ["api.anthropic.com", "scanner.lab.svc", "tools.example"] }) as Record<string, any>;
    const egress = write("egress.json", egressJson);
    const gatewayJson = (fetch: Record<string, unknown>) => {
      const p = examplePolicy();
      p.network.destinations = p.network.destinations.filter((d: { host: string }) => d.host !== "issuer.example");
      const lab = p.principals.lab;
      delete lab.jwksUrl;
      p.principals = Object.fromEntries(["cli", "sandbox", "apps", "remote"].map((iss, i) => [iss, { ...structuredClone(lab), prefix: `${iss}-`, audience: `fixture.${iss}`, jwks: signer(iss).jwks(), controlSha256: String(i + 1).repeat(64) }]));
      p.qualifyIssuer = null;
      for (const provider of Object.values(p.providers) as any[]) for (const route of Object.values(provider.routes) as any[]) (route.route = "off", delete route.fixtures);
      p.standing = { egressPolicySha256: egress.sha256, volume: VOLUME, suspend: { socket: egressJson.suspend.socket }, heartbeatMs: 1000, ackMs: 2000, leaseMs: 5000, paths: egressJson.suspend.paths };
      p.webFetch = fetch;
      p.tools.web_fetch = { effect: "allow", risk: "medium", outputTrust: "untrusted" };
      return p;
    };
    const bundle = (fetch: Record<string, unknown>, name: string) => write(name, { version: 1, gateway: write(`gw-${name}`, gatewayJson(fetch)), egress, signers: {}, appsRoutedClis: [] });
    const same = bundle({ ...egressJson.webFetch }, "same.json");
    const r = runValidate(["--kind", "bundle", "--config", same.file, "--sha256", same.sha256]);
    assert.equal(r.status, 0, r.message ?? "");
    const other = bundle({ ...egressJson.webFetch, perRunPerMinute: 7 }, "other.json");
    const bad = runValidate(["--kind", "bundle", "--config", other.file, "--sha256", other.sha256]);
    assert.deepEqual([bad.status, bad.code], [1, "invalid_config"]);
    assert.match(bad.message ?? "", /webFetch blocks disagree/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// R1-6 N10: a local-only surface (no MCP upstream) may run hooks on web_fetch; upstream tools still need MCP.
test("R1-6 N10 web_fetch with postHooks loads with mcp null; an upstream tool without MCP still does not", () => {
  const local = (change: (p: RawPolicy) => void = () => {}) => fetchPolicy((p) => {
    p.mcp = null;
    p.tools = { web_fetch: { effect: "allow", risk: "medium", outputTrust: "untrusted", postHooks: ["content_scan"] } };
    p.principals.lab.grants.allowedTools = ["web_fetch"];
    p.network.destinations = p.network.destinations.filter((d: { host: string }) => d.host !== "tools.example");
    change(p);
  });
  const policy = validatePolicy(local(), { ...LOAD, mcpToken: false });
  assert.deepEqual(policy.tools.get("web_fetch")!.postHooks, ["content_scan"]);
  assert.throws(() => validatePolicy(local((p) => (p.tools.read_document = { effect: "allow", risk: "low" })), { ...LOAD, mcpToken: false }), /upstream tools need an MCP upstream/);
});

// R1-18 A10, gateway half: the gateway policy's Unix sockets (listeners, the fetch channel, the suspend channel) are held to the
// same path check the binder applies, the stricter of the supported platforms.
test("R1-18 A10 gateway policy refuses Unix socket paths too long to bind on a supported platform", () => {
  const long = `/var/run/bs/${"x".repeat(100)}/s`;
  assert.throws(() => validatePolicy(fetchPolicy((p) => (p.webFetch.socket = long)), LOAD), /webFetch\.socket/);
  assert.throws(() => validatePolicy(fetchPolicy((p) => (p.standing.suspend.socket = long)), LOAD), /standing\.suspend\.socket/);
  assert.throws(() => validatePolicy(fetchPolicy((p) => (p.listeners["cluster-admin"] = { planes: ["admin"], socket: long })), LOAD), /cluster-admin\.socket/);
});
