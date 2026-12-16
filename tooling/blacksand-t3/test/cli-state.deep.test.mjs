// Deep tier: additional real-CLI process tests of tooling/blacksand-t3/bin/t3 (moved from cli-state.test.mjs to stay within
// the fast-tier CPU budget; cli-state.test.mjs keeps real-CLI lock/rollback and corrupt-install-config/configure tests, and
// app-activation.test.mjs and install-config.test.mjs cover the underlying recovery and role rules in-process).
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { BUILDER_MARKER } from "../lib/util.mjs";

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const isMac = process.platform === "darwin";
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-cli-")));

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
  return { dir, repo, home, state, slots, run, make, version, record, writeRecord };
}

function smokeClone() {
  const dir = tmp();
  const repo = path.join(dir, "repo/tooling/blacksand-t3");
  fs.cpSync(new URL("../../../src/trust", import.meta.url), path.join(dir, "repo/src/trust"), { recursive: true });
  for (const part of ["bin", "lib"]) fs.cpSync(path.join(REPO, part), path.join(repo, part), { recursive: true });
  const server = path.join(repo, "build", "work", "apps", "server", "dist");
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(path.join(server, "bin.mjs"), "process.exit(17);\n");
  const scratch = path.join(dir, "tmp");
  fs.mkdirSync(scratch);
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: scratch, BLACKSAND_T3_HEADLESS: "1", BLACKSAND_T3_UNISOLATED_BUILD: "1", BLACKSAND_T3_APPS: path.join(dir, "Apps"), BLACKSAND_T3_UPDATE_REQUESTS: path.join(dir, "requests") };
  const smoke = () => runNode([path.join(repo, "bin", "t3"), "smoke"], { cwd: repo, env, timeout: 120_000 });
  const left = () => fs.readdirSync(scratch).filter((name) => name.startsWith("blacksand-smoke-"));
  return { repo, smoke, left, state: path.join(repo, "state") };
}

const hasBuilder = fs.existsSync(BUILDER_MARKER) && "this machine has a build account";

describe("cli state deep", { concurrency: true }, () => {
  test("an install cut off after its build went in is finished before the next command acts", async () => {
    const c = cli();
    const { staged, ...slots } = c.slots;
    c.make(slots.installed, "v3");
    c.make(slots.outgoing, "v2");
    c.make(slots.previous, "v1");
    c.writeRecord("current.json", { ref: "v2" });
    c.writeRecord("previous.json", { ref: "v1" });
    const build = { ref: "v3", sha: "3".repeat(40), version: "3", blacksand: null };
    c.writeRecord("activation.json", {
      v: 1, op: "install", slots, staged, origin: slots.installed, committed: false,
      records: { current: { ...build, installedAt: "2026-10-30T00:00:00.000Z" }, previous: { ref: "v2" }, clearPending: true, build },
    });
    const done = await c.run(["rollback"]);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(done.stdout, /finished an interrupted install \(v3 installed\)/);
    assert.deepEqual([c.version(slots.installed), c.version(slots.previous)], ["v2", "v3"]);
    assert.deepEqual([c.record("current.json").ref, c.record("previous.json").ref], ["v2", "v3"]);
    assert.equal(fs.existsSync(path.join(c.state, "activation.json")), false);
  });

  test("configure refuses host roles that move what agent accounts rely on", { skip: !isMac && "host roles are macOS only" }, async () => {
    const c = cli();
    const refused = await c.run(["configure", "--role", "host"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout + refused.stderr, /can't use BLACKSAND_T3_APPS|installs the app in \/Applications/);
    assert.equal(fs.existsSync(path.join(c.state, "install.json")), false);
  });

  test("the smoke test's scratch folder is removed however it fails, before the server starts included", { skip: hasBuilder }, async () => {
    const c = smokeClone();
    fs.mkdirSync(path.join(c.state, "smoke.log"), { recursive: true });
    const unopened = await c.smoke();
    assert.equal(unopened.status, 1);
    assert.match(unopened.stdout + unopened.stderr, /EISDIR|illegal operation on a directory/);
    assert.deepEqual(c.left(), []);
    fs.rmSync(path.join(c.state, "smoke.log"), { recursive: true });
    const exited = await c.smoke();
    assert.equal(exited.status, 1);
    assert.match(exited.stdout + exited.stderr, /server exited with 17 during the smoke test/);
    assert.deepEqual(c.left(), []);
  });
});
