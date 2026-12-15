// node --test test/: the checkout lock (lib/checkout-lock.mjs). Every run of
// the CLI holds state/checkout.lock shared for its whole life; the old
// history's migration gate takes it exclusively to switch the clone back
// (`t3-gate.mjs recover`). So a recover can't start while this CLI runs (the
// app's update check included), and a run that starts during one stops before
// it does anything. Deep: processes holding locks.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";

import { CHECKOUT_FD_ENV, holdCheckout } from "../lib/checkout-lock.mjs";
import { tryFlock } from "../lib/lock.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const stateDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-checkout-")));
  dirs.push(dir);
  return path.join(dir, "state");
};
const FLAGS = fs.constants.O_RDWR | fs.constants.O_CREAT;
const LOCK = new URL("../lib/lock.mjs", import.meta.url).href;
const CHECKOUT = new URL("../lib/checkout-lock.mjs", import.meta.url).href;

/** What another process gets: "free" or "busy", taking the lock shared or (as the gate's recover does) exclusively. */
function probe(file, shared) {
  const code = `const { tryFlock } = await import(${JSON.stringify(LOCK)}); const fs = await import("node:fs"); process.stdout.write(tryFlock(${JSON.stringify(file)}, { flags: fs.constants.O_RDWR | fs.constants.O_CREAT, shared: ${shared} }) === null ? "busy" : "free");`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" }).stdout;
}

/** Another process running `code` (with `lock` and `holdCheckout` in scope), until it's killed; resolves to it once it says "ready". */
async function other(code) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `const { tryFlock } = await import(${JSON.stringify(LOCK)}); const { holdCheckout } = await import(${JSON.stringify(CHECKOUT)}); const fs = await import("node:fs"); ${code}; console.log("ready"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return child;
}

test("a run holds the checkout shared: other runs go on, and the gate's recover can't take it until the run ends", async () => {
  const state = stateDir();
  const file = path.join(state, "checkout.lock");
  const run = await other(`if (holdCheckout(${JSON.stringify(state)}, {}) === null) process.exit(9)`);
  try {
    assert.equal(probe(file, true), "free", "another run holds it too");
    assert.equal(probe(file, false), "busy", "a recover can't switch the clone under it");
  } finally {
    run.kill("SIGKILL");
    await new Promise((resolve) => run.once("exit", resolve));
  }
  assert.equal(probe(file, false), "free", "once the run ends, it can");
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
});

test("while the gate's recover holds it exclusively, a run gets nothing and bin/t3 stops before its command", async () => {
  const state = stateDir();
  fs.mkdirSync(state, { recursive: true });
  const recover = await other(`if (tryFlock(${JSON.stringify(path.join(state, "checkout.lock"))}, { flags: fs.constants.O_RDWR | fs.constants.O_CREAT }) === null) process.exit(9)`);
  try {
    assert.equal(holdCheckout(state, {}), null);
  } finally {
    recover.kill("SIGKILL");
    await new Promise((resolve) => recover.once("exit", resolve));
  }
  // bin/t3 holds it before any command runs, and stops on null.
  const source = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
  assert.match(source, /\nif \(!IS_BUILDER && holdCheckout\(STATE\) === null\) \{\n[\s\S]*?\n {2}process\.exit\(1\);\n\}\ntry \{\n {2}await command\(values, positionals\.slice\(1\)\);/);
});

test("a hold the gate handed in is kept only if it's a descriptor on that same lock file", () => {
  const state = stateDir();
  fs.mkdirSync(state, { recursive: true });
  const handed = tryFlock(path.join(state, "checkout.lock"), { flags: FLAGS, shared: true });
  assert.equal(holdCheckout(state, { [CHECKOUT_FD_ENV]: String(handed) }), handed, "the gate's own hold");
  fs.closeSync(handed);
  // Another file's descriptor, a closed one, or junk: a fresh hold is taken instead, and named in env for migrate to find.
  const elsewhere = fs.openSync(path.join(state, "other"), FLAGS);
  for (const value of [String(elsewhere), "999", "1", "x", undefined]) {
    const env = value === undefined ? {} : { [CHECKOUT_FD_ENV]: value };
    const fd = holdCheckout(state, env);
    assert.ok(Number.isInteger(fd) && fd !== elsewhere, value);
    assert.equal(env[CHECKOUT_FD_ENV], String(fd), `${value}: the hold kept is the one named`);
    fs.closeSync(fd);
  }
  fs.closeSync(elsewhere);
  // The recover's exclusive hold, handed to the old code's migrate --recover, is kept: that run goes on while the lock is exclusive.
  const exclusive = tryFlock(path.join(state, "checkout.lock"), { flags: FLAGS });
  assert.notEqual(exclusive, null);
  assert.equal(holdCheckout(state, { [CHECKOUT_FD_ENV]: String(exclusive) }), exclusive);
  assert.equal(holdCheckout(state, {}), null, "without it, a run gets nothing");
  fs.closeSync(exclusive);
});
