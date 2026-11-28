// Copied to packages/source-control-core/src/server/ in a stripped upstream checkout and run there
// (rules source-control/origin-discovery-offline and source-control/origin-no-warm-up).
// The `origin` CLI is a stub, and every HTTPS request goes to a local server instead.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as SourceControlHost from "./SourceControlHost.ts";

const ORIGIN = new URL("../../../source-control-cursor-origin/src/server/", import.meta.url);

// The CommonJS module @effect/platform-node's client calls `request` on.
const https = createRequire(import.meta.url)("node:https") as typeof import("node:https");

let signedIn = true;
const spawned: Array<string> = [];
const sent: Array<string> = [];

/** The `origin` CLI: its version, its sign-in, and a token. */
const host = {
  process: {
    run: (input: { readonly command: string; readonly args: ReadonlyArray<string> }) =>
      Effect.sync(() => {
        spawned.push([input.command, ...input.args].join(" "));
        const stdout =
          input.args[0] === "--version"
            ? "origin 1.0.0"
            : input.args.join(" ") === "auth token"
              ? "fixture-token"
              : JSON.stringify({ authenticated: signedIn, tokenValid: signedIn, account: { email: "fixture@example.invalid" } });
        return { exitCode: 0, stdout, stderr: "" };
      }),
  },
} as unknown as SourceControlHost.SourceControlHost["Service"];

let server: http.Server;
let original: typeof https.request;

beforeEach(async () => {
  signedIn = true;
  spawned.length = 0;
  sent.length = 0;
  server = http.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ namespaces: [{ namespace: { slug: "fixture", type: "user" } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  original = https.request;
  // Recorded, then answered by the local server: nothing leaves this machine.
  https.request = ((url: URL, options: http.RequestOptions) => {
    sent.push(`${options.method} ${url.href} authorization=${Boolean((options.headers as Record<string, unknown>)?.authorization)}`);
    return http.request(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { method: options.method, headers: options.headers, signal: options.signal });
  }) as typeof https.request;
});

afterEach(async () => {
  https.request = original;
  await new Promise((resolve) => server.close(resolve));
});

describe("Cursor Origin asks api.cursor.com only for an Origin operation", () => {
  const load = async () => ({
    Origin: await import(/* @vite-ignore */ new URL("OriginCli.ts", ORIGIN).href),
    Provider: await import(/* @vite-ignore */ new URL("OriginSourceControlProvider.ts", ORIGIN).href),
  });
  const run = <A>(effect: Effect.Effect<A, unknown, any>, layer: any) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(layer),
        Effect.provideService(SourceControlHost.SourceControlHost, host),
        // Since 0.1.14 discovery looks for the CLI on PATH before it runs it (#42379): the stub is there.
        Effect.provideService(SpawnExecutableResolution, async (executable: string) => `/stub/bin/${executable}`),
        Effect.scoped,
      ) as Effect.Effect<A>,
    );

  it("discovers a signed-in CLI in an unrelated checkout without reading its token or sending a request", async () => {
    const { Origin, Provider } = await load();
    const item = await run(
      Effect.gen(function* () {
        const discovery = yield* Provider.makeDiscovery;
        return yield* discovery.probe("/checkout-without-origin");
      }),
      Origin.layer,
    );
    expect(item.status).toBe("available");
    expect(item.auth.status).toBe("authenticated");
    // No owner for Publish to fill in: the email isn't one, and the namespace isn't asked for.
    expect(Option.isNone(item.auth.account)).toBe(true);
    expect(spawned).toEqual(["origin --version", "origin auth status --json"]);
    expect(sent).toEqual([]);
  });

  it("asks who is signed in without a request, signed out or in", async () => {
    const { Origin } = await load();
    for (const state of [false, true]) {
      signedIn = state;
      spawned.length = 0;
      await run(
        Effect.gen(function* () {
          const cli = yield* Origin.OriginCli;
          yield* cli.viewer("/origin-checkout").pipe(Effect.result);
          // A forked request would have gone out by now.
          yield* Effect.sleep("100 millis");
        }),
        Origin.layer,
      );
      expect(spawned).toEqual(["origin auth status --json"]);
    }
    expect(sent).toEqual([]);
  });

  it("an Origin operation still reads the token and calls the API: the namespace a bare-name repository is created under", async () => {
    const { Origin } = await load();
    const slug = await run(
      Effect.gen(function* () {
        const cli = yield* Origin.OriginCli;
        return yield* cli.personalNamespace("/origin-checkout");
      }),
      Origin.layer,
    );
    expect(slug).toBe("fixture");
    expect(spawned).toContain("origin auth token");
    expect(sent).toEqual(["GET https://api.cursor.com/v1/origin/namespaces authorization=true"]);
  });
});
