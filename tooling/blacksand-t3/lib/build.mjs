// The build half of an update: checkout, strip, install, parallel typecheck,
// package. Runs as the build account when there is one (lib/builder.mjs),
// otherwise as you. The result is an unsigned app in OUT; owner-side scan,
// packaged tripwire, signing, and install happen as you.

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

import { collectDrift, driftSummary } from "./drift.mjs";
import { progress } from "./events.mjs";
import { featureIndex, skipDependents } from "./features.mjs";
import { forbiddenInBuild, isSpeechPackage, makeRules } from "./rules.mjs";
import loopback from "./files/loopback.cjs";
import { verifySnapshot } from "./builder.mjs";
import { isRegistryVersion, parseLockfile, splitPackage } from "./lockfile.mjs";
import { DEADLINES } from "./git.mjs";
import { applyRules, findHosts, scanForbidden } from "./strip-engine.mjs";
import { ageText, pool } from "./gates.mjs";
import { neededOverrides, readOverrides } from "./overrides.mjs";
import { PNPM_ENV, RAISE_PNPM, checkVitePlusHome, holdBuildTools, pnpmPinProblemIn, runsAsBuilder, seedVitePlusHome, verifiedPnpm, vitePlusHome } from "./pnpm.mjs";
import { checkLinksInTree, checkResolution, trackedTree } from "./resolution.mjs";
import { installedPackages, readStageRecords, shimEnv, stageDigest } from "./stage-install.mjs";
import { previousTag, upstreamWebUrl } from "./upstream.mjs";
import { IS_BUILDER, LAUNCHER, MIRROR, OUT, STATE, WORK, copyTree, findPaths, log, mirrorGit, mirrorOut, run, runTail, stableNodePath } from "./util.mjs";

/** Whether WORK is a checkout of the current mirror. */
function workBelongsToMirror() {
  if (!fs.existsSync(path.join(WORK, ".git"))) return false;
  const common = mirrorGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], { dir: WORK });
  return common.status === 0 && fs.existsSync(path.join(MIRROR, ".git")) && common.stdout.trim() === fs.realpathSync(path.join(MIRROR, ".git"));
}

export function checkoutWork(ref) {
  const fetching = { fetch: true, timeout: DEADLINES.clone, stdio: ["ignore", 2, "pipe"] };
  if (workBelongsToMirror()) {
    mirrorOut(["checkout", "--quiet", "--force", "--detach", ref], { ...fetching, dir: WORK }, `checking out ${ref}`);
    mirrorOut(["clean", "-fdxq", "-e", "node_modules"], { dir: WORK }, "cleaning the checkout");
  } else {
    fs.rmSync(WORK, { recursive: true, force: true });
    mirrorOut(["worktree", "prune"]);
    mirrorOut(["worktree", "add", "--quiet", "--detach", WORK, ref], fetching, `checking out ${ref}`);
  }
  for (const name of [".env", ".env.local"]) fs.rmSync(path.join(WORK, name), { force: true });
}

function updaterPaths() {
  return {
    node: process.env.BLACKSAND_T3_APP_NODE ?? stableNodePath(),
    launcher: process.env.BLACKSAND_T3_APP_LAUNCHER ?? LAUNCHER,
    path: process.env.BLACKSAND_T3_APP_PATH ?? process.env.PATH ?? "/usr/bin:/bin",
  };
}

const HOST_SCAN_DIRS = ["apps/desktop", "apps/server", "apps/web", "packages"];

/** Hosts that can't be a phone-home: reserved TLDs (RFC 2606/6761) and loopback addresses. */
export function isReservedHost(host) {
  const name = String(host).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (net.isIP(name)) return loopback.isLoopbackAddress(name);
  return ["invalid", "test", "localhost", "example"].includes(name.split(".").at(-1));
}

/** Non-blocking summary of hosts referenced in stripped source (for upgrade diagnostics). */
export function sourceHosts(root = WORK) {
  return [...findHosts(root, HOST_SCAN_DIRS)].filter(([host]) => !isReservedHost(host));
}

/** A strict rule stopped the build; `drift` holds what upstream changed. */
export class StrictDrift extends Error {
  constructor(message, drift) {
    super(message);
    this.drift = drift;
  }
}

/**
 * Applies the strip rules to WORK, which holds upstream `sha`. Optional
 * features that drift fail open; strict rules stop the build.
 */
export function strip({ sha, build = null, skipped = new Map(), baseline = null, version = null, onStep = () => {} }) {
  const target = mirrorOut(["rev-parse", "--verify", "HEAD^{commit}"], { dir: WORK });
  const pnpm = pnpmPinProblemIn(WORK);
  const plain = makeRules({ updater: updaterPaths(), build: null });
  const featureOf = featureIndex(plain);
  const rulesById = new Map(plain.map((rule) => [rule.id, rule]));
  const describe = (strict = []) =>
    collectDrift({
      skipped,
      strict,
      rulesById,
      target: { sha, version: build?.version ?? version ?? sha.slice(0, 10), repo: upstreamWebUrl() },
      baselineFor: (name) => (name && build?.baselines?.[name]) || build?.baseline || baseline || previousTag(sha),
    });
  onStep("applying strip rules");
  for (let pass = 1; ; pass++) {
    if (pass > 1) checkoutWork(sha);
    const drift = skipped.size ? describe() : null;
    const rules = makeRules({
      updater: updaterPaths(),
      build: build && { ...build, sha, skipped: driftSummary(drift) },
    });
    log(skipped.size ? `applying strip rules without: ${[...skipped.keys()].join(", ")}` : "applying strip rules");
    const failures = applyRules(WORK, rules.filter((rule) => !skipped.has(featureOf.get(rule.id))), { target });
    const strict = leaveOutFailed(failures, featureOf, skipped);
    if (strict.length || pnpm) {
      throw new StrictDrift(stopMessage({ strict, pnpm }), strict.length ? describe(strict) : null);
    }
    if (!failures.length) {
      if (skipped.size) log(`left out: ${[...skipped.keys()].join(", ")}`);
      return { skipped, drift, rules, featureOf };
    }
    for (const failure of failures) log(`  leaving out ${featureOf.get(failure.id)}: ${failure.message.split("\n")[0]}`);
  }
}

function leaveOutFailed(failures, featureOf, skipped) {
  for (const failure of failures) {
    const name = featureOf.get(failure.id);
    if (!name) continue;
    if (!skipped.has(name)) skipped.set(name, { reason: "anchor", failures: [] });
    skipped.get(name).failures.push(failure);
  }
  skipDependents(skipped);
  return failures.filter((failure) => !featureOf.has(failure.id));
}

function stopMessage({ strict, pnpm = null }) {
  const reasons = [
    strict.length && `${strict.length} strict rule(s) no longer match upstream`,
    pnpm && "upstream builds with another pnpm than install.sh pins",
  ].filter(Boolean);
  return [
    `${reasons.join(" and ")}. Nothing was installed.`,
    ...strict.map((failure) => `  - ${failure.message}`),
    ...(pnpm ? [`  - ${pnpm}`] : []),
    ...(strict.length ? ["Update lib/rules.mjs for the new upstream code, then rerun; `blacksand t3 drift` shows what upstream changed."] : []),
    ...(pnpm ? [RAISE_PNPM] : []),
  ].join("\n");
}

const VITE_PLUS_HOME = vitePlusHome({ data: path.dirname(WORK) });

/** Build-time env: no cloud keys, no publish tokens, nothing inherited by accident. */
export function buildEnv() {
  const keep = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "TERM"];
  const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  env.PATH = [path.join(WORK, "node_modules", ".bin"), process.env.PATH ?? "/usr/bin:/bin"].join(":");
  return {
    ...env,
    CI: "1",
    pnpm_config_trust_lockfile: "false",
    ...PNPM_ENV,
    VP_HOME: VITE_PLUS_HOME,
    T3CODE_DESKTOP_SIGNED: "false",
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "true",
  };
}

/** Packages the strip rules edit, typechecked in parallel before every build. */
const TYPECHECKED = ["apps/desktop", "apps/server", "apps/web", "packages/client-runtime", "packages/contracts", "packages/shared"];

const ROUTE_GENERATOR = `
import { createRequire } from "node:module";
const plugin = createRequire(process.cwd() + "/package.json").resolve("@tanstack/router-plugin/package.json");
const { Generator, getConfig } = await import(createRequire(plugin).resolve("@tanstack/router-generator"));
await new Generator({ config: getConfig({}, process.cwd()), root: process.cwd() }).run();
`;

function generateRoutes(opts) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", ROUTE_GENERATOR], { ...opts, cwd: path.join(WORK, "apps", "web"), encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`couldn't regenerate the web app's routes; update lib/build.mjs:\n${(result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n")}`);
  }
}

function runAsync(bin, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** Type errors in TYPECHECKED (run with bounded parallelism), as [{ file, line, message }]. */
async function typecheck(opts) {
  generateRoutes(opts);
  const tsc = [["tsc-rs"], ["tsc"], ["effect-tsgo", "tsrs"]]
    .map(([name, ...args]) => ({ bin: path.join(WORK, "node_modules", ".bin", name), args }))
    .find(({ bin }) => fs.existsSync(bin));
  if (!tsc) throw new Error("upstream has none of tsc-rs, tsc or effect-tsgo anymore; update lib/build.mjs");
  const perPkg = await pool(TYPECHECKED, 4, async (pkg) => {
    const cwd = path.join(WORK, pkg);
    if (!fs.existsSync(path.join(cwd, "tsconfig.json"))) throw new Error(`${pkg} has no tsconfig.json anymore; update lib/build.mjs`);
    const result = await runAsync(tsc.bin, [...tsc.args, "--noEmit"], { ...opts, cwd });
    if (result.status === 0) return [];
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const all = [...output.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+: .*)$/gm)].map(([, file, line, message]) => ({
      file: path.posix.join(pkg, file),
      line: Number(line),
      message,
    }));
    const found = all.filter((error) => !/ effect\([A-Za-z]+\)$/.test(error.message));
    if (all.length && !found.length) return [];
    if (!found.length) throw new Error(`typechecking ${pkg} failed:\n${output.trim().split("\n").slice(-15).join("\n")}`);
    return found;
  });
  return perPkg.flat();
}

async function typecheckOrLeaveOut({ sha, build, stripped, opts }) {
  for (let attempt = 1; ; attempt++) {
    log("typechecking");
    const errors = await typecheck(opts);
    if (!errors.length) return stripped;
    const owners = featureOwners(stripped);
    const blamed = errors.filter((error) => owners.has(error.file));
    if (!blamed.length || attempt > 3) {
      throw new Error(
        [
          `the app doesn't typecheck against upstream (${errors.length} error(s)). Nothing was installed.`,
          ...errors.slice(0, 15).map((error) => `  - ${error.file}(${error.line}): ${error.message}`),
        ].join("\n"),
      );
    }
    leaveOutUncompiled(blamed, owners, stripped.skipped);
    checkoutWork(sha);
    stripped = strip({ sha, build, skipped: stripped.skipped });
  }
}

function featureOwners({ rules, featureOf, skipped }) {
  const owners = new Map();
  for (const rule of rules) {
    const name = featureOf.get(rule.id);
    if (name && !skipped.has(name) && rule.file) owners.set(rule.file, [...(owners.get(rule.file) ?? []), name]);
  }
  return owners;
}

function leaveOutUncompiled(blamed, owners, skipped) {
  for (const error of blamed) {
    for (const name of owners.get(error.file)) {
      if (!skipped.has(name)) skipped.set(name, { reason: "compile", errors: [] });
      skipped.get(name).errors?.push(error);
    }
  }
  skipDependents(skipped);
  for (const error of blamed) log(`  leaving out ${owners.get(error.file).join(", ")}: ${error.file}(${error.line}): ${error.message}`);
}

/**
 * macOS: when Xcode 26+ actool is present and the app-icon feature added our
 * backdrop layers, pass the Icon Composer bundle for Liquid Glass rendering;
 * otherwise electron-builder uses the flat icns from the custom fallback PNG.
 */
let liquidGlassIcon;
function liquidGlassIconEnv() {
  liquidGlassIcon ??= findLiquidGlassIcon();
  return liquidGlassIcon;
}

function findLiquidGlassIcon() {
  if (process.platform !== "darwin") return {};
  const icon = path.join(WORK, "assets", "prod", "app-icon.icon");
  if (!fs.existsSync(path.join(icon, "Assets", "blacksand-mark.svg"))) return {};
  const actoolMajor = (developerDir) => {
    const env = { ...process.env };
    if (developerDir) env.DEVELOPER_DIR = developerDir;
    const result = spawnSync("actool", ["--version"], { env, encoding: "utf8" });
    const version = /<key>short-bundle-version<\/key>\s*<string>(\d+)/.exec(result.stdout ?? "");
    return result.status === 0 && version ? Number(version[1]) : 0;
  };
  const xcodes = fs.existsSync("/Applications")
    ? fs.readdirSync("/Applications").filter((name) => /^Xcode.*\.app$/.test(name)).sort().reverse()
    : [];
  const candidates = [process.env.DEVELOPER_DIR, null, ...xcodes.map((name) => `/Applications/${name}/Contents/Developer`)];
  for (const developerDir of candidates) {
    if (developerDir === undefined || actoolMajor(developerDir) < 26) continue;
    log(`app icon: Liquid Glass, compiled with ${developerDir ?? "the selected Xcode"}`);
    return { BLACKSAND_T3_MAC_ICON: icon, ...(developerDir ? { DEVELOPER_DIR: developerDir } : {}) };
  }
  log("app icon: no Xcode 26+ found, so it stays flat (no Liquid Glass)");
  return {};
}

/**
 * Runs upstream's packager in the build's private TMPDIR with lib/stage-install.mjs
 * shims and guard active.
 */
async function packageApp(version, platform, opts, stages) {
  log(`building desktop app ${version} (${platform.name}, unsigned)`);
  const verifiedLock = path.join(stages.tmpdir, "verified-lock.yaml");
  fs.copyFileSync(path.join(WORK, "pnpm-lock.yaml"), verifiedLock);
  const record = path.join(stages.tmpdir, "stage-installs.jsonl");
  const env = shimEnv({ dir: path.join(stages.tmpdir, "shims"), env: { ...opts.env, ...liquidGlassIconEnv(), TMPDIR: stages.tmpdir }, stageRoot: stages.tmpdir, verifiedLock, record, real: { pnpm: verifiedPnpm() } });
  if (!env.BLACKSAND_T3_REAL_VP.startsWith(path.join(WORK, "node_modules"))) {
    throw new Error(`upstream's vite-plus isn't at node_modules/.bin/vp anymore (found ${env.BLACKSAND_T3_REAL_VP || "none"}); update lib/build.mjs`);
  }
  await runTail(process.execPath, ["scripts/build-desktop-artifact.ts", ...platform.buildArgs(), "--build-version", version], { ...opts, env }, "building the app");
  const { lines } = verifyStageInstalls(stages, record);
  for (const line of lines) log(line);
}

/** Verifies every staged node_modules ran through lib/stage-install.mjs, matches its digest/lockfile, and contains no speech packages. */
export function verifyStageInstalls(stages, record) {
  const records = readStageRecords(record);
  if (!records.length) throw new Error("upstream's packager staged the app without its checked production install (lib/stage-install.mjs never ran); update lib/stage-install.mjs");
  const byDir = new Map(records.map((done) => [done.dir, done]));
  const stageDirs = fs.readdirSync(stages.tmpdir).filter((name) => /^t3code-desktop-.+-stage-/.test(name)).map((name) => path.join(stages.tmpdir, name));
  const found = findPaths(stageDirs, (entry) => entry.isDirectory() && entry.name === "node_modules", { maxDepth: 3 });
  const unchecked = found.filter((dir) => !byDir.has(fs.realpathSync(path.dirname(dir))));
  if (unchecked.length) throw new Error(`upstream's packager installed dependencies nothing checked: ${unchecked.join(", ")}`);
  for (const done of records) {
    if (!fs.existsSync(done.dir) || stageDigest(done.dir) !== done.digest) throw new Error(`the staged install in ${done.dir} isn't the one checked: its package.json, workspace config or lockfile changed`);
    const installed = [...installedPackages(done.dir)];
    const extra = installed.filter((pkg) => !inLock(done.lock).has(pkg) && !inLock(done.lock).has(`${splitPackage(pkg).name}@*`));
    if (extra.length) throw new Error(`the staged install in ${done.dir} has packages its checked lockfile doesn't: ${extra.sort().join(", ")}`);
    const speech = [...new Set([...installed, ...inLock(done.lock)])].filter((pkg) => isSpeechPackage(splitPackage(pkg).name));
    if (speech.length) throw new Error(`the staged install in ${done.dir} has native speech packages T3 Code (blacksand) leaves out: ${speech.sort().join(", ")}`);
  }
  const root = fs.realpathSync(stages.tmpdir);
  return {
    lines: records.map(({ dir, packages, added }) => `staged install ${path.relative(root, dir)}: ${packages} packages checked, ${added.length} beyond WORK's lockfile${added.length ? ` (${added.join(", ")})` : ""}`),
    locks: records.map((r) => r.lock),
  };
}

const lockSets = new Map();
function inLock(text) {
  if (!lockSets.has(text)) {
    const keys = [...parseLockfile(text).packages].map((pkg) => splitPackage(pkg)).map(({ name, version }) => `${name}@${isRegistryVersion(version) ? version.split("(")[0] : "*"}`);
    lockSets.set(text, new Set(keys));
  }
  return lockSets.get(text);
}

/** Scans the packaged app for forbidden endpoints and verifies the CSP is present. */
export function scanArtifact(platform, artifact) {
  log("scanning the packaged app for forbidden endpoints");
  const roots = platform.scanRoots(typeof artifact === "string" ? artifact : artifact.dir);
  const hits = scanForbidden(roots, forbiddenInBuild);
  if (hits.length) throw new Error(`forbidden endpoints found in the packaged app:\n${hits.map((h) => `  - ${h}`).join("\n")}`);
}

/** Export only OUT; Node can create mode-600 caches even under umask 022. */
export function prepareOutputForHandoff(root = OUT) {
  const visit = (file) => {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      fs.chmodSync(file, stat.mode | 0o555);
      for (const name of fs.readdirSync(file)) visit(path.join(file, name));
    } else if (stat.isFile()) fs.chmodSync(file, stat.mode | (stat.mode & 0o111 ? 0o555 : 0o444));
    else throw new Error(`unsupported build output: ${file}`);
  };
  if (!fs.lstatSync(root).isDirectory()) throw new Error(`${root} isn't an output directory`);
  visit(root);
}

function collect(found) {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  if (typeof found === "string") {
    const app = path.join(OUT, path.basename(found));
    copyTree(found, app);
    return app;
  }
  const dir = path.join(OUT, "app");
  copyTree(found.dir, dir);
  const icon = found.icon ? path.join(OUT, "icon.png") : null;
  if (icon) fs.copyFileSync(found.icon, icon);
  return { dir, icon };
}

function pruneStore() {
  if (!IS_BUILDER) return;
  const stamp = path.join(STATE, "store-pruned");
  if (fs.existsSync(stamp) && Date.now() - fs.statSync(stamp).mtimeMs < 7 * 24 * 3600 * 1000) return;
  log("pruning unused packages from the pnpm store");
  run(verifiedPnpm(), ["store", "prune"], { cwd: WORK, env: buildEnv(), stdio: "ignore" });
  fs.writeFileSync(stamp, "");
}

/**
 * Builds `sha` into an unsigned app in OUT. Owner-side scanArtifact,
 * packaged networkCheck, signing, and activation run after handoff.
 */
export async function buildArtifact({ sha, version, platform, changes = null, baseline = null, baselines = {}, onDrift = () => {} }) {
  if (IS_BUILDER && !verifySnapshot({ sha }).pinnedBy) log(`building ${sha.slice(0, 10)}, which pin.json doesn't pin`);
  const stages = platform.beginBuild();
  const build = { version, changes, baseline, baselines };
  let releaseTools = async () => {};
  try {
    if (!stages.tmpdir) throw new Error("the platform gave the build no private TMPDIR (lib/util.mjs trackStageDirs)");
    checkoutWork(sha);
    let stripped = reportingDrift(onDrift, () => strip({ sha, build, onStep: progress }));
    progress("installing dependencies");
    releaseTools = await holdBuildTools({ report: log });
    const opts = { cwd: WORK, env: buildEnv() };
    if (!runsAsBuilder()) seedVitePlusHome(VITE_PLUS_HOME);
    checkVitePlusHome(VITE_PLUS_HOME);
    await installDependencies(opts, sha);
    progress("typechecking");
    stripped = await reportingDriftAsync(onDrift, () => typecheckOrLeaveOut({ sha, build, stripped, opts }));
    if (stripped.drift) onDrift(stripped.drift);
    progress("building the app");
    await packageApp(version, platform, opts, stages);
    checkVitePlusHome(VITE_PLUS_HOME);
    const artifact = collect(stages.findArtifact());
    pruneStore();
    if (IS_BUILDER) prepareOutputForHandoff();
    return { artifact, skipped: [...stripped.skipped.keys()] };
  } finally {
    await releaseTools();
    stages.cleanup();
  }
}

/** Re-resolves the checkout's lockfile with scripts off, without installing. */
export function resolveLockfile(opts = { cwd: WORK, env: buildEnv() }, { pnpm = verifiedPnpm } = {}) {
  run(pnpm(), ["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile", "--no-trust-lockfile"], opts);
  return fs.readFileSync(path.join(opts.cwd, "pnpm-lock.yaml"), "utf8");
}

async function installDependencies(opts, sha) {
  const overrides = readOverrides();
  log("installing dependencies");
  const baseText = fs.readFileSync(path.join(opts.cwd, "pnpm-lock.yaml"), "utf8");
  const needed = neededOverrides(baseText, overrides);
  if (needed.length) {
    const { added } = await checkResolution(baseText, resolveLockfile(opts), { overrides, what: "the security-override resolution" });
    log(`security overrides applied: ${needed.length} of ${overrides.length} apply, ${added.length} other version(s) added, all at least ${ageText()} old`);
  }
  const tree = trackedTree(mirrorOut(["ls-tree", "-r", "-t", "-z", sha], { dir: opts.cwd }, `listing ${sha.slice(0, 10)}'s files`));
  checkLinksInTree(fs.readFileSync(path.join(opts.cwd, "pnpm-lock.yaml"), "utf8"), opts.cwd, tree);
  run(verifiedPnpm(), ["install", "--frozen-lockfile", "--no-trust-lockfile"], opts);
}

function reportingDrift(onDrift, step) {
  try {
    return step();
  } catch (error) {
    if (error instanceof StrictDrift && error.drift) onDrift(error.drift);
    throw error;
  }
}

async function reportingDriftAsync(onDrift, step) {
  try {
    return await step();
  } catch (error) {
    if (error instanceof StrictDrift && error.drift) onDrift(error.drift);
    throw error;
  }
}

/** Dry run: checkout and strip only. Returns { ok, message, skipped, drift, hosts }. */
export function checkRules(ref, { baseline = null } = {}) {
  if (IS_BUILDER) verifySnapshot();
  log(`checking strip rules against ${ref}`);
  checkoutWork(ref);
  const sha = mirrorOut(["rev-parse", "HEAD"], { dir: WORK });
  try {
    const { skipped, drift } = strip({ sha, baseline, version: /^v\d/.test(ref) ? ref.slice(1) : null });
    const hosts = sourceHosts(WORK).map(([host]) => host).sort();
    log(skipped.size ? `rules apply, leaving out: ${[...skipped.keys()].join(", ")}` : "all rules apply cleanly");
    return { ok: true, sha, skipped: [...skipped.keys()], drift, hosts };
  } catch (error) {
    if (!(error instanceof StrictDrift)) throw error;
    log(error.message);
    return { ok: false, sha, message: error.message, skipped: [], drift: error.drift, hosts: [] };
  }
}
