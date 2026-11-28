// Copied to apps/server/src/provider/Drivers/ in a stripped upstream checkout and run there
// (rule provider/antigravity-limits-none-left): after a successful Antigravity status check it
// has no limits (upstream deleted the quota read in #43026), and nothing was read or asked for them: no HTTP request (Google's OAuth or
// internal quota API), no look at the sign-in files (acp_token.json, antigravity-oauth-token),
// for a Google account with both files present, and for Gemini Enterprise with neither. Upstream's
// probe reaches the OS keyring only after finding neither file, so no look at them also means no
// keyring read.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type AntigravitySettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const requests: Array<string> = [];
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "blacksand-antigravity-limits-config-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      // Answers anything, so a quota read would go on to the next request.
      Layer.provideMerge(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              requests.push(`${request.method} ${request.url}`);
              return HttpClientResponse.fromWeb(request, Response.json({ access_token: "token", expires_in: 3600, id: "google-1" }));
            }),
          ),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({ shouldRunScopeWork: () => Effect.succeed(false) })),
      Layer.provideMerge(Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers)),
      Layer.provideMerge(ModelManifest.layerTest),
      Layer.provideMerge(IdAllocator.layer),
      Layer.provideMerge(McpProviderSessions.layer),
    ),
  ),
);

const signIn = {
  acp: '{"client_id":"client","client_secret":"secret","refresh_token":"refresh","project_id":"project-7"}',
  cli: JSON.stringify({ token: { access_token: "access", refresh_token: "refresh", expiry: "2099-01-01T00:00:00Z" } }),
};

const checkLimits = (authMethod: AntigravitySettings["authMethod"], plantSignIn: boolean) =>
  Effect.gen(function* () {
    requests.length = 0;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-limits-" });
    const instanceId = ProviderInstanceId.make(path.basename(root));
    const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
    const acpDirectory = path.join(directories.profile, "antigravity-acp");
    const signInFiles = [path.join(acpDirectory, "acp_token.json"), path.join(acpDirectory, "antigravity-oauth-token")];
    if (plantSignIn) {
      yield* fs.makeDirectory(acpDirectory, { recursive: true });
      yield* fs.writeFileString(signInFiles[0]!, signIn.acp);
      yield* fs.writeFileString(signInFiles[1]!, signIn.cli);
    }

    const looked: Array<string> = [];
    const note = (file: unknown) => {
      if (signInFiles.includes(String(file))) looked.push(String(file));
    };
    const recordingFs: FileSystem.FileSystem = {
      ...fs,
      exists: (file) => (note(file), fs.exists(file)),
      stat: (file) => (note(file), fs.stat(file)),
      readFileString: (file, encoding) => (note(file), fs.readFileString(file, encoding)),
      readFile: (file) => (note(file), fs.readFile(file)),
    };
    const executable = {
      executablePath: path.join(root, "agy"),
      source: "managed",
      version: "1.5.14",
      managedVersionDirectory: root,
    } satisfies AntigravityInstallation.AntigravityExecutable;
    const installation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: root,
      compatibility: (version) =>
        Effect.succeed(
          resolveProviderCompatibility(ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility, ProviderDriverKind.make("antigravity"), version),
        ),
      resolve: () => Effect.succeed(executable),
      acquire: () => Effect.succeed(executable),
    });
    const instance = yield* AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      enabled: true,
      // Gemini Enterprise's check needs a GCP project and location.
      config: { ...AntigravityDriver.defaultConfig(), authMethod, gcpProject: "project-7", gcpLocation: "us-central1" },
      environment: [],
    }).pipe(Effect.provide(installation), Effect.provideService(FileSystem.FileSystem, recordingFs));

    // A successful status check is what starts a limits read.
    const checked = yield* instance.snapshot.refresh;
    expect(checked.message ?? "").not.toMatch(/GCP project/);
    let snapshot = yield* instance.snapshot.getSnapshot;
    for (let i = 0; i < 200 && snapshot.usageLimits === undefined; i++) {
      yield* Effect.sleep("25 millis");
      snapshot = yield* instance.snapshot.getSnapshot;
    }
    // Long enough for a read that started to reach the network.
    yield* Effect.sleep("200 millis");
    snapshot = yield* instance.snapshot.getSnapshot;

    expect(snapshot.usageLimits?.windows ?? []).toEqual([]);
    expect(requests).toEqual([]);
    expect(looked).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerTest));

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
it.live.skipIf(windowsHost)("blacksand: a Google account's limits read nothing and ask Google nothing", () =>
  checkLimits("oauth-personal", true),
);
it.live.skipIf(windowsHost)("blacksand: Gemini Enterprise's limits never fall back to the keyring", () =>
  checkLimits("oauth-business", false),
);
