// Exercise the pinned pnpm against an isolated local registry. The tarball
// includes an install script missing from registry metadata. Its only effect
// is a marker in the fixture's temp directory.
import { gzipSync as gzipIndex } from "node:zlib";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

import { planRepairs } from "../lib/repairs.mjs";
import { addOverrides } from "../lib/overrides.mjs";
import { checkResolution } from "../lib/resolution.mjs";
import { dependencyAgeGate, validateInventory, lockIdentities } from "../lib/gates.mjs";
import { PNPM_ENV, verifiedPnpm } from "../lib/pnpm.mjs";
import { DESKTOP_BUILD_SCRIPTS, desktopBuildsOnly } from "../lib/rules.mjs";
import { guardedInstall } from "../lib/stage-install.mjs";

const REAL = process.env.BLACKSAND_T3_REAL_PNPM;
const skip = !REAL && "set BLACKSAND_T3_REAL_PNPM to the pinned pnpm (<prefix>/lib/node_modules/pnpm/pnpm)";
const NAME = "hidden-hook";

/** A tarball of hidden-hook@`version` with `scripts`, and its integrity. */
function pack(dir, version, scripts) {
  const src = path.join(dir, `src-${version}`, "package");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "package.json"), JSON.stringify({ name: NAME, version, ...(scripts ? { scripts } : {}) }));
  const file = path.join(dir, `${version}.tgz`);
  assert.equal(spawnSync("tar", ["-czf", file, "-C", path.dirname(src), "package"]).status, 0);
  const bytes = fs.readFileSync(file);
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}

/**
 * The fixture: 1.0.0 scriptless, 1.1.0 (aged, same publisher and repository) whose
 * tarball adds a preinstall npm's metadata doesn't show. A registry for pnpm in a
 * worker thread (the guard runs pnpm synchronously), and npm's https view of the
 * same registry for the gates.
 */
async function world() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-hooks-pnpm-")));
  const marker = path.join(dir, "RAN");
  const old = pack(dir, "1.0.0");
  const hidden = pack(dir, "1.1.0", { preinstall: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes")'` });
  const info = (version, base) => ({ name: NAME, version, _npmUser: { name: "alice" }, repository: "github:example/hidden", dist: { tarball: `${base}/${NAME}/-/${NAME}-${version}.tgz`, integrity: (version === "1.0.0" ? old : hidden).integrity } });
  const meta = (base) => ({ name: NAME, "dist-tags": { latest: "1.1.0" }, versions: { "1.0.0": info("1.0.0", base), "1.1.0": info("1.1.0", base) }, time: { "1.0.0": "2026-10-01T00:00:00Z", "1.1.0": "2026-11-01T00:00:00Z" } });
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const http = require("node:http");
     let base;
     const server = http.createServer((req, res) => {
       const url = req.url.split("?")[0];
       if (url === "/${NAME}/-/${NAME}-1.0.0.tgz") return res.end(Buffer.from(workerData.old));
       if (url === "/${NAME}/-/${NAME}-1.1.0.tgz") return res.end(Buffer.from(workerData.hidden));
       if (url === "/${NAME}") { res.setHeader("content-type", "application/json"); return res.end(workerData.meta.replaceAll("BASE", base)); }
       res.statusCode = 404;
       res.end("missing");
     });
     server.listen(0, "127.0.0.1", () => { base = "http://127.0.0.1:" + server.address().port; parentPort.postMessage(base); });`,
    { eval: true, workerData: { old: old.bytes, hidden: hidden.bytes, meta: JSON.stringify(meta("BASE")) } },
  );
  const registry = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  const pnpm = verifiedPnpm({ file: REAL, rootOwned: false });
  // pnpm's own home, store and caches stay in this test's temp folder, never the account's.
  fs.mkdirSync(path.join(dir, "home"));
  const env = { ...process.env, ...PNPM_ENV, CI: "1", HOME: path.join(dir, "home"), PNPM_HOME: path.join(dir, "pnpm-home"), XDG_DATA_HOME: path.join(dir, "data"), XDG_CACHE_HOME: path.join(dir, "cache"), XDG_STATE_HOME: path.join(dir, "state"), npm_config_userconfig: path.join(dir, "empty.npmrc"), pnpm_config_trust_lockfile: "false" };
  const run = (project, args) =>
    new Promise((resolve, reject) => {
      const child = spawn(pnpm, [...args, `--registry=${registry}`, `--store-dir=${dir}/store`], { cwd: project, env });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("error", reject);
      child.on("close", (status) => (clearTimeout(timer), resolve({ status, out })));
    });
  const close = async () => {
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, marker, registry, pnpm, env, run, close, meta: () => meta(registry) };
}

/** A project asking for hidden-hook@1.1.0, with the desktop build's allowBuilds rule applied. */
function project(w, name, files = {}) {
  const dir = path.join(w.dir, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "stage-project", private: true, dependencies: { [NAME]: "1.1.0" } }));
  fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), desktopBuildsOnly(`packages: []\nallowBuilds:\n  esbuild: true\n  ${NAME}: true\n`));
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
  return dir;
}

test("real pnpm: workspace hooks cannot widen script permissions during resolution or installation", { skip }, async () => {
  assert.ok(!DESKTOP_BUILD_SCRIPTS.has(NAME));
  const w = await world();
  try {
    const config = 'throw new Error("project pnpmfile executed");';
    const dir = project(w, "work", { ".pnpmfile.cjs": config, ".pnpmfile.mjs": config });
    const control = await w.run(dir, ["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"]);
    assert.notEqual(control.status, 0);
    assert.match(control.out, /project pnpmfile executed/);
    for (const args of [["--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"], ["--frozen-lockfile"]]) {
      const result = await w.run(dir, ["install", ...args, "--no-trust-lockfile", "--ignore-pnpmfile"]);
      assert.equal(result.status, 0, result.out);
    }
    assert.ok(fs.existsSync(path.join(dir, "node_modules", NAME, "package.json")));
    assert.equal(fs.existsSync(w.marker), false);
  } finally {
    await w.close();
  }
});

test("real pnpm: the staged install prefers compatible verified versions and refuses widened script permissions", { skip }, async () => {
  const w = await world();
  try {
    // The registry also offers a newer compatible 1.1.0 with a hidden preinstall.
    const work = project(w, "work", { "package.json": JSON.stringify({ name: "work", private: true, dependencies: { [NAME]: "1.0.0" } }) });
    assert.equal((await w.run(work, ["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile", "--no-trust-lockfile"])).status, 0);
    fs.writeFileSync(path.join(w.dir, "advisories.gz"), gzipIndex("[]"));
    const verified = path.join(w.dir, "verified.yaml");
    fs.copyFileSync(path.join(work, "pnpm-lock.yaml"), verified);
    const wrapper = path.join(w.dir, "pnpm-wrapper");
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(w.pnpm)} "$@" --registry=${w.registry} --store-dir=${w.dir}/store\n`, { mode: 0o755 });
    const results = {};
    for (const [name, allowed] of [["control", false], ["widened", true]]) {
      const stage = path.join(w.dir, "stages", name, "app");
      fs.mkdirSync(stage, { recursive: true });
      fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name: "stage-project", private: true, dependencies: { [NAME]: "^1.0.0" } }));
      fs.writeFileSync(path.join(stage, "pnpm-workspace.yaml"), `allowBuilds:\n  esbuild: true\n  ${NAME}: ${allowed}\n`);
      fs.writeFileSync(path.join(stage, ".pnpmfile.cjs"), 'throw new Error("unexpected stage hook");');
      fs.writeFileSync(path.join(stage, ".npmrc"), `registry=${w.registry}\n`);
      const env = { ...w.env, BLACKSAND_T3_STAGE_ROOT: path.join(w.dir, "stages"), BLACKSAND_T3_VERIFIED_LOCK: verified, BLACKSAND_T3_STAGE_RECORD: path.join(w.dir, "records.jsonl"), BLACKSAND_T3_SHIM_DIR: path.join(w.dir, "shims") };
      try {
        await guardedInstall(stage, env, { installer: () => wrapper });
        results[name] = { accepted: true, version: JSON.parse(fs.readFileSync(path.join(stage, "node_modules", NAME, "package.json"))).version, ran: fs.existsSync(w.marker) };
      } catch (error) {
        results[name] = { accepted: false, ran: fs.existsSync(w.marker), error: error.message };
      }
    }
    assert.deepEqual(results.control, { accepted: true, version: "1.0.0", ran: false });
    assert.equal(results.widened.accepted, false);
    assert.equal(results.widened.ran, false);
    assert.match(results.widened.error, /lets hidden-hook run install scripts, outside the desktop build's/);
  } finally {
    await w.close();
  }
});

test("real pnpm: a planned repair resolves to the approved digest and installs frozen", { skip }, async () => {
  const w = await world();
  try {
    const dir = project(w, "repair");
    const manifest = version => fs.writeFileSync(path.join(dir, "package.json"),
      JSON.stringify({ name: "fixture", private: true, dependencies: { [NAME]: version } }));
    const run = async args => {
      const result = await w.run(dir, ["install", "--no-trust-lockfile", "--ignore-pnpmfile", ...args]);
      assert.equal(result.status, 0, result.out);
    };
    const resolve = async () => {
      await run(["--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"]);
      return fs.readFileSync(path.join(dir, "pnpm-lock.yaml"), "utf8");
    };
    manifest("1.0.0");
    const base = (await resolve()).replace("specifier: 1.0.0", "specifier: ^1.0.0");
    manifest("^1.0.0");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), base);
    const opts = { meta: w.meta, now: Date.UTC(2026, 11, 16) };
    const index = new Map([[NAME, [["GHSA-fixture", "HIGH", ["1.0.0"]]]]]);
    const { repairs, expected } = await planRepairs(base, index, opts);
    const file = path.join(dir, "pnpm-workspace.yaml");
    fs.writeFileSync(file, addOverrides(fs.readFileSync(file, "utf8") + "\noverrides:\n", repairs));
    const resolved = await resolve();
    await checkResolution(base, resolved, { overrides: repairs, gate: (a, b) => dependencyAgeGate(a, b, opts) });
    validateInventory([...lockIdentities(resolved)], expected);
    await run(["--frozen-lockfile"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "node_modules", NAME, "package.json"))).version, "1.1.0");
    assert.equal(fs.existsSync(w.marker), false);
  } finally {
    await w.close();
  }
});
