// The package another repository vendors, checked as that repository meets it: the tarball scripts/pack.ts writes, installed
// under node_modules and used by name.
//
// Deep tier: this runs the TypeScript compiler twice and `npm pack`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const CONSUMER = `
import { startBlacksandGateway, loadGatewayPolicy, toolDeniedMessage } from "@blacksand/gateway";
import type { BlacksandGatewayAuditSnapshot, BlacksandGatewayOptions, BlacksandGatewayUsage, GatewayAuditRecord, GatewayPolicy, GatewaySpan } from "@blacksand/gateway";
import { loadGatewayPolicy as fromPolicyEntry } from "@blacksand/gateway/policy";
import { createEd25519Authority, verifyCapabilityWithJwks, DEFAULT_AUDIENCE } from "@blacksand/gateway/ed25519-jwt";
import type { RunCapabilityClaims } from "@blacksand/gateway/ed25519-jwt";
import { fileURLToPath } from "node:url";

const policy: GatewayPolicy = loadGatewayPolicy(fileURLToPath(import.meta.resolve("@blacksand/gateway/policy.example.json")));
// A caller reads its key and its tools server's bearer from an environment that may not set them.
const authority = createEd25519Authority({ issuer: "consumer-api", privateKeyPem: process.env.CONSUMER_UNSET || undefined });
const options: BlacksandGatewayOptions = { upstreamMcpUrl: "http://127.0.0.1:9", controlToken: "consumer-control-token", policy, authority, upstreamMcpToken: process.env.CONSUMER_UNSET || undefined };
const gateway = await startBlacksandGateway(options);
const token = authority.signCapability({ runId: "run_1", sessionId: "ses_1", allowedTools: [], allowedModels: [] });
const claims: RunCapabilityClaims = verifyCapabilityWithJwks(token, authority.jwks(), { issuer: "consumer-api", audience: DEFAULT_AUDIENCE });
const control = { headers: { authorization: "Bearer consumer-control-token" } };
const health = (await (await fetch(gateway.url + "/healthz")).json()) as { policyId: string };
const audit = (await (await fetch(gateway.url + "/control/v1/audit?sessionId=ses_1", control)).json()) as BlacksandGatewayAuditSnapshot;
const usage = (await (await fetch(gateway.url + "/control/v1/sessions/ses_1/usage", control)).json()) as BlacksandGatewayUsage;
const records: GatewayAuditRecord[] = audit.recentCalls;
const spans: GatewaySpan[] = audit.recentSpans;
await gateway.close();
console.log(JSON.stringify([health.policyId, claims.iss, claims.aud, records.length, spans.length, usage.models.length, fromPolicyEntry === loadGatewayPolicy, toolDeniedMessage("x", undefined)]));
`;

// Protects: what a vendoring repository gets from the tarball: the gateway, the policy loader and the Ed25519 module under their
// three import names, running as plain JavaScript from node_modules (where Node runs no TypeScript), with type declarations a
// strict consumer compiles against, and the example policy at a path it can resolve.
// Breaks if: an entry in package.json's exports names a file the build no longer writes, a compiled module still imports a .ts
// file, an exported type is dropped from the index, or an option stops accepting an unset value under exactOptionalPropertyTypes.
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
    assert.deepEqual(JSON.parse(ran), ["example-readonly", "consumer-api", "blacksand-mcp-gateway", 0, 0, 0, true, 'Tool "x" is not in this run\'s allowed tools']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
