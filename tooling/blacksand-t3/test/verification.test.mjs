import { test } from "node:test";
import { soakedTags } from "../lib/upstream.mjs";
import { expectedBuild, isExpectedBuild, pollOffer, staleRulesProblem, unexpectedBuildMessage } from "../lib/expect.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { buildGates, networkFailure, typecheckGates, verification } from "../lib/verification.mjs";
import { buildDriftCapsule, projectCapsule, sanitizeGuest } from "../lib/capsule.mjs";
import { unpinnedProblem, checkFloors, needsFloorRaise, floorLine } from "../lib/channels.mjs";
import { compareRefs, channelEntry, pinReleaseOf, upgradedEntry, upgradeProblem, isReleaseTag } from "../lib/pin.mjs";

const ref = "v0.1.17-nightly.20261215.6288";
const sha = "b".repeat(40);
const previous = "a".repeat(40);
const unreadable = { kind: "exec", host: "zsh (unreadable) secret-here" };
const client = { kind: "exec", host: "curl https://private.example/?secret-here" };
const connect = { kind: "connect", host: "outside.example", port: 443 };

test("tripwire events are distinct, redacted and blocking even when observation also failed", () => {
  assert.equal(networkFailure({ completed: true, attempts: [] }), null);
  for (const [attempts, reason] of [
    [[], "network_check_incomplete"],
    [[unreadable], "tripwire_unreadable_exec"],
    [[client, unreadable], "tripwire_client"],
    [[unreadable, client], "tripwire_client"],
    [[unreadable, connect, client], "tripwire_egress"],
    [[{ kind: "dns", host: "private/secret-here" }], "tripwire_egress"],
    [[{ kind: "udp", host: "outside.example" }], "tripwire_egress"],
  ]) {
    const error = networkFailure({ attempts, completed: false });
    assert.equal(error.needs, "maintainer");
    assert.equal(error.reasonClass, reason);
    assert.doesNotMatch(error.message + JSON.stringify(error.diagnostics), /secret-here/);
  }
});

test("a capsule separates gate statuses from bounded guest package and tripwire evidence", () => {
  const capsule = buildDriftCapsule({
    needs: "maintainer", reasonClass: "forbidden_package", toSha: sha, blacksandDigest: previous,
    gates: { ...buildGates("package"), injected: "x" },
    diagnostics: Array.from({ length: 50 }, () => ({
      kind: "forbidden_package", target: "koffi\u001b\u202e" + "x".repeat(512), direct: true, installed: false, inStageLock: true,
    })),
  });
  const zero = projectCapsule(capsule, { level: "L0" });
  assert.equal(zero.guest, null);
  assert.equal(zero.host.typecheck, "passed");
  assert.equal(zero.host.gates.package, "failed");
  assert.equal(zero.host.gates.network, "not_run");
  assert.doesNotMatch(JSON.stringify(zero), /injected|koffi/);
  const { guest } = projectCapsule(capsule);
  assert.ok(guest.tainted && guest.truncated && guest.bytes <= 2048);
  assert.ok(guest.diagnostics[0].direct);
  assert.doesNotMatch(guest.diagnostics[0].target, /[\u001b\u202e]/);
});

// Exercise the real CLI control flow with no network, builder account or on-disk pin writes.
const cli = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
const section = (start, end) => cli.slice(cli.indexOf(start), cli.indexOf(end, cli.indexOf(start)));
const script = new vm.Script([
  section("async function cmdUpgrade(opts)", "async function tryLock()"),
  section("async function verifyArtifact(", "async function cmdPinCheck()"),
  section("function makeRoutedError(", "/** Persists a drift capsule"),
].join("\n"));

function fixture(overrides = {}) {
  const pin = { version: 2, channels: { nightly: { mode: "floating", floor: { sha: previous, ref: "v0.1.17-nightly.20261214.6235" } } } };
  const events = [], calls = [], writes = [], capsules = [];
  const noop = () => {};
  const ctx = vm.createContext({
    monitorInstalled: noop, checkRelease: noop, checkStaged: noop, stagedProblem: noop, validateInventory: noop, requireSafe: noop,
    planRepairs: () => ({ repairs: [], expected: new Map() }), onlineFeed: () => ({}),
    performance, verification, typecheckGates, buildGates, networkFailure, buildDriftCapsule, sanitizeGuest, checkFloors, needsFloorRaise, USE_BUILDER: false,
    floorLine, channelEntry, pinReleaseOf, upgradedEntry, upgradeProblem, isReleaseTag,
    process: { exitCode: 0 }, cliChannel: String, CURRENT: "", readJson: () => ({}),
    acquireLock: async () => () => calls.push("unlock"), fetchUpstream: noop, progress: noop,
    emit: (event) => events.push(event), log: noop, readPin: () => pin, writePin: (value) => writes.push(value),
    policyDigest: () => "policy", blacksandDigest: () => previous, repoHeadCommit: () => previous,
    revParse: () => sha, upstreamTagCommit: () => sha, versionOf: () => ref.slice(1),
    clockProblem: noop, readUpstreamLockfile: () => "lock", ageText: () => "24h",
    dependencyAgeGate: () => { calls.push("age"); return { ok: true, added: 1, advisories: [] }; },
    runCheck: () => ({ ok: false, needs: "fix", reasonClass: "strict_rule_drift", sha: previous }),
    buildUpstream: () => { calls.push("build"); return { artifact: "artifact", skipped: [] }; },
    artifactDir: String, hashArtifact: () => "hash", platform: { serverOf: String },
    scanArtifact: () => calls.push("scan"), networkCheck: () => { calls.push("observe"); return { completed: true, screens: "passed" }; },
    classifyError: (error) => ({ needs: error.needs, reasonClass: error.reasonClass }),
    saveDriftCapsule: (c) => capsules.push(c), localRuleIds: () => new Set(), ...overrides,
  });
  script.runInContext(ctx);
  return { ctx, events, calls, writes, capsules, run: (opts = {}) => ctx.cmdUpgrade({
    channel: "nightly", ref, "expect-sha": sha, "if-stranded": true, "no-install": true, ...opts,
  }) };
}

test("one locked build serves both verification and a stranded floating floor", async () => {
  const f = fixture();
  await f.run();
  assert.deepEqual(f.calls, ["age", "build", "scan", "observe", "unlock"]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].channels.nightly.floor.sha, sha);
  assert.equal(f.events[0].gates.screens, "passed");
  const clean = fixture({ runCheck: () => ({ ok: true, sha: previous }) });
  await clean.run();
  assert.ok(clean.calls.includes("observe"));
  assert.equal(clean.writes.length, 0);
});

test("a moved tag, changed artifact or policy, blocked floor or incomplete check cannot advance the floor", async () => {
  for (const change of ["hashArtifact", "policyDigest", "upstreamTagCommit"]) {
    let n = 0;
    const f = fixture({ [change]: () => ++n === 1 ? sha : previous });
    await f.run();
    assert.equal(f.writes.length, 0, change);
    assert.equal(f.ctx.process.exitCode, 1);
    assert.equal(f.events[0].needs, "maintainer");
  }
  for (const options of [{ "no-install": false }, { "skip-age-gate": true }, { "allow-downgrade": true }, { "expect-sha": previous }]) {
    const f = fixture();
    await assert.rejects(f.run(options));
    assert.equal(f.calls.includes("build"), false);
    assert.equal(f.writes.length, 0);
  }
  const blocked = fixture({ runCheck: () => ({ ok: false, needs: "maintainer", reasonClass: "unfamiliar_host", sha: previous }) });
  await assert.rejects(blocked.run(), /maintainer/);
  assert.equal(blocked.calls.includes("build"), false);
  const incomplete = fixture({ networkCheck: () => ({ completed: false, screens: "failed" }) });
  await incomplete.run();
  assert.equal(incomplete.writes.length, 0);
  assert.equal(incomplete.events[0].reasonClass, "network_check_incomplete");
});

test("check --build reports structured failures and saves evidence without updating needs", async () => {
  const f = fixture({ networkCheck: () => ({ completed: true, attempts: [unreadable] }) });
  await f.ctx.cmdCheck({ build: true, json: true, ref });
  assert.equal(f.ctx.process.exitCode, 1);
  assert.equal(f.events[0].ok, false);
  assert.equal(f.events[0].gates.network, "failed");
  assert.equal(f.events[0].driftId, f.capsules[0].host.driftId);
  assert.equal(f.capsules[0].guest.diagnostics[0].kind, "unreadable_exec");
  assert.doesNotMatch(JSON.stringify(f.capsules), /secret-here/);
});

test("host and strict-rule findings survive one failed dry run, even with an empty accepted-host list", async () => {
  const hosts = [{ host: "bench.ts.net", where: "apps/server/benchmarks/mock.ts:420" }];
  const f = fixture({
    localRuleIds: () => new Set(["test/rule"]),
    emitOsc7501() {},
    runCheck: () => ({
      ok: false, sha, needs: "maintainer", reasonClass: "unfamiliar_host", hosts: [], unfamiliarHosts: hosts,
      message: "blocked", gates: { strip: "failed", sourceHosts: "failed" }, ruleIds: ["test/rule"],
    }),
  });
  await f.ctx.cmdCheck({ ref, json: true });
  const view = projectCapsule(f.capsules[0]);
  assert.deepEqual(view.host.brokenRuleIds, ["test/rule"]);
  assert.deepEqual(view.guest.unfamiliarHosts, hosts);
  assert.equal(view.host.gates.sourceHosts, "failed");
  assert.equal(view.host.typecheck, "not_run");
  assert.equal(f.calls.includes("build"), false);
});

test("incomplete network checks with raw server output do not expose it in diagnostics", () => {
  const failure = networkFailure({ completed: false, failure: "server exited: https://example.test/?secret-here" });
  assert.equal(failure.reasonClass, "network_check_incomplete");
  assert.doesNotMatch(failure.message, /secret-here/);
});

test("floor repair rejects a held channel, wrong checkout or missing floor result", () => {
  const entry = { mode: "floating", floor: { sha: previous, ref } };
  for (const report of [
    { entry: { ...entry, mode: "held" }, result: { ok: false, needs: "fix", sha: previous } },
    { entry, result: { ok: true, sha } },
    { entry, result: null },
    { entry, result: { ok: false, sha: previous, needs: "fix", reasonClass: "unfamiliar_host" } },
  ]) {
    assert.throws(() => needsFloorRaise([{ ...report, channel: "nightly" }], "nightly", sha));
  }
});

test("intermediate typechecks run through final hosts without packaging or changing the floor", async () => {
  const f = fixture({
    buildUpstream(actualSha, _version, _current, opts) {
      assert.equal(actualSha, sha);
      assert.equal(opts.checkOnly, true);
      assert.equal(opts.typecheckOnly, true);
      return { typechecked: true, skipped: ["styles"] };
    },
  });
  await f.ctx.cmdCheck({ typecheck: true, json: true, ref });
  assert.deepEqual(f.calls, ["unlock"]);
  assert.equal(f.writes.length, 0);
  assert.equal(f.events.length, 1);
  const [result] = f.events;
  assert.equal(result.ok, true);
  assert.equal(result.built, false);
  assert.deepEqual(result.skipped, ["styles"]);
  for (const gate of ["strip", "sourceHosts", "dependencies", "typecheck", "finalHosts"]) assert.equal(result.gates[gate], "passed");
  for (const gate of ["package", "endpoints", "network", "screens"]) assert.equal(result.gates[gate], "not_run");
  await assert.rejects(f.ctx.cmdCheck({ typecheck: true, build: true }), /choose/);
  await assert.rejects(f.ctx.cmdCheck({ typecheck: true, floor: true }), /floor/);
});

test("a typecheck failure produces the same bounded evidence as a full build failure", async () => {
  const errors = [{ file: "apps/server/src/demo.ts", line: 7, message: "TS2741: missing" }];
  const f = fixture({ buildUpstream() {
    throw Object.assign(new Error("typecheck failed"), {
      needs: "fix", reasonClass: "typecheck_drift", errors, gates: buildGates("typecheck"),
    });
  } });
  await f.ctx.cmdCheck({ typecheck: true, json: true, ref });
  assert.equal(f.ctx.process.exitCode, 1);
  assert.equal(f.events[0].gates.typecheck, "failed");
  assert.equal(f.events[0].gates.package, "not_run");
  assert.deepEqual(projectCapsule(f.capsules[0]).guest.typeErrors, errors);
  assert.deepEqual(f.calls, ["unlock"]);
});

test("the CLI allows uncached checks and updates and restricts compiler requests to the builder", () => {
  const guard = new vm.Script(section('if (values["compile-request"]', "const command = commands"));
  const run = (cmd, values, IS_BUILDER = false) => guard.runInNewContext({
    values, IS_BUILDER, positionals: [cmd], console: { error() {} }, process: { exit(code) { throw Error(String(code)); } },
  });
  for (const flags of [{}, { typecheck: true }, { build: true }]) run("check", { ...flags, "no-cache": true });
  run("update", { "no-cache": true });
  assert.throws(() => run("update", { typecheck: true }), /2/);
  for (const cmd of ["poll", "upgrade"]) {
    assert.throws(() => run(cmd, { "no-cache": true }), /2/);
    assert.throws(() => run(cmd, { typecheck: true }), /2/);
  }
  assert.throws(() => run("check", { floor: true, "no-cache": true }), /2/);
  const internal = { "compile-request": "{}", "check-only": true };
  run("build-artifact", internal, true);
  run("build-artifact", { "compile-request": "{}" }, true);
  assert.throws(() => run("update", internal), /2/);
  assert.throws(() => run("check", internal), /2/);
  assert.throws(() => run("build-artifact", { ...internal, typecheck: true }, true), /2/);
});

test("only an exact locally tagged commit avoids a fetch and still requires the builder", async () => {
  for (const [target, localTag, noCache, fetches] of [
    [sha, sha, false, 0], [sha, previous, false, 1], [sha, null, false, 1],
    [sha, sha, true, 1], [ref, sha, false, 1], ["main", sha, false, 1],
  ]) {
    let fetched = 0, required = 0;
    const f = fixture({
      USE_BUILDER: true,
      requireBuilder() { required++; },
      fetchUpstream() { fetched++; },
      versionOf() {
        if (localTag === null && !fetched) throw new Error("no mirror");
        return ref.slice(1);
      },
      revParse(value) { return value === "refs/tags/" + ref ? localTag : sha; },
      buildUpstream() { return { typechecked: true, skipped: [] }; },
    });
    await f.ctx.cmdCheck({ typecheck: true, ref: target, json: true, "no-cache": noCache });
    assert.equal(f.events[0].ok, true);
    assert.equal(fetched, fetches);
    if (!fetched) assert.equal(required, 1);
  }
});

test("isolated checks can reuse compilation while upgrades always build independently", async () => {
  const calls = [];
  const f = fixture({
    USE_BUILDER: true, SHARED_STATE: "/shared", path: { join: (...parts) => parts.join("/") },
    emitOsc7501() {},
    compileSession({ file, sha: actualSha }) {
      assert.equal(file, "/shared/compile-check.json");
      assert.equal(actualSha, sha);
      return { request: { scope: "request" }, finish(report, gates) {
        assert.equal(report, "report");
        assert.equal(gates.network, "passed");
        calls.push("finish");
        return { recorded: true };
      } };
    },
    buildUpstream(_sha, _version, _current, options) {
      calls.push(options.compileRequest?.scope ?? "cold");
      return { artifact: "app", skipped: [], compilation: "report" };
    },
  });
  await f.ctx.cmdCheck({ build: true, ref, json: true });
  assert.equal(f.events[0].cache.recorded, true);
  await f.ctx.cmdCheck({ build: true, ref, json: true, "no-cache": true });
  assert.equal(f.events[1].cache, null);
  await f.run();
  assert.deepEqual(calls, ["request", "finish", "cold", "cold"]);
});

test("no compiler receipt is published after an endpoint failure", async () => {
  let recorded = false;
  const f = fixture({
    USE_BUILDER: true, SHARED_STATE: "/shared", path: { join: () => "receipt" },
    compileSession: () => ({ request: {}, finish() { recorded = true; } }),
    scanArtifact() { throw Object.assign(new Error("blocked"), { needs: "maintainer", reasonClass: "forbidden_endpoint" }); },
  });
  await f.ctx.cmdCheck({ build: true, ref, json: true });
  assert.equal(f.events[0].gates.endpoints, "failed");
  assert.equal(f.events[0].gates.network, "not_run");
  assert.ok(!f.calls.includes("observe"));
  assert.equal(recorded, false);
});

test("poll and download share metadata but always check the registry clock first", async () => {
  const steps = [], files = [];
  let clocks = 0;
  const { ctx } = fixture({
    path, STATE: "state", progress: (step) => steps.push(step),
    clockProblem() { if (++clocks === 4) return "bad clock"; },
    dependencyAgeGate(base, next, { cacheFile, onProgress }) {
      files.push(cacheFile);
      onProgress?.({ completed: 1, total: 1, cached: 1 });
      return { ok: true };
    },
  });
  vm.runInContext(section("async function checkFloatingDependencies(", "/** Saves the last online"), ctx);
  const check = (opts) => ctx.checkFloatingDependencies(ref, sha, { text: "old", sha: previous }, opts);
  await check({});
  assert.deepEqual(steps, []);
  await check({ verifiedHead: previous });
  assert.deepEqual(steps, ["checking registry clock", "reading dependency lockfile", "verifying dependencies"]);
  await check({ noCache: true });
  await assert.rejects(check({ verifiedHead: previous }), { reasonClass: "clock_skew" });
  assert.deepEqual(files, ["state/dependency-metadata.json", "state/dependency-metadata.json", null]);
});

test("activation verifies a disposable copy, checks the original again and reports the action it took", async () => {
  const bypass = ["force", "no-cache", "soak-hours", "unpinned", "explicit", "unverified"];
  for (const mode of ["running", "stopped", "stage-only", "changed", "egress", "scan", "copy", "policy", ...bypass]) {
    const { ctx, calls } = fixture();
    const noop = () => {};
    const cached = !bypass.includes(mode);
    let running = mode === "running";
    let digest = "original";
    Object.assign(ctx, {
      USE_BUILDER: true, SHARED_STATE: "shared",
      policyDigest: () => mode === "policy" ? "changed" : "policy",
      compileSession({ download }) {
        assert.equal(download, true);
        return { request: "request", finish(report, gates) {
          assert.equal(report, "report");
          assert.equal(gates.network, "passed");
          calls.push("record");
        } };
      },
      OUT: "out", assertArtifactInDir(file, dir) { assert.equal(file, dir + "/app"); },
      runAsBuilder(args, { onEvent }) {
        assert.equal(args.includes("--check-only"), false);
        assert.equal(args.includes("--compile-request"), cached);
        if (cached) assert.equal(JSON.parse(args[args.indexOf("--compile-request") + 1]), "request");
        calls.push("build");
        onEvent({ type: "artifact", artifact: "out/app", skipped: [], compilation: "report" });
      },
      path, STATE: "state", nextBaselines: noop, emptyDrift: noop, upstreamWebUrl: noop, saveDriftReport: noop,
      platform: {
        stage: () => "original", serverOf: String, sign: (file) => calls.push("sign " + file),
        isRunning: () => { calls.push("running?"); return running; },
      },
      hashArtifact: (file) => { calls.push("hash " + file); return digest; },
      scanArtifact() {
        calls.push("scan");
        if (mode === "scan") throw new Error("blocked endpoint");
      },
      networkCheck(file) {
        calls.push("observe " + file);
        if (mode === "changed") digest = "changed";
        return { completed: true, screens: "passed", attempts: mode === "egress" ? [connect] : [] };
      },
      fs: {
        mkdtempSync: () => "scratch", chmodSync: noop, rmSync: (file) => calls.push("remove " + file),
        cpSync() { if (mode === "copy") throw new Error("secret-here"); },
      },
      hashLockfile: noop,
      keepPending: () => calls.push("stage"), install: () => calls.push("install"), clearFailure: noop,
      seedPricing: () => { running = !running; }, refreshProviders: noop,
    });
    vm.runInContext(section("async function buildUpstream(", "/** Repo HEAD commit"), ctx);
    vm.runInContext(section("async function inspectStaged(", "async function update(opts)"), ctx);
    const build = { sha, version: ref, policyHead: previous, policyDigest: "policy", explicitRef: mode === "explicit" };
    const run = ctx.buildStageVerifyAndActivate(build, {}, {
      json: true, "stage-only": mode === "stage-only", ...(cached ? {} : { [mode]: true }),
    }, { verifiedHead: mode === "unverified" ? null : previous });
    const beforeSign = ["build", "hash original", "scan"];
    if (mode !== "scan") {
      beforeSign.push("remove scratch/original");
      if (mode !== "copy") beforeSign.push("observe scratch/original");
      beforeSign.push("remove scratch");
    }
    if (mode === "scan" || mode === "copy") {
      await assert.rejects(run, (error) => {
        assert.equal(error.gates.typecheck, "passed");
        assert.equal(error.gates.endpoints, mode === "scan" ? "failed" : "passed");
        assert.equal(error.gates.network, mode === "scan" ? "not_run" : "failed");
        if (mode === "copy") assert.equal(error.reasonClass, "network_check_incomplete");
        assert.doesNotMatch(error.message, /secret-here/);
        return true;
      });
      assert.deepEqual(calls, [...beforeSign, "remove original"]);
      continue;
    }
    if (mode !== "egress") beforeSign.push("hash original");
    if (["changed", "egress", "policy"].includes(mode)) {
      await assert.rejects(run, { reasonClass: mode === "egress" ? "tripwire_egress" : "integrity_mismatch" });
      assert.deepEqual(calls, [...beforeSign, "remove original"]);
      continue;
    }
    const stage = mode === "running" || mode === "stage-only";
    assert.equal((await run).staged, stage);
    assert.deepEqual(calls, [...beforeSign, "sign original", "hash original", ...(mode === "stage-only" ? [] : ["running?"]), stage ? "stage" : "install", ...(cached ? ["record"] : [])]);
  }
});

test("drift retention scans once and keeps every file of the 20 most recently touched versions", () => {
  const capsule = "dr_" + "a".repeat(26) + ".json";
  const files = new Map([[capsule, 0], ["latest.json", 0], ["notes.txt", 0], ["1.review.json", 30], ["2.check.html", 2]]);
  for (let i = 1; i <= 20; i++) for (const ext of [".html", ".json"]) files.set(i + ext, i);
  let scans = 0, stats = 0;
  const ctx = fixture({
    path, DRIFT_DIR: ".", safeStem: String, renderDriftReport: String,
    fs: {
      mkdirSync() {}, writeFileSync: (name) => files.set(name, 31), copyFileSync: (_, name) => files.set(name, 31),
      readdirSync() { scans++; return [...files.keys()].map((name) => ({ name, isFile: () => true })); },
      statSync(name) { stats++; return { mtimeMs: files.get(name) }; },
      rmSync: (name) => files.delete(name),
    },
  }).ctx;
  vm.runInContext(section("function saveDriftReport(", "const labelsOf"), ctx);
  ctx.saveDriftReport({ version: "21" });
  assert.deepEqual([scans, stats], [1, 44]);
  assert.deepEqual([...files.keys()].filter((name) => name.startsWith("2.")), []);
  for (const name of [capsule, "latest.json", "1.html", "1.json", "1.review.json", "notes.txt", "latest.html", "21.html", "21.json"]) assert.ok(files.has(name), name);
});

test("floating selection shares the soaked list and verdict digest, retries on force and rejects a moved floor before recording it", async () => {
  const floor = { ref: "v0.1.17-nightly.20261214.6235", sha: previous };
  const pin = { version: 2, channels: { nightly: { mode: "floating", floor, soakHours: 9 } } };
  const observed = [], scans = [], checks = [];
  const options = { channel: "nightly", pin, digest: previous, pDigest: "policy", mayCheck: true };
  const verdicts = { [sha + ":" + previous.slice(0, 16)]: { ok: false, needs: "fix", message: "held" } };
  const { ctx } = fixture({
    soakHoursFor: () => 6, MAX_FALLBACK: 5, LEDGER: "", VERDICTS: "", DRIFT_DIR: ".", path, fs: { existsSync: () => false },
    unpinnedProblem, compareRefs, channelOfRef: () => "nightly", safeStem: String, readLedger: () => ({}),
    soakedTags: (_, { soakHours }) => { scans.push(soakHours); return [ref, floor.ref]; },
    revParse: (tag) => tag === ref ? sha : previous, checkLedgerCandidate: () => ({ ok: true }),
    recordObservedTag: (_, tag) => observed.push(tag.sha), saveSelection() {}, baselineLockfileFor() {},
    checkFloatingDependencies: () => ({ ok: true }), runCheck: (tag) => { checks.push(tag); return { ok: true }; },
    readPin: assert.fail, blacksandDigest: assert.fail, policyDigest: assert.fail, readJson: () => verdicts, writeJsonAtomic() {},
  });
  vm.runInContext([
    section("function target(", "/** Downloads the pricing"),
    section("async function chooseTarget(", "const heldLine"),
    section("function recordVerdict(", "/** Reads the SHA-keyed"),
  ].join("\n"), ctx);
  const fallback = await ctx.chooseTarget({}, {}, options);
  assert.equal(fallback.sha, previous);
  assert.deepEqual(scans, [9]);
  assert.deepEqual(checks, [floor.ref]);
  const retried = await ctx.chooseTarget({ force: true, "soak-hours": 0 }, {}, options);
  assert.equal(retried.sha, sha);
  assert.deepEqual(scans, [9, 0]);
  assert.deepEqual(checks, [floor.ref, ref]);
  ctx.soakedTags = () => [floor.ref];
  ctx.revParse = (tag) => tag === floor.ref ? sha : previous;
  observed.length = checks.length = 0;
  const moved = await ctx.chooseTarget({}, {}, options);
  assert.equal(moved.held[0].reasonClass, "tag_rewrite");
  assert.equal(moved.isFloorFallback, true);
  assert.equal(moved.sha, previous);
  assert.deepEqual([observed, checks], [[], []]);
});

test("one week away gives one review of the newest six-hour nightly, then one verified restart", async () => {
  const days = Array.from({ length: 8 }, (_, i) => ({
    ref: `v0.1.17-nightly.2026121${i}.62${10 + i}`, sha: String(i).repeat(40),
  }));
  const [current, , , , , clean, sixth, seventh] = days;
  const entry = { mode: "floating", floor: current };
  const pin = { version: 2, channels: { nightly: entry } };
  const ruleIds = ["desktop/day3", "server/day6", "web/day7"];
  const options = { channel: "nightly", pin, digest: previous, pDigest: "policy", mayCheck: true };
  const checks = [], reviews = [], installs = [], builds = [];
  const noop = () => {};
  let selection, pending = { ...clean, channel: "nightly", blacksand: previous };
  let blocked = true;
  let now = 7 * 86400 + 6 * 3600 - 1;
  const { ctx, capsules } = fixture({
    soakHoursFor: () => 6, MAX_FALLBACK: 5, LEDGER: "", VERDICTS: "verdicts", RECEIPT: "", LAST_FAILURE: "failed",
    DRIFT_DIR: ".", path, fs: { existsSync: () => false }, safeStem: String, compareRefs, channelOfRef: () => "nightly",
    mirrorTagTimes: () => days.map(({ ref }, i) => ({ tag: ref, time: i * 86400 })),
    revParse: (tag) => days.find((d) => d.ref === tag).sha, commitTime: Number,
    unpinnedProblem, readLedger: noop, checkLedgerCandidate: () => ({ ok: true }), recordObservedTag: noop,
    readSelection: () => selection, saveSelection: (value) => { selection = value; },
    readJson: (key) => key === "" ? current : {}, writeJsonAtomic: noop, localRuleIds: () => new Set(ruleIds),
    baselineLockfileFor: () => current, checkFloatingDependencies: (_tag, _sha, base) => {
      assert.equal(base.sha, current.sha);
      return { ok: true };
    },
    runCheck(tag) {
      checks.push(tag);
      return tag === seventh.ref && blocked
        ? { ok: false, needs: "fix", reasonClass: "strict_rule_drift", ruleIds, message: "moved" }
        : { ok: true };
    },
    authorizePolicy: () => ({ ok: true, entry, pin }), expectedBuild, isExpectedBuild, unexpectedBuildMessage,
    recordCapsuleAndNeeds: (review) => { reviews.push(review); return {}; },
    publishHostStatus: noop, clearNeedsState: noop, emitOsc7501: noop, refreshProviders: noop, heldLine: noop,
    readPending: () => pending, staleRulesProblem, pollOffer, readActivationReceipt: () => ({}),
    verifyActivationReceipt: () => ({ ok: true }), install: (_dir, build) => installs.push(build.sha),
    buildStageVerifyAndActivate: (build) => { builds.push(build.sha); pending = build; return { staged: true }; },
  });
  ctx.now = () => now * 1000;
  vm.runInContext([
    "Date.now = now;", soakedTags.toString(),
    section("function target(", "/** Downloads the pricing"),
    section("async function chooseTarget(", "const heldLine"),
    section("function recordVerdict(", "/** Reads the SHA-keyed"),
    section("function isPendingEligible(", "// --------------------------------------------------------------- commands"),
    section("async function update(opts)", "/**\n * Single owner command"),
    section("async function applyPending(", "async function cmdApply("),
  ].join("\n"), ctx);
  const offline = () => ctx.chooseTarget({}, current, { ...options, mayCheck: false });
  assert.equal((await ctx.chooseTarget({}, current, options)).sha, sixth.sha);
  now++;
  const expired = await offline();
  assert.equal(expired.sha, current.sha, "yesterday's selection expired");
  const rebuild = { ...pending, ...current, stagedAt: "today" };
  assert.equal(pollOffer({ current, target: expired, pending: rebuild, rules: previous }), null);
  await ctx.update({ channel: "nightly", force: true });
  assert.deepEqual(checks, [sixth.ref, seventh.ref]);
  assert.deepEqual(builds, [], "force must not rebuild the installed release while held");
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].toSha, seventh.sha);
  assert.equal(reviews[0].fallbackVersion, null);
  assert.deepEqual([...capsules[0].host.brokenRuleIds], ruleIds);
  const held = await offline();
  assert.equal(held.held.length, 1);
  assert.equal(pollOffer({ current, target: held, pending, rules: previous }), null);
  await assert.rejects(ctx.applyPending(), /no longer the selected release/);
  assert.deepEqual(installs, []);
  blocked = false;
  await ctx.update({ channel: "nightly", "expect-sha": seventh.sha });
  assert.deepEqual(builds, [seventh.sha]);
  assert.equal(pollOffer({ current, target: await offline(), pending, rules: previous }).staged, true);
  await ctx.applyPending({ sha: seventh.sha, blacksand: previous });
  assert.deepEqual(installs, [seventh.sha]);
  assert.deepEqual(checks, [sixth.ref, seventh.ref, seventh.ref]);

  // A later gate can still veto an otherwise clean source check.
  ctx.recordFailure = noop;
  ctx.buildStageVerifyAndActivate = () => { throw Object.assign(new Error("blocked"), {
    needs: "maintainer", reasonClass: "forbidden_endpoint",
  }); };
  await ctx.update({ channel: "nightly", force: true, json: true });
  assert.equal((await offline()).held[0].reasonClass, "forbidden_endpoint");
  await assert.rejects(ctx.applyPending(), /no longer the selected release/);
  assert.equal(installs.length, 1);
});
