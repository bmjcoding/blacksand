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
const grants: RunGrants = { allowedTools: [], allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [], intranet: [], creditFallback: false };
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
