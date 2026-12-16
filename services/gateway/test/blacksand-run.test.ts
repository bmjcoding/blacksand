// The client entry points (addendum v2 §5): blacksand-run against a real signer on its Unix socket, and blacksand-run-token's
// checks and output, run as the processes a child command would run.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { gitRepoKey, runTokenCli } from "../src/blacksand-run-token.ts";
import { createLifecycle } from "../src/lifecycle.ts";
import { loadSignerPolicy } from "../src/signer-policy.ts";
import { startSigner } from "../src/signer.ts";
import { contractCase } from "./contract.ts";
import { unflushedFs } from "./fixture.ts";
import { signerLayout, until, type SignerLayout } from "./signer-fixture.ts";

const RUN = fileURLToPath(new URL("../src/blacksand-run.ts", import.meta.url));
const TOKEN = fileURLToPath(new URL("../src/blacksand-run-token.ts", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function signer(o: Parameters<typeof signerLayout>[0] = {}): Promise<SignerLayout> {
  const layout = await signerLayout(o);
  cleanups.push(() => layout.cleanup());
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const life = createLifecycle({ role: "signer", mode: "production", stdout: { write: () => undefined }, stderr: { write: () => undefined }, exit: () => undefined });
  const s = await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, life });
  cleanups.push(() => s.close());
  return layout;
}

/** Run a process without blocking this one's event loop (the signer lives here). `detached` puts it in its own process group. */
function run(argv: string[], env: NodeJS.ProcessEnv, o: { onSpawn?: (pid: number) => void; onStdout?: (all: string) => void; detached?: boolean } = {}): Promise<{ status: number | null; signal: string | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { env, stdio: ["ignore", "pipe", "pipe"], detached: o.detached ?? false });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      o.onStdout?.(stdout);
    });
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    o.onSpawn?.(child.pid!);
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
const tempRoot = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "bs-tok-")));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("blacksand-run: the child gets the run's carriers, its exit status is kept, and the run is stopped afterwards", async () => {
  const layout = await signer();
  const child = `const e=process.env;console.log(JSON.stringify({file:e.BLACKSAND_RUN_TOKEN_FILE,id:e.BLACKSAND_RUN_ID,key:e.BLACKSAND_RUN_KEY,url:e.BLACKSAND_GATEWAY_URL,token:require("node:fs").readFileSync(e.BLACKSAND_RUN_TOKEN_FILE,"utf8")}));process.exit(7)`;
  const r = await run([RUN, "--profile", "docs", "--", process.execPath, "-e", child], { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH });
  assert.equal(r.status, 7, r.stderr);
  const seen = JSON.parse(r.stdout);
  assert.equal(seen.file, path.join(layout.tokenRoot, seen.id));
  assert.match(seen.key, /^[0-9a-f]{64}$/);
  assert.equal(seen.url, "https://127.0.0.1:9443");
  assert.equal(seen.token, JSON.parse(layout.gateway.puts[0]!.raw).token);
  await until(() => layout.gateway.deletes.length === 1, "the stop's DELETE");
  assert.deepEqual(layout.gateway.deletes, [`/control/v1/runs/${seen.id}`]);
  assert.equal(fs.existsSync(seen.file), false);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// RUN-6 E3 (Linux VM run; owner decision: the child keeps the launcher's terminal, group and session). SIGTERM is forwarded and
// the run stops. SIGKILL of the launcher can't be caught: the run still ends at the signer (EOF), so the DELETE is sent and the
// token file goes, and the child keeps running locally with no authority until it exits (documented).
test("RUN-6 E3 blacksand-run: SIGTERM is forwarded to the child; a SIGKILLed launcher's run is stopped by EOF, its child left with no authority", async () => {
  const layout = await signer();
  const env = { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH };
  const trap = `process.on("SIGTERM",()=>process.exit(42));console.log("up");setInterval(()=>{},1000)`;
  let pid = 0;
  let out = "";
  const forwarded = run([RUN, "--", process.execPath, "-e", trap], env, { onSpawn: (p) => (pid = p), onStdout: (all) => (out = all) });
  await until(() => out.includes("up"), "the child's trap");
  process.kill(pid, "SIGTERM");
  assert.equal((await forwarded).status, 42);
  await until(() => layout.gateway.deletes.length === 1, "the stop");

  const report = `console.log(JSON.stringify({pid:process.pid,file:process.env.BLACKSAND_RUN_TOKEN_FILE}));setInterval(()=>{},1000)`;
  out = "";
  const killed = run([RUN, "--", process.execPath, "-e", report], env, { onSpawn: (p) => (pid = p), onStdout: (all) => (out = all) });
  await until(() => out.includes("\n"), "the child's report");
  const child = JSON.parse(out) as { pid: number; file: string };
  cleanups.push(() => void (alive(child.pid) && process.kill(child.pid, "SIGKILL")));
  process.kill(pid, "SIGKILL");
  await until(() => layout.gateway.deletes.length === 2, "the launcher-loss DELETE");
  assert.equal(fs.existsSync(child.file), false, "the token file is gone with the run");
  assert.equal(alive(child.pid), true, "SIGKILL can't be caught: the child is still running (it holds no authority)");
  process.kill(child.pid, "SIGKILL");
  await killed;
});

// RUN-6 E3: SIGTERM, SIGINT and SIGHUP sent to the launcher (no terminal on its stdin) reach the child, which exits by the signal,
// and the run stops. A background process the child leaves on a normal exit is not killed: it keeps running with no authority.
test("RUN-6 E3 blacksand-run: SIGTERM, SIGINT and SIGHUP are forwarded to the child; a normal exit leaves its background process running", async () => {
  const layout = await signer();
  const env = { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH };
  for (const [n, signal] of (["SIGTERM", "SIGINT", "SIGHUP"] as const).entries()) {
    let pid = 0;
    let out = "";
    const launched = run([RUN, "--", process.execPath, "-e", `console.log("up");setInterval(()=>{},1000)`], env, { onSpawn: (p) => (pid = p), onStdout: (all) => (out = all) });
    await until(() => out.includes("up"), `the child under ${signal}`);
    process.kill(pid, signal);
    const r = await launched;
    assert.equal(r.status, 128 + os.constants.signals[signal], `${signal}: the child's status, ${r.stderr}`);
    await until(() => layout.gateway.deletes.length === n + 1, `${signal}: the stop`);
  }
  // The child starts a background process and exits 0: the run stops, the background process lives on.
  const bg = `const g=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",detached:false});g.unref();console.log(g.pid)`;
  let out = "";
  const r = await run([RUN, "--", process.execPath, "-e", bg], env, { onStdout: (all) => (out = all) });
  assert.equal(r.status, 0);
  const left = Number(out.trim());
  cleanups.push(() => void (alive(left) && process.kill(left, "SIGKILL")));
  await until(() => layout.gateway.deletes.length === 4, "the stop after a normal exit");
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(alive(left), true, "nothing is killed after a normal exit");
});

/** argv run under a pseudo-terminal by util `script` (BSD on Darwin, util-linux on Linux). */
function underPty(argv: string[]): string[] {
  if (process.platform === "darwin") return ["-q", "/dev/null", ...argv];
  const q = (a: string) => `'${a.replace(/'/g, "'\\''")}'`;
  return ["-qec", argv.map(q).join(" "), "/dev/null"];
}
const SCRIPT = fs.existsSync("/usr/bin/script") ? "/usr/bin/script" : null;

// RUN-6 E3 (owner decision): under a terminal the child keeps the launcher's controlling terminal and process group, so a TUI,
// Ctrl-C, job control and /dev/tty prompts work. Breaks if the child is started detached (its own session: no /dev/tty).
test("RUN-6 E3 blacksand-run: the child keeps the launcher's controlling terminal and process group", { skip: SCRIPT ? false : "needs /usr/bin/script for a pseudo-terminal" }, async () => {
  const layout = await signer();
  const probe = [
    `const {execFileSync}=require("node:child_process");const fs=require("node:fs");`,
    `const q=(pid,f)=>execFileSync("ps",["-o",f+"=","-p",String(pid)],{encoding:"utf8"}).trim();`,
    `let tty="no";try{fs.closeSync(fs.openSync("/dev/tty","r+"));tty="yes"}catch{}`,
    `console.log("PROBE"+JSON.stringify({tty,pgid:[q(process.pid,"pgid"),q(process.ppid,"pgid")],term:[q(process.pid,"tty"),q(process.ppid,"tty")]}))`,
  ].join("");
  const out = await new Promise<string>((resolve) => {
    const p = spawn(SCRIPT!, underPty([process.execPath, RUN, "--", process.execPath, "-e", probe]), { env: { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
    let all = "";
    p.stdout.on("data", (c: Buffer) => (all += c.toString()));
    p.on("exit", () => resolve(all));
  });
  const found = /PROBE(\{[^\r\n]*\})/.exec(out);
  assert.ok(found, out);
  const r = JSON.parse(found![1]!) as { tty: string; pgid: string[]; term: string[] };
  assert.equal(r.tty, "yes", "the child can open /dev/tty");
  assert.equal(r.pgid[0], r.pgid[1], "the child is in the launcher's process group");
  assert.equal(r.term[0], r.term[1], "the child has the launcher's controlling terminal");
  assert.notEqual(r.term[0], "??", "a controlling terminal at all");
  await until(() => layout.gateway.deletes.length === 1, "the stop");
});

test("blacksand-run: a refused start or bad usage exits 1 with one code on stderr and nothing on stdout", async () => {
  const layout = await signer();
  const env = { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH };
  assert.deepEqual(await run([RUN, "--profile", "nope", "--", process.execPath, "-e", "0"], env), { status: 1, signal: null, stdout: "", stderr: "policy_denied\n" });
  assert.deepEqual(await run([RUN, process.execPath], env), { status: 1, signal: null, stdout: "", stderr: "invalid_request\n" });
  assert.deepEqual(await run([RUN, "--", process.execPath], { PATH: process.env.PATH }), { status: 1, signal: null, stdout: "", stderr: "invalid_config\n" });
  assert.deepEqual(await run([RUN, "--", process.execPath], { BLACKSAND_SIGNER_SOCKET: path.join(layout.root, "absent"), PATH: process.env.PATH }), { status: 1, signal: null, stdout: "", stderr: "state_unavailable\n" });
  assert.equal(layout.gateway.puts.length, 0);
});

test("contract expired-file: blacksand-run-token on an expired token prints nothing and exits 1 with expired", () => {
  const c = contractCase("expired-file");
  const dir = tempRoot();
  const file = tokenFile(dir, RUN_ID, { exp: Math.floor(Date.now() / 1000) - 1 });
  const r = spawnSync(process.execPath, [TOKEN], { env: { BLACKSAND_RUN_TOKEN_FILE: file, BLACKSAND_RUN_ID: RUN_ID }, encoding: "utf8" });
  assert.deepEqual([r.status, r.stdout, r.stderr], [c.exit, c.stdout, c.stderr]);
  assert.equal(c.code, "expired");
});

test("blacksand-run-token: prints only the current JWT after checking owner, mode, symlinks, run and expiry", () => {
  const dir = tempRoot();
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
