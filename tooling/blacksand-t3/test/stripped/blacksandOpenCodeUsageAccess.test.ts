// Copied to packages/provider-opencode/src/server/ in a stripped upstream checkout and run there
// (rule provider/opencode-limits-usage-access): an OpenCode 2 server is asked for the account's
// usage limits (GET /api/experimental/usage/limits) only while the instance's usage access is
// allowed. Denied or unset, Limits asks for access and nothing is asked; revoked, no later check
// asks. Upstream's own driver test, its fixture and its harness, with the access varied.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { OpenCodeDriver } from "./driver.ts";
import { OPENCODE_2_RESPONSES, replayOpenCodeServer } from "./probeResponses.fixture.ts";

const openCode2Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "opencode v2.0.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () => Effect.die("no 1.x server"),
  connectToOpenCodeServer: () => Effect.die("no 1.x server"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const layer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode2Runtime),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const WORKSPACE = {
  workspace: { id: "remote-workspace", name: "Remote workspace", usageURL: "https://opencode.ai/console/remote-workspace" },
  budgets: [{ id: "all", limit: 20, spent: 15, scope: "combined", per: "set", coverage: "all", models: [], shared: true, resetsAt: 1793491200000 }],
};

/** A loopback OpenCode 2 server with a Console workspace at 75%; counts each usage-limits request. */
const server = (asked: Array<string>) => {
  const replay = replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret");
  return HttpClient.make((request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/experimental/usage/limits") asked.push(path);
    if (path === "/api/experimental/usage/limits" || path === "/api/provider") {
      if (Array.from(request.urlParams).length > 0) {
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ message: "Location not found" }, { status: 404 })));
      }
      const data =
        path === "/api/provider"
          ? [{ id: "opencode", integrationID: "opencode" }, { id: "opencode-go", integrationID: "opencode" }]
          : WORKSPACE;
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ location: { directory: "/work" }, data })));
    }
    return replay.execute(request);
  });
};

const create = (http: HttpClient.HttpClient, usageAccess?: Effect.Effect<boolean>) =>
  OpenCodeDriver.create({
    instanceId: ProviderInstanceId.make("opencode-test"),
    displayName: undefined,
    environment: [],
    enabled: true,
    ...(usageAccess ? { usageAccess } : {}),
    config: { ...OpenCodeDriver.defaultConfig(), serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
  } as never).pipe(Effect.provideService(HttpClient.HttpClient, http));

const firstLimits = (instance: { readonly snapshot: { readonly streamChanges: Stream.Stream<{ readonly usageLimits?: unknown }> } }) =>
  instance.snapshot.streamChanges.pipe(
    Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
    Stream.take(1),
    Stream.runCollect,
    Effect.map((all) => Array.from(all)[0]?.usageLimits as { needsUsageAccess?: boolean; windows: Array<{ usedPercent: number }> }),
  );

it.layer(layer)("blacksand: OpenCode's account allowance waits for usage access", (it) => {
  it.effect("denied or unset, nothing is asked and Limits asks for access", () =>
    Effect.gen(function* () {
      for (const usageAccess of [Effect.succeed(false), undefined]) {
        const asked: Array<string> = [];
        const limits = yield* firstLimits(yield* create(server(asked), usageAccess));
        assert.isTrue(limits.needsUsageAccess, String(usageAccess));
        assert.deepStrictEqual(limits.windows, []);
        assert.deepStrictEqual(asked, []);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("allowed, the server's 75% shows; revoked, no later check asks again", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      let allowed = true;
      const instance = yield* create(server(asked), Effect.sync(() => allowed));
      const limits = yield* firstLimits(instance);
      assert.strictEqual(limits.windows[0]?.usedPercent, 75);
      const before = asked.length;
      assert.isAbove(before, 0);
      allowed = false;
      const refreshed = yield* (instance.snapshot as unknown as { refresh: Effect.Effect<{ usageLimits?: { needsUsageAccess?: boolean } }> }).refresh;
      assert.strictEqual(asked.length, before, "no request once revoked");
      assert.isTrue(refreshed.usageLimits?.needsUsageAccess);
    }).pipe(Effect.scoped),
  );
});
