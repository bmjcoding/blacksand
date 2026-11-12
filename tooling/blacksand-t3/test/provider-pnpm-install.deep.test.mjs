// node --test tooling/blacksand-t3/test/provider-pnpm-install.deep.test.mjs: the provider lane's pnpm install
// (lib/files/blacksandReleaseAge.ts pinnedInstallAction), run for real. The pinned pnpm (lib/pnpm.mjs; the one
// BLACKSAND_T3_REAL_PNPM names, else the build tools' root-owned copy, checked against its pinned digest) installs
// with the arguments the server generates, against a registry on 127.0.0.1 in a worker thread: no other network,
// pnpm's home, store, caches and global folder in this test's temp folder, --ignore-scripts, and inert synthetic
// packages (a package.json and nothing else). It shows the security fast lane's exception covers exactly the
// admitted pinned version: that version installs an hour old, an ordinary young version stays held, and a young
// dependency is still refused or passed over for an aged one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { Worker } from "node:worker_threads";

import { PNPM_ENV, ROOT_PNPM_PREFIX, verifiedPnpm } from "../lib/pnpm.mjs";

const HOUR = 3_600_000;
const NOW = Date.now();
const at = (hours) => new Date(NOW - hours * HOUR).toISOString();

/** The pinned pnpm: BLACKSAND_T3_REAL_PNPM, else the build tools' copy; checked against lib/pnpm.mjs's digest. */
function pinnedPnpm() {
  for (const file of [process.env.BLACKSAND_T3_REAL_PNPM, path.join(ROOT_PNPM_PREFIX, "lib", "node_modules", "pnpm", "pnpm")].filter(Boolean)) {
    if (fs.existsSync(file)) return verifiedPnpm({ file, rootOwned: false });
  }
  return null;
}
const PNPM = pinnedPnpm();
const skip = !PNPM && "no pinned pnpm here: set BLACKSAND_T3_REAL_PNPM to it (<prefix>/lib/node_modules/pnpm/pnpm), or run ./install.sh";

/** The shipped pinnedInstallAction, with this build's pins and publish times (the generated blacksandProviderPins.ts). */
function shipped(pins, published) {
  const source = fs.readFileSync(new URL("../lib/files/blacksandReleaseAge.ts", import.meta.url), "utf8");
  const unused = new Proxy(function () {}, { get: () => unused, apply: () => unused });
  const context = { Effect: { fn: () => (body) => body }, Schema: unused, Semaphore: unused, BLACKSAND_PROVIDER_PINS: pins, BLACKSAND_PROVIDER_PUBLISHED: published };
  vm.runInNewContext(`${stripTypeScriptTypes(source.replace(/^import[^;]*;\n/gm, "").replace(/^export /gm, ""))}\nthis.exports = { pinnedInstallAction };`, context);
  return context.exports.pinnedInstallAction;
}

/** An inert package's tarball: a package.json and nothing else; and its integrity. */
function pack(dir, name, version, dependencies = {}) {
  const src = path.join(dir, "src", `${name.replace("/", "+")}-${version}`, "package");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "package.json"), JSON.stringify({ name, version, dependencies }));
  const file = path.join(dir, `${name.replace("/", "+")}-${version}.tgz`);
  assert.equal(spawnSync("tar", ["-czf", file, "-C", path.dirname(src), "package"]).status, 0);
  const bytes = fs.readFileSync(file);
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`, dependencies };
}

/**
 * A registry on 127.0.0.1 for `packages` ({ name: { version: { hours (old), dependencies } } }), in a worker thread
 * (pnpm runs as a child, the server must keep answering). Serves each full packument (with `time`, which pnpm's
 * minimum release age reads) and each tarball; anything else is a 404.
 */
async function world(packages) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-provider-pnpm-")));
  const files = {};
  const docs = {};
  for (const [name, versions] of Object.entries(packages)) {
    const doc = { name, "dist-tags": { latest: Object.keys(versions).at(-1) }, versions: {}, time: { created: at(1000), modified: at(0) } };
    for (const [version, { hours, dependencies = {} }] of Object.entries(versions)) {
      const tarball = `/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
      const packed = pack(dir, name, version, dependencies);
      files[tarball] = packed.bytes.toString("base64");
      doc.versions[version] = { name, version, dependencies, dist: { tarball: `BASE${tarball}`, integrity: packed.integrity } };
      doc.time[version] = at(hours);
    }
    docs[name] = doc;
  }
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const http = require("node:http");
     let base;
     const server = http.createServer((req, res) => {
       const url = decodeURIComponent(req.url.split("?")[0]);
       if (workerData.files[url]) return res.end(Buffer.from(workerData.files[url], "base64"));
       const doc = workerData.docs[url.slice(1)];
       if (doc) { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify(doc).replaceAll("BASE", base)); }
       res.statusCode = 404;
       res.end("missing");
     });
     server.listen(0, "127.0.0.1", () => { base = "http://127.0.0.1:" + server.address().port; parentPort.postMessage(base); });`,
    { eval: true, workerData: { files, docs } },
  );
  const registry = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  for (const sub of ["home", "pnpm-home", "project"]) fs.mkdirSync(path.join(dir, sub));
  fs.writeFileSync(path.join(dir, "empty.npmrc"), "");
  // pnpm's own home, store, caches and global folder stay in this temp folder; no proxy; only the loopback registry.
  const env = {
    PATH: `${path.join(dir, "pnpm-home", "bin")}:${path.join(dir, "pnpm-home")}:${process.env.PATH}`,
    ...PNPM_ENV,
    CI: "1",
    HOME: path.join(dir, "home"),
    PNPM_HOME: path.join(dir, "pnpm-home"),
    XDG_DATA_HOME: path.join(dir, "data"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: path.join(dir, "state"),
    npm_config_userconfig: path.join(dir, "empty.npmrc"),
    // Anything but the loopback registry goes to a closed port and fails: no network beyond 127.0.0.1.
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    http_proxy: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
  };
  /** pnpm with the server's generated arguments, aimed at the loopback registry, its storage here, and no scripts. */
  const run = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(PNPM, [...args, `--registry=${registry}/`, `--store-dir=${path.join(dir, "store")}`, `--config.global-dir=${path.join(dir, "global")}`, "--ignore-scripts"], { cwd: path.join(dir, "project"), env });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
      const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
      child.on("error", reject);
      child.on("close", (status) => (clearTimeout(timer), resolve({ status, out })));
    });
  /** The version of `name` the global install holds now, or null. */
  const installed = (name) => {
    const found = spawnSync("find", [path.join(dir, "global"), "-path", `*/node_modules/${name}/package.json`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    return found.length ? JSON.parse(fs.readFileSync(found.at(-1), "utf8")).version : null;
  };
  const close = async () => {
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, run, installed, close };
}

/** The server's pnpm install of `spec`, as maintenanceResolver.ts and provider/updates-minimum-age write it. */
const PNPM_ACTION = (spec) => ({ lockKey: "pnpm-global", executable: "pnpm", args: ["add", "-g", "--config.minimum-release-age=1440", "--config.minimum-release-age-strict=true", spec], command: `pnpm add -g ${spec}` });
const CODEX = { provider: "codex", packageName: "@openai/codex", update: PNPM_ACTION("@openai/codex@latest") };

test("pnpm, for real: the pinned version the fast lane took an hour old installs; an ordinary young version stays held; a young dependency isn't taken", { skip }, async () => {
  const w = await world({
    "synthetic-dep": { "1.0.0": { hours: 240 }, "1.0.1": { hours: 1 } },
    "@openai/codex": { "1.0.0": { hours: 240 }, "1.0.1": { hours: 1, dependencies: { "synthetic-dep": "^1.0.0" } }, "1.0.2": { hours: 1 } },
  });
  try {
    // The build pins Codex 1.0.1, published an hour ago: the server's command excepts exactly it.
    const action = shipped({ "@openai/codex": "1.0.1" }, { "@openai/codex": at(1) })(CODEX, "1.0.1", PNPM_ACTION("@openai/codex@1.0.1"));
    assert.ok(action.args.includes("--config.minimum-release-age-exclude[]=@openai/codex@1.0.1"));
    const admitted = await w.run(action.args);
    assert.equal(admitted.status, 0, admitted.out);
    assert.equal(w.installed("@openai/codex"), "1.0.1");
    // Its dependency's young 1.0.1 isn't taken: the aged 1.0.0 is.
    assert.equal(w.installed("synthetic-dep"), "1.0.0");
    // An ordinary young version, which no pin excepts: refused by the age rule, as before the fast lane.
    const ordinary = await w.run(PNPM_ACTION("@openai/codex@1.0.2").args);
    assert.notEqual(ordinary.status, 0);
    assert.match(ordinary.out, /ERR_PNPM_NO_MATURE_MATCHING_VERSION/);
    // The same young pinned version without the exclusion: what the server ran before this fix.
    const unexcepted = await w.run(PNPM_ACTION("@openai/codex@1.0.1").args);
    assert.notEqual(unexcepted.status, 0);
    assert.match(unexcepted.out, /ERR_PNPM_NO_MATURE_MATCHING_VERSION/);
  } finally {
    await w.close();
  }
});

test("pnpm, for real: the exclusion doesn't reach the pinned version's dependencies: one with only a young version is refused", { skip }, async () => {
  const w = await world({
    "synthetic-young-dep": { "1.0.0": { hours: 1 } },
    "@openai/codex": { "1.0.0": { hours: 240 }, "1.0.1": { hours: 1, dependencies: { "synthetic-young-dep": "^1.0.0" } } },
  });
  try {
    const action = shipped({ "@openai/codex": "1.0.1" }, { "@openai/codex": at(1) })(CODEX, "1.0.1", PNPM_ACTION("@openai/codex@1.0.1"));
    const ran = await w.run(action.args);
    assert.notEqual(ran.status, 0);
    assert.match(ran.out, /ERR_PNPM_NO_MATURE_MATCHING_VERSION/);
    assert.match(ran.out, /synthetic-young-dep/);
    assert.equal(w.installed("@openai/codex"), null);
  } finally {
    await w.close();
  }
});
