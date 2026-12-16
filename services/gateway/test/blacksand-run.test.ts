// The client entry points (addendum v2 §5): blacksand-run against a real signer on its Unix socket, and blacksand-run-token's
// checks and output, run as the processes a child command would run.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { blacksandRun, parseArgs, RunFailure, startRun } from "../src/blacksand-run.ts";
import { gitRepoKey, runTokenCli } from "../src/blacksand-run-token.ts";
import { createLifecycle } from "../src/lifecycle.ts";
import { loadSignerPolicy } from "../src/signer-policy.ts";
import { startSigner } from "../src/signer.ts";
import { contractCase } from "./contract.ts";
import { noAclSystem, unflushedFs } from "./fixture.ts";
import { signerLayout, until, type SignerLayout } from "./signer-fixture.ts";

const RUN = fileURLToPath(new URL("../src/blacksand-run.ts", import.meta.url));
const TOKEN = fileURLToPath(new URL("../src/blacksand-run-token.ts", import.meta.url));

const cleanups = new WeakMap<TestContext, (() => Promise<void> | void)[]>();
function onCleanup(t: TestContext, fn: () => Promise<void> | void): void {
  let list = cleanups.get(t);
  if (!list) {
    list = [];
    cleanups.set(t, list);
    t.after(async () => {
      for (const c of list!.splice(0).reverse()) await c();
    });
  }
  list.push(fn);
}

async function signer(t: TestContext, o: Parameters<typeof signerLayout>[0] = {}): Promise<SignerLayout> {
  const layout = await signerLayout(o);
  onCleanup(t, () => layout.cleanup());
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const life = createLifecycle({ role: "signer", mode: "production", stdout: { write: () => undefined }, stderr: { write: () => undefined }, exit: () => undefined });
  const s = await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life });
  onCleanup(t, () => s.close());
  return layout;
}

/** Run a process without blocking this one's event loop (the signer lives here). `detached` puts it in its own process group. */
function run(argv: string[], env: NodeJS.ProcessEnv, o: { onSpawn?: (pid: number) => void; onStdout?: (all: string) => void; detached?: boolean } = {}): Promise<{ status: number | null; signal: string | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { env, stdio: ["ignore", "pipe", "pipe"], detached: o.detached ?? false });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      o.onStdout?.(stdout);
    });
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    o.onSpawn?.(child.pid!);
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

/** A token directory and file as the signer writes them. */
function tokenFile(dir: string, runId: string, claims: Record<string, unknown>, mode = 0o640): string {
  const tokens = path.join(dir, "tokens");
  fs.mkdirSync(tokens, { recursive: true, mode: 0o750 });
  const file = path.join(tokens, runId);
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  fs.writeFileSync(file, `${b64({ alg: "EdDSA", typ: "JWT", kid: "k" })}.${b64({ runId, ...claims })}.${"s".repeat(86)}`, { mode });
  fs.chmodSync(file, mode);
  return file;
}

const RUN_ID = "cli-1797165000.0123456789abcdef";
const KEY = "d".repeat(64);
const tempRoot = (t: TestContext) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "bs-tok-")));
  onCleanup(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("blacksand-run", { concurrency: true }, () => {
test("blacksand-run: the child gets the run's carriers, its exit status is kept, and the run is stopped afterwards", async (t) => {
  const layout = await signer(t);
  const child = 'printf "%s\\n%s\\n%s\\n%s\\n%s\\n" "$BLACKSAND_RUN_TOKEN_FILE" "$BLACKSAND_RUN_ID" "$BLACKSAND_RUN_KEY" "$BLACKSAND_GATEWAY_URL" "$(cat "$BLACKSAND_RUN_TOKEN_FILE")"; exit 7';
  const r = await run([RUN, "--profile", "docs", "--", "/bin/sh", "-c", child], { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH });
  assert.equal(r.status, 7, r.stderr);
  const [file, id, key, url, token] = r.stdout.trimEnd().split("\n");
  assert.equal(file, path.join(layout.tokenRoot, id!));
  assert.match(key!, /^[0-9a-f]{64}$/);
  assert.equal(url, "https://127.0.0.1:9443");
  assert.equal(token, JSON.parse(layout.gateway.puts[0]!.raw).token);
  await until(() => layout.gateway.deletes.length === 1, "the stop's DELETE");
  assert.deepEqual(layout.gateway.deletes, [`/control/v1/runs/${id}`]);
  assert.equal(fs.existsSync(file!), false);
});

// RUN-6 E3 (Linux VM run; owner decision: the child keeps the launcher's terminal, group and session). SIGTERM is forwarded and
// the run stops. SIGKILL of the launcher can't be caught: the run still ends at the signer (EOF), so the DELETE is sent and the
// token file goes, and the child keeps running locally with no authority until it exits (documented).
test("RUN-6 E3 blacksand-run: SIGTERM is forwarded to the child; a SIGKILLed launcher's run is stopped by EOF, its child left with no authority", async (t) => {
  const layout = await signer(t);
  const env = { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH };
  const trap = `process.on("SIGTERM",()=>process.exit(42));console.log("up");setInterval(()=>{},1000)`;
  let termPid = 0;
  let termOut = "";
  const forwarded = run([RUN, "--", process.execPath, "-e", trap], env, { onSpawn: (p) => (termPid = p), onStdout: (all) => (termOut = all) });

  const report = 'printf "%s\\t%s\\n" "$$" "$BLACKSAND_RUN_TOKEN_FILE"; exec sleep 30';
  let killPid = 0;
  let killOut = "";
  const killed = run([RUN, "--", "/bin/sh", "-c", report], env, { onSpawn: (p) => (killPid = p), onStdout: (all) => (killOut = all) });

  const [termRes, childInfo] = await Promise.all([
    (async () => {
      await until(() => termOut.includes("up"), "the child's trap");
      process.kill(termPid, "SIGTERM");
      return await forwarded;
    })(),
    (async () => {
      await until(() => killOut.includes("\n"), "the child's report");
      const [cpid, file] = killOut.trim().split("\t");
      const childPid = Number(cpid);
      onCleanup(t, () => void (alive(childPid) && process.kill(childPid, "SIGKILL")));
      process.kill(killPid, "SIGKILL");
      return { childPid, file: file! };
    })(),
  ]);
  assert.equal(termRes.status, 42);
  await until(() => layout.gateway.deletes.length === 2, "the launcher-loss DELETE");
  assert.equal(fs.existsSync(childInfo.file), false, "the token file is gone with the run");
  assert.equal(alive(childInfo.childPid), true, "SIGKILL can't be caught: the child is still running (it holds no authority)");
  process.kill(childInfo.childPid, "SIGKILL");
  await killed;
});

// Signal/PTY sweeps and additional CLI refusal spawns live in blacksand-run-process.deep.test.ts.
test("blacksand-run: a refused start exits 1 with one code on stderr; bad usage and unreachable socket fail with their codes", async (t) => {
  const layout = await signer(t);
  const env = { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH };
  assert.deepEqual(await run([RUN, "--profile", "nope", "--", "/usr/bin/true"], env), { status: 1, signal: null, stdout: "", stderr: "policy_denied\n" });
  assert.throws(() => parseArgs(["/usr/bin/true"]), (e: unknown) => e instanceof RunFailure && e.code === "invalid_request");
  await assert.rejects(blacksandRun(["--", "/usr/bin/true"], { PATH: process.env.PATH }), (e: unknown) => e instanceof RunFailure && e.code === "invalid_config");
  await assert.rejects(blacksandRun(["--", "/usr/bin/true"], { BLACKSAND_SIGNER_SOCKET: "relative/s", PATH: process.env.PATH }), (e: unknown) => e instanceof RunFailure && e.code === "invalid_config");
  await assert.rejects(startRun(path.join(layout.root, "absent"), null), (e: unknown) => e instanceof RunFailure && e.code === "state_unavailable");
  assert.equal(layout.gateway.puts.length, 0);
});

test("contract expired-file: blacksand-run-token on an expired token prints nothing and exits 1 with expired", async (t) => {
  const c = contractCase("expired-file");
  const dir = tempRoot(t);
  const file = tokenFile(dir, RUN_ID, { exp: Math.floor(Date.now() / 1000) - 1 });
  const r = await run([TOKEN], { BLACKSAND_RUN_TOKEN_FILE: file, BLACKSAND_RUN_ID: RUN_ID });
  assert.deepEqual([r.status, r.stdout, r.stderr], [c.exit, c.stdout, c.stderr]);
  assert.equal(c.code, "expired");
});

test("blacksand-run-token: prints only the current JWT after checking owner, mode, symlinks, run and expiry", (t) => {
  const dir = tempRoot(t);
  const now = Date.now();
  const file = tokenFile(dir, RUN_ID, { exp: Math.floor(now / 1000) + 300 });
  const env = { BLACKSAND_RUN_TOKEN_FILE: file, BLACKSAND_RUN_ID: RUN_ID };
  const ok = runTokenCli([], env, () => "", now);
  assert.deepEqual([ok.status, ok.stderr, ok.stdout], [0, "", fs.readFileSync(file, "utf8")]);
  const fails = (e: NodeJS.ProcessEnv, code: string) => assert.deepEqual(runTokenCli([], e, () => "", now), { stdout: "", stderr: `${code}\n`, status: 1 });
  fails({ ...env, BLACKSAND_RUN_ID: "cli-1797165000.ffffffffffffffff" }, "run_unknown");
  fails({ BLACKSAND_RUN_ID: RUN_ID }, "invalid_config");
  fails({ ...env, BLACKSAND_RUN_TOKEN_FILE: "tokens/x" }, "invalid_config");
  fs.chmodSync(file, 0o644);
  fails(env, "token_unavailable");
  fs.chmodSync(file, 0o640);
  // A link is never followed, even to a well-formed token.
  const other = path.join(dir, "elsewhere");
  fs.mkdirSync(other, { mode: 0o750 });
  const link = path.join(other, RUN_ID);
  fs.symlinkSync(file, link);
  fails({ ...env, BLACKSAND_RUN_TOKEN_FILE: link }, "token_unavailable");
  // A directory others may write to is not the signer's.
  fs.chmodSync(path.dirname(file), 0o777);
  fails(env, "token_unavailable");
  fs.chmodSync(path.dirname(file), 0o750);
  // Denied private reads: the helper never prints a private file, such as a signing key at 0600, whatever it is named.
  const key = path.join(path.dirname(file), "key");
  fs.writeFileSync(key, "-----BEGIN PRIVATE KEY-----\n", { mode: 0o600 });
  fails({ BLACKSAND_RUN_TOKEN_FILE: key, BLACKSAND_RUN_ID: "key" }, "token_unavailable");
  fs.writeFileSync(file, "not a jwt");
  fails(env, "token_unavailable");
});

test("blacksand-run-token --git-credential get answers run and the run key for this gateway's reviewed Git paths only", () => {
  const env = { BLACKSAND_GATEWAY_URL: "https://127.0.0.1:9443", BLACKSAND_RUN_KEY: KEY };
  const get = (input: string, e: NodeJS.ProcessEnv = env) => runTokenCli(["--git-credential", "get"], e, () => input, Date.now());
  const ok = { stdout: `username=run\npassword=${KEY}\n`, stderr: "", status: 0 };
  assert.deepEqual(get("protocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git\n\n"), ok);
  assert.deepEqual(get("capability[]=authtype\nprotocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/demo\nusername=run\nwwwauth[]=Basic realm=\"x\"\n"), ok);
  // No token file at all: Git's password is the run key, independent of the JWT's rotation.
  const refused = { stdout: "quit=true\n", stderr: "invalid_request\n", status: 1 };
  for (const input of [
    "protocol=http\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git\n",
    "protocol=https\nhost=127.0.0.1:9444\npath=git/gh/team/demo.git\n",
    "protocol=https\nhost=forge.example\npath=git/gh/team/demo.git\n",
    "protocol=https\nhost=127.0.0.1:9443\npath=gh/team/demo.git\n",
    "protocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/../demo.git\n",
    "protocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git/info/lfs\n",
    "protocol=https\nhost=127.0.0.1:9443\n",
    "protocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git\nusername=owner\n",
    "protocol=https\nhost=127.0.0.1:9443\nhost=forge.example\npath=git/gh/team/demo.git\n",
    "protocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git\nurl=https://forge.example/x\n",
    "protocol=https\r\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git\n",
    "protocol=https\nhost=127.0.0.1:9443\u0000\npath=git/gh/team/demo.git\n",
  ]) assert.deepEqual(get(input), refused, JSON.stringify(input));
  assert.deepEqual(get("protocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git\n", { BLACKSAND_GATEWAY_URL: "https://127.0.0.1:9443" }), { stdout: "quit=true\n", stderr: "invalid_config\n", status: 1 });
  // store and erase have no effect and say nothing.
  for (const op of ["store", "erase"]) assert.deepEqual(runTokenCli(["--git-credential", op], env, () => "protocol=https\nhost=x\npassword=p\n", Date.now()), { stdout: "", stderr: "", status: 0 });
  assert.deepEqual(runTokenCli(["--git-credential"], env, () => "", Date.now()), refused);
  assert.equal(gitRepoKey("/git/gh/team/demo.git"), "gh/team/demo");
  assert.equal(gitRepoKey("git/gh/team/demo.git.git"), null);
  // The real process: a Git helper reads stdin and writes stdout exactly as above.
  const r = spawnSync(process.execPath, [TOKEN, "--git-credential", "get"], { env, input: "protocol=https\nhost=127.0.0.1:9443\npath=git/gh/team/demo.git\n\n", encoding: "utf8" });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, ok.stdout, ""]);
});
});
