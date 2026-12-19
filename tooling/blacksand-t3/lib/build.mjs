// The build half of an update: checkout, strip, install, parallel typecheck,
// package. Runs as the build account when there is one (lib/builder.mjs),
// otherwise as you. The result is an unsigned app in OUT; owner-side scan,
// packaged tripwire, signing, and install happen as you.

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { collectDrift, driftSummary } from "./drift.mjs";
import { prepareCompilation } from "./compile-cache.mjs";
import { buildGates, typecheckGates } from "./verification.mjs";
import { progress } from "./events.mjs";
import { featureIndex, skipDependents } from "./features.mjs";
import { forbiddenInBuild, isSpeechPackage, makeRules } from "./rules.mjs";
import loopback from "./files/loopback.cjs";
import { verifySnapshot } from "./builder.mjs";
import { isRegistryVersion, parseLockfile, splitPackage } from "./lockfile.mjs";
import { DEADLINES } from "./git.mjs";
import { applyRules, findHosts, scanForbidden } from "./strip-engine.mjs";
import { decodeIndex, requireSafe } from "./protection.mjs";
import { ageText, pool, lockIdentities } from "./gates.mjs";
import { neededOverrides, readOverrides } from "./overrides.mjs";
import { PNPM_ENV, RAISE_PNPM, checkVitePlusHome, holdBuildTools, pnpmPinProblemIn, runsAsBuilder, seedVitePlusHome, verifiedPnpm, vitePlusHome } from "./pnpm.mjs";
import { checkLinksInTree, checkResolution, trackedTree } from "./resolution.mjs";
import { installedPackages, readStageRecords, shimEnv, stageDigest } from "./stage-install.mjs";
import { previousTag, upstreamWebUrl } from "./upstream.mjs";
import { IS_BUILDER, LAUNCHER, MIRROR, OUT, OUT_CHECK, STATE, WORK, copyTree, findPaths, log, mirrorGit, mirrorOut, run, runTail, stableNodePath } from "./util.mjs";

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
const KNOWN_HOSTS = new URL("./known-hosts.txt", import.meta.url);
const HOST_LINE = /^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)$/;

/** Hosts that can't be a phone-home: reserved TLDs (RFC 2606/6761) and loopback addresses. */
export function isReservedHost(host) {
  const name = String(host).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (net.isIP(name)) return loopback.isLoopbackAddress(name);
  return ["invalid", "test", "localhost", "example"].includes(name.split(".").at(-1));
}

/** Audited non-reserved source hosts from signed lib/known-hosts.txt. */
export function knownHosts(text = fs.existsSync(KNOWN_HOSTS) ? fs.readFileSync(KNOWN_HOSTS, "utf8") : null) {
  if (text === null) throw new Error("lib/known-hosts.txt is missing");
  const known = new Set();
  for (const line of text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)) {
    const lower = line.toLowerCase();
    if (!net.isIP(lower) && !HOST_LINE.test(lower)) {
      throw new Error(`lib/known-hosts.txt: ${JSON.stringify(line)} isn't a valid hostname or IP`);
    }
    known.add(lower);
  }
  return known;
}

/** Non-reserved hosts referenced in stripped source as `[host, where]` pairs. */
export function sourceHosts(root = WORK) {
  return [...findHosts(root, HOST_SCAN_DIRS)].filter(([host]) => !isReservedHost(host));
}

/** Unfamiliar non-reserved hosts in `root` that are not listed in signed `known-hosts.txt`. */
export function unknownSourceHosts(root = WORK, known = knownHosts()) {
  return unfamiliarHosts(sourceHosts(root), known);
}

function unfamiliarHosts(entries, known) {
  return entries
    .filter(([host]) => !known.has(host.toLowerCase()))
    .map(([host, where]) => ({ host, where }))
    .sort((a, b) => a.host.localeCompare(b.host));
}

/** Stripped source references outbound hosts outside signed lib/known-hosts.txt (escalates to maintainer). */
export class UnfamiliarHostsError extends Error {
  constructor(hosts) {
    super(
      [
        `stripped upstream source references ${hosts.length} unfamiliar outbound host(s) not in lib/known-hosts.txt. Nothing was installed.`,
        ...hosts.slice(0, 20).map(({ host, where }) => `  - ${host} (${where})`),
        ...(hosts.length > 20 ? [`  - ... (${hosts.length - 20} more)`] : []),
        "This requires maintainer security review; never auto-allowlist unfamiliar hosts.",
      ].join("\n"),
    );
    this.hosts = hosts;
    this.needs = "maintainer";
    this.reasonClass = "unfamiliar_host";
  }
}

/** Blocks the build when stripped source references any host outside signed lib/known-hosts.txt. */
export function checkSourceHosts(root = WORK, known = knownHosts()) {
  const entries = sourceHosts(root);
  const unfamiliar = unfamiliarHosts(entries, known);
  if (unfamiliar.length) throw new UnfamiliarHostsError(unfamiliar);
  return entries.map(([host]) => host).sort();
}

/** A strict rule stopped the build; `drift` holds what upstream changed. */
export class StrictDrift extends Error {
  constructor(message, drift, { ruleIds = [], pnpmProblem = null } = {}) {
    super(message);
    this.drift = drift;
    this.ruleIds = ruleIds;
    this.pnpmProblem = pnpmProblem;
    this.needs = "fix";
    this.reasonClass = ruleIds.length ? "strict_rule_drift" : "pnpm_pin_drift";
  }
}

/** Strict stripped code failed TypeScript typecheck against upstream. */
export class TypecheckDrift extends Error {
  constructor(errors) {
    super(
      [
        `the app doesn't typecheck against upstream (${errors.length} error(s)). Nothing was installed.`,
        ...errors.slice(0, 15).map((error) => `  - ${error.file}(${error.line}): ${error.message}`),
      ].join("\n"),
    );
    this.errors = errors;
    this.needs = "fix";
    this.reasonClass = "typecheck_drift";
  }
}

/** Built artifact contains a forbidden endpoint (escalates to maintainer, never agent-fixable). */
export class ForbiddenArtifactError extends Error {
  constructor(hits) {
    super(`forbidden endpoints found in the packaged app:\n${hits.map((h) => `  - ${h}`).join("\n")}`);
    this.hits = hits;
    this.needs = "maintainer";
    this.reasonClass = "forbidden_endpoint";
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
      const failure = new StrictDrift(stopMessage({ strict, pnpm }), strict.length ? describe(strict) : null, {
        ruleIds: strict.map((failure) => failure.id).sort(),
        pnpmProblem: pnpm,
      });
      // Static evidence only. The partially stripped tree can never be built.
      const hosts = unknownSourceHosts();
      if (hosts.length) {
        const blocked = new UnfamiliarHostsError(hosts);
        blocked.message += "\n" + failure.message;
        blocked.drift = failure.drift;
        blocked.ruleIds = failure.ruleIds;
        blocked.gates = { ...buildGates("strip"), sourceHosts: "failed" };
        throw blocked;
      }
      throw failure;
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
    VP_REMOTE_CACHE: "off",
    VP_REMOTE_CACHE_URL: "",
    T3CODE_DESKTOP_SIGNED: "false",
    // Electron excludes *.map. Only the server maps feed the native loader check.
    T3CODE_WEB_SOURCEMAP: "0",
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
  // Keep the four-process cap on smaller hosts. With room for two cores and
  // 4 GiB per compiler the six projects can start together.
  const limit = Math.max(4, Math.min(Math.floor(os.availableParallelism() / 2), Math.floor(os.totalmem() / (4 * 1024 ** 3))));
  const perPkg = await pool(TYPECHECKED, limit, async (pkg) => {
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
  const checkedLock = fs.readFileSync(path.join(WORK, "pnpm-lock.yaml"));
  for (let attempt = 1; ; attempt++) {
    log("typechecking");
    const errors = await typecheck(opts);
    if (!errors.length) return stripped;
    const owners = featureOwners(stripped);
    const blamed = errors.filter((error) => owners.has(error.file));
    if (!blamed.length || attempt > 3) {
      throw new TypecheckDrift(errors);
    }
    leaveOutUncompiled(blamed, owners, stripped.skipped);
    checkoutWork(sha);
    stripped = strip({ sha, build, skipped: stripped.skipped });
    fs.writeFileSync(path.join(WORK, "pnpm-lock.yaml"), checkedLock);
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
async function findLiquidGlassIcon() {
  if (process.platform !== "darwin") return {};
  const icon = path.join(WORK, "assets", "prod", "app-icon.icon");
  if (!fs.existsSync(path.join(icon, "Assets", "blacksand-mark.svg"))) return {};
  const actoolMajor = async (developerDir) => {
    const env = { ...process.env };
    if (developerDir) env.DEVELOPER_DIR = developerDir;
    const result = await runAsync("actool", ["--version"], { env, timeout: 5000 }).catch(() => ({}));
    const version = /<key>short-bundle-version<\/key>\s*<string>(\d+)/.exec(result.stdout ?? "");
    return result.status === 0 && version ? Number(version[1]) : 0;
  };
  const xcodes = fs.existsSync("/Applications")
    ? fs.readdirSync("/Applications").filter((name) => /^Xcode.*\.app$/.test(name)).sort().reverse()
    : [];
  const candidates = [process.env.DEVELOPER_DIR, null, ...xcodes.map((name) => `/Applications/${name}/Contents/Developer`)];
  for (const developerDir of candidates) {
    if (developerDir === undefined || (await actoolMajor(developerDir)) < 26) continue;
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
async function packageApp(version, platform, opts, stages, request, icon, inventory) {
  log(`building desktop app ${version} (${platform.name}, unsigned)`);
  const verifiedLock = path.join(stages.tmpdir, "verified-lock.yaml");
  fs.copyFileSync(path.join(WORK, "pnpm-lock.yaml"), verifiedLock);
  const record = path.join(stages.tmpdir, "stage-installs.jsonl");
  const args = platform.buildArgs();
  const buildEnv = { ...opts.env, ...icon };
  const compilation = request && prepareCompilation({ request, work: WORK, state: STATE, temp: stages.tmpdir, env: buildEnv, args, log });
  const env = shimEnv({ dir: path.join(stages.tmpdir, "shims"), env: { ...buildEnv, TMPDIR: stages.tmpdir }, stageRoot: stages.tmpdir, verifiedLock, record, real: { pnpm: verifiedPnpm() } });
  if (!env.BLACKSAND_T3_REAL_VP.startsWith(path.join(WORK, "node_modules"))) {
    throw new Error(`upstream's vite-plus isn't at node_modules/.bin/vp anymore (found ${env.BLACKSAND_T3_REAL_VP || "none"}); update lib/build.mjs`);
  }
  for (const app of ["desktop", "server", "web"]) {
    if (compilation?.hits[app]) env["BLACKSAND_T3_REUSE_" + app.toUpperCase()] = "1";
  }
  if (compilation?.hits.monitor) env.T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR = "true";
  await runTail(process.execPath, ["scripts/build-desktop-artifact.ts", ...args, "--build-version", version], { ...opts, env }, "building the app");
  const { lines, locks } = verifyStageInstalls(stages, record);
  for (const lock of locks) {
    for (const [pkg, integrity] of lockIdentities(lock)) {
      if (inventory.has(pkg) && inventory.get(pkg) !== integrity) throw new Error("Staged integrity changed for " + pkg);
      inventory.set(pkg, integrity);
    }
  }
  for (const line of lines) log(line);
  return compilation;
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
    const locked = inLock(done.lock);
    const extra = installed.filter((pkg) => !locked.has(pkg) && !locked.has(`${splitPackage(pkg).name}@*`));
    const speech = [...new Set([...installed, ...locked])].filter((pkg) => isSpeechPackage(splitPackage(pkg).name));
    if (extra.length || speech.length) {
      const issues = [
        extra.length && "packages its checked lockfile doesn't: " + extra.sort().join(", "),
        speech.length && "native speech packages T3 Code (blacksand) leaves out: " + speech.sort().join(", "),
      ].filter(Boolean);
      const manifest = JSON.parse(fs.readFileSync(path.join(done.dir, "package.json"), "utf8"));
      const direct = { ...manifest.dependencies, ...manifest.optionalDependencies };
      const diagnostics = [...new Set([...extra, ...speech])].slice(0, 30).map((pkg) => ({
        kind: extra.includes(pkg) ? "unlocked_package" : "forbidden_package",
        target: pkg, direct: Object.hasOwn(direct, splitPackage(pkg).name),
        installed: installed.includes(pkg), inStageLock: locked.has(pkg), added: done.added.includes(pkg),
      }));
      throw Object.assign(new Error("the staged install has " + issues.join("; ")), {
        needs: "maintainer", reasonClass: extra.length ? "integrity_mismatch" : "forbidden_package", diagnostics,
      });
    }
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
  if (hits.length) throw new ForbiddenArtifactError(hits);
}

/** Export only OUT; Node can create mode-600 caches even under umask 022. */
export function prepareOutputForHandoff(root = OUT) {
  const visit = (file) => {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      if ((stat.mode & 0o555) !== 0o555) fs.chmodSync(file, stat.mode | 0o555);
      for (const name of fs.readdirSync(file)) visit(path.join(file, name));
    } else if (stat.isFile()) {
      const access = stat.mode & 0o111 ? 0o555 : 0o444;
      if ((stat.mode & access) !== access) fs.chmodSync(file, stat.mode | access);
    } else throw new Error(`unsupported build output: ${file}`);
  };
  if (!fs.lstatSync(root).isDirectory()) throw new Error(`${root} isn't an output directory`);
  visit(root);
}

function collect(found, outDir = OUT) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  if (typeof found === "string") {
    const app = path.join(outDir, path.basename(found));
    copyTree(found, app);
    return app;
  }
  const dir = path.join(outDir, "app");
  copyTree(found.dir, dir);
  const icon = found.icon ? path.join(outDir, "icon.png") : null;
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
 * Builds `sha` into an unsigned app in `outDir` (default OUT). Owner-side
 * scanArtifact, packaged networkCheck, signing, and activation run after handoff.
 */
export async function buildArtifact({ repairs = [], advisories = fs.readFileSync(new URL("../advisories.gz", import.meta.url)), sha, version, platform, changes = null, baseline = null, baselines = {}, outDir = OUT, onDrift = () => {}, typecheckOnly = false, compileRequest = null }) {
  if (IS_BUILDER) {
    const snap = verifySnapshot({ sha, advisories });
    repairs = snap.repairs;
    if (!snap.pinnedBy && snap.policyMode !== "floating") log(`building ${sha.slice(0, 10)}, which pin.json doesn't pin or float`);
  }
  const stages = platform.beginBuild();
  const build = { version, changes, baseline, baselines, repairs };
  let gate = "strip";
  let releaseTools = async () => {};
  try {
    if (!stages.tmpdir) throw new Error("the platform gave the build no private TMPDIR (lib/util.mjs trackStageDirs)");
    checkoutWork(sha);
    const initial = strip({ sha, build, onStep: progress });
    gate = "sourceHosts";
    checkSourceHosts(WORK);
    gate = "dependencies";
    progress("installing dependencies");
    releaseTools = await holdBuildTools({ report: log });
    const opts = { cwd: WORK, env: buildEnv() };
    if (!runsAsBuilder()) seedVitePlusHome(VITE_PLUS_HOME);
    checkVitePlusHome(VITE_PLUS_HOME);
    const inventory = await installDependencies(opts, sha, decodeIndex(advisories), repairs);
    gate = "typecheck";
    progress("typechecking");
    const [stripped, icon] = await Promise.all([
      typecheckOrLeaveOut({ sha, build, stripped: initial, opts }),
      typecheckOnly ? {} : findLiquidGlassIcon(),
    ]);
    gate = "finalHosts";
    checkSourceHosts(WORK);
    if (stripped.drift) onDrift(stripped.drift);
    let compilation;
    if (!typecheckOnly) {
      gate = "package";
      progress("building the app");
      // Selective restore requires the entire parallel-build feature, including the client join.
      const request = IS_BUILDER && (outDir === OUT_CHECK || outDir === OUT) && !stripped.skipped.size ? compileRequest : null;
      fs.writeFileSync(path.join(stages.tmpdir, "advisories.gz"), advisories);
      opts.env.BLACKSAND_T3_REPAIRED = JSON.stringify(repairs.map(r => r.selector));
      compilation = await packageApp(version, platform, opts, stages, request, stripped.skipped.has("app-icon") ? {} : icon, inventory);
    }
    try {
      checkVitePlusHome(VITE_PLUS_HOME);
    } catch (error) {
      const completed = typecheckOnly ? typecheckGates() : buildGates();
      throw Object.assign(error, {
        needs: "maintainer", reasonClass: "integrity_mismatch", gates: { ...completed, dependencies: "failed" },
      });
    }
    if (typecheckOnly) return { typechecked: true, skipped: [...stripped.skipped.keys()] };
    const artifact = collect(stages.findArtifact(), outDir);
    pruneStore();
    if (IS_BUILDER) prepareOutputForHandoff(outDir);
    return { artifact, inventory: [...inventory], skipped: [...stripped.skipped.keys()], compilation: compilation?.capture() };
  } catch (error) {
    if (error.drift) onDrift(error.drift);
    error.gates ??= buildGates(error instanceof StrictDrift ? "strip" : gate);
    if (gate === "package" && !error.reasonClass) {
      error.needs = "maintainer";
      error.reasonClass = "packaging_failure";
    }
    throw error;
  } finally {
    await releaseTools();
    stages.cleanup();
  }
}

// Project pnpmfiles can override allowBuilds even with --ignore-scripts.
// Ignore them in both workspace passes. Staging uses our own hook instead.
export function resolveLockfile(opts = { cwd: WORK, env: buildEnv() }, { pnpm = verifiedPnpm } = {}) {
  run(pnpm(), ["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile", "--no-trust-lockfile", "--ignore-pnpmfile"], opts);
  return fs.readFileSync(path.join(opts.cwd, "pnpm-lock.yaml"), "utf8");
}

async function installDependencies(opts, sha, index, repairs) {
  const overrides = [...readOverrides(), ...repairs];
  log("installing dependencies");
  const baseText = fs.readFileSync(path.join(opts.cwd, "pnpm-lock.yaml"), "utf8");
  const needed = neededOverrides(baseText, overrides);
  if (needed.length) {
    const { added } = await checkResolution(baseText, resolveLockfile(opts), { overrides, what: "the security-override resolution" });
    log(`security overrides applied: ${needed.length} of ${overrides.length} apply, ${added.length} other version(s) added, all at least ${ageText()} old`);
  }
  const tree = trackedTree(mirrorOut(["ls-tree", "-r", "-t", "-z", sha], { dir: opts.cwd }, `listing ${sha.slice(0, 10)}'s files`));
  const effective = fs.readFileSync(path.join(opts.cwd, "pnpm-lock.yaml"), "utf8");
  checkLinksInTree(effective, opts.cwd, tree);
  const inventory = lockIdentities(effective);
  requireSafe(inventory, index, log);
  run(verifiedPnpm(), ["install", "--frozen-lockfile", "--no-trust-lockfile", "--ignore-pnpmfile"], opts);
  if (fs.readFileSync(path.join(opts.cwd, "pnpm-lock.yaml"), "utf8") !== effective) throw new Error("Frozen install changed its checked lockfile");
  return inventory;
}

/** Dry run: checkout, strip, and blocking host allowlist check. Returns { ok, sha, message, skipped, drift, hosts, needs, reasonClass, ruleIds, unfamiliarHosts }. */
export function checkRules(ref, { baseline = null } = {}) {
  if (IS_BUILDER) verifySnapshot();
  log(`checking strip rules against ${ref}`);
  checkoutWork(ref);
  const sha = mirrorOut(["rev-parse", "HEAD"], { dir: WORK });
  try {
    const { skipped, drift } = strip({ sha, baseline, version: /^v\d/.test(ref) ? ref.slice(1) : null });
    const hosts = checkSourceHosts(WORK);
    log(skipped.size ? `rules apply, leaving out: ${[...skipped.keys()].join(", ")}` : "all rules apply cleanly");
    return { ok: true, sha, skipped: [...skipped.keys()], drift, hosts, needs: null, reasonClass: null, ruleIds: [], unfamiliarHosts: [] };
  } catch (error) {
    if (error instanceof StrictDrift) {
      log(error.message);
      return {
        ok: false,
        sha,
        message: error.message,
        skipped: [],
        drift: error.drift,
        hosts: [],
        needs: error.needs,
        reasonClass: error.reasonClass,
        ruleIds: error.ruleIds,
        gates: buildGates("strip"),
        unfamiliarHosts: [],
      };
    }
    if (error instanceof UnfamiliarHostsError) {
      log(error.message);
      return {
        ok: false,
        sha,
        message: error.message,
        skipped: [],
        drift: error.drift ?? null,
        hosts: [],
        needs: error.needs,
        reasonClass: error.reasonClass,
        ruleIds: error.ruleIds ?? [],
        gates: error.gates ?? buildGates("sourceHosts"),
        unfamiliarHosts: error.hosts,
      };
    }
    throw error;
  }
}
