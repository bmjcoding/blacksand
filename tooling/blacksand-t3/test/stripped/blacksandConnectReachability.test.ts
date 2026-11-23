// Copied to apps/server/src/cloud/ in a stripped upstream checkout and run there
// (rule server/connect-reachability-off): with a T3 Connect link stored in the T3 home and a
// connector that says it's ready, T3 Connect's reachability check reads "not linked" and reaches
// nothing, asked or on its 5-minute timer: no HTTP (the tunnel host, public DNS), no TCP (the
// edge), no process (Tailscale's exit node) and no look at the connector.
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as ConnectReachability from "./ConnectReachability.ts";

vi.mock("node:net", { spy: true });

it.effect("blacksand: a stored T3 Connect link reaches nothing, asked or every 5 minutes", () => {
  const asked: Array<string> = [];
  const layers = Layer.mergeAll(
    Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
      inspectConnector: Effect.sync(() => {
        asked.push("inspectConnector");
        return { pid: 1, readyConnections: 4, hostname: "env.example.test", origin: null, protocol: "quic" };
      }),
      readinessChanged: Stream.never,
      restartConnector: () =>
        Effect.sync(() => {
          asked.push("restartConnector");
          return false;
        }),
    }),
    Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedSome(new Uint8Array()) }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          asked.push(request.url);
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
        }),
      ),
    ),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(() => Effect.die("unexpected process"))),
  );
  return Effect.gen(function* () {
    using connect = vi.spyOn(NodeNet, "connect").mockImplementation(() => {
      throw new Error("unexpected TCP");
    });
    yield* Effect.gen(function* () {
      const reachability = yield* ConnectReachability.ConnectReachability;
      assert.deepInclude(yield* reachability.check, { status: "unreachable", cause: "not_linked" });
      yield* TestClock.adjust("5 minutes");
      assert.deepEqual(asked, []);
      assert.strictEqual(connect.mock.calls.length, 0);
    }).pipe(Effect.provide(ConnectReachability.layer.pipe(Layer.provide(layers))));
  }).pipe(Effect.scoped);
});
