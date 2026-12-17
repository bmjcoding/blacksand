import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { compileSession, prepareCompilation } from "../lib/compile-cache.mjs";
import { verification } from "../lib/verification.mjs";

const passed = Object.fromEntries(Object.keys(verification()).map((name) => [name, "passed"]));
const target = (process.arch === "arm64" ? "aarch64" : "x86_64") + (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-gnu");
const monitor = "native/resource-monitor/target/" + target + "/release/t3-resource-monitor";
const recipe = `export function resolveResourceMonitorRustTargets() {
}
export function resourceMonitorExecutableName() {
}
export const stageResourceMonitor = Effect.fn("stageResourceMonitor")(function* () {
  build();
});`;
const all = { web: true, server: true, desktop: true, monitor: true };
const js = { web: true, server: true, desktop: true };
const web = "apps/web/dist/index.html";
const client = "apps/server/dist/client/index.html";
const server = "apps/server/dist/bin.mjs";
const desktop = "apps/desktop/dist-electron/boot.cjs";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compile-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "receipt.json");
  const state = path.join(root, "builder");
  fs.mkdirSync(state);
  const session = (overrides) => compileSession({ file, sha: "a".repeat(40), version: "1", policy: () => "policy", ...overrides });
  const start = ({ owner = session(), inputs = {}, ...opts } = {}) => {
    const work = fs.mkdtempSync(path.join(root, "work-"));
    const temp = fs.mkdtempSync(path.join(root, "tmp-"));
    const write = (rel, bytes, mode = 0o644) => {
      const dest = path.join(work, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes, { mode });
    };
    for (const [name, text] of Object.entries({
      "apps/server/package.json": '{"name":"t3"}',
      "apps/web/package.json": '{"name":"@t3tools/web"}',
      "apps/desktop/package.json": '{"name":"@t3tools/desktop"}',
      "scripts/build-desktop-artifact.ts": recipe,
      "vite.config.ts": 'const globs = ["apps/web/src/**", "apps/server/src/**", "apps/desktop/src/**"];',
      "native/resource-monitor/Cargo.lock": "rust", "apps/server/src/app.ts": "server", "apps/desktop/src/main.ts": "desktop",
      "pnpm-lock.yaml": "dependencies", "apps/web/src/page.ts": "web",
      "node_modules/.bin/vp": "vp", "node_modules/.pnpm/lock.yaml": "graph", ...inputs,
    })) write(name, text);
    const job = prepareCompilation({ request: owner.request, work, state, temp, env: {}, args: ["--arch", process.arch], log() {}, nativeTools: () => ["rustc"], ...opts });
    const compile = () => {
      if (!job.hits.web) write(web, "client js");
      if (!job.hits.server) write(server, "server js");
      if (!job.hits.desktop) write(desktop, "desktop js");
      write(client, "old client");
      if (!job.hits.monitor) write(monitor, "binary", 0o755);
      return job.capture();
    };
    return { owner, work, write, job, compile };
  };
  const seed = () => {
    const cold = start();
    assert.deepEqual(cold.job.hits, {});
    const report = cold.compile();
    assert.deepEqual(cold.owner.finish(report, passed), { web: "rebuilt", desktop: "rebuilt", server: "rebuilt", monitor: "rebuilt", recorded: true });
    return path.join(state, "compile-v2", "server-" + report.units.server.slot);
  };
  return { start, seed, file, state, session };
}

test("verified intermediates restore only into fresh outputs and remain independent of the source slot", (t) => {
  const f = fixture(t);
  const dir = f.seed();
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  const warm = f.start();
  assert.deepEqual(warm.job.hits, all);
  assert.equal(fs.statSync(path.join(warm.work, monitor)).mode & 0o111, 0o111);
  assert.equal(fs.readFileSync(path.join(warm.work, desktop), "utf8"), "desktop js");
  assert.equal(fs.readFileSync(path.join(warm.work, web), "utf8"), "client js");
  assert.equal(fs.existsSync(path.join(warm.work, client)), false);
  warm.write(server, "changed");
  assert.equal(fs.readFileSync(path.join(dir, "bin.mjs"), "utf8"), "server js");
});

test("each application rebuilds independently and shared inputs invalidate all JS", (t) => {
  const f = fixture(t);
  f.seed();
  for (const app of Object.keys(js)) {
    const expected = { ...all };
    delete expected[app];
    const run = f.start({ inputs: { ["apps/" + app + "/src/new.ts"]: "new" } });
    assert.deepEqual(run.job.hits, expected, app);
    assert.equal(fs.existsSync(path.join(run.work, client)), false);
  }
  for (const name of ["pnpm-lock.yaml", "apps/web/package.json", "packages/contracts/src/env.ts",
    "vite.config.ts", "node_modules/.bin/vp", "node_modules/.pnpm/lock.yaml"]) {
    assert.deepEqual(f.start({ inputs: { [name]: "new" } }).job.hits, { monitor: true }, name);
  }
});

test("reference checkouts are outside the compiler graph unless directly imported", (t) => {
  const f = fixture(t);
  f.seed();
  const inputs = { ".repos/example/src/file.ts": "example" };
  assert.deepEqual(f.start({ inputs }).job.hits, all);
  inputs["apps/server/src/app.ts"] = 'import "../../../.repos/example/src/file";';
  const unsupported = f.start({ inputs });
  assert.deepEqual(unsupported.job.hits, { monitor: true });
  assert.deepEqual(Object.keys(unsupported.compile().units), ["monitor"]);
});

test("the license generator tracks server device versions, not comments naming another app", (t) => {
  const f = fixture(t);
  const inputs = { "apps/web/src/page.ts": "// Mirrors apps/desktop/src/main.ts" };
  const cold = f.start({ inputs });
  cold.owner.finish(cold.compile(), passed);
  inputs["apps/desktop/src/main.ts"] = "changed";
  assert.deepEqual(f.start({ inputs }).job.hits, { web: true, server: true, monitor: true });
  delete inputs["apps/desktop/src/main.ts"];
  inputs["apps/server/src/device/deviceToolVersions.json"] = "{}";
  assert.deepEqual(f.start({ inputs }).job.hits, { desktop: true, monitor: true });
});

test("server's web devDependency orders the client join without coupling the compilers", (t) => {
  const f = fixture(t);
  const inputs = {
    "apps/server/package.json": JSON.stringify({ name: "t3", devDependencies: { "@t3tools/web": "workspace:*" } }),
    "apps/web/package.json": JSON.stringify({ name: "@t3tools/web" }),
  };
  const cold = f.start({ inputs });
  cold.owner.finish(cold.compile(), passed);
  inputs["apps/web/src/page.ts"] = "changed";
  assert.deepEqual(f.start({ inputs }).job.hits, { desktop: true, server: true, monitor: true });
  inputs["apps/server/src/app.ts"] = 'import "@t3tools/web";';
  const linked = f.start({ inputs });
  linked.owner.finish(linked.compile(), passed);
  inputs["apps/web/src/page.ts"] = "changed again";
  assert.deepEqual(f.start({ inputs }).job.hits, { desktop: true, monitor: true });
});

test("only consumers of transitive workspace packages rebuild, including cycles", (t) => {
  const f = fixture(t);
  const manifest = (name, ...deps) => JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, "workspace:*"])) });
  const inputs = {
    "apps/server/package.json": manifest("t3", "provider"),
    "packages/provider/package.json": manifest("provider", "backend"),
    "packages/provider/src/index.ts": "provider",
    "packages/backend/package.json": manifest("backend", "provider"),
    "packages/backend/src/index.ts": "backend",
    "apps/web/test/helper.ts": 'import "t3";',
  };
  const cold = f.start({ inputs });
  cold.owner.finish(cold.compile(), passed);
  inputs["packages/backend/src/index.ts"] = "changed";
  assert.deepEqual(f.start({ inputs }).job.hits, { web: true, desktop: true, monitor: true });
  inputs["packages/backend/package.json"] = manifest("backend", "unknown");
  assert.deepEqual(f.start({ inputs }).job.hits, { monitor: true });
});

test("direct, transitive and shared imports widen the source inputs", (t) => {
  const f = fixture(t);
  const inputs = {
    "apps/server/src/app.ts": 'import "@t3tools/desktop";',
    "apps/desktop/src/main.ts": 'import "../../web/src/page";',
  };
  const cold = f.start({ inputs });
  cold.owner.finish(cold.compile(), passed);
  assert.deepEqual(f.start({ inputs }).job.hits, all);
  inputs["apps/web/src/page.ts"] = "changed";
  assert.deepEqual(f.start({ inputs }).job.hits, { monitor: true });
  inputs["packages/common/src/app.ts"] = 'export { foo } from "../../../apps/server/src/app";';
  const shared = f.start({ inputs });
  shared.owner.finish(shared.compile(), passed);
  inputs["apps/server/src/app.ts"] += " // change";
  assert.deepEqual(f.start({ inputs }).job.hits, { monitor: true });
});

test("relative imports resolve from the importing file, including undeclared sibling packages", (t) => {
  const f = fixture(t);
  const inputs = {
    "apps/server/src/app.ts": 'import "provider";',
    "packages/provider/package.json": '{"name":"provider"}',
    "packages/provider/src/index.ts": 'import "../../backend/src/index";',
    "packages/backend/package.json": '{"name":"backend"}',
    "packages/backend/src/index.ts": "backend",
    "apps/web/src/page.ts": 'import "./fixtures/server/src/mock";',
    "apps/web/src/fixtures/server/src/mock.ts": "mock",
  };
  const cold = f.start({ inputs });
  cold.owner.finish(cold.compile(), passed);
  assert.deepEqual(f.start({ inputs }).job.hits, all);
  inputs["packages/backend/src/index.ts"] = "changed";
  assert.deepEqual(f.start({ inputs }).job.hits, { web: true, desktop: true, monitor: true });
  inputs["apps/server/src/app.ts"] = "changed";
  assert.deepEqual(f.start({ inputs }).job.hits, { web: true, desktop: true, monitor: true });
  inputs["packages/provider/src/index.ts"] = 'import "../../../../outside/x";';
  assert.deepEqual(f.start({ inputs }).job.hits, { monitor: true });
});

test("only the monitor survives a release change, and its own inputs invalidate it", (t) => {
  const f = fixture(t);
  f.seed();
  assert.deepEqual(f.start({ owner: f.session({ version: "2" }) }).job.hits, { monitor: true });
  const owner = f.session({ sha: "b".repeat(40) });
  assert.deepEqual(f.start({ owner }).job.hits, all);
  assert.deepEqual(f.start({ owner, inputs: { "apps/web/src/page.ts": "new" } }).job.hits,
    { desktop: true, server: true, monitor: true });
  assert.deepEqual(f.start({ nativeTools: () => ["changed"] }).job.hits, js);
  assert.deepEqual(f.start({ inputs: { "native/resource-monitor/Cargo.lock": "new" } }).job.hits, js);
  for (const opts of [{ env: { CI: "1" } }, { args: ["--arch", process.arch, "--other"] },
    { inputs: { ".cargo/config.toml": "new" } }, { inputs: { "scripts/build-desktop-artifact.ts": "new" } },
    { owner: f.session({ policy: () => "new" }) }]) {
    assert.deepEqual(f.start(opts).job.hits, {});
  }
});

test("packager changes outside the monitor recipe and display settings do not evict the monitor", (t) => {
  const f = fixture(t);
  f.seed();
  assert.deepEqual(f.start({ env: { TERM: "xterm", BLACKSAND_T3_MAC_ICON: "icon" } }).job.hits, all);
  const change = (text) => f.start({ inputs: { "scripts/build-desktop-artifact.ts": text } });
  assert.deepEqual(change(recipe + "\n// branding").job.hits, { monitor: true });
  assert.deepEqual(change(recipe.replace("build();", "changed();")).job.hits, {});
  assert.equal(change(recipe + "\n" + recipe).compile().units.monitor, undefined);
});

test("a builder Cargo config change invalidates only the monitor", (t) => {
  const f = fixture(t);
  const env = { HOME: f.state };
  const cold = f.start({ env });
  assert.equal(cold.owner.finish(cold.compile(), passed).recorded, true);
  assert.deepEqual(f.start({ env }).job.hits, all);
  const cargo = path.join(f.state, ".cargo");
  fs.mkdirSync(cargo);
  fs.writeFileSync(path.join(cargo, "config.toml"), "[build]\nrustflags = []\n");
  assert.deepEqual(f.start({ env }).job.hits, js);
});

test("strip edits use effective inputs while publication binds the exact policy", (t) => {
  const f = fixture(t);
  f.seed();
  let policy = "new rules";
  const owner = f.session({ policy: () => policy, compilerPolicy: () => "policy" });
  const run = f.start({ owner, inputs: { "apps/web/src/page.ts": "changed" } });
  assert.deepEqual(run.job.hits, { desktop: true, server: true, monitor: true });
  const report = run.compile();
  assert.equal(f.session().finish(report, passed).recorded, false);
  policy = "changed mid-run";
  assert.equal(owner.finish(report, passed).recorded, false);
  assert.deepEqual(f.start().job.hits, all);
});

test("corruption, extra files, symlinks and hardlinks cannot supply a cached bundle", (t) => {
  for (const defect of ["edit", "add", "link", "hardlink", "missing", "mode"]) {
    const f = fixture(t);
    const dir = f.seed();
    const bin = path.join(dir, "bin.mjs");
    if (defect === "edit") fs.writeFileSync(bin, "server JS");
    if (defect === "add") fs.writeFileSync(path.join(dir, "extra"), "x");
    if (defect === "link") fs.symlinkSync(f.file, path.join(dir, "link"));
    if (defect === "hardlink") fs.linkSync(bin, path.join(f.state, "alias"));
    if (defect === "missing") fs.unlinkSync(bin);
    if (defect === "mode") fs.chmodSync(bin, 0o755);
    const warm = f.start();
    assert.deepEqual(warm.job.hits, { web: true, desktop: true, monitor: true }, defect);
    assert.equal(fs.existsSync(path.join(warm.work, server)), false);
    assert.equal(fs.existsSync(path.join(warm.work, desktop)), true);
  }
});

test("capture rejects linked bundle outputs before publication and copies Cargo hardlinks privately", (t) => {
  const f = fixture(t);
  const run = f.start();
  run.write(desktop, "desktop js");
  fs.linkSync(path.join(run.work, desktop), path.join(run.work, "extra"));
  run.write(server, "server js");
  fs.symlinkSync(path.join(run.work, desktop), path.join(run.work, path.dirname(server), "link"));
  run.write(monitor, "binary", 0o755);
  fs.linkSync(path.join(run.work, monitor), path.join(run.work, "cargo-deps"));
  const report = run.compile();
  assert.deepEqual(Object.keys(report.units).sort(), ["monitor", "web"]);
  assert.equal(run.owner.finish(report, passed).recorded, true);
  assert.deepEqual(f.start().job.hits, { monitor: true, web: true });
});

test("failed checks, incomplete screens and interrupted writes cannot publish a new receipt", (t) => {
  const f = fixture(t);
  f.seed();
  const before = fs.readFileSync(f.file, "utf8");
  const next = f.start({ inputs: { "apps/server/src/app.ts": "new" } });
  const report = next.compile();
  for (const gate of Object.keys(passed)) {
    assert.equal(next.owner.finish(report, { ...passed, [gate]: "failed" }).recorded, false);
  }
  assert.equal(next.owner.finish(report, { ...passed, screens: "skipped" }).recorded, false);
  assert.equal(next.owner.finish({ ...report, scope: "wrong" }, passed).recorded, false);
  let policy = "policy";
  const changed = f.session({ policy: () => policy });
  policy = "other";
  assert.equal(changed.finish(report, passed).recorded, false);
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
  assert.deepEqual(f.start().job.hits, all);
  fs.writeFileSync(f.file, "{");
  assert.deepEqual(f.start().job.hits, {});
});

test("a foreign or malformed receipt cannot authorize arbitrary cache entries", (t) => {
  const f = fixture(t);
  f.seed();
  const saved = JSON.parse(fs.readFileSync(f.file, "utf8"));
  fs.writeFileSync(f.file, JSON.stringify({ ...saved, schema: 1 }));
  assert.deepEqual(f.session().request.previous, {});
  fs.writeFileSync(f.file, JSON.stringify(saved));
  fs.chmodSync(f.file, 0o644);
  assert.deepEqual(f.session().request.previous, {});
  fs.chmodSync(f.file, 0o600);
  fs.writeFileSync(f.file, JSON.stringify({ ...saved, units: {
    server: { ...saved.units.server, slot: "../../elsewhere" },
    monitor: { ...saved.units.monitor, digest: "short" },
    unknown: saved.units.server,
  }}));
  assert.deepEqual(f.session().request.previous, {});
  assert.equal(f.session().finish({ scope: saved.scope, units: { unknown: saved.units.server } }, passed).recorded, false);
});

test("a failed run under a new policy keeps the last verified slots usable", (t) => {
  const f = fixture(t);
  f.seed();
  const changed = f.start({ owner: f.session({ policy: () => "changed" }) });
  const candidate = changed.compile();
  assert.equal(changed.owner.finish(candidate, { ...passed, network: "failed" }).recorded, false);
  assert.deepEqual(f.start().job.hits, all);
});

test("a redirected cache directory disables reuse", (t) => {
  const f = fixture(t);
  f.seed();
  const cache = path.join(f.state, "compile-v2");
  fs.renameSync(cache, cache + "-old");
  fs.symlinkSync(cache + "-old", cache);
  assert.equal(f.start().job, null);
  fs.unlinkSync(cache);
  fs.renameSync(cache + "-old", cache);
  assert.deepEqual(f.start().job.hits, all);
});

test("a missing compiler output cannot replace its previous slot", (t) => {
  const f = fixture(t);
  f.seed();
  const run = f.start({ inputs: { "apps/web/src/page.ts": "new" } });
  assert.equal(run.job.capture().units.web, undefined);
  assert.equal(fs.existsSync(path.join(f.state, "compile-v2/web-1")), false);
  assert.deepEqual(f.start().job.hits, all);
  assert.equal(f.start({ args: ["--arch", "universal"] }).job, null);
});

test("a preexisting tracked output cannot be overwritten by a cache hit", (t) => {
  const f = fixture(t);
  f.seed();
  const run = f.start({ inputs: { "apps/desktop/dist-electron/boot.cjs": "tracked" } });
  assert.equal(run.job.hits.desktop, undefined);
  assert.equal(fs.existsSync(path.join(run.work, server)), false);
  assert.equal(fs.readFileSync(path.join(run.work, desktop), "utf8"), "tracked");
});

test("unknown native toolchain does not prevent verified JS reuse or enable native reuse", (t) => {
  const f = fixture(t);
  f.seed();
  const run = f.start({ nativeTools() { throw new Error("SDK unavailable"); } });
  assert.deepEqual(run.job.hits, js);
  assert.equal(fs.existsSync(path.join(run.work, monitor)), false);
  assert.deepEqual(run.owner.finish(run.compile(), passed), { web: "hit", desktop: "hit", server: "hit", monitor: "disabled", recorded: true });
});

test("only fixed fields from the builder report can reach the shared receipt", (t) => {
  const f = fixture(t);
  const run = f.start();
  const report = run.compile();
  report.units.server.path = "/guest/path";
  report.units.unrelated = "noise".repeat(5000);
  report.policy = "guest";
  assert.equal(run.owner.finish(report, passed).recorded, true);
  const text = fs.readFileSync(f.file, "utf8");
  assert.ok(Buffer.byteLength(text) < 2048);
  assert.doesNotMatch(text, /guest|noise/);
  const second = f.start();
  assert.deepEqual(second.owner.finish(second.compile(), passed), { web: "hit", desktop: "hit", server: "hit", monitor: "hit", recorded: true });
});

test("downloads require the original verified release and policy, even after intervening checks", (t) => {
  const f = fixture(t);
  f.seed();
  const download = (options) => f.start({ owner: f.session({ download: true, ...options }) });
  const other = { sha: "b".repeat(40) };
  assert.deepEqual(download().job.hits, all);
  for (const change of [other, { version: "2" }, { policy: () => "changed", compilerPolicy: () => "policy" }]) {
    assert.deepEqual(download(change).job.hits, {});
  }
  const check = f.start({ owner: f.session(other) });
  assert.deepEqual(check.job.hits, all);
  assert.ok(check.owner.finish(check.compile(), passed).recorded);
  assert.deepEqual(download(other).job.hits, {});
  const same = download();
  assert.deepEqual(same.job.hits, all);
  assert.equal(same.owner.finish(same.compile(), { ...passed, network: "failed" }).recorded, false);
  assert.deepEqual(download(other).job.hits, {});
  assert.ok(same.owner.finish(same.compile(), passed).recorded);
  assert.deepEqual(download({ ...other, version: "2" }).job.hits, { monitor: true });
  assert.deepEqual(download({ policy: () => "changed", compilerPolicy: () => "policy" }).job.hits, {});
});
