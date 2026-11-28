// Copied to apps/server/src/provider/ in a stripped upstream checkout and run there (rules
// provider/grok-limits-off and provider/grok-limits-off-driver): Grok's limits read "unsupported"
// with no read of its subscription sign-in (GROK_AUTH, or auth.json in GROK_HOME) and no request
// to xAI's CLI billing proxy, whether or not its usage access is allowed.
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { readGrokAccount } from "@t3tools/provider-grok/testing";

const SIGN_IN =
  '{"https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828":{"key":"session-token","auth_mode":"oauth","email":"me@example.com"}}';

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("blacksand: Grok's limits", (it) => {
  it.effect("read no sign-in and ask xAI nothing, from GROK_AUTH or from auth.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(NodePath.join(directory, "auth.json"), SIGN_IN);
      const reads: Array<string> = [];
      const requests: Array<string> = [];
      const recording: FileSystem.FileSystem = {
        ...fs,
        readFileString: (file, encoding) => (reads.push(String(file)), fs.readFileString(file, encoding)),
        readFile: (file) => (reads.push(String(file)), fs.readFile(file)),
      };
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          return HttpClientResponse.fromWeb(request, Response.json({ config: { creditUsagePercent: 37 } }));
        }),
      );
      for (const environment of [{ GROK_HOME: directory, HOME: "/unrelated-home" }, { GROK_AUTH: SIGN_IN, HOME: directory }]) {
        const { email, usageLimits } = yield* readGrokAccount(environment).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
          Effect.provideService(HttpClient.HttpClient, http),
        );
        expect(usageLimits.windows).toEqual([]);
        expect(usageLimits.unavailable?.reason).toBe("unsupported");
        expect(email).toBeUndefined();
      }
      expect(reads).toEqual([]);
      expect(requests).toEqual([]);
    }),
  );

  it("don't wait for usage access: the driver gives the same unsupported limits when it's denied", () => {
    const driver = NodeFs.readFileSync(NodePath.join(import.meta.dirname, "../../../../packages/provider-grok/src/server/driver.ts"), "utf8");
    // A denied check would ask for access, as if there were something to read.
    expect(driver).not.toMatch(/needsUsageAccessLimits, \(usageLimits\)/);
    expect(driver).not.toMatch(/cli-chat-proxy|bearerToken/);
  });
});
