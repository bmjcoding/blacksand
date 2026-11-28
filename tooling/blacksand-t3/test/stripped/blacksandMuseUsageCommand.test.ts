// Copied to packages/provider-muse/src/server/ in a stripped upstream checkout and run there
// (rules provider/muse-usage-limits-file, provider/muse-usage-limits-driver,
// provider/muse-usage-limits-adapter): Muse's status check reads `muse usage --json` on
// Muse 1.4.13 and later, so Session and Weekly show without a turn; a reading it can't
// trust shows nothing; the command runs with Muse's login and no updates or telemetry,
// and is bounded; and the newer of it and a session's reading wins.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { MuseSettings } from "../settings.ts";
import {
  hasMuseUsageCommand,
  makeMuseLiveUsageLimits,
  museUsageToUpdate,
  MUSE_USAGE_TIMEOUT_MS,
  readMuseUsage,
} from "./blacksandMuseLimits.ts";
import { MuseDriver } from "./driver.ts";
import { makePendingMuseProvider } from "./status.ts";

const INSTANCE_ID = ProviderInstanceId.make("muse");
const museSettings = Schema.decodeSync(MuseSettings)({ enabled: true });
const museSettingsAt = (binaryPath: string) => Schema.decodeSync(MuseSettings)({ enabled: true, binaryPath });
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

// What `muse usage --json` printed (Muse 1.4.14-R7309.1, 2026-11-09T19:17Z).
const GOOD =
  '{"schemaVersion":1,"allowance":{"tier":"Muse Code Power Usage","window":{"usedPercent":46,"resetsAtMs":1794259473000},"weekly":{"usedPercent":42,"resetsAtMs":1794787200000},"asOfMs":1794251855561,"source":"mint"},"reason":null,"hint":null}\n';
const good = JSON.parse(GOOD) as {
  schemaVersion: number;
  allowance: Record<string, unknown> & { window: Record<string, unknown>; weekly: Record<string, unknown> };
};
const withAllowance = (allowance: unknown) => JSON.stringify({ ...good, allowance });
/** What GOOD shows: no Session length (the command gives none), and the time Muse took it. */
const PROBED = {
  checkedAt: "2026-11-09T19:17:35.561Z",
  windows: [
    { id: "session", kind: "session", label: "Session", usedPercent: 46, resetsAt: "2026-11-09T21:24:33.000Z" },
    {
      id: "weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 42,
      resetsAt: "2026-11-16T00:00:00.000Z",
      windowDurationMins: 7 * 24 * 60,
    },
  ],
} as const;

/** Output that must show no limits, and claim nothing. */
const UNTRUSTED: ReadonlyArray<readonly [string, string, number?]> = [
  ["no usage from Meta", withAllowance(null).replace('"reason":null', '"reason":"server_sent_no_usage"')],
  ["no Session yet", withAllowance({ ...good.allowance, window: null })],
  ["no Session field", withAllowance({ ...good.allowance, window: undefined })],
  ["no Weekly", withAllowance({ ...good.allowance, weekly: null })],
  ["no time", withAllowance({ ...good.allowance, asOfMs: undefined })],
  ["schema 2", JSON.stringify({ ...good, schemaVersion: 2 })],
  ["no schema", JSON.stringify({ ...good, schemaVersion: undefined })],
  ["garbage", "Muse Code Power Usage: 46% used\n"],
  ["nothing", ""],
  ["a negative percentage", withAllowance({ ...good.allowance, window: { ...good.allowance.window, usedPercent: -1 } })],
  ["a time no Date holds", withAllowance({ ...good.allowance, asOfMs: 1e16 })],
  ["a percentage as text", withAllowance({ ...good.allowance, weekly: { ...good.allowance.weekly, usedPercent: "42" } })],
  ["a failed run", GOOD, 1],
  // Valid JSON cut off at the 64 KiB cap, with junk after it: the whole output isn't JSON.
  ["output past the cap", GOOD.trim().padEnd(64 * 1024, " ") + "THIS IS NOT JSON"],
];

/**
 * A fake `muse` in a scoped temp dir: `--version` prints `version`, `serve` exits 1 (no
 * model catalog), and `usage` records its environment and prints `stdout` with exit
 * `code`, or with `hang`, ignores SIGTERM and never exits. Every call's argv is logged.
 */
const fakeMuse = Effect.fnUntraced(function* (setup: { readonly version?: string; readonly stdout?: string }) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3b-muse-usage-" }));
  const binaryPath = `${dir}/muse`;
  yield* fs.writeFileString(
    binaryPath,
    [
      "#!/bin/sh",
      'dir=$(dirname "$0")',
      'printf "%s\\n" "$*" >> "$dir/calls"',
      'case "$1" in',
      '  --version) echo "muse $(cat "$dir/version")"; exit 0 ;;',
      "  serve) exit 1 ;;",
      "  usage)",
      '    env > "$dir/env"',
      '    if [ -f "$dir/hang" ]; then trap "" TERM; echo $$ > "$dir/pid"; while :; do sleep 1; done; fi',
      '    cat "$dir/stdout"; exit "$(cat "$dir/code")" ;;',
      "esac",
      "exit 2",
      "",
    ].join("\n"),
  );
  yield* fs.chmod(binaryPath, 0o755);
  const write = (name: string, text: string) => fs.writeFileString(`${dir}/${name}`, text);
  yield* write("version", setup.version ?? "1.4.14-R7309.1");
  yield* write("stdout", setup.stdout ?? GOOD);
  yield* write("code", "0");
  const read = (name: string) => fs.readFileString(`${dir}/${name}`).pipe(Effect.orElseSucceed(() => ""));
  return {
    binaryPath,
    write,
    hang: write("hang", ""),
    calls: read("calls").pipe(Effect.map((text) => text.split("\n").filter(Boolean))),
    env: read("env").pipe(
      Effect.map((text) => new Map(text.split("\n").filter(Boolean).map((line) => [line.split("=")[0]!, line.slice(line.indexOf("=") + 1)]))),
    ),
    pid: read("pid").pipe(Effect.map((text) => Number(text.trim()) || undefined)),
  };
});

const INSTANCE_ENV = {
  PATH: "/usr/bin:/bin",
  META_API_KEY: "key-from-the-host",
  meta_api_key: "key-in-lower-case",
  MUSE_NO_AUTO_UPDATE: "0",
  MUSE_LAUNCHER_INSTALL: "1",
  TBH_DISABLE_TELEMETRY: "0",
  DO_NOT_TRACK: "0",
  INSTANCE_SETTING: "kept",
};

/** Real time, not the test clock's: processes run in real time. */
const realNow = TestClock.withLive(Clock.currentTimeMillis);
const realSleep = (ms: number) => TestClock.withLive(Effect.sleep(ms));
const until = <A, E, R>(label: string, read: Effect.Effect<A, E, R>, done: (value: A) => boolean, ms = 20_000) =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + ms;
    for (;;) {
      const value = yield* read;
      if (done(value)) return value;
      if ((yield* realNow) > deadline) return assert.fail(`timed out waiting for ${label}`);
      yield* realSleep(25);
    }
  });
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A ready Muse status, stamped as the driver stamps it. */
const museStatus = (version: string, checkedAt = "2026-11-09T19:20:00.000Z") =>
  makePendingMuseProvider(museSettings).pipe(
    Effect.map(
      (pending): ServerProvider =>
        ({
          ...pending,
          instanceId: INSTANCE_ID,
          driver: ProviderDriverKind.make("muse"),
          installed: true,
          version,
          status: "ready",
          checkedAt,
          message: undefined,
        }) as ServerProvider,
    ),
  );

const limitsView = (provider: ServerProvider) => {
  const presentations = new Map([
    ["local" as EnvironmentId, { entry: { target: { label: "This Mac" } }, serverConfig: { providers: [provider] } }],
  ]);
  return { accounts: collectLimitAccounts(presentations) };
};

const layer = Layer.mergeAll(
  NodeServices.layer,
  TestProviderHost.layer({ runBackgroundWork: true }).pipe(Layer.provide(NodeServices.layer)),
);

describe("blacksand: Muse's usage command", () => {
  it.effect("shows Session and Weekly from `muse usage --json` alone, with no turn", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      const live = yield* makeMuseLiveUsageLimits({ binaryPath: muse.binaryPath, environment: INSTANCE_ENV, usageAccess: Effect.succeed(true) });
      const checked = yield* live.withLatest(yield* museStatus("1.4.14-R7309.1"));
      assert.deepStrictEqual(checked.usageLimits, PROBED);
      const view = limitsView(checked);
      assert.deepStrictEqual(
        view.accounts.map((account) => [account.driver, account.limits.windows.map((w) => [w.label, w.usedPercent])]),
        [["muse", [["Session", 46], ["Weekly", 42]]]],
      );
      // One run, of exactly `usage --json`: nothing that sends a prompt or starts a session.
      assert.deepStrictEqual(yield* muse.calls, ["usage --json"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("runs only with the instance's usage access; before it, Limits asks for access and a session's reading still shows", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      let allowed = false;
      const live = yield* makeMuseLiveUsageLimits({
        binaryPath: muse.binaryPath,
        environment: INSTANCE_ENV,
        usageAccess: Effect.sync(() => allowed),
      });
      const asked = yield* live.withLatest(yield* museStatus("1.4.14-R7309.1"));
      assert.deepStrictEqual(yield* muse.calls, [], "nothing runs unasked");
      assert.isTrue((asked.usageLimits as { needsUsageAccess?: boolean } | undefined)?.needsUsageAccess);
      assert.deepStrictEqual(asked.usageLimits?.windows, []);
      // An older Muse has no command to ask for: nothing to allow.
      assert.isUndefined((yield* live.withLatest(yield* museStatus("1.4.12"))).usageLimits);
      // The answer is read at each check: allowed, the next one runs the command.
      allowed = true;
      const checked = yield* live.withLatest(yield* museStatus("1.4.14-R7309.1"));
      assert.deepStrictEqual(checked.usageLimits, PROBED);
      assert.deepStrictEqual(yield* muse.calls, ["usage --json"]);
      // Denied again: the kept reading stays, and the command doesn't run.
      allowed = false;
      assert.deepStrictEqual((yield* live.withLatest(yield* museStatus("1.4.14-R7309.1"))).usageLimits, PROBED);
      assert.deepStrictEqual(yield* muse.calls, ["usage --json"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("with no usage access given, nothing runs and Limits asks for access", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      const live = yield* makeMuseLiveUsageLimits({ binaryPath: muse.binaryPath, environment: INSTANCE_ENV });
      const asked = yield* live.withLatest(yield* museStatus("1.4.14-R7309.1"));
      assert.deepStrictEqual(yield* muse.calls, [], "nothing runs unasked");
      assert.isTrue((asked.usageLimits as { needsUsageAccess?: boolean } | undefined)?.needsUsageAccess);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("runs with Muse's login and no update or telemetry, whatever the instance's env says", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      yield* readMuseUsage({ binaryPath: muse.binaryPath, environment: INSTANCE_ENV });
      const env = yield* muse.env;
      assert.deepStrictEqual(
        [...env.keys()].filter((key) => key.toUpperCase() === "META_API_KEY"),
        [],
      );
      assert.strictEqual(env.get("MUSE_NO_AUTO_UPDATE"), "1");
      // The launcher's install mode would update Muse past the release-age gate before any command.
      assert.strictEqual(env.get("MUSE_LAUNCHER_INSTALL"), "0");
      assert.strictEqual(env.get("TBH_DISABLE_TELEMETRY"), "1");
      assert.strictEqual(env.get("DO_NOT_TRACK"), "1");
      assert.strictEqual(env.get("INSTANCE_SETTING"), "kept");
      // Only the instance's env reaches Muse, not the server's own.
      assert.isFalse(env.has("VITEST"));
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("output it can't trust shows nothing and claims nothing", () =>
    Effect.gen(function* () {
      for (const [label, stdout, code = 0] of UNTRUSTED) {
        const muse = yield* fakeMuse({ stdout });
        yield* muse.write("code", String(code));
        const options = { binaryPath: muse.binaryPath, environment: INSTANCE_ENV };
        assert.isUndefined(yield* readMuseUsage(options), label);
        const live = yield* makeMuseLiveUsageLimits({ ...options, usageAccess: Effect.succeed(true) });
        const status = yield* museStatus("1.4.14-R7309.1");
        const checked = yield* live.withLatest(status);
        assert.isUndefined(checked.usageLimits, label);
        assert.deepStrictEqual(limitsView(checked), { accounts: [] }, label);
        assert.deepStrictEqual(yield* muse.calls, ["usage --json", "usage --json"], label);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("a Muse older than 1.4.13 runs no command and shows only its sessions' readings", () =>
    Effect.gen(function* () {
      const table: ReadonlyArray<readonly [string | null, boolean]> = [
        [null, false],
        ["", false],
        ["muse", false],
        ["0.99.99", false],
        ["1.3.99", false],
        ["1.4.12", false],
        ["1.4.12-R7000.1", false],
        ["1.4.13", true],
        ["1.4.13-R7100.1", true],
        ["1.4.14-R7309.1", true],
        ["1.5.0", true],
        ["2.0.0", true],
      ];
      for (const [version, expected] of table) assert.strictEqual(hasMuseUsageCommand(version), expected, String(version));
      const muse = yield* fakeMuse({});
      const live = yield* makeMuseLiveUsageLimits({ binaryPath: muse.binaryPath, environment: INSTANCE_ENV, usageAccess: Effect.succeed(true) });
      const status = yield* museStatus("1.4.12-R7000.1");
      assert.strictEqual(yield* live.withLatest(status), status);
      assert.deepStrictEqual(yield* muse.calls, []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("a Muse that hangs, even through SIGTERM, is stopped at the time limit and shows nothing", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      yield* muse.hang;
      const read = yield* readMuseUsage({ binaryPath: muse.binaryPath, environment: INSTANCE_ENV }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const pid = (yield* until("the fake to start", muse.pid, (value) => value !== undefined))!;
      assert.isTrue(isAlive(pid));
      yield* TestClock.adjust(MUSE_USAGE_TIMEOUT_MS - 1);
      yield* realSleep(200);
      assert.isTrue(isAlive(pid), "stopped before the time limit");
      const started = yield* realNow;
      yield* TestClock.adjust(1);
      assert.isUndefined(yield* Fiber.join(read));
      // SIGTERM is ignored, so SIGKILL follows within a second or so.
      assert.isBelow((yield* realNow) - started, 5_000);
      yield* until("the fake to exit", Effect.sync(() => isAlive(pid)), (alive) => !alive, 5_000);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("the newer reading wins, from a session or from the command, and an older one never replaces it", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      const live = yield* makeMuseLiveUsageLimits({ binaryPath: muse.binaryPath, environment: INSTANCE_ENV, usageAccess: Effect.succeed(true) });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const snapshot = yield* makeManagedServerProvider<{ readonly enabled: boolean }>({
        // refresh (a manual status check) asks for this first and doesn't use it here.
        resolveMaintenance: () => Effect.succeed({} as never),
        getSettings: Effect.succeed({ enabled: true }),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => museStatus("1.4.14-R7309.1"),
        checkProvider: museStatus("1.4.14-R7309.1").pipe(
          Effect.flatMap(live.withLatest),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      });
      const publish = live.publish(snapshot.applyUsageLimits);
      const percents = snapshot.getSnapshot.pipe(
        Effect.map((provider) => provider.usageLimits?.windows.map((window) => window.usedPercent)),
      );
      const session = (usedPercent: number, observedAtMs: number) =>
        publish({
          ...museUsageToUpdate({
            window: { usedPercent, windowDurationMins: 300, resetsAtMs: 1794259473000 },
            weekly: { usedPercent: 42, resetsAtMs: 1794787200000 },
          }),
          checkedAt: iso(observedAtMs),
        });
      const command = (usedPercent: number, asOfMs: number) =>
        muse.write("stdout", withAllowance({ ...good.allowance, window: { ...good.allowance.window, usedPercent }, asOfMs }));
      const asOf = 1794251855561;

      yield* snapshot.refresh;
      assert.deepStrictEqual(yield* percents, [46, 42]);
      // A session's reading a minute later wins over the command's.
      yield* session(50, asOf + 60_000);
      assert.deepStrictEqual(yield* percents, [50, 42]);
      // The command answers with an older reading: the session's stays.
      yield* command(47, asOf + 30_000);
      yield* snapshot.refresh;
      assert.deepStrictEqual(yield* percents, [50, 42]);
      // and stays the one to beat: a session reading between the two doesn't replace it.
      yield* session(48, asOf + 45_000);
      assert.deepStrictEqual(yield* percents, [50, 42]);
      // The command's newer reading wins, and a late, older session reading doesn't undo it.
      yield* command(55, asOf + 120_000);
      yield* snapshot.refresh;
      assert.deepStrictEqual(yield* percents, [55, 42]);
      yield* session(51, asOf + 90_000);
      assert.deepStrictEqual(yield* percents, [55, 42]);
      // A command that then fails leaves the newest reading in place, not an empty card.
      yield* muse.write("code", "1");
      yield* snapshot.refresh;
      assert.deepStrictEqual(yield* percents, [55, 42]);
      assert.isUndefined((yield* snapshot.getSnapshot).usageLimits?.unavailable);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("a spent Weekly from the command leaves the Session empty until the Weekly resets", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({
        stdout: withAllowance({ ...good.allowance, window: { ...good.allowance.window, usedPercent: 6 }, weekly: { ...good.allowance.weekly, usedPercent: 100 } }),
      });
      const limits = (yield* readMuseUsage({ binaryPath: muse.binaryPath, environment: INSTANCE_ENV }))!;
      const account = {
        key: "muse", driver: "muse", displayName: null, email: undefined, plan: undefined, accentColor: undefined,
        environments: [], sourceLabel: null, redeem: null, limits,
      } as unknown as Parameters<typeof collectLimitPools>[0][number];
      const session = collectLimitPools([account], Date.parse(limits.checkedAt))[0]?.windows.find((w) => w.kind === "session");
      assert.strictEqual(session?.remainingPercent, 0);
      assert.strictEqual(session?.resets[0]?.at, 1794787200000);
    }).pipe(Effect.scoped, Effect.provide(layer)),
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
    Layer.succeed(HttpClient.HttpClient, HttpClient.make(() => Effect.die("T3 must make no HTTP request for Muse"))),
  ),
);

it.layer(driverLayer)("blacksand: Muse driver's usage command", (it) => {
  it.effect("the driver's status check shows Muse's limits with no session, and starts no turn", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      const instance = yield* MuseDriver.create({
        instanceId: INSTANCE_ID,
        displayName: undefined,
        accentColor: undefined,
        environment: [
          { name: "INSTANCE_SETTING", value: "kept" },
          { name: "META_API_KEY", value: "instance-key" },
          { name: "MUSE_LAUNCHER_INSTALL", value: "1" },
        ],
        enabled: true,
        // The instance's usage access, allowed, as the provider registry passes it.
        usageAccess: Effect.succeed(true),
        config: museSettingsAt(muse.binaryPath),
      } as never);
      yield* TestClock.adjust("1 second");
      const checked = yield* until("limits", instance.snapshot.getSnapshot, (provider) => provider.usageLimits !== undefined);
      assert.deepStrictEqual(checked.usageLimits, PROBED);
      assert.strictEqual(checked.version, "1.4.14-R7309.1");
      const calls = yield* muse.calls;
      // Upstream's status check (its version and its model list), then the usage command.
      assert.deepStrictEqual(calls.filter((call) => !call.startsWith("serve")), ["--version", "usage --json"]);
      assert.isTrue(calls.every((call) => call === "--version" || call === "usage --json" || call.startsWith("serve --disable-shell --disable-write")));
      // The instance's Muse environment, less any API key (a session would keep one).
      const env = yield* muse.env;
      assert.strictEqual(env.get("INSTANCE_SETTING"), "kept");
      assert.isFalse(env.has("META_API_KEY"));
      assert.strictEqual(env.get("MUSE_NO_AUTO_UPDATE"), "1");
      assert.strictEqual(env.get("MUSE_LAUNCHER_INSTALL"), "0");
      assert.strictEqual(env.get("TBH_DISABLE_TELEMETRY"), "1");
      assert.strictEqual(env.get("DO_NOT_TRACK"), "1");
    }).pipe(Effect.scoped),
  );

  it.effect("without the instance's usage access the driver's status check runs no usage command and asks for access", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse({});
      const instance = yield* MuseDriver.create({
        instanceId: INSTANCE_ID,
        displayName: undefined,
        accentColor: undefined,
        environment: [],
        enabled: true,
        usageAccess: Effect.succeed(false),
        config: museSettingsAt(muse.binaryPath),
      } as never);
      yield* TestClock.adjust("1 second");
      const checked = yield* until("limits", instance.snapshot.getSnapshot, (provider) => provider.usageLimits !== undefined);
      assert.isTrue((checked.usageLimits as { needsUsageAccess?: boolean }).needsUsageAccess);
      assert.deepStrictEqual(checked.usageLimits?.windows, []);
      assert.isFalse((yield* muse.calls).includes("usage --json"));
    }).pipe(Effect.scoped),
  );
});
