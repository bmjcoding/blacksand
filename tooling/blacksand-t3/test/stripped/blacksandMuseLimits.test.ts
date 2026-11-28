// Copied to packages/provider-muse/src/server/ in a stripped upstream checkout and run there
// (rules provider/muse-usage-limits-file, provider/muse-usage-limits-adapter,
// provider/muse-usage-limits-driver, provider/muse-usage-limits-pool): Muse's usage/changed
// readings show as Session and Weekly limits, a status check keeps them, nothing shows before
// the first reading, and a spent Weekly blocks the Session.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type EnvironmentId,
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  type ServerProvider,
} from "@t3tools/contracts";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { MuseSettings } from "../settings.ts";
import { makeMuseAdapterV2, type MuseAdapterV2Options } from "./adapter.ts";
import { makeMuseLiveUsageLimits, museUsageToUpdate } from "./blacksandMuseLimits.ts";
import { MuseDriver } from "./driver.ts";
import type { MuseSubscriptionUsage } from "./protocol.ts";
import type { MuseSdkHost } from "./sdk.ts";
import { makePendingMuseProvider } from "./status.ts";

// The options the last makeMuseAdapterV2 call got: the driver's, in the driver test.
const driverAdapter = vi.hoisted(() => ({ options: undefined as MuseAdapterV2Options | undefined }));
vi.mock("./adapter.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./adapter.ts")>();
  return {
    ...original,
    makeMuseAdapterV2: (options: MuseAdapterV2Options) => {
      driverAdapter.options = options;
      return original.makeMuseAdapterV2(options);
    },
  };
});

const museSettings = Schema.decodeSync(MuseSettings)({ enabled: true });
const museSettingsAt = (binaryPath: string) => Schema.decodeSync(MuseSettings)({ enabled: true, binaryPath });
const INSTANCE_ID = ProviderInstanceId.make("muse");
// museStatus reports Muse 1.0.0, older than `muse usage` (blacksandMuseUsageCommand.test.ts),
// so these status checks read no limits of their own.
const NO_COMMAND = { binaryPath: "/nonexistent/muse", environment: {}, usageAccess: Effect.succeed(true) };

// The shape Muse sent T3 (usage/changed, 2026-11-08T00:13Z), with the tier made up.
const READING = {
  window: { usedPercent: 71, windowDurationMins: 300, resetsAtMs: 1794103133000 },
  weekly: { usedPercent: 56, resetsAtMs: 1794182400000 },
  tier: "tier-1",
  observedAtMs: 1794096782492,
} satisfies MuseSubscriptionUsage;
const SESSION = {
  id: "session",
  kind: "session",
  label: "Session",
  usedPercent: 71,
  resetsAt: "2026-11-08T01:58:53.000Z",
  windowDurationMins: 300,
} as const;
const WEEKLY = {
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 56,
  resetsAt: "2026-11-09T00:00:00.000Z",
  windowDurationMins: 7 * 24 * 60,
} as const;

const layer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer({ runBackgroundWork: true }).pipe(Layer.provide(NodeServices.layer)),
);

/** A Muse host that answers session/start and lets the test send host-wide notifications. */
function fakeMuseHost() {
  let notify: Parameters<MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let closes = 0;
  let sequence = 0;
  const respond = async (method: string, params: Record<string, unknown>) =>
    method === "session/start"
      ? { session: { sessionId: String(params.sessionId), modelId: null, activeTurnId: null }, history: { items: [] } }
      : {};
  const host: MuseSdkHost = {
    connection: {
      mintCommandId: () => `native-${++sequence}`,
      command: (method, params) => respond(method, params),
      request: (method, params = {}) => respond(method, params),
      onNotification: (handler) => {
        notify = handler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: new Promise(() => {}),
    },
    initializeResult: { grantedCapabilities: [] },
    exited: new Promise(() => {}),
    close: async () => {
      closes += 1;
    },
  } as MuseSdkHost;
  return {
    host,
    closes: () => closes,
    emit: (params: unknown) =>
      Effect.sync(() => notify({ jsonrpc: "2.0", method: "usage/changed", params } as never)),
  };
}

/** What Muse's status check returns, stamped as the driver does: a ready Muse with no usageLimits. */
const museStatus = (checkedAt: string) =>
  makePendingMuseProvider(museSettings).pipe(
    Effect.map(
      (pending): ServerProvider => ({
        ...pending,
        instanceId: INSTANCE_ID,
        driver: ProviderDriverKind.make("muse"),
        installed: true,
        version: "1.0.0",
        status: "ready",
        checkedAt,
        message: undefined,
      } as ServerProvider),
    ),
  );

/** Wires a Muse session to a managed snapshot the way the Muse driver does. */
const makeMuse = Effect.fnUntraced(function* () {
  const live = yield* makeMuseLiveUsageLimits(NO_COMMAND);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const checks = yield* Ref.make(0);
  const snapshot = yield* makeManagedServerProvider<{ readonly enabled: boolean }>({
    resolveMaintenance: () => Effect.die("unused"),
    getSettings: Effect.succeed({ enabled: true }),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => museStatus("2026-11-08T00:00:00.000Z"),
    checkProvider: Ref.updateAndGet(checks, (n) => n + 1).pipe(
      Effect.flatMap((n) => museStatus(`2026-11-08T00:0${n}:00.000Z`)),
      Effect.flatMap(live.withLatest),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
  });
  yield* snapshot.streamChanges.pipe(Stream.take(1), Stream.runDrain);
  const fake = fakeMuseHost();
  const applied = yield* Queue.unbounded<void>();
  const adapter = yield* makeMuseAdapterV2({
    instanceId: INSTANCE_ID,
    settings: museSettings,
    environment: { PATH: "/fake/bin" },
    createHost: async () => fake.host,
    onUsageLimits: (update) =>
      live.publish(snapshot.applyUsageLimits)(update).pipe(Effect.andThen(Queue.offer(applied, undefined))),
  });
  const runtime = yield* adapter.openSession({
    threadId: ThreadId.make("thread-muse-limits"),
    providerSessionId: ProviderSessionId.make("session-muse-limits"),
    modelSelection: { instanceId: INSTANCE_ID, model: "muse-model", options: [] },
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: null,
    }),
  });
  yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
  const read = (params: unknown) =>
    fake.emit(params).pipe(Effect.andThen(Queue.take(applied)), Effect.andThen(snapshot.getSnapshot));
  return { snapshot, fake, applied, checks, read };
});

const windowsOf = (provider: ServerProvider) => provider.usageLimits?.windows;
const limitsView = (provider: ServerProvider) => {
  const presentations = new Map([
    [
      "local" as EnvironmentId,
      { entry: { target: { label: "This Mac" } }, serverConfig: { providers: [provider] } },
    ],
  ]);
  return { accounts: collectLimitAccounts(presentations) };
};

describe("blacksand: Muse usage limits", () => {
  it.effect("a usage/changed reading shows Muse's Session and Weekly limits", () =>
    Effect.gen(function* () {
      const muse = yield* makeMuse();
      const published = yield* muse.read(READING);
      assert.deepStrictEqual(windowsOf(published), [SESSION, WEEKLY]);
      assert.isUndefined(published.usageLimits?.unavailable);
      // Stamped with when Muse took the reading, so it orders against `muse usage`'s.
      assert.strictEqual(published.usageLimits?.checkedAt, "2026-11-08T00:13:02.492Z");
      const view = limitsView(published);
      assert.deepStrictEqual(
        view.accounts.map((account) => [account.driver, account.limits.windows.map((window) => window.label)]),
        [["muse", ["Session", "Weekly"]]],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("a window length the wire can't carry is left out, and both rows still show", () =>
    Effect.gen(function* () {
      const muse = yield* makeMuse();
      const wire = (limits: ServerProvider["usageLimits"]) =>
        JSON.parse(Schema.encodeSync(Schema.fromJsonString(ServerProviderUsageLimits))(limits!)) as {
          readonly windows: ReadonlyArray<{ readonly id: string; readonly windowDurationMins?: number }>;
        };
      // Muse's own schema takes any positive finite length; the row takes whole minutes that fit an int.
      for (const windowDurationMins of [299.5, Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE]) {
        const published = yield* muse.read({ ...READING, window: { ...READING.window, windowDurationMins } });
        const { windowDurationMins: _length, ...session } = SESSION;
        assert.deepStrictEqual(windowsOf(published), [session, WEEKLY], String(windowDurationMins));
        assert.deepStrictEqual(wire(published.usageLimits).windows.map((window) => [window.id, window.windowDurationMins]), [["session", undefined], ["weekly", 7 * 24 * 60]]);
      }
      const whole = yield* muse.read(READING);
      assert.deepStrictEqual(wire(whole.usageLimits).windows.map((window) => [window.id, window.windowDurationMins]), [["session", 300], ["weekly", 7 * 24 * 60]]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("the 5-minute status check keeps the latest reading", () =>
    Effect.gen(function* () {
      const muse = yield* makeMuse();
      yield* muse.read(READING);
      const checked = yield* muse.snapshot.streamChanges.pipe(
        Stream.take(1),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 minutes");
      const after = Option.getOrThrow(yield* Fiber.join(checked));
      assert.strictEqual(yield* Ref.get(muse.checks), 2);
      assert.strictEqual(after.checkedAt, "2026-11-08T00:02:00.000Z");
      assert.deepStrictEqual(windowsOf(after), [SESSION, WEEKLY]);
      assert.isUndefined(after.usageLimits?.unavailable);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("a reset and a new reading replace the rows, and a status check keeps the newest", () =>
    Effect.gen(function* () {
      const muse = yield* makeMuse();
      yield* muse.read({ ...READING, window: { ...READING.window, usedPercent: 99, resetsAtMs: 1794084772000 } });
      const reset = yield* muse.read({ ...READING, window: { ...READING.window, usedPercent: 6 } });
      assert.deepStrictEqual(windowsOf(reset), [{ ...SESSION, usedPercent: 6 }, WEEKLY]);
      const next = yield* muse.read({ ...READING, weekly: { ...READING.weekly, usedPercent: 59 } });
      assert.deepStrictEqual(windowsOf(next), [SESSION, { ...WEEKLY, usedPercent: 59 }]);
      const checked = yield* muse.snapshot.streamChanges.pipe(
        Stream.take(1),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 minutes");
      const after = Option.getOrThrow(yield* Fiber.join(checked));
      assert.deepStrictEqual(windowsOf(after), [SESSION, { ...WEEKLY, usedPercent: 59 }]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("nothing shows before the first reading, through a status check", () =>
    Effect.gen(function* () {
      const muse = yield* makeMuse();
      const initial = yield* muse.snapshot.getSnapshot;
      assert.isUndefined(initial.usageLimits);
      assert.deepStrictEqual(limitsView(initial), { accounts: [] });
      const checked = yield* muse.snapshot.streamChanges.pipe(
        Stream.take(1),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 minutes");
      const after = Option.getOrThrow(yield* Fiber.join(checked));
      assert.strictEqual(yield* Ref.get(muse.checks), 2);
      assert.isUndefined(after.usageLimits);
      assert.deepStrictEqual(limitsView(after), { accounts: [] });
      const live = yield* makeMuseLiveUsageLimits(NO_COMMAND);
      const status = yield* museStatus("2026-11-08T00:00:00.000Z");
      assert.strictEqual(yield* live.withLatest(status), status);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("skips unreadable readings, still without ending the session", () =>
    Effect.gen(function* () {
      const muse = yield* makeMuse();
      yield* muse.fake.emit({ window: "not usage" });
      yield* muse.fake.emit({ ...READING, window: { ...READING.window, usedPercent: -1 } });
      yield* muse.fake.emit({ ...READING, weekly: { ...READING.weekly, resetsAtMs: 1e16 } });
      yield* muse.fake.emit({ ...READING, weekly: undefined });
      const published = yield* muse.read(READING);
      assert.strictEqual(yield* Queue.size(muse.applied), 0);
      assert.deepStrictEqual(windowsOf(published), [SESSION, WEEKLY]);
      assert.strictEqual(muse.fake.closes(), 0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it("caps Meta's percentages at 100 and leaves a part-minute window's length out", () => {
    const update = museUsageToUpdate({
      ...READING,
      window: { usedPercent: 103, windowDurationMins: 299.5, resetsAtMs: READING.window.resetsAtMs },
    });
    const { windowDurationMins: _length, ...session } = SESSION;
    assert.deepStrictEqual(update.windows, [{ ...session, usedPercent: 100 }, WEEKLY]);
    const weekly = museUsageToUpdate({ ...READING, weekly: { ...READING.weekly, usedPercent: 250 } });
    assert.strictEqual(weekly.windows[1]?.usedPercent, 100);
  });

  it("leaves out a window length too large for an int, and the rows still cross the wire", () => {
    for (const windowDurationMins of [Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE]) {
      const update = museUsageToUpdate({ ...READING, window: { ...READING.window, windowDurationMins } });
      assert.isUndefined(update.windows[0]?.windowDurationMins);
      assert.isTrue(Schema.is(ProviderUsageLimitsUpdate)(update));
      const wire = JSON.parse(
        Schema.encodeSync(Schema.fromJsonString(ServerProviderUsageLimits))({ ...update, checkedAt: "2026-11-08T00:13:03.000Z" }),
      ) as { windows: Array<{ id: string }> };
      assert.deepStrictEqual(wire.windows.map((window) => window.id), ["session", "weekly"]);
    }
  });

  it("a spent Weekly leaves the Session empty until the Weekly resets, as for Claude and Codex", () => {
    const checkedAt = "2026-11-08T00:13:03.000Z";
    const session = (weeklyUsed: number) => {
      const reading = { ...READING, window: { ...READING.window, usedPercent: 6 }, weekly: { ...READING.weekly, usedPercent: weeklyUsed } };
      const account = {
        key: "muse", driver: "muse", displayName: null, email: undefined, plan: undefined, accentColor: undefined,
        environments: [], sourceLabel: null, redeem: null, limits: { checkedAt, ...museUsageToUpdate(reading) },
      } as unknown as Parameters<typeof collectLimitPools>[0][number];
      const pool = collectLimitPools([account], Date.parse(checkedAt))[0];
      return pool?.windows.find((window) => window.kind === "session");
    };
    const blocked = session(100);
    assert.strictEqual(blocked?.remainingPercent, 0);
    assert.strictEqual(blocked?.resets[0]?.at, READING.weekly.resetsAtMs);
    // A fresh Weekly reading under 100 lifts it.
    assert.strictEqual(session(99)?.remainingPercent, 94);
  });

  it.effect("changes none of the caller's objects", () =>
    Effect.gen(function* () {
      const deepFreeze = <T>(value: T): T => {
        for (const child of Object.values(value as object)) {
          if (child && typeof child === "object") deepFreeze(child);
        }
        return Object.freeze(value);
      };
      const reading = deepFreeze(structuredClone(READING));
      const update = deepFreeze({ ...museUsageToUpdate(reading), checkedAt: "2026-11-08T00:13:03.000Z" });
      assert.deepStrictEqual(reading, READING);
      const live = yield* makeMuseLiveUsageLimits(NO_COMMAND);
      const seen: Array<Parameters<ManagedServerProvider["applyUsageLimits"]>[0]> = [];
      yield* live.publish((received) => Effect.sync(() => void seen.push(received)))(update);
      assert.strictEqual(seen[0], update);
      const status = deepFreeze(yield* museStatus("2026-11-08T00:20:00.000Z"));
      const carried = yield* live.withLatest(status);
      assert.notStrictEqual(carried, status);
      assert.isUndefined(status.usageLimits);
      assert.deepStrictEqual(carried.usageLimits?.windows, [SESSION, WEEKLY]);
      assert.deepStrictEqual({ ...carried, usageLimits: undefined }, { ...status, usageLimits: undefined });
    }).pipe(Effect.provide(layer)),
  );
});

const driverLayer = TestProviderHost.layer({ runBackgroundWork: true }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers),
  ),
  Layer.provideMerge(
    Layer.succeed(HttpClient.HttpClient, HttpClient.make(() => Effect.die("Muse must make no HTTP request"))),
  ),
);

/** Every process exits 1, so Muse's status check stops at `--version`, which it counts. */
function failingSpawner(versionChecks: { count: number }) {
  return ChildProcessSpawner.make((command) => {
    const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
    if (args.includes("--version")) versionChecks.count += 1;
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make("muse 1.0.0")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(driverLayer)("blacksand: Muse driver limits", (it) => {
  it.effect("the driver publishes Muse's readings, keeps them through its status check, and asks for no extra one", () => {
    const versionChecks = { count: 0 };
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3b-muse-limits-" }));
      const binaryPath = `${dir}/muse`;
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
      yield* fs.chmod(binaryPath, 0o755);
      const instance = yield* MuseDriver.create({
        instanceId: INSTANCE_ID,
        displayName: undefined,
        accentColor: undefined,
        environment: [],
        enabled: true,
        config: museSettingsAt(binaryPath),
      } as never);
      // No extra status check when a turn hits its limit: upstream's refreshUsage does nothing
      // (counted below).
      const refreshUsage = instance.snapshot.refreshUsage;
      assert.isDefined(refreshUsage);
      yield* refreshUsage!;
      yield* TestClock.adjust("1 second");
      assert.strictEqual(versionChecks.count, 1);
      assert.isUndefined((yield* instance.snapshot.getSnapshot).usageLimits);

      const onUsageLimits = driverAdapter.options?.onUsageLimits;
      assert.isFunction(onUsageLimits);
      yield* onUsageLimits!({ ...museUsageToUpdate(READING), checkedAt: "2026-11-08T00:13:03.000Z" });
      assert.deepStrictEqual(windowsOf(yield* instance.snapshot.getSnapshot), [SESSION, WEEKLY]);

      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(versionChecks.count, 2);
      assert.deepStrictEqual(windowsOf(yield* instance.snapshot.getSnapshot), [SESSION, WEEKLY]);
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSpawner(versionChecks)),
      Effect.scoped,
    );
  });
});
