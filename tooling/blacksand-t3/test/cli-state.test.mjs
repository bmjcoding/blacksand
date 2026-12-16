// node --test test/: the CLI's rollback, recovery and install config, run from a
// scratch copy of bin/ and lib/ with every location (home, apps, state) in a
// scratch folder. Only commands that touch nothing else run here: rollback and
// configure (no network, no launch, no scheduling), and smoke on a stand-in server.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

import { tryLock } from "../lib/lock.mjs";
import { BUILDER_MARKER } from "../lib/util.mjs";
const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const isMac = process.platform === "darwin";

function runNode(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? 60_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function cli() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-cli-")));
  const repo = path.join(dir, "repo/tooling/blacksand-t3");
  fs.mkdirSync(repo, { recursive: true });
  fs.cpSync(new URL("../../../src/trust", import.meta.url), path.join(dir, "repo/src/trust"), { recursive: true });
  for (const part of ["bin", "lib"]) fs.cpSync(path.join(REPO, part), path.join(repo, part), { recursive: true });
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  const apps = path.join(dir, "Applications");
  const data = path.join(dir, "data");
  fs.mkdirSync(apps);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    BLACKSAND_T3_HOME: path.join(home, ".blacksand/t3"),
    BLACKSAND_T3_APPS: apps,
    BLACKSAND_T3_UPDATE_REQUESTS: path.join(dir, "Shared", "blacksand", "update-requests"),
    XDG_DATA_HOME: data,
    XDG_CONFIG_HOME: path.join(dir, "config"),
    BLACKSAND_T3_HEADLESS: "1",
  };
  const slots = isMac
    ? { installed: path.join(apps, "T3 Code (blacksand).app"), previous: path.join(apps, ".T3 Code (blacksand).previous.app"), outgoing: path.join(apps, ".T3 Code (blacksand).outgoing.app"), staged: path.join(apps, ".T3 Code (blacksand).new.app") }
    : { installed: path.join(data, "blacksand", "t3", "app"), previous: path.join(data, "blacksand", "t3", "app.previous"), outgoing: path.join(data, "blacksand", "t3", "app.outgoing"), staged: path.join(data, "blacksand", "t3", "app.new") };
  fs.mkdirSync(path.dirname(slots.installed), { recursive: true });
  const state = path.join(repo, "state");
  fs.mkdirSync(state, { recursive: true });
  const run = (args, extra = {}) => runNode([path.join(repo, "bin", "t3"), ...args], { env: { ...env, ...extra }, timeout: 60_000 });
  const make = (where, v) => {
    fs.mkdirSync(where, { recursive: true });
    fs.writeFileSync(path.join(where, "version"), v);
  };
  const version = (where) => (fs.existsSync(where) ? fs.readFileSync(path.join(where, "version"), "utf8") : null);
  const record = (name) => JSON.parse(fs.readFileSync(path.join(state, name), "utf8"));
  const writeRecord = (name, value) => fs.writeFileSync(path.join(state, name), JSON.stringify(value));
  return { dir, repo, home, state, lock: path.join(home, ".blacksand/t3", "state", "update.lock"), slots, run, make, version, record, writeRecord };
}

/** Installed v2 recorded as current, v1 as previous. */
function installedTwo(c) {
  c.make(c.slots.installed, "v2");
  c.make(c.slots.previous, "v1");
  c.writeRecord("current.json", { ref: "v2" });
  c.writeRecord("previous.json", { ref: "v1" });
}

// Additional bin/t3 CLI recovery, host-role and smoke-cleanup process tests live in cli-state.deep.test.mjs
// (in-process twins are in app-activation.test.mjs and install-config.test.mjs).
describe("cli state", { concurrency: true }, () => {
test("rollback waits its turn: refused while an update holds the lock, then swaps", async () => {
  const c = cli();
  installedTwo(c);
  fs.mkdirSync(path.dirname(c.lock), { recursive: true, mode: 0o700 });
  const release = await tryLock(c.lock);
  try {
    const refused = await c.run(["rollback"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout + refused.stderr, /another blacksand t3 update is running/);
    assert.equal(c.version(c.slots.installed), "v2", "nothing moved");
    assert.equal(c.record("current.json").ref, "v2");
  } finally {
    await release();
  }
  const done = await c.run(["rollback"]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.deepEqual([c.version(c.slots.installed), c.version(c.slots.previous)], ["v1", "v2"]);
  assert.deepEqual([c.record("current.json").ref, c.record("previous.json").ref], ["v1", "v2"]);
  // The lock, the records and the log are yours alone.
  assert.equal(fs.statSync(c.state).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.dirname(c.lock)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(c.lock).mode & 0o777, 0o600);
});

test("an invalid install config stops every command but configure, which repairs it", async () => {
  const c = cli();
  installedTwo(c);
  fs.writeFileSync(path.join(c.state, "install.json"), '{"role":"host","env":{"BLACKSAND_T3_APPS":');
  const refused = await c.run(["rollback"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /install\.json isn't valid JSON/);
  assert.equal(c.version(c.slots.installed), "v2", "nothing ran on the default locations");
  const repaired = await c.run(["configure", "--role", "ui"]);
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  assert.equal(c.record("install.json").role, "ui");
});

test("a record that isn't a file stops a rollback before anything moves", async () => {
  const c = cli();
  installedTwo(c);
  fs.rmSync(path.join(c.state, "previous.json"));
  fs.mkdirSync(path.join(c.state, "previous.json"));
  const refused = await c.run(["rollback"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /previous\.json isn't a regular file/);
  assert.deepEqual([c.version(c.slots.installed), c.version(c.slots.previous)], ["v2", "v1"]);
  assert.equal(fs.existsSync(path.join(c.state, "activation.json")), false);
});

test("smoke.mjs removes its scratch folder when setup fails before the server starts", async () => {
  const c = cli();
  const server = path.join(c.repo, "build", "work", "apps", "server", "dist");
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(path.join(server, "bin.mjs"), "process.exit(17);\n");
  fs.mkdirSync(path.join(c.state, "smoke.log"), { recursive: true });
  const scratch = path.join(c.dir, "smoke-tmp");
  fs.mkdirSync(scratch);
  const smokeUrl = pathToFileURL(path.join(c.repo, "lib", "smoke.mjs")).href;
  const script = [
    `import fs from "node:fs";`,
    `import { syncBuiltinESMExports } from "node:module";`,
    `const realExists = fs.existsSync;`,
    `fs.existsSync = (p) => (p === ${JSON.stringify(BUILDER_MARKER)} ? false : realExists(p));`,
    `syncBuiltinESMExports();`,
    `const { smokeTest } = await import(${JSON.stringify(smokeUrl)});`,
    `await smokeTest();`,
  ].join("\n");
  const r = await runNode(["--input-type=module", "-e", script], {
    cwd: c.repo,
    env: { PATH: process.env.PATH, HOME: c.home, TMPDIR: scratch },
    timeout: 30_000,
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /EISDIR|illegal operation on a directory/);
  assert.deepEqual(fs.readdirSync(scratch).filter((name) => name.startsWith("blacksand-smoke-")), []);
});
});
