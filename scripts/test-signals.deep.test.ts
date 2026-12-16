// scripts/test.ts runTests stopped by a signal: the run's process group gets it, nothing in the group survives (a server that
// ignores SIGTERM is SIGKILLed), the private TMPDIR is removed, and the runner exits 128 + the signal's number.
// Deep tier: a real tree of four processes per case.
// Breaks if the runner signals only its direct child, removes the root while a test process still runs, or exits 0 or 1.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RUNNER = fileURLToPath(new URL("./test.ts", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./test-signals.fixture.mjs", import.meta.url));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(ok: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 10_000; !ok(); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

async function stopWith(signals: number, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "test-signals-")));
  const out = path.join(dir, "probe");
  const script = `import { runTests } from ${JSON.stringify(RUNNER)}; runTests([${JSON.stringify(FIXTURE)}], []);`;
  // As a top-level runner would be started: not as a child of this test's own runner (NODE_TEST_CONTEXT).
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const wrapper = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...env, PROBE_OUT: out }, stdio: "ignore" });
  const exited = new Promise<number | null>((resolve) => wrapper.on("exit", (code) => resolve(code)));
  let probe: { pids: number[]; tmp: string } | null = null;
  try {
    await until(() => fs.existsSync(`${out}.up`) && fs.existsSync(`${out}.pids`), "the server");
    probe = JSON.parse(fs.readFileSync(`${out}.pids`, "utf8"));
    assert.ok(fs.existsSync(probe!.tmp), "the run has its root");
    for (let i = 0; i < signals; i++) wrapper.kill(signal);
    assert.equal(await exited, 128 + os.constants.signals[signal]);
    await until(() => !probe!.pids.some(alive), "every process in the run's group to end");
    assert.equal(fs.existsSync(probe!.tmp), false, "the root is removed");
  } finally {
    wrapper.kill("SIGKILL");
    for (const pid of probe?.pids ?? []) if (alive(pid)) process.kill(pid, "SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("one SIGTERM: the group gets it, a server ignoring it is killed, the root goes, exit 143", { timeout: 30_000 }, () => stopWith(1));
test("two SIGTERMs: the second doesn't wait, and ends the same way", { timeout: 30_000 }, () => stopWith(2));
test("SIGHUP (the terminal closing mid-push) cleans up the same way, exit 129", { timeout: 30_000 }, () => stopWith(1, "SIGHUP"));
