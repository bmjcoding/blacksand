// `validate` (addendum v2 §6): each kind through its role's own loader, the bundle's cross-file agreement, and the fixed exit
// contract (`{"valid":true}` or exit 1 with one code). Read-only: every input is a file in a temporary directory.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "node:test";
import { fileURLToPath } from "node:url";

import { contractSha256, validatePolicy } from "../src/policy.ts";
import { runValidate, validateGateway } from "../src/validate.ts";
import { contractCase } from "./contract.ts";
import { policyJson, tempRoot, test } from "./egress-stand.ts";
import { IMAGE, LOAD, examplePolicy, signer as testAuthority } from "./fixture.ts";

const VALIDATE = fileURLToPath(new URL("../src/validate.ts", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function workspace() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bs-val-")));
  dirs.push(dir);
  const write = (name: string, value: unknown): { file: string; sha256: string } => {
    const file = path.join(dir, name);
    const bytes = typeof value === "string" ? value : JSON.stringify(value);
    fs.writeFileSync(file, bytes);
    return { file, sha256: sha(bytes) };
  };
  return { dir, write };
}

const GRANTS = { allowedTools: [], allowedModels: ["demo-model"], billing: [], operations: [], egress: [], intranet: [], creditFallback: false, repos: {} };

/** The example gateway policy with a cli and an apps issuer. */
function gatewayPolicy(): Record<string, any> {
  const p = examplePolicy();
  const lab = p.principals.lab;
  p.principals = {
    cli: { ...structuredClone(lab), prefix: "cli-", audience: "fixture.cli", controlSha256: "1".repeat(64) },
    apps: { ...structuredClone(lab), prefix: "app-", audience: "fixture.apps", controlSha256: "2".repeat(64) },
  };
  p.qualifyIssuer = null;
  for (const provider of Object.values(p.providers) as any[]) for (const route of Object.values(provider.routes) as any[]) {
    route.route = "off";
    delete route.fixtures;
  }
  return p;
}

function signerPolicy(role: "cli" | "apps", gatewaySha: string, change: (p: Record<string, any>) => void = () => undefined): Record<string, any> {
  const p: Record<string, any> = {
    version: 1, uid: role === "cli" ? 5100 : 5200, issuer: role, listener: "cluster-gw", audience: role === "cli" ? "fixture.cli" : "fixture.apps", prefix: role === "cli" ? "cli-" : "app-",
    socket: `/run/bs/${role}-signer/s`, gid: role === "cli" ? 5101 : 5201, controlSocket: `/run/bs/${role}-control/s`, gateway: "https://127.0.0.1:9443", caFile: "/etc/bs/ca.pem",
    gatewayServerName: "gateway.example", gatewayPolicySha256: gatewaySha, gatewayImageDigest: `sha256:${"c".repeat(64)}`,
    keyFile: `/data/${role}-signer/key`, controlFile: `/data/${role}-signer/control`, tokenRoot: `/run/bs/${role}-tokens`, startsPerMinute: 4, defaultProfile: "docs",
    profiles: { docs: { limits: { runSeconds: 1800, calls: 20 }, grants: structuredClone(GRANTS) } },
  };
  change(p);
  return p;
}

const ok = { stdout: '{"valid":true}\n', stderr: "", status: 0 };
const failed = (code: string) => ({ stdout: "", stderr: `${code}\n`, status: 1 });
const check = (kind: string, ref: { file: string; sha256: string }) => {
  const r = runValidate(["--kind", kind, "--config", ref.file, "--sha256", ref.sha256]);
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
};

function bundle(o: { apps?: boolean; clis?: string[]; signer?: (role: "cli" | "apps", p: Record<string, any>) => void; gateway?: (p: Record<string, any>) => void } = {}) {
  const w = workspace();
  const gp = gatewayPolicy();
  o.gateway?.(gp);
  const gateway = w.write("gateway.json", gp);
  const signers: Record<string, unknown> = { cli: w.write("cli-signer.json", signerPolicy("cli", gateway.sha256, (p) => o.signer?.("cli", p))) };
  if (o.apps) signers.apps = w.write("apps-signer.json", signerPolicy("apps", gateway.sha256, (p) => o.signer?.("apps", p)));
  return { ...w, gateway, ref: w.write("bundle.json", { version: 1, gateway, egress: null, signers, appsRoutedClis: o.clis ?? [] }) };
}

test("contract apps-required: a gateway-routed CLI in agents-apps without an apps signer is invalid_config", () => {
  const c = contractCase("apps-required");
  const without = bundle({ clis: ["muse-code"] });
  const r = runValidate(["--kind", "bundle", "--config", without.ref.file, "--sha256", without.ref.sha256]);
  assert.deepEqual([r.status, r.stderr, r.stdout], [c.exit, `${c.code}\n`, ""]);
  assert.match(r.message ?? "", /apps signer/);
  // The same installation with its apps signer validates; with no apps-routed CLI the CLI signer alone does.
  assert.deepEqual(check("bundle", bundle({ clis: ["muse-code"], apps: true }).ref), ok);
  assert.deepEqual(check("bundle", bundle({ clis: [] }).ref), ok);
});

test("validate: each kind through its own loader; a pin, a version or a field is refused with its code", () => {
  const w = workspace();
  const gp = gatewayPolicy();
  const gateway = w.write("gateway.json", gp);
  assert.deepEqual(check("gateway", gateway), ok);
  assert.deepEqual(check("gateway", { ...gateway, sha256: "0".repeat(64) }), failed("pin_mismatch"));
  assert.deepEqual(check("gateway", w.write("v2.json", { ...gp, version: 2 })), failed("incompatible_version"));
  assert.deepEqual(check("gateway", w.write("dup.json", '{"version":3,"version":3}')), failed("invalid_config"));
  assert.deepEqual(check("gateway", w.write("bad.json", { ...gp, listeners: {} })), failed("invalid_config"));
  // A trusted-by-default tool shape the loader refuses stays refused here: validate is the loader, not a second parser.
  assert.deepEqual(check("gateway", w.write("extra.json", { ...gp, extra: true })), failed("invalid_config"));

  assert.deepEqual(check("signer", w.write("signer.json", signerPolicy("cli", gateway.sha256))), ok);
  for (const [name, change, code] of [
    ["v2", (p: Record<string, any>) => (p.version = 2), "incompatible_version"],
    ["missing", (p: Record<string, any>) => delete p.caFile, "invalid_config"],
    ["unknown", (p: Record<string, any>) => (p.extra = 1), "invalid_config"],
    ["runSeconds", (p: Record<string, any>) => (p.profiles.docs.limits = { calls: 2 }), "invalid_config"],
    ["grants", (p: Record<string, any>) => delete p.profiles.docs.grants.repos, "invalid_config"],
    ["default", (p: Record<string, any>) => (p.defaultProfile = "other"), "invalid_config"],
    ["relative", (p: Record<string, any>) => (p.keyFile = "data/key"), "invalid_config"],
    ["origin", (p: Record<string, any>) => (p.gateway = "https://user@127.0.0.1:9443/path"), "invalid_config"],
    ["name", (p: Record<string, any>) => (p.gatewayServerName = "Gateway.Example."), "invalid_config"],
    ["uid", (p: Record<string, any>) => (p.uid = "5100"), "invalid_config"],
    ["image", (p: Record<string, any>) => (p.gatewayImageDigest = "c".repeat(64)), "invalid_config"],
  ] as const) assert.deepEqual(check("signer", w.write(`signer-${name}.json`, signerPolicy("cli", gateway.sha256, change))), failed(code), name);

  const egress = {
    version: 1, mode: "scratch", uid: 5011,
    listeners: { "cli-out": { socket: "/var/run/bs/cli-out/s", gid: 5031, caller: "vm", list: "cli" } },
    lists: { cli: [{ host: "cache.example", port: 443 }] },
    scratchState: { version: 1, scope: "scratch", generation: 1, blocked: [] },
    network: { resolver: ["192.0.2.53"], protectedCidrs: ["198.51.100.0/24"], excludedHosts: ["model.example"] },
    limits: { connections: 64, perListener: 16, acceptsPerMinute: 60, headersMs: 3000, connectMs: 5000, idleMs: 30000, totalMs: 180000, tunnelBytes: 67108864 },
    log: { segmentBytes: 8388608, segments: 4 },
  };
  assert.deepEqual(check("egress", w.write("egress.json", egress)), ok);
  assert.deepEqual(check("egress", w.write("egress-bad.json", { ...egress, lists: { cli: [{ host: "CACHE.example", port: 443 }] } })), failed("invalid_config"));
  assert.deepEqual(check("egress", { file: path.join(w.dir, "egress.json"), sha256: "1".repeat(64) }), failed("pin_mismatch"));
});

test("validate --kind bundle: signers must agree with their gateway issuer, its policy digest and its ceiling", () => {
  assert.deepEqual(check("bundle", bundle({ signer: (_r, p) => (p.gatewayPolicySha256 = "9".repeat(64)) }).ref), failed("pin_mismatch"));
  assert.deepEqual(check("bundle", bundle({ signer: (_r, p) => (p.prefix = "other-") }).ref), failed("invalid_config"));
  assert.deepEqual(check("bundle", bundle({ signer: (_r, p) => (p.audience = "fixture.other") }).ref), failed("invalid_config"));
  assert.deepEqual(check("bundle", bundle({ signer: (_r, p) => (p.issuer = "nobody") }).ref), failed("invalid_config"));
  assert.deepEqual(check("bundle", bundle({ signer: (_r, p) => (p.profiles.docs.grants.allowedTools = ["web_fetch"]) }).ref), failed("invalid_config"));
  assert.deepEqual(check("bundle", bundle({ signer: (_r, p) => (p.profiles.docs.limits.runSeconds = 7200) }).ref), failed("invalid_config"));
  const shared = bundle({ apps: true, clis: ["muse-code"], signer: (r, p) => r === "apps" && (p.keyFile = "/data/cli-signer/key") }).ref;
  assert.deepEqual(check("bundle", shared), failed("invalid_config"));
  assert.match(runValidate(["--kind", "bundle", "--config", shared.file, "--sha256", shared.sha256]).message ?? "", /shares an identity, key or bearer/);
  // The bundle's own shape: signers keyed cli and apps only, its version, absolute pinned files.
  const w = workspace();
  const gp = gatewayPolicy();
  const gateway = w.write("gateway.json", gp);
  const ref = w.write("bundle.json", { version: 1, gateway, egress: null, signers: { mystery: gateway }, appsRoutedClis: [] });
  assert.deepEqual(check("bundle", ref), failed("invalid_config"));
  assert.deepEqual(check("bundle", w.write("b2.json", { version: 2, gateway, egress: null, signers: {}, appsRoutedClis: [] })), failed("incompatible_version"));
  assert.deepEqual(check("bundle", w.write("b3.json", { version: 1, gateway: { file: "gateway.json", sha256: gateway.sha256 }, egress: null, signers: {}, appsRoutedClis: [] })), failed("invalid_config"));
});

test("validate: the fixed argv, as the manifest's `validate` names it, run as its own process", () => {
  const w = workspace();
  const gateway = w.write("gateway.json", gatewayPolicy());
  const r = spawnSync(process.execPath, [VALIDATE, "validate", "--kind", "gateway", "--config", gateway.file, "--sha256", gateway.sha256], { encoding: "utf8", env: {} });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '{"valid":true}\n', ""]);
  for (const argv of [
    ["--kind", "gateway", "--config", gateway.file],
    ["--kind", "gateway", "--config", gateway.file, "--sha256", gateway.sha256, "--extra", "1"],
    ["--kind", "other", "--config", gateway.file, "--sha256", gateway.sha256],
    ["--kind", "gateway", "--config", "gateway.json", "--sha256", gateway.sha256],
    ["--kind", "gateway", "--kind", "gateway", "--sha256", gateway.sha256],
    ["--kind", "gateway", "--config", gateway.file, "--sha256", gateway.sha256.toUpperCase()],
  ]) assert.deepEqual(runValidate(argv).stderr, "invalid_config\n", argv.join(" "));
  assert.deepEqual(fs.readdirSync(w.dir).sort(), ["gateway.json"], "nothing written");
});

// Fast twin for R1-21 N6: runs validate.ts through a real symlink and verifies every entry point uses a symlink-safe guard;
// validate-entrypoints.deep.test.ts spawns all five entry points through symlinks.
test("R1-21 N6 entry points resolve symlinks before running main: a bad argument exits 1, never a silent 0", () => {
  const w = workspace();
  const src = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
  const link = path.join(w.dir, "validate.ts");
  fs.symlinkSync(src("../src/validate.ts"), link);
  const r = spawnSync(process.execPath, [link, "--totally-invalid-arg"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  assert.equal(r.status, 1, r.stderr);
  assert.notEqual(r.stderr, "");
  for (const name of ["../src/validate.ts", "../src/signer.ts", "../src/blacksand-run.ts", "../src/blacksand-run-token.ts", "../scripts/pack.ts"]) {
    const text = fs.readFileSync(src(name), "utf8");
    assert.match(text, /import\.meta\.main|fs\.realpathSync\(path\.resolve\(process\.argv\[1\]\)\)\s*===\s*fs\.realpathSync\(/, `${name} must use a symlink-safe entry guard`);
  }
});

/** The Claude route `on`, qualified for `image`, as a production gateway policy holds it. */
function routeOn(p: Record<string, any>, image: string): void {
  const route = p.providers.anthropic.routes.messages;
  const off = validatePolicy(structuredClone(p), LOAD).routes.get("messages")!;
  route.route = "on";
  route.qualified = { date: "2026-12-13", version: "1.0.0", imageDigest: image, profileSha256: "f".repeat(64), contractSha256: contractSha256(off, null), artifact: "evidence/messages.md", sha256: "d".repeat(64) };
}

test("R1-17 A9 a bundle's signers pin one gateway image, the one its on routes are qualified for", () => {
  const signed = (image: string, apps = image) => bundle({ apps: true, gateway: (p) => routeOn(p, IMAGE), signer: (r, p) => (p.gatewayImageDigest = r === "cli" ? image : apps) }).ref;
  assert.deepEqual(check("bundle", signed(IMAGE)), ok);
  const other = `sha256:${"9".repeat(64)}`;
  assert.deepEqual(check("bundle", signed(other)), failed("pin_mismatch"), "Astra's probe: another syntactically valid image");
  assert.deepEqual(check("bundle", signed(IMAGE, other)), failed("pin_mismatch"), "two signers, two images");
  // No route on: nothing to compare with but each other (the installer checks the deployed image).
  assert.deepEqual(check("bundle", bundle({ apps: true, signer: (_r, p) => (p.gatewayImageDigest = other) }).ref), ok);
});

test("R1-17 N8 a bundle's egress must exclude every host the gateway protects, matched as egress matches them", () => {
  const w = workspace();
  const make = (excludedHosts: string[]) => {
    const root = tempRoot();
    dirs.push(root);
    const eg = policyJson(root, { mode: "production", excludedHosts }) as Record<string, any>;
    eg.suspend.paths = { cli: "cli-out", apps: "apps-out" };
    const egress = w.write(`egress-${excludedHosts.length}-${Math.random().toString(16).slice(2)}.json`, eg);
    const gp = gatewayPolicy();
    // Standing egress takes static keys only.
    for (const [iss, principal] of Object.entries(gp.principals) as [string, any][]) (delete principal.jwksUrl, (principal.jwks = testAuthority(iss).jwks()));
    gp.network.destinations = gp.network.destinations.filter((d: { host: string }) => d.host !== "issuer.example");
    gp.standing = { egressPolicySha256: egress.sha256, volume: eg.suspend.volume, suspend: { socket: eg.suspend.socket }, heartbeatMs: eg.suspend.heartbeatMs, ackMs: eg.suspend.ackMs, leaseMs: eg.suspend.leaseMs, paths: eg.suspend.paths };
    const gateway = w.write(`gateway-${Math.random().toString(16).slice(2)}.json`, gp);
    const signers = { cli: w.write(`cli-${Math.random().toString(16).slice(2)}.json`, signerPolicy("cli", gateway.sha256)) };
    return { gateway, ref: w.write(`bundle-${Math.random().toString(16).slice(2)}.json`, { version: 1, gateway, egress, signers, appsRoutedClis: [] }) };
  };
  const none = make([]);
  const hosts = [...validateGateway(none.gateway.file, none.gateway.sha256).protectedHosts].filter((h) => !/^[\d.]+$|:/.test(h));
  assert.ok(hosts.includes("api.anthropic.com"), hosts.join(","));
  // Neon's probe: an egress that excludes nothing validated.
  const r = runValidate(["--kind", "bundle", "--config", none.ref.file, "--sha256", none.ref.sha256]);
  assert.deepEqual([r.status, r.stderr], [1, "invalid_config\n"]);
  assert.match(r.message ?? "", /does not cover the gateway's protected .*api\.anthropic\.com/);
  assert.deepEqual(check("bundle", make(hosts).ref), ok);
  // A parent domain covers its subdomains, as egress's own matching does; one host left out is refused.
  assert.deepEqual(check("bundle", make([...hosts.filter((h) => h !== "api.anthropic.com"), "anthropic.com"]).ref), ok);
  assert.deepEqual(check("bundle", make(hosts.filter((h) => h !== "api.anthropic.com")).ref), failed("invalid_config"));
});
