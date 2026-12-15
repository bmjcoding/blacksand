// The package another repository vendors, checked as that repository meets it: the tarball scripts/pack.ts writes, installed
// under node_modules and used by name.
//
// Deep tier: this runs the TypeScript compiler and `npm pack` several times.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ENTRY_POINTS, ReleaseError, buildManifest, manifestBytes, parseManifest, verifyRelease } from "../src/manifest.ts";
import { FIXTURE_SHA256 } from "./contract.ts";
import { signerLayout } from "./signer-fixture.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const CONSUMER = `
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadGatewayPolicy, readConfig, startGateway, initState, validatePolicy } from "@blacksand/gateway";
import type { GatewayConfig, GatewayPolicy, GatewayServer, LoadContext, Receipt, StartOptions } from "@blacksand/gateway";
import { loadGatewayPolicy as fromPolicyEntry } from "@blacksand/gateway/policy";
import { createEd25519Authority, newRunId, parseJwks, verifyRunJwt } from "@blacksand/gateway/ed25519-jwt";
import type { RunClaims, RunGrants } from "@blacksand/gateway/ed25519-jwt";

const file = fileURLToPath(import.meta.resolve("@blacksand/gateway/policy.example.json"));
const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
const ctx: LoadContext = { imageDigest: "sha256:" + "a".repeat(64), hookTokenEnv: new Set(["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN"]), mcpToken: true };
const policy: GatewayPolicy = loadGatewayPolicy(file, sha, ctx).policy;
// A caller reads its key from an environment that may not set it.
const authority = createEd25519Authority({ issuer: "lab", audience: "lab.gateway", privateKeyPem: process.env.CONSUMER_UNSET || undefined });
const grants: RunGrants = { allowedTools: [], allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [], intranet: [], creditFallback: false, repos: {} };
const now = Math.floor(Date.now() / 1000);
const token = authority.sign({ runId: newRunId("lab-", now + 600), sessionId: "lab-s1", deadline: now + 600, subject: "agent", grants });
const claims: RunClaims = verifyRunJwt(token, parseJwks(authority.jwks()), { issuer: "lab", audience: "lab.gateway", prefix: "lab-", nowSeconds: now });
const unused: [typeof startGateway, typeof readConfig, typeof initState, typeof validatePolicy, GatewayConfig | null, GatewayServer | null, StartOptions | null, Receipt | null] = [startGateway, readConfig, initState, validatePolicy, null, null, null, null];
console.log(JSON.stringify([policy.policyId, claims.iss, claims.aud, fromPolicyEntry === loadGatewayPolicy, unused.length]));
`;

// Protects: what a vendoring repository gets from the tarball: the gateway, the policy loader and the Ed25519 module under their
// three import names, running as plain JavaScript from node_modules (where Node runs no TypeScript), with type declarations a
// strict consumer compiles against, and the example policy at a path it can resolve.
// Breaks if: an entry in package.json's exports names a file the build no longer writes, a compiled module still imports a .ts
// file, an exported type is dropped from the index, or the shipped example policy stops loading.
// Why existing tests miss it: every other test imports src/*.ts from this repository, which never goes through the package.
test("the packed tarball installs as a package a strict TypeScript consumer can import, compile against and run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-gateway-consumer-"));
  try {
    const printed = execFileSync(process.execPath, [path.join(ROOT, "services/gateway/scripts/pack.ts"), "--out", dir], { cwd: ROOT, encoding: "utf8" }).trim().split("\n");
    assert.equal(printed[0], path.join(dir, "blacksand-gateway-0.1.0.tgz"));
    assert.match(printed[1] ?? "", /^@blacksand\/gateway 0\.1\.0 at [0-9a-f]{40}( \(with uncommitted changes\))?$/);

    // Unpacked where a package manager would put it.
    const installed = path.join(dir, "node_modules", "@blacksand", "gateway");
    fs.mkdirSync(installed, { recursive: true });
    execFileSync("tar", ["-xzf", printed[0]!, "-C", installed, "--strip-components=1"]);
    assert.deepEqual(fs.readdirSync(installed).sort(), ["LICENSE", "README.md", "dist", "package.json", "policy.example.json"]);

    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
    fs.writeFileSync(path.join(dir, "use.ts"), CONSUMER);
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { noEmit: true, strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, verbatimModuleSyntax: true, target: "esnext", module: "nodenext", lib: ["esnext"], types: ["node"], typeRoots: [path.join(ROOT, "node_modules", "@types")], skipLibCheck: false },
        include: ["use.ts"],
      }),
    );
    // The consumer checks the package's declarations too (skipLibCheck is off). The compiler prints its errors on stdout; a
    // failure here shows them.
    execFileSync(path.join(ROOT, "node_modules", ".bin", "tsc"), ["-p", dir], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    const ran = execFileSync(process.execPath, [path.join(dir, "use.ts")], { cwd: dir, encoding: "utf8" });
    assert.deepEqual(JSON.parse(ran), ["lab-claude", "lab", "lab.gateway", true, 8]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Protects: the one build every role ships from (addendum v2 §6): every entry point the release manifest names is in the
// tarball and runs from node_modules offline with its fixed exit contract, the real tarball passes the installer's archive check
// and signature verification (a throwaway key made here), and a dirty tree never gets a manifest.
// Breaks if: an entry point is missing from the build, a compiled entry still imports a .ts file, an entry's failure is not one
// code on stderr, the archive check refuses what npm pack writes, or pack writes a manifest for uncommitted changes.
test("every entry point is packed and runs offline from the package; the real tarball verifies as a signed release", async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "blacksand-gateway-entries-"));
  const layout = await signerLayout();
  try {
    const printed = execFileSync(process.execPath, [path.join(ROOT, "services/gateway/scripts/pack.ts"), "--out", dir], { cwd: ROOT, encoding: "utf8" }).trim().split("\n");
    const tarball = printed[0]!;
    const installed = path.join(dir, "node_modules", "@blacksand", "gateway");
    fs.mkdirSync(installed, { recursive: true });
    execFileSync("tar", ["-xzf", tarball, "-C", installed, "--strip-components=1"]);
    const entry = (name: keyof typeof ENTRY_POINTS) => path.join(installed, ENTRY_POINTS[name]);
    const runEntry = (name: keyof typeof ENTRY_POINTS, args: string[], env: NodeJS.ProcessEnv, input?: string) => {
      const r = spawnSync(process.execPath, [entry(name), ...args], { env, encoding: "utf8", timeout: 30_000, ...(input === undefined ? {} : { input }) });
      return [r.status, r.stdout, r.stderr];
    };
    for (const name of Object.keys(ENTRY_POINTS) as (keyof typeof ENTRY_POINTS)[]) assert.ok(fs.existsSync(entry(name)), name);

    // gateway: nothing set, nothing listens.
    assert.equal(runEntry("gateway", ["serve"], {})[0], 1);
    // egress and signer: a gateway-only input (an extra secret) is invalid_config before anything else.
    const roleEnv = { BLACKSAND_POLICY_FILE: layout.policyFile, BLACKSAND_POLICY_SHA256: layout.policySha256, BLACKSAND_STATE_DIR: layout.stateDir };
    for (const role of ["egress", "signer"] as const) {
      assert.deepEqual(runEntry(role, [], { ...roleEnv, BLACKSAND_UPSTREAM_MCP_TOKEN: "x".repeat(32) }), [1, "", "invalid_config\n"], role);
    }
    // signer: an invalid mode, then missing state, each its fixed code.
    fs.chmodSync(layout.keyFile, 0o644);
    assert.deepEqual(runEntry("signer", [], roleEnv), [1, "", "invalid_config\n"]);
    fs.chmodSync(layout.keyFile, 0o600);
    fs.rmSync(layout.stateDir, { recursive: true });
    assert.deepEqual(runEntry("signer", [], roleEnv), [1, "", "state_unavailable\n"]);
    assert.deepEqual(runEntry("signer", [], { ...roleEnv, BLACKSAND_POLICY_SHA256: "0".repeat(64) }), [1, "", "pin_mismatch\n"]);
    // The client entries.
    assert.deepEqual(runEntry("blacksand-run", [], {}), [1, "", "invalid_request\n"]);
    assert.deepEqual(runEntry("blacksand-run-token", [], {}), [1, "", "invalid_config\n"]);
    assert.deepEqual(runEntry("blacksand-run-token", ["--git-credential", "get"], {}, "protocol=https\n"), [1, "quit=true\n", "invalid_config\n"]);
    // validate: the shipped example policy, by the manifest's argv.
    const example = path.join(installed, "policy.example.json");
    const digest = createHash("sha256").update(fs.readFileSync(example)).digest("hex");
    assert.deepEqual(runEntry("validate", ["validate", "--kind", "gateway", "--config", example, "--sha256", digest], {}), [0, '{"valid":true}\n', ""]);
    assert.deepEqual(runEntry("validate", ["validate", "--kind", "gateway", "--config", example, "--sha256", "0".repeat(64)], {}), [1, "", "pin_mismatch\n"]);

    // The real tarball as a signed release, verified the way the installer does.
    const keygen = ["/usr/bin/ssh-keygen", "/bin/ssh-keygen", "/opt/homebrew/bin/ssh-keygen"].find((p) => fs.existsSync(p));
    if (keygen) {
      const release = path.join(dir, "release");
      fs.mkdirSync(release);
      fs.copyFileSync(tarball, path.join(release, path.basename(tarball)));
      const bytes = fs.readFileSync(tarball);
      const manifest = buildManifest({ revision: "f".repeat(40), dirty: false, artifact: path.basename(tarball), sha256: createHash("sha256").update(bytes).digest("hex"), platforms: ["darwin-arm64", "linux-arm64", "linux-x64"], fixtureSha256: FIXTURE_SHA256 });
      fs.writeFileSync(path.join(release, "manifest.json"), manifestBytes(manifest));
      const key = path.join(dir, "throwaway");
      execFileSync(keygen, ["-q", "-t", "ed25519", "-N", "", "-f", key], { env: {} });
      execFileSync(keygen, ["-Y", "sign", "-f", key, "-n", "git", path.join(release, "manifest.json")], { env: {}, stdio: "ignore" });
      const allowed = path.join(dir, "allowed_signers");
      fs.writeFileSync(allowed, `blacksand-maintainer namespaces="git" ${fs.readFileSync(`${key}.pub`, "utf8").trim()}\n`);
      const verify = () => verifyRelease({ dir: release, allowedSigners: allowed, sshKeygen: keygen, platform: "linux-arm64", nodeVersion: "26.0.0" });
      assert.equal(verify().sha256, manifest.sha256);
      fs.appendFileSync(path.join(release, path.basename(tarball)), "x");
      assert.throws(verify, (e: unknown) => e instanceof ReleaseError && e.code === "digest_mismatch");
    }

    // A manifest only for a clean tree: with uncommitted changes pack refuses and writes nothing.
    const dirty = printed[1]?.endsWith("(with uncommitted changes)");
    const r = spawnSync(process.execPath, [path.join(ROOT, "services/gateway/scripts/pack.ts"), "--out", path.join(dir, "m"), "--manifest", "--platform", "darwin-arm64"], { cwd: ROOT, encoding: "utf8" });
    if (dirty) {
      assert.equal(r.status, 1);
      assert.match(r.stderr, /clean revision/);
      assert.equal(fs.existsSync(path.join(dir, "m", "manifest.json")), false);
    } else {
      assert.equal(r.status, 0, r.stderr);
      assert.equal(parseManifest(fs.readFileSync(path.join(dir, "m", "manifest.json"))).platforms[0], "darwin-arm64");
    }
  } finally {
    await layout.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
