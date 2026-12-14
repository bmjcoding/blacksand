// The shared test fixtures keep the properties other machines depend on (round 1 run fixes): the TLS fixtures in tls/ verify with
// Apple's /usr/bin/git (LibreSSL rejects Ed25519 certificates), and a stand whose user has too few supplementary groups skips with
// the reason instead of failing.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { testRoot } from "./test-root.ts";

const TLS = (name: string): string => fileURLToPath(new URL(`./tls/${name}`, import.meta.url));
const APPLE_GIT = "/usr/bin/git";

test("RUN-3 O1 the test CA and server certificate are ECDSA P-256, and the leaf chains to the CA", () => {
  const ca = new X509Certificate(fs.readFileSync(TLS("ca.pem")));
  const leaf = new X509Certificate(fs.readFileSync(TLS("server.pem")));
  for (const [name, cert] of [["ca", ca], ["leaf", leaf]] as const) {
    assert.equal(cert.publicKey.asymmetricKeyType, "ec", `${name}: Apple git (LibreSSL) can't verify Ed25519`);
    assert.equal(cert.publicKey.asymmetricKeyDetails?.namedCurve, "prime256v1", name);
  }
  assert.equal(ca.ca, true);
  assert.equal(leaf.checkIssued(ca), true);
  assert.equal(leaf.verify(ca.publicKey), true, "signed by the CA's P-256 key, so ECDSA");
  assert.ok(leaf.checkIP("127.0.0.1") && leaf.checkHost("gateway.test"), "the SAN list the stand-ins use");
});

/** A loopback HTTPS stand-in with the fixture certificate that advertises one ref over smart HTTP (protocol v0). */
async function refsServer() {
  const pkt = (line: string) => `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, "0")}${line}`;
  const sha = "1".repeat(40);
  const server = https.createServer({ cert: fs.readFileSync(TLS("server.pem")), key: fs.readFileSync(TLS("server.key")) }, (req, res) => {
    if (req.url !== "/demo.git/info/refs?service=git-upload-pack") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-cache" });
    res.end(`${pkt("# service=git-upload-pack\n")}0000${pkt(`${sha} refs/heads/main\0\n`)}0000`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { sha, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

test("RUN-3 O1 Apple's /usr/bin/git verifies the test CA: ls-remote over TLS to a stand-in", { skip: !fs.existsSync(APPLE_GIT) && `needs ${APPLE_GIT}` }, async () => {
  const home = testRoot("bs-git-");
  const server = await refsServer();
  try {
    const result = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(APPLE_GIT, ["ls-remote", `https://127.0.0.1:${server.port}/demo.git`], {
        cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSL_CAINFO: TLS("ca.pem") },
      });
      let out = "";
      child.stdout.on("data", (c: Buffer) => (out += c));
      child.stderr.on("data", (c: Buffer) => (out += c));
      child.on("close", (code) => resolve({ code, out }));
    });
    assert.deepEqual(result, { code: 0, out: `${server.sha}\trefs/heads/main\n` });
  } finally {
    await server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("RUN-4 E1 a stand needing more supplementary groups than the user has skips with the reason; other errors still fail", () => {
  const dir = testRoot("bs-grp-");
  try {
    const stand = pathToFileURL(fileURLToPath(new URL("./egress-stand.ts", import.meta.url))).href;
    const file = path.join(dir, "groups.test.mjs");
    fs.writeFileSync(file, [
      `import { test, TooFewGroups, GROUPS, policyJson } from ${JSON.stringify(stand)};`,
      `test("short", () => { throw new TooFewGroups(GROUPS.length + 1); });`,
      `test("short with options", { timeout: 5000 }, async () => { throw new TooFewGroups(99); });`,
      `test("other error", () => { throw new Error("boom"); });`,
      `test("enough", () => { if (GROUPS.length >= 4) policyJson(${JSON.stringify(dir)}, { mode: "production" }); });`,
      "",
    ].join("\n"));
    const { NODE_TEST_CONTEXT: _nested, ...env } = process.env; // this runner's marker would make the child skip its files
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { encoding: "utf8", env });
    const groups = process.getgroups!().filter((g) => g !== process.getgid!()).length;
    assert.match(r.stdout, new RegExp(`^ok 1 - short # SKIP needs ${groups + 1} supplementary groups \\(see CONTRIBUTING\\)$`, "m"), r.stdout + r.stderr);
    assert.match(r.stdout, /^ok 2 - short with options # SKIP needs 99 supplementary groups \(see CONTRIBUTING\)$/m);
    assert.match(r.stdout, /^not ok 3 - other error$/m);
    assert.match(r.stdout, /^ok 4 - enough$/m);
    assert.equal(r.status, 1, "the other error fails the file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
