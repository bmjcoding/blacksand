// Copied to packages/provider-muse/src/server/ in a stripped upstream checkout and run there
// (rules provider/muse-catalog-file, provider/muse-catalog-status, provider/muse-catalog-driver):
// a Muse status check reuses the instance's last model catalog instead of starting a
// `muse serve` each time; a new version, other settings or environment, a new instance
// or a catalog older than 6 hours reads it again; a failed, timed-out or empty read is
// never kept; and `muse --version` and `muse usage` still run on every check.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { MuseSettings } from "../settings.ts";
import { makeMuseCatalogCache, MUSE_CATALOG_MAX_AGE_MS, type MuseCatalogCache } from "./blacksandMuseCatalog.ts";
import { makeMuseLiveUsageLimits } from "./blacksandMuseLimits.ts";
import { MuseDriver } from "./driver.ts";
import type { MuseSdkHost } from "./sdk.ts";
import { checkMuseProviderStatus } from "./status.ts";

const settingsAt = (binaryPath: string) => Schema.decodeSync(MuseSettings)({ enabled: true, binaryPath });
const CATALOG = {
  providerId: "meta",
  models: [{ modelId: "muse-wonder-1.0", displayLabel: "Muse Wonder 1.0", providerId: "meta", isDefault: true }],
};
const EMPTY = { providerId: "meta", models: [] };
// What `muse usage --json` printed (Muse 1.4.14-R7309.1), as in blacksandMuseUsageCommand.test.ts.
const USAGE =
  '{"schemaVersion":1,"allowance":{"tier":"Muse Code Power Usage","window":{"usedPercent":46,"resetsAtMs":1794259473000},"weekly":{"usedPercent":42,"resetsAtMs":1794787200000},"asOfMs":1794251855561,"source":"mint"},"reason":null,"hint":null}\n';

/** A host that answers model/list with `catalog`, as upstream's status test fakes it. */
const makeHost = (catalog: Record<string, unknown>): MuseSdkHost => ({
  initializeResult: { grantedCapabilities: [] },
  connection: {
    request: vi.fn(async () => catalog),
    command: vi.fn(async () => ({})),
    mintCommandId: () => "test-command",
    onNotification: () => {},
    onServerRequest: () => {},
    onProtocolError: () => {},
    closed: new Promise(() => {}),
  },
  exited: new Promise(() => {}),
  close: vi.fn(async () => {}),
});

/**
 * A fake `muse` in a scoped temp dir: `--version` prints the `version` file, `usage`
 * prints a reading, and `serve` runs a minimal Muse host on stdio (newline-delimited
 * JSON-RPC) that lists CATALOG. Every call's argv is logged.
 */
const fakeMuse = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3b-muse-catalog-" }));
  const binaryPath = `${dir}/muse`;
  yield* fs.writeFileString(
    `${dir}/serve.cjs`,
    [
      `const catalog = ${JSON.stringify(CATALOG)};`,
      'require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {',
      "  const frame = JSON.parse(line);",
      '  if (frame.method === "exit") process.exit(0);',
      '  if (!("id" in frame)) return;',
      '  const result = frame.method === "initialize" ? { schema: { version: 1, fingerprint: "t3b-fixture" }, grantedCapabilities: [] }',
      '    : frame.method === "model/list" ? catalog : {};',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\\n");',
      '}).on("close", () => process.exit(0));',
      "",
    ].join("\n"),
  );
  yield* fs.writeFileString(
    binaryPath,
    [
      "#!/bin/sh",
      'dir=$(dirname "$0")',
      'printf "%s\\n" "$*" >> "$dir/calls"',
      'case "$1" in',
      '  --version) echo "muse $(cat "$dir/version")"; exit 0 ;;',
      `  serve) exec "${process.execPath}" "$dir/serve.cjs" ;;`,
      '  usage) cat "$dir/usage"; exit 0 ;;',
      "esac",
      "exit 2",
      "",
    ].join("\n"),
  );
  yield* fs.chmod(binaryPath, 0o755);
  const setVersion = (version: string) => fs.writeFileString(`${dir}/version`, version);
  yield* setVersion("1.4.14-R7309.1");
  yield* fs.writeFileString(`${dir}/usage`, USAGE);
  const calls = fs.readFileString(`${dir}/calls`).pipe(
    Effect.map((text) => text.split("\n").filter(Boolean)),
    Effect.orElseSucceed((): string[] => []),
  );
  const count = (command: string) =>
    calls.pipe(Effect.map((all) => all.filter((call) => call.split(" ")[0] === command).length));
  return { binaryPath, setVersion, count };
});

const ENV = { PATH: "/usr/bin:/bin" };

/** A status check as the driver runs it: upstream's, then the usage command. */
const statusCheck = (
  cache: MuseCatalogCache,
  binaryPath: string,
  createHost: () => Promise<MuseSdkHost>,
  environment: NodeJS.ProcessEnv = ENV,
) =>
  Effect.gen(function* () {
    const live = yield* makeMuseLiveUsageLimits({ binaryPath, environment, usageAccess: Effect.succeed(true) });
    const provider = yield* checkMuseProviderStatus(settingsAt(binaryPath), environment, undefined, createHost, cache);
    return yield* live.withLatest(provider as ServerProvider);
  });

/** Real time, not the test clock's: processes run in real time. */
const realNow = TestClock.withLive(Clock.currentTimeMillis);
const until = <A, E, R>(label: string, read: Effect.Effect<A, E, R>, done: (value: A) => boolean, ms = 20_000) =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + ms;
    for (;;) {
      const value = yield* read;
      if (done(value)) return value;
      if ((yield* realNow) > deadline) return assert.fail(`timed out waiting for ${label}`);
      yield* TestClock.withLive(Effect.sleep(25));
    }
  });

const slugs = (provider: ServerProvider) => provider.models.map((model) => model.slug);

describe("blacksand: Muse's kept model catalog", () => {
  it.effect("a second check within 6 hours starts no host, and the version and usage commands still run", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse();
      const cache = yield* makeMuseCatalogCache;
      const createHost = vi.fn(async () => makeHost(CATALOG));
      const first = yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.strictEqual(first.status, "ready");
      assert.deepStrictEqual(slugs(first), ["muse-wonder-1.0"]);
      assert.strictEqual(createHost.mock.calls.length, 1);

      yield* TestClock.adjust(MUSE_CATALOG_MAX_AGE_MS - 1);
      const second = yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.strictEqual(createHost.mock.calls.length, 1);
      assert.strictEqual(second.status, "ready");
      assert.deepStrictEqual(slugs(second), ["muse-wonder-1.0"]);
      assert.strictEqual(second.version, "1.4.14-R7309.1");
      assert.deepStrictEqual(
        second.usageLimits?.windows.map((window) => [window.label, window.usedPercent]),
        [["Session", 46], ["Weekly", 42]],
      );
      assert.strictEqual(yield* muse.count("--version"), 2);
      assert.strictEqual(yield* muse.count("usage"), 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a catalog 6 hours old is read again, then kept again", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse();
      const cache = yield* makeMuseCatalogCache;
      const createHost = vi.fn(async () => makeHost(CATALOG));
      yield* statusCheck(cache, muse.binaryPath, createHost);
      yield* TestClock.adjust(MUSE_CATALOG_MAX_AGE_MS);
      yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.strictEqual(createHost.mock.calls.length, 2);
      yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.strictEqual(createHost.mock.calls.length, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a new Muse version is read again", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse();
      const cache = yield* makeMuseCatalogCache;
      const createHost = vi.fn(async () => makeHost(CATALOG));
      yield* statusCheck(cache, muse.binaryPath, createHost);
      yield* muse.setVersion("1.4.15-R7400.1");
      const checked = yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.strictEqual(checked.version, "1.4.15-R7400.1");
      assert.strictEqual(createHost.mock.calls.length, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("another binary path or environment is read again", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse();
      const other = yield* fakeMuse();
      const cache = yield* makeMuseCatalogCache;
      const createHost = vi.fn(async () => makeHost(CATALOG));
      yield* statusCheck(cache, muse.binaryPath, createHost);
      yield* statusCheck(cache, other.binaryPath, createHost);
      assert.strictEqual(createHost.mock.calls.length, 2);
      yield* statusCheck(cache, other.binaryPath, createHost, { ...ENV, INSTANCE_SETTING: "changed" });
      assert.strictEqual(createHost.mock.calls.length, 3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a failed or empty read is never kept, and the usage command runs either way", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse();
      const cache = yield* makeMuseCatalogCache;
      const failing = vi.fn(async (): Promise<MuseSdkHost> => {
        throw new Error("muse serve failed to start");
      });
      const failed = yield* statusCheck(cache, muse.binaryPath, failing);
      assert.strictEqual(failed.status, "error");
      const empty = vi.fn(async () => makeHost(EMPTY));
      const none = yield* statusCheck(cache, muse.binaryPath, empty);
      assert.strictEqual(none.status, "warning");
      assert.deepStrictEqual(slugs(none), []);
      const createHost = vi.fn(async () => makeHost(CATALOG));
      assert.strictEqual((yield* statusCheck(cache, muse.binaryPath, createHost)).status, "ready");
      yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.deepStrictEqual([failing, empty, createHost].map((fn) => fn.mock.calls.length), [1, 1, 1]);
      assert.strictEqual(yield* muse.count("usage"), 4);
      // A failure after a kept catalog drops it too.
      yield* muse.setVersion("1.4.15-R7400.1");
      yield* statusCheck(cache, muse.binaryPath, failing);
      yield* muse.setVersion("1.4.14-R7309.1");
      yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.strictEqual(createHost.mock.calls.length, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a read that times out is never kept", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse();
      const cache = yield* makeMuseCatalogCache;
      // Never answers; gives up only when the status check stops waiting.
      const hanging = vi.fn(
        (options: { readonly signal?: AbortSignal }) =>
          new Promise<MuseSdkHost>((_resolve, reject) =>
            options.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      );
      const check = yield* statusCheck(cache, muse.binaryPath, hanging as never).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* until("the host to start", Effect.sync(() => hanging.mock.calls.length), (calls) => calls === 1);
      yield* TestClock.adjust(12_000);
      assert.strictEqual((yield* Fiber.join(check)).status, "error");
      const createHost = vi.fn(async () => makeHost(CATALOG));
      yield* statusCheck(cache, muse.binaryPath, createHost);
      assert.strictEqual(createHost.mock.calls.length, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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

it.layer(driverLayer)("blacksand: Muse driver's kept model catalog", (it) => {
  it.effect("the driver starts `muse serve` once, not every 5 minutes, and a new instance reads it again", () =>
    Effect.gen(function* () {
      const muse = yield* fakeMuse();
      const create = MuseDriver.create({
        instanceId: ProviderInstanceId.make("muse"),
        displayName: undefined,
        accentColor: undefined,
        environment: [],
        enabled: true,
        // The instance's usage access, allowed, as the provider registry passes it.
        usageAccess: Effect.succeed(true),
        config: settingsAt(muse.binaryPath),
      } as never);
      const instance = yield* create;
      yield* TestClock.adjust("1 second");
      const ready = yield* until("the catalog", instance.snapshot.getSnapshot, (provider) => provider.status === "ready");
      assert.deepStrictEqual(slugs(ready), ["muse-wonder-1.0"]);
      yield* until("the usage command", muse.count("usage"), (count) => count === 1);
      assert.strictEqual(yield* muse.count("serve"), 1);

      // Each check's snapshot lands once its usage command has finished; the next 5-minute
      // timer starts only then, so wait for it before moving the clock again.
      let checkedAt = ready.checkedAt;
      for (const checks of [2, 3]) {
        yield* TestClock.adjust("5 minutes");
        const completed = yield* until(
          "the next completed status check",
          instance.snapshot.getSnapshot,
          (provider) => provider.checkedAt !== checkedAt,
        );
        checkedAt = completed.checkedAt;
        assert.strictEqual(completed.status, "ready");
        assert.strictEqual(yield* muse.count("usage"), checks);
        assert.strictEqual(yield* muse.count("serve"), 1);
      }
      assert.strictEqual((yield* instance.snapshot.getSnapshot).status, "ready");

      // An app start, or a settings change (which builds a new instance), reads it again.
      yield* create;
      yield* TestClock.adjust("1 second");
      yield* until("a second host", muse.count("serve"), (count) => count === 2);
    }).pipe(Effect.scoped),
  );
});
