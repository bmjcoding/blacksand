// node --test test/*.test.mjs: the slimmed strip rules fit upstream, stay strict
// when upstream moves, and enforce every privacy and execution barrier.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { checkSourceHosts } from "../lib/build.mjs";
import { featureIndex } from "../lib/features.mjs";
import { makeRules } from "../lib/rules.mjs";
import { applyRules, findAbsentViolations } from "../lib/strip-engine.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const index = featureIndex(rules);

function quiet(fn) {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

function apply(id, source) {
  const rule = byId.get(id);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-strip-rules-"));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rule.file)), { recursive: true });
    fs.writeFileSync(path.join(root, rule.file), source);
    const failures = quiet(() => applyRules(root, [rule]));
    return { out: fs.readFileSync(path.join(root, rule.file), "utf8"), failures };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const applies = (id, source) => {
  const { out, failures } = apply(id, source);
  assert.deepEqual(failures.map((failure) => failure.message), [], `${id} should apply`);
  return out;
};
const drifts = (id, source, pattern) => {
  const { failures } = apply(id, source);
  assert.equal(failures.length, 1, `${id} should stop`);
  if (pattern) assert.match(failures[0].message, pattern);
};

test("parallel packaging joins the monitor build before moving it into the copied resources", () => {
  const id = "build/parallel-monitor";
  const bundle = `  if (!options.skipBuild) {
    yield* Effect.log("[desktop-artifact] Building desktop/server/web artifacts...");
    yield* buildDesktopBundlesUnlocked(repoRoot, appVersion, options.verbose);
  }`;
  const stage = `  yield* stageResourceMonitor({
    repoRoot,
    stageResourcesDir,
    platform: options.platform,
    arch: options.arch,
    verbose: options.verbose,
  });`;
  const command = '  const spawnCommand = yield* resolveSpawnCommand("vp", ["run", "build:desktop"]);';
  const source = [command, bundle, "  yield* fs.copy(distDirs.desktopResources, stageResourcesDir);", stage].join("\n");
  const out = applies(id, source);
  assert.match(out, /yield\* Effect\.all\(\[[\s\S]*buildDesktopBundlesUnlocked[\s\S]*stageResourceMonitor[\s\S]*stageResourcesDir: monitorRoot[\s\S]*concurrency: 2/);
  assert.match(out, /fs\.copy\(distDirs\.desktopResources, stageResourcesDir\);[\s\S]*fs\.rename\(path\.join\(monitorRoot, "resource-monitor"\), monitorDestination\)/);
  assert.match(out, /joinOnly = desktopReady && process.env.BLACKSAND_T3_REUSE_SERVER === "1" && process.env.BLACKSAND_T3_REUSE_WEB === "1"/);
  assert.match(out, /joinOnly\s*\? yield\* resolveSpawnCommand\("node", \["apps\/server\/scripts\/cli.ts", "build", "--bundle-ready"\]/);
  assert.match(out, /desktopReady \? \["run", "--filter", "t3", "build"\] : \["run", "build:desktop"\]/);
  drifts(id, source.replace(command, ""));
  assert.equal(out.match(/stageResourceMonitor\(/g).length, 1);
  drifts(id, source + "\n" + stage);
  drifts(id, source.replace("buildDesktopBundlesUnlocked", "buildChanged"));
});

test("parallel tasks fall back together and always require fresh web and server outputs before the client copy", () => {
  const ids = ["targets", "desktop", "server", "client-copy", "monitor", "web"].map((part) => "build/parallel-" + part);
  for (const id of ids) {
    assert.equal(index.get(id), "parallel-build");
    const source = byId.get(id).edits.map((edit) => edit.find).join("\n");
    drifts(id, source + "\n" + source);
  }
  drifts(ids[0], '"build:desktop": "vp run --filter @t3tools/desktop build"');
  const task = applies(ids[2], `        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@t3tools/web#build"],
          cache: false,`);
  assert.match(task, /"blacksand-server": \{\s*command: "node --run build:bundle",\s*cache: false/);
  assert.match(task, /build --bundle-ready",\s*dependsOn: \[/);
  assert.match(task, /REUSE_WEB === "1" \? \[\] : \["@t3tools\/web#build"\]/);
  assert.match(task, /REUSE_SERVER === "1" \? \[\] : \["blacksand-server"\]/);
  const cli = applies(ids[3], byId.get(ids[3]).edits.map((edit) => edit.find).join("\n"));
  assert.match(cli, /bundleReady: Flag\.Boolean\("bundle-ready"\)\.pipe\(Flag\.withDefault\(false\)\)/);
  assert.match(cli, /if \(!config\.bundleReady\) yield\* runCommand/);
});

test("the web never looks up T3's npm releases through a server", () => {
  const source =
    "  return config.environment.capabilities.npmReleaseLookup === true\n" +
    "    ? null\n" +
    "    : new ServerNpmReleaseError({\n" +
    "        reason: msg(\n" +
    '          "This server does not support registry lookups. Update it before switching tracks.",\n' +
    "        ),\n" +
    "      });\n";
  const out = applies("web/no-npm-release-poll", source);
  assert.match(out, /return new ServerNpmReleaseError\(/);
  assert.doesNotMatch(out, /npmReleaseLookup/);
  drifts("web/no-npm-release-poll", source.replace("npmReleaseLookup", "releaseLookup"));
});

test("the server answers every npm release lookup itself, never with npm or the registry", () => {
  const source = 'import * as NpmRelease from "./cloud/npmRelease.ts";\nconst layer = live.pipe(\n).pipe(Layer.provide(NpmRelease.layer));\n';
  const out = applies("server/no-npm-release-lookup", source);
  assert.match(out, /Layer\.succeed\(\n\s+NpmRelease\.NpmRelease,/);
  assert.doesNotMatch(out, /Layer\.provide\(NpmRelease\.layer\)/);
  drifts("server/no-npm-release-lookup", source.replace("NpmRelease.layer", "NpmRelease.live"));
});

test("no GitHub star prompt, and no automatic GitHub check behind it", () => {
  const source = 'import { recordPromptSent } from "../GitHubStarPrompt";\nfunction send() {\n        void recordPromptSent(environmentId);\n}\n';
  const out = applies("web/no-github-star-check", source);
  assert.doesNotMatch(out, /recordPromptSent|GitHubStarPrompt/);
  drifts("web/no-github-star-check", source.replace("recordPromptSent(environmentId)", "recordPromptSent()"));
});

test("packages/tailscale never mutates Tailscale Serve configuration", () => {
  const source =
    'export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (input: {\n' +
    "  return yield* runTailscaleCommand(args, TAILSCALE_SERVE_TIMEOUT);\n" +
    "});\n" +
    "export const disableTailscaleServe = () => {\n" +
    "  return yield* runTailscaleCommand(\n" +
    "    tailscaleServeOffArgs({\n" +
    "      servePort: input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT,\n" +
    '      mount: input.mount ?? "/",\n' +
    "    })!,\n" +
    "    TAILSCALE_SERVE_TIMEOUT,\n" +
    "  );\n" +
    "};\n" +
    "export const disableTailscaleServeTcp = (servePort: number) =>\n" +
    "  runTailscaleCommand(tailscaleServeOffArgs({ servePort })!, TAILSCALE_SERVE_TIMEOUT);\n";
  const out = applies("server/no-tailscale-serve-config", source);
  assert.doesNotMatch(out, /runTailscaleCommand\(/);
  assert.match(out, /blacksandRefuseTailscaleServe/);
  assert.equal(index.get("server/no-tailscale-serve-config"), undefined);
});

test("only reviewed client story URLs get reserved names and the host scan still blocks changes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3-story-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const client = path.join(root, "packages/client-runtime");
  for (const dir of ["apps/web", "apps/server", "apps/desktop", "packages/client-runtime/src"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  const fixes = rules.filter((rule) => rule.id.startsWith("client/story-"));
  const strip = () => assert.deepEqual(quiet(() => applyRules(root, fixes)), []);
  strip(); // The signed floor predates these stories.
  const examples = {
    Authorization: ["http://100.101.102.90:3773", "ws://192.168.1.77:3773"],
    ConnectionLifecycle: ["http://192.168.1.50:3773", "http://100.101.102.50:3773"],
    Onboarding: ["http://192.168.1.40:3773", "ws://192.168.1.98:3773"],
    RpcSession: ["http://192.168.1.99:3773"],
    PullRequests: ["https://github.example.com/external/oss/pull/9"],
    PullRequestsHelper: ["https://github.example.com/acme/web/pull/1", "https://github.example.com/external/oss/pull/9"],
    ServerLifecycle: ["https://mcp.linear.app/v1", "https://mcp.linear.app/v2"],
  };
  fs.mkdirSync(path.join(client, "stories"));
  fs.mkdirSync(path.join(client, "testkit/story"), { recursive: true });
  const helper = path.join(client, "testkit/story/PullRequests.ts");
  const file = (name) => name === "PullRequestsHelper" ? helper : path.join(client, "stories", name + ".story.ts");
  for (const [name, urls] of Object.entries(examples)) fs.writeFileSync(file(name), JSON.stringify(urls));
  strip();
  for (const [name, urls] of Object.entries(examples)) {
    const expected = urls.map((url) => url.replace(new URL(url).hostname, new URL(url).hostname + ".invalid"));
    assert.deepEqual(JSON.parse(fs.readFileSync(file(name), "utf8")), expected);
  }
  assert.deepEqual(checkSourceHosts(root, new Set()), []);
  const changed = '"https://github.example.com/acme/web/pull/10"';
  fs.writeFileSync(helper, changed);
  fs.writeFileSync(file("PullRequests"), '"https://github.example.com/acme/web/pull/1"');
  fs.writeFileSync(file("ServerLifecycle"), '["https://mcp.linear.app/v3","https://other.dev/v1"]');
  fs.writeFileSync(file("Other"), '"https://github.example.com/external/oss/pull/9"');
  fs.writeFileSync(path.join(client, "src", "RpcSession.story.ts"), '"http://192.168.1.99:3773"');
  strip();
  assert.equal(fs.readFileSync(helper, "utf8"), changed);
  assert.equal(fs.readFileSync(file("PullRequests"), "utf8"), '"https://github.example.com/acme/web/pull/1"');
  assert.throws(() => checkSourceHosts(root, new Set()), (error) => {
    assert.equal(error.needs, "maintainer");
    assert.deepEqual(error.hosts.map(({ host }) => host), ["192.168.1.99", "github.example.com", "mcp.linear.app", "other.dev"]);
    return true;
  });
});

test("only the wire benchmark's mock tailnet endpoint gets a same-length reserved host", () => {
  const id = "server/wire-benchmark-tailnet-fixture";
  assert.equal(byId.get(id).file, "apps/server/benchmarks/WireTransferBenchmarkLayers.integration.ts");
  const fixture = '              { kind: "tailnet" as const, httpBaseUrl: "https://bench.ts.net/" },\n';
  const other = 'fetch("https://bench.ts.net/");\n';
  const out = applies(id, fixture + other);
  assert.equal(out, fixture.replace("bench.ts.net", "wire.invalid") + other);
  assert.equal(Buffer.byteLength(out), Buffer.byteLength(fixture + other));
  drifts(id, other);
  drifts(id, fixture + fixture);
  drifts(id, fixture.replace("bench.ts.net", "other.ts.net"));
});

test("stock release downloads and paginated lookups use only the disabled base URL", () => {
  const id = "shared/no-stock-releases";
  const source =
    "const CLI_RELEASE_DEFAULT_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;\n" +
    '  return `${(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL).replace(/\\/+$/, "")}/v${version}`;\n' +
    "  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=${pageSize}&page=${page}`;\n";
  const out = applies(id, source);
  assert.doesNotMatch(out, /github\.com|baseUrl\?\.trim/);
  assert.ok(out.includes('const CLI_RELEASE_DEFAULT_BASE_URL = "https://stock-releases-disabled-by-blacksand.invalid";'));
  assert.ok(out.includes("return `${CLI_RELEASE_DEFAULT_BASE_URL}/releases?per_page=${pageSize}&page=${page}`;"));
  drifts(id, source.replace("pageSize", "limit"));
});

test("the desktop omits both the Windows registry reader and its native runtime dependencies", () => {
  const reader = "desktop/no-windows-path-reader";
  const packages = "desktop/no-koffi-packages";
  assert.equal(index.get(reader), undefined);
  assert.equal(index.get(packages), undefined);
  const source = `import { WindowsPathRegistry, makeWindowsPathReader } from "@t3tools/shared/shell";
const layerDesktopShellEnvironment = DesktopShellEnvironment.layer.pipe(
  Layer.provide(
    Layer.succeed(
      WindowsPathRegistry,
      makeWindowsPathReader(() => import("koffi")),
    ),
  ),
);
`;
  assert.equal(applies(reader, source), "const layerDesktopShellEnvironment = DesktopShellEnvironment.layer;\n");
  drifts(reader, source.replace('import("koffi")', "loadNative()"));
  const deps = '  "ffi-rs",\n  "koffi",\n  "@koromix/",\n  "@yuuang/",\n';
  assert.equal(applies(packages, deps), '  "ffi-rs",\n  "@yuuang/",\n');
  drifts(packages, deps.replace("@koromix/", "@other/"));
});

test("desktop background polls cannot start builds, while explicit downloads remain", () => {
  const id = "desktop/updater-manual-checks-only";
  const source = `import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
  let previousInstallTarget: string | undefined;
    allowDowngrade: boolean,
  ) {
    const restoreDowngrade = yield* electronUpdater.allowDowngrade;
    if (allowDowngrade && !manualInstall) yield* electronUpdater.setAllowDowngrade(true);
    return yield* electronUpdater
      .checkForUpdates(manualInstall)
      .pipe(
      return yield* runUpdaterCheck(allowDowngrade).pipe(
      checkForUpdates("channel-change", "held")
    if (!(yield* checkForUpdates(poller))) return;
    const state = yield* Ref.get(updateStateRef);
    if (state.status === "available" && state.availableVersion !== previousInstallTarget) {
      yield* downloadAvailableUpdate(false);
    }
      // During the install grace period the old app may still be running.
      previousInstallTarget = Option.getOrUndefined(notAppliedInstall.version);
      const result = yield* downloadAvailableUpdate(true);
`;
  const out = applies(id, source);
  assert.match(out, /runUpdaterCheck\(allowDowngrade, reason\)/);
  assert.match(out, /checkForUpdates\(poller\)/);
  assert.match(out, /downloadAvailableUpdate\(true\)/);
  assert.doesNotMatch(out, /previousInstallTarget|downloadAvailableUpdate\(false\)/);
  drifts(id, source.replace("downloadAvailableUpdate(false)", "downloadAvailableUpdate(true)"));
});

test("stock runtime installers, updaters, launchers and service installs fail closed", () => {
  const pinned =
    "  override get message(): string {\n    return this.exitCode === undefined\n      ? `Pinned runtime install failed while ${this.step}.`\n" +
    "  input: PinnedRuntimeInstallInput,\n) {\n  const { fs } = input;\n  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);\n";
  assert.match(applies("server/no-stock-runtime", pinned), /step: "blacksand"/);

  const launcher = "export class Launcher {\n  readonly #baseDir: string;\n    } = {},\n  ) {\n    this.#baseDir = baseDir;\nexport async function main(options: LauncherOptions = {}): Promise<void> {\n";
  assert.equal(applies("server/no-stock-service-launcher", launcher).match(/refuseStockRuntime\(\);/g).length, 2);

  const cliUpdate = "    Effect.gen(function* () {\n      const logLevel = yield* GlobalFlag.LogLevel;\n      const config = yield* resolveCliAuthConfig(flags, logLevel);\n      return yield* runUpdate({\n";
  assert.match(applies("server/no-stock-update-cli", cliUpdate), /new CliUpdateError/);

  const boot = '    return "Could not set up the T3 Code background service.";\n  }) {\n    let manager = yield* requireManager;\n';
  assert.match(applies("server/no-stock-service-install", boot), /new BootServiceInstallError\(\{ cause: "blacksand" \}\)/);
});

test("T3 Connect reachability reaches nothing: no tunnel probe, no public DNS", () => {
  const source =
    'const PUBLIC_DNS_OVER_HTTPS = "https://1.1.1.1/dns-query";\n' +
    "    const managedTunnelConfigured = Option.isSome(\n" +
    "      yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG).pipe(Effect.orElseSucceed(Option.none)),\n" +
    "    );\n";
  const out = applies("server/connect-reachability-off", source);
  assert.doesNotMatch(out, /1\.1\.1\.1/);
  assert.match(out, /const managedTunnelConfigured = false as boolean;/);
});

test("opening a managed provider's setup looks nothing up in the background", () => {
  const source =
    "        Effect.tap(({ route }) =>\n" +
    "          settings.getSettings.pipe(\n" +
    "            Effect.flatMap((current) =>\n" +
    "              current.enableProviderUpdateChecks\n" +
    "                ? Effect.forkDetach(route.checkForUpdate)\n" +
    "                : Effect.void,\n" +
    "            ),\n" +
    "            Effect.ignore,\n" +
    "          ),\n" +
    "        ),\n";
  assert.equal(applies("provider/managed-install-on-demand", source), "");
});

test("device tools are disabled both locally and over SSH", () => {
  assert.match(applies("server/device-tools-disabled", "  if (yield* isInstalled(fs, paths, spec.version)) return paths;\n"), /DeviceToolchainInstallError/);
  assert.match(applies("server/device-tools-ssh-disabled", "async function install(name, version, entry) {\n"), /throw new Error\("Device tools are disabled/);
});

test("absent guards catch Google internal API, non-true agy autoupdate, and analytics sign-in reads", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-absent-"));
  try {
    fs.mkdirSync(path.join(root, "apps/server/src/provider"), { recursive: true });
    fs.mkdirSync(path.join(root, "apps/server/src/telemetry"), { recursive: true });
    fs.mkdirSync(path.join(root, "packages/shared/src"), { recursive: true });
    fs.writeFileSync(path.join(root, "apps/server/src/provider/bad.ts"), 'const u = "https://cloudcode-pa.googleapis.com/v1internal";\nconst env = { AGY_CLI_DISABLE_AUTO_UPDATE: "1" };\n');
    fs.writeFileSync(path.join(root, "apps/server/src/telemetry/bad.ts"), 'const p = ".credentials.json";\n');
    assert.ok(findAbsentViolations(root, byId.get("provider/antigravity-limits-none-left")).length > 0);
    assert.ok(findAbsentViolations(root, byId.get("provider/antigravity-autoupdate-none-left")).length > 0);
    assert.ok(findAbsentViolations(root, byId.get("server/analytics-owner-read-none-left")).length > 0);
    // Clearing AGY_CLI_DISABLE_AUTO_UPDATE to undefined for explicit `agy update` is allowed.
    fs.writeFileSync(path.join(root, "apps/server/src/provider/bad.ts"), 'const env = { AGY_CLI_DISABLE_AUTO_UPDATE: undefined };\nconst ok = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };\n');
    assert.deepEqual(findAbsentViolations(root, byId.get("provider/antigravity-autoupdate-none-left")), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("download progress carries the step through IPC and broadcasts the first five percent", () => {
  for (const [part, expected] of [["contracts", /blacksandStep: Schema/], ["desktop", /blacksandStep: progress.step/], ["web", /buildProgress \?\?/]]) {
    const id = part + "/download-progress";
    const source = byId.get(id).edits.map((edit) => edit.find).join("\n");
    assert.match(applies(id, source), expected);
    drifts(id, source + source);
    drifts(id, source.slice(5));
  }
  const broadcast = new Function("currentPercent", "nextPercent", byId.get("desktop/download-progress").edits[1].replace);
  assert.ok(broadcast(0, 5));
  assert.ok(broadcast(5, 6));
  assert.ok(!broadcast(5, 5.5));
});
