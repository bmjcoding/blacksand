// Deep tier: multi-process signal sweep, pseudo-terminal (PTY) test, and CLI usage/socket refusal sweep for blacksand-run
// (moved from blacksand-run.test.ts to stay within the fast-tier CPU budget; blacksand-run.test.ts keeps real-process carrier
// delivery, SIGTERM forwarding, SIGKILL EOF stop, policy_denied exit, and in-process parseArgs/startRun checks).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { createLifecycle } from "../src/lifecycle.ts";
import { loadSignerPolicy } from "../src/signer-policy.ts";
import { startSigner } from "../src/signer.ts";
import { noAclSystem, unflushedFs } from "./fixture.ts";
import { signerLayout, until, type SignerLayout } from "./signer-fixture.ts";

const RUN = fileURLToPath(new URL("../src/blacksand-run.ts", import.meta.url));
const SCRIPT = fs.existsSync("/usr/bin/script") ? "/usr/bin/script" : null;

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

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function underPty(argv: string[]): string[] {
  if (process.platform === "darwin") return ["-q", "/dev/null", ...argv];
  const q = (a: string) => `'${a.replace(/'/g, "'\\''")}'`;
  return ["-qec", argv.map(q).join(" "), "/dev/null"];
}

describe("blacksand-run process sweep", { concurrency: true }, () => {
  test("RUN-6 E3 blacksand-run: SIGTERM, SIGINT and SIGHUP are forwarded to the child; a normal exit leaves its background process running", async (t) => {
    const layout = await signer(t, { policy: (p) => (p.startsPerMinute = 10) });
    const env = { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH };
    const sigRuns = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map(async (signal) => {
      let pid = 0;
      let out = "";
      const launched = run([RUN, "--", process.execPath, "-e", `console.log("up");setInterval(()=>{},1000)`], env, { onSpawn: (p) => (pid = p), onStdout: (all) => (out = all) });
      await until(() => out.includes("up"), `the child under ${signal}`);
      process.kill(pid, signal);
      const r = await launched;
      assert.equal(r.status, 128 + os.constants.signals[signal], `${signal}: the child's status, ${r.stderr}`);
    });
    const bgRun = (async () => {
      let out = "";
      const r = await run([RUN, "--", "/bin/sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"], env, { onStdout: (all) => (out = all) });
      assert.equal(r.status, 0);
      const left = Number(out.trim());
      onCleanup(t, () => void (alive(left) && process.kill(left, "SIGKILL")));
      return left;
    })();
    const [, left] = await Promise.all([Promise.all(sigRuns), bgRun]);
    await until(() => layout.gateway.deletes.length === 4, "the stops after signals and normal exit");
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(alive(left), true, "nothing is killed after a normal exit");
  });

  test("RUN-6 E3 blacksand-run: the child keeps the launcher's controlling terminal and process group", { skip: SCRIPT ? false : "needs /usr/bin/script for a pseudo-terminal" }, async (t) => {
    const layout = await signer(t);
    const probe = 'tty=no; (exec </dev/tty) 2>/dev/null && tty=yes; printf "PROBE %s %s %s %s %s\\n" "$tty" "$(ps -o pgid= -p $$ | tr -d " ")" "$(ps -o pgid= -p $PPID | tr -d " ")" "$(ps -o tty= -p $$ | tr -d " ")" "$(ps -o tty= -p $PPID | tr -d " ")"';
    const out = await new Promise<string>((resolve) => {
      const p = spawn(SCRIPT!, underPty([process.execPath, RUN, "--", "/bin/sh", "-c", probe]), { env: { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
      let all = "";
      p.stdout.on("data", (c: Buffer) => (all += c.toString()));
      p.on("exit", () => resolve(all));
    });
    const found = /PROBE (\S+) (\S+) (\S+) (\S+) (\S+)/.exec(out);
    assert.ok(found, out);
    const [, tty, pgid0, pgid1, term0, term1] = found!;
    assert.equal(tty, "yes", "the child can open /dev/tty");
    assert.equal(pgid0, pgid1, "the child is in the launcher's process group");
    assert.equal(term0, term1, "the child has the launcher's controlling terminal");
    assert.notEqual(term0, "??", "a controlling terminal at all");
    await until(() => layout.gateway.deletes.length === 1, "the stop");
  });

  test("blacksand-run: bad usage, missing socket env, and unreachable socket exit 1 with one code on stderr", async (t) => {
    const layout = await signer(t);
    const env = { BLACKSAND_SIGNER_SOCKET: layout.socket, PATH: process.env.PATH };
    const [usage, noSock, absent] = await Promise.all([
      run([RUN, "/usr/bin/true"], env),
      run([RUN, "--", "/usr/bin/true"], { PATH: process.env.PATH }),
      run([RUN, "--", "/usr/bin/true"], { BLACKSAND_SIGNER_SOCKET: path.join(layout.root, "absent"), PATH: process.env.PATH }),
    ]);
    assert.deepEqual(usage, { status: 1, signal: null, stdout: "", stderr: "invalid_request\n" });
    assert.deepEqual(noSock, { status: 1, signal: null, stdout: "", stderr: "invalid_config\n" });
    assert.deepEqual(absent, { status: 1, signal: null, stdout: "", stderr: "state_unavailable\n" });
    assert.equal(layout.gateway.puts.length, 0);
  });
});
