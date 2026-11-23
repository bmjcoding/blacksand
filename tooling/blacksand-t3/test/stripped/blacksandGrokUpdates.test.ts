// Copied to apps/server/src/provider/ in a stripped upstream checkout and run there
// (rules provider/grok-native-updates, provider/grok-npm-updates,
// provider/updates-exact-version, provider/release-age-file): what Update all runs for each
// kind of Grok install, through upstream's Grok driver and update runner. Since the provider lane
// a build Grok's own installer downloaded has no pinned version (no pin names Grok's own builds),
// so Update now runs nothing and nothing asks Grok's channel; an npm or pnpm global install goes
// through npm or pnpm, to the version this build pins for @xai-official/grok (here it follows
// the npm document below, as the evaluator would have proposed it); any other gets Update to
// latest only.
// Install fixtures are real files, and npm's publish times real dates:
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
// @effect-diagnostics globalDateInEffect:off
// @effect-diagnostics multipleEffectProvide:off
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider, type ServerProviderUpdateState } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { BLACKSAND_PROVIDER_PINS, newestSettledVersion } from "@t3tools/provider-core/server/blacksandReleaseAge";
import {
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { GrokDriver } from "@t3tools/provider-grok/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";

// The provider installation gate upstream's runner and sessions wait on.
const installationGate = ProviderInstallationGate.layer;

// Ages are in thirds of the 24-hour minimum (8 hours each): 3 is exactly old enough.
const DAY = 28_800_000;
const CHANNEL = "https://x.ai/cli/stable";
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
/** npm's document for @xai-official/grok: 1.0.9 is the latest tag, a day old; 1.0.8 is 4 days old. */
const NPM = {
  "dist-tags": { latest: "1.0.9" },
  versions: { "1.0.8": { name: "@xai-official/grok", version: "1.0.8" }, "1.0.9": { name: "@xai-official/grok", version: "1.0.9" } },
  time: { "1.0.8": ago(4), "1.0.9": ago(1) },
};

// The build's pin for @xai-official/grok (the provider lane), as the evaluator would propose it from NPM.
Object.defineProperty(BLACKSAND_PROVIDER_PINS, "@xai-official/grok", { configurable: true, enumerable: true, get: () => newestSettledVersion(NPM) ?? undefined });

type Spawned = { readonly command: string; readonly args: ReadonlyArray<string>; readonly env: NodeJS.ProcessEnv | undefined };

const handle = () =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
/** Answers every probe (`pnpm --version`) with nothing. */
const silent = ChildProcessSpawner.make(() => Effect.succeed(handle()));

/** What Grok's channel answers, and every request it got. */
const channel = { answer: (): Response => new Response("1.0.9\n"), asked: [] as Array<string> };
const channelClient = HttpClient.make((request) =>
  Effect.sync(() => (channel.asked.push(request.url), HttpClientResponse.fromWeb(request, channel.answer()))),
);

const layer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers)),
  Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, channelClient)),
);

/**
 * Update all for one Grok install, through upstream's runner: what it asked npm, what it
 * spawned, its states. The capabilities come from the real Grok driver.
 */
const run = (maintenance: ProviderMaintenanceCapabilities) => {
  const spawned: Array<Spawned> = [];
  const states: Array<ServerProviderUpdateState> = [];
  const asked: Array<string> = [];
  const instanceId = ProviderInstanceId.make("grok");
  const provider: ServerProvider = {
    instanceId,
    driver: maintenance.provider,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const providers = Effect.succeed([provider]);
  const registry: ProviderRegistry.ProviderRegistry["Service"] = {
    getProviders: providers,
    refresh: () => providers,
    refreshInstance: () => providers,
    reloadSecretsAndRefresh: () => providers,
    refreshAfterUpdate: () => Effect.succeed([{ ...provider, version: "1.0.8" }]),
    refreshWorkspaceSnapshot: () => providers,
    invalidateModelCaches: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(maintenance),
    setProviderMaintenanceActionState: (input) => Effect.sync(() => (input.state && states.push(input.state), [provider])),
    streamChanges: Stream.empty,
  };
  const manifest: ModelManifest.ModelManifestData = {
    version: 1,
    currentModels: {},
    compatibility: [{ driver: maintenance.provider, t3CodeRange: ">=0.0.42", ranges: [] }],
  };
  const spawner = ChildProcessSpawner.make((command) => {
    const child = command as unknown as Spawned & { readonly options: { readonly env?: NodeJS.ProcessEnv } };
    spawned.push({ command: child.command, args: child.args, env: child.options.env });
    return Effect.succeed(handle());
  });
  const npm = HttpClient.make((request) =>
    Effect.sync(() => (asked.push(request.url), HttpClientResponse.fromWeb(request, Response.json(NPM)))),
  );
  return Effect.gen(function* () {
    const runner = yield* Effect.service(ProviderMaintenanceRunner.ProviderMaintenanceRunner);
    yield* Effect.exit(runner.updateProvider({ provider: maintenance.provider, instanceId }));
    return { spawned, asked, last: states.at(-1) };
  }).pipe(
    Effect.provide(
      ProviderMaintenanceRunner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
            Layer.succeed(ModelManifest.ModelManifest, {
              current: Effect.succeed(manifest),
              refresh: Effect.succeed(manifest),
              forceRefresh: Effect.succeed(manifest),
              refreshInBackground: Effect.void,
            }),
            ProviderLatestVersions.layer,
            installationGate,
          ),
        ),
      ),
    ),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HttpClient.HttpClient, npm),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
};

it.layer(layer)("blacksand: Update all for each kind of Grok install", (it) => {
  /** A Grok install whose executable is `relative`, linked from `link` when given, and the real Grok driver's capabilities for it. */
  const grokAt = (relative: string, link?: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3b-grok-" }));
      const file = NodePath.join(root, relative);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
      const binaryPath = link ? NodePath.join(root, link) : file;
      if (link) {
        NodeFS.mkdirSync(NodePath.dirname(binaryPath), { recursive: true });
        NodeFS.symlinkSync(file, binaryPath);
      }
      // No pnpm or npm on PATH: every version comes from the registry or Grok's channel.
      const empty = yield* fs.makeTempDirectoryScoped({ prefix: "t3b-grok-path-" });
      const instance = yield* GrokDriver.create({
        instanceId: ProviderInstanceId.make("grok"),
        displayName: "Grok",
        enabled: false,
        environment: [{ name: "PATH", value: empty, sensitive: false }],
        config: { ...GrokDriver.defaultConfig(), binaryPath },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, silent));
      const host = yield* ProviderHost.ProviderHost;
      return {
        binaryPath,
        maintenance: yield* instance.snapshot.resolveMaintenance({ fresh: true }),
        record: NodePath.join(host.paths.stateDir, "blacksand-first-seen.json"),
      };
    });
  const native = grokAt(".grok/downloads/grok-1.0.0-macos-aarch64", ".grok/bin/grok");
  const firstSeen = (record: string, seen: Record<string, number>) => NodeFS.writeFileSync(record, JSON.stringify({ [CHANNEL]: seen }));
  /** A fresh channel, no first-seen record, and the clock at now, which it returns. */
  const reset = Effect.gen(function* () {
    channel.answer = () => new Response("1.0.9\n");
    channel.asked.length = 0;
    NodeFS.rmSync(NodePath.join((yield* ProviderHost.ProviderHost).paths.stateDir, "blacksand-first-seen.json"), { force: true });
    const now = Date.now();
    yield* TestClock.setTime(now);
    return now;
  });

  // Since the provider lane a native Grok build has no version: no pin names Grok's own builds
  // (blacksandReleaseAge.ts pinnedProviderVersion), and nothing asks Grok's channel. Update now
  // runs nothing and says why; Update to latest still runs `grok update`.
  it.effect("a build Grok's installer downloaded has no pinned version: Update now runs nothing, asks no channel, and says why", () =>
    Effect.gen(function* () {
      const now = yield* reset;
      const { maintenance, record } = yield* native;
      assert.strictEqual(maintenance.update?.lockKey, "grok-native");
      firstSeen(record, { "1.0.8": now - 4 * DAY });
      const given = JSON.stringify(maintenance.update?.env);
      const { spawned, asked, last } = yield* run(maintenance);
      assert.deepStrictEqual(spawned, []);
      assert.strictEqual(last?.message, "T3 Code (blacksand) has no version pin.json pins for this install to take (the provider lane; its releases wait 24 hours). Use Update to latest to run its own update now.");
      // Neither Grok's channel nor npm is asked, and the caller's environment is untouched.
      assert.deepStrictEqual(asked, []);
      assert.deepStrictEqual(channel.asked, []);
      assert.strictEqual(JSON.stringify(maintenance.update?.env), given);
      // Its Update to latest is Grok's own `grok update`.
      assert.deepStrictEqual(maintenance.latestUpdate?.args, ["update"]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs nothing however long ago a version was first seen on Grok's channel", () =>
    Effect.gen(function* () {
      yield* reset;
      const { maintenance } = yield* native;
      for (const wait of [0, 3 * DAY - 1, 1, 30 * DAY]) {
        yield* TestClock.adjust(wait);
        const { spawned, last } = yield* run(maintenance);
        assert.deepStrictEqual(spawned, []);
        assert.strictEqual(last?.message, "T3 Code (blacksand) has no version pin.json pins for this install to take (the provider lane; its releases wait 24 hours). Use Update to latest to run its own update now.");
      }
      assert.deepStrictEqual(channel.asked, []);
    }).pipe(Effect.scoped),
  );

  it.effect("runs nothing, and asks nothing, whatever Grok's channel would answer", () =>
    Effect.gen(function* () {
      const now = yield* reset;
      const { maintenance, record } = yield* native;
      firstSeen(record, { "1.0.8": now - 4 * DAY });
      for (const answer of [() => new Response("1.0.9", { status: 503 }), () => new Response("latest"), () => new Response(""), () => new Response("1.0.8\n")]) {
        channel.answer = answer;
        const { spawned, asked, last } = yield* run(maintenance);
        assert.deepStrictEqual(spawned, []);
        assert.deepStrictEqual(asked, []);
        assert.strictEqual(last?.message, "T3 Code (blacksand) has no version pin.json pins for this install to take (the provider lane; its releases wait 24 hours). Use Update to latest to run its own update now.");
      }
      assert.deepStrictEqual(channel.asked, []);
    }).pipe(Effect.scoped),
  );

  it.effect("without the driver's check on Grok's channel, a native install has no version, never npm's", () =>
    Effect.gen(function* () {
      yield* reset;
      const { maintenance } = yield* native;
      const { lookupLatestVersion: _lookup, latestVersionCacheKey: _key, latestVersion: _version, ...upstream } = maintenance;
      const resolved = yield* resolveProviderMaintenanceCapabilitiesEffect({ resolve: () => Effect.succeed(upstream) });
      assert.strictEqual(resolved.update?.lockKey, "grok-native");
      assert.strictEqual(resolved.latestVersion, null);
      const { spawned, asked } = yield* run(resolved);
      assert.deepStrictEqual(spawned, []);
      assert.deepStrictEqual(asked, []);
    }).pipe(Effect.scoped),
  );

  it.effect("npm and pnpm global installs update through npm and pnpm, exactly the pinned version", () =>
    Effect.gen(function* () {
      yield* reset;
      const npm = yield* grokAt("lib/node_modules/@xai-official/grok/bin/grok", "bin/grok");
      const pnpm = yield* grokAt("pnpm/global/5/node_modules/@xai-official/grok/bin/grok");
      assert.match(npm.maintenance.update?.lockKey ?? "", /^npm-global:/);
      assert.strictEqual(pnpm.maintenance.update?.lockKey, "pnpm-global");
      const npmRun = yield* run(npm.maintenance);
      assert.deepStrictEqual(npmRun.spawned.map((call) => call.command), ["npm"]);
      assert.include(npmRun.spawned[0]!.args, "@xai-official/grok@1.0.8");
      assert.include(npmRun.spawned[0]!.args, "--allow-scripts=@xai-official/grok");
      assert.ok(npmRun.spawned[0]!.args.some((arg) => /^--before=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(arg)));
      const pnpmRun = yield* run(pnpm.maintenance);
      assert.deepStrictEqual(pnpmRun.spawned.map((call) => call.command), ["pnpm"]);
      assert.includeMembers([...pnpmRun.spawned[0]!.args], ["@xai-official/grok@1.0.8", "--config.minimum-release-age=1440", "--config.minimum-release-age-strict=true"]);
      assert.deepStrictEqual(channel.asked, []);
    }).pipe(Effect.scoped),
  );

  it.effect("any other Grok install gets no gated update, showing `grok update` and why", () =>
    Effect.gen(function* () {
      yield* reset;
      for (const relative of ["tools/grok", ".grok/downloads/grok-latest", "Downloads/grok-1.0.0-macos-aarch64"]) {
        const { binaryPath, maintenance } = yield* grokAt(relative);
        assert.strictEqual(maintenance.update, null, relative);
        assert.strictEqual(maintenance.manualCommand, `${binaryPath} update`);
        assert.strictEqual(
          maintenance.manualReason,
          `T3 Code (blacksand) doesn't run \`${binaryPath} update\` by itself: it can't install a specific version, so it can't install the version pin.json pins. Use Update to latest to run it now. To have it updated to the pinned version automatically, install it with npm or pnpm instead.`,
        );
        const { spawned } = yield* run(maintenance);
        assert.deepStrictEqual(spawned, [], relative);
      }
      assert.deepStrictEqual(channel.asked, []);
    }).pipe(Effect.scoped),
  );
});
