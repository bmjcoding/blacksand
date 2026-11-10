// node --test test/*.test.mjs, with BLACKSAND_T3_REAL_PNPM=<the pinned pnpm
// binary> (as test/pinned-pnpm.test.mjs takes it): the real pnpm against a local
// registry, for the two ways an upstream release could let a package outside the
// desktop build's script list (lib/rules.mjs DESKTOP_BUILD_SCRIPTS) run a hook its
// tarball hides from npm's metadata. The gate reads every tarball, so WORK's
// install never gets that far; the staged install refuses the wider list itself.
// hidden-hook@1.1.0's preinstall only writes a marker under this test's temp folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

import { dependencyAgeGate } from "../lib/gates.mjs";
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
  const fetch = globalThis.fetch;
  const npm = "https://registry.npmjs.org";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === `${npm}/${NAME}`) return new Response(JSON.stringify(meta(npm)));
    if (u === `${npm}/${NAME}/-/${NAME}-1.0.0.tgz`) return new Response(old.bytes);
    if (u === `${npm}/${NAME}/-/${NAME}-1.1.0.tgz`) return new Response(hidden.bytes);
    return new Response("missing", { status: 404 });
  };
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
    globalThis.fetch = fetch;
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, marker, registry, pnpm, env, run, close, base: `lockfileVersion: '9.0'\nimporters:\n  .: {}\npackages:\n  ${NAME}@1.0.0: {resolution: {integrity: ${old.integrity}}}\n` };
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

test("real pnpm: a pnpmfile's updateConfig that lets hidden-hook run scripts doesn't get its hidden preinstall past the gate", { skip }, async () => {
  assert.ok(!DESKTOP_BUILD_SCRIPTS.has(NAME));
  const w = await world();
  try {
    const widen = `module.exports = { hooks: { updateConfig(config) { return { ...config, allowBuilds: { ...config.allowBuilds, "${NAME}": true } }; } } };\n`;
    for (const [name, files] of [["control", {}], ["pnpmfile-updateconfig", { ".pnpmfile.cjs": widen }]]) {
      const dir = project(w, name, files);
      const resolved = await w.run(dir, ["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile", "--no-trust-lockfile"]);
      assert.equal(resolved.status, 0, resolved.out);
      // What WORK's install does (lib/resolution.mjs): the gate on the resolved lockfile, then install only what it passed.
      const gate = await dependencyAgeGate(w.base, fs.readFileSync(path.join(dir, "pnpm-lock.yaml"), "utf8"), { now: Date.parse("2026-11-10T12:00:00Z") });
      assert.equal(gate.ok, false, name);
      assert.deepEqual(gate.flagged.map(({ pkg, flags }) => [pkg, flags.map((f) => f.flag)]), [[`${NAME}@1.1.0`, ["install-script-added"]]], name);
      assert.deepEqual(gate.flagged[0].flags[0].scripts.map((s) => s.hook), ["preinstall"]);
      assert.equal(fs.existsSync(w.marker), false, name);
    }
    // The vector is real: installed anyway, pnpm runs the hook the widened configuration allows.
    const installed = await w.run(path.join(w.dir, "pnpmfile-updateconfig"), ["install", "--frozen-lockfile", "--no-trust-lockfile"]);
    assert.equal(installed.status, 0, installed.out);
    assert.equal(fs.existsSync(w.marker), true, "without the gate, the widened install runs the hidden preinstall");
  } finally {
    await w.close();
  }
});

test("real pnpm: the staged install refuses an allowBuilds that lets hidden-hook run scripts, and runs nothing", { skip }, async () => {
  const w = await world();
  try {
    // The verified lockfile: WORK's resolution, which has hidden-hook@1.1.0.
    const work = project(w, "work");
    assert.equal((await w.run(work, ["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile", "--no-trust-lockfile"])).status, 0);
    const verified = path.join(w.dir, "verified.yaml");
    fs.copyFileSync(path.join(work, "pnpm-lock.yaml"), verified);
    const wrapper = path.join(w.dir, "pnpm-wrapper");
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(w.pnpm)} "$@" --registry=${w.registry} --store-dir=${w.dir}/store\n`, { mode: 0o755 });
    const results = {};
    for (const [name, allowed] of [["control", false], ["widened", true]]) {
      const stage = path.join(w.dir, "stages", name, "app");
      fs.mkdirSync(stage, { recursive: true });
      fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name: "stage-project", private: true, dependencies: { [NAME]: "1.1.0" } }));
      fs.writeFileSync(path.join(stage, "pnpm-workspace.yaml"), `allowBuilds:\n  esbuild: true\n  ${NAME}: ${allowed}\n`);
      fs.writeFileSync(path.join(stage, ".npmrc"), `registry=${w.registry}\n`);
      const env = { ...w.env, BLACKSAND_T3_STAGE_ROOT: path.join(w.dir, "stages"), BLACKSAND_T3_VERIFIED_LOCK: verified, BLACKSAND_T3_STAGE_RECORD: path.join(w.dir, "records.jsonl"), BLACKSAND_T3_SHIM_DIR: path.join(w.dir, "shims") };
      try {
        await guardedInstall(stage, env, { installer: () => wrapper });
        results[name] = { accepted: true, ran: fs.existsSync(w.marker) };
      } catch (error) {
        results[name] = { accepted: false, ran: fs.existsSync(w.marker), error: error.message };
      }
    }
    assert.deepEqual(results.control, { accepted: true, ran: false });
    assert.equal(results.widened.accepted, false);
    assert.equal(results.widened.ran, false);
    assert.match(results.widened.error, /lets hidden-hook run install scripts, outside the desktop build's/);
  } finally {
    await w.close();
  }
});
