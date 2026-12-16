// The signer as a real process (node src/signer.ts): every gateway-only input refused before anything binds, and a SIGTERM during
// the first-PUT retry. Deep tier: five signer processes in a row, and a retry waited out on the wall clock (about 3 s). The fast
// tier keeps the process's refusal wiring (signer.test.ts contract no-extra-cli-signer: one gateway-only input and an unpinned
// policy), its ready and SIGTERM exit, checkRoleEnv's full list in process (lifecycle.test.ts), and the shutdown during the retry
// wait in process (signer.test.ts R2-2 F1 N2).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { contractCase } from "./contract.ts";
import { signerLayout } from "./signer-fixture.ts";

const SIGNER = fileURLToPath(new URL("../src/signer.ts", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// The fast tier's contract test (signer.test.ts) starts one gateway-only input and one unpinned policy; this sweeps them all.
test("no-extra-cli-signer sweep: every gateway-only input in the signer's environment exits 1 invalid_config, and nothing binds", async () => {
  const c = contractCase("no-extra-cli-signer");
  const layout = await signerLayout();
  cleanups.push(() => layout.cleanup());
  const env = { PATH: process.env.PATH ?? "", BLACKSAND_POLICY_FILE: layout.policyFile, BLACKSAND_POLICY_SHA256: layout.policySha256, BLACKSAND_STATE_DIR: layout.stateDir };
  const extras = { BLACKSAND_IMAGE_DIGEST: `sha256:${"c".repeat(64)}`, BLACKSAND_TLS_CERT_FILE: "/etc/bs/tls.pem", BLACKSAND_UPSTREAM_MCP_TOKEN: "x".repeat(32), BLACKSAND_HOOK_SCAN_TOKEN: "y".repeat(32), BLACKSAND_SIGNER_SOCKET: "/run/bs/s" };
  for (const extra of Object.entries(extras)) {
    const r = spawnSync(process.execPath, [SIGNER], { env: { ...env, [extra[0]]: extra[1] }, encoding: "utf8", timeout: 20_000 });
    assert.deepEqual([r.status, r.stdout, r.stderr], [c.exit, "", `${c.code}\n`], extra[0]);
  }
  assert.equal(fs.existsSync(layout.socket), false);
});

// R2-2 F1 (Astra round 2 probe, the real process): SIGTERM as the stand-in drops the first PUT exits 0 well before the 10 s
// forced exit (which exits 1), with one PUT and one DELETE and no token file. The exact retry-wait boundary is signer.test.ts's
// in-process R2-2 F1 N2.
test("R2-2 F1 signer process: SIGTERM during the first-PUT retry exits 0 promptly with no PUT after DELETE", { timeout: 30_000 }, async () => {
  let dropped = () => {};
  const layout = await signerLayout({ reply: (_p, n, res) => (n === 1 ? (res.socket?.destroy(), dropped(), true) : false) });
  cleanups.push(() => layout.cleanup());
  const child = spawn(process.execPath, [SIGNER], { env: { BLACKSAND_POLICY_FILE: layout.policyFile, BLACKSAND_POLICY_SHA256: layout.policySha256, BLACKSAND_STATE_DIR: layout.stateDir }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  cleanups.push(async () => void (child.kill("SIGKILL"), await exited));
  let stdout = "";
  child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", () => stdout.includes('"ready"') && resolve());
    void exited.then(() => reject(new Error(`the signer exited: ${stdout}`)));
  });
  let t0 = 0;
  dropped = () => ((t0 = Date.now()), void child.kill("SIGTERM"));
  const req = http.request({ socketPath: layout.socket, path: "/v1/start", method: "POST", headers: { "content-type": "application/json", "content-length": "2" } });
  req.on("error", () => undefined);
  req.on("response", (res) => res.resume());
  req.end("{}");
  assert.equal(await exited, 0);
  assert.ok(Date.now() - t0 < 3000, `exited in ${Date.now() - t0} ms`);
  assert.equal(layout.gateway.puts.length, 1, "no PUT after the DELETE");
  assert.equal(layout.gateway.deletes.length, 1);
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), []);
});
