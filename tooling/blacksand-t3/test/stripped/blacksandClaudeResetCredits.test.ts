// Copied to apps/server/src/provider/ in a stripped upstream checkout and run there
// (rule provider/claude-reset-credits-off): on a Linux or Windows host with Claude Code's
// .credentials.json present, Claude's status check (wired as ClaudeDriver wires it) reads no
// login token, makes no request (no /api/oauth/usage, no claude-cli user agent) and lists no
// resets, and a claim sends nothing; Claude's own limits still show.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import { checkClaudeProviderStatus, type ClaudeCapabilitiesProbe } from "./ClaudeProvider.ts";
import * as ClaudeResetCredits from "./claudeResetCredits.ts";

const encoder = new TextEncoder();
// `claude --version` answers; nothing else is run.
const spawner = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make((command) => {
    const args = (command as unknown as { args: ReadonlyArray<string> }).args;
    if (args.join(" ") !== "--version") return Effect.die(`unexpected claude ${args.join(" ")}`);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(encoder.encode("2.1.0 (Claude Code)\n")),
        stderr: Stream.make(encoder.encode("")),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  }),
);

// A signed-in subscription whose own usage call reported a 5-hour window.
const capabilities = {
  email: "person@example.com",
  subscriptionType: "max",
  tokenSource: "claude.ai",
  apiKeySource: undefined,
  apiProvider: "firstParty",
  slashCommands: [],
  usage: {
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 54, resets_at: "2099-07-18T14:39:00Z" } },
  },
} as unknown as ClaudeCapabilitiesProbe;

const credits = {
  cedar_ember: {
    eligible: true,
    next_grant_id: "grant_a",
    grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
  },
};

for (const platform of ["linux", "win32"] as const) {
  it.layer(Layer.mergeAll(NodeServices.layer, spawner))(`blacksand Claude resets on ${platform}`, (it) => {
    it.effect("the status check reads no login token and asks Anthropic nothing; a claim sends nothing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "blacksand-claude-reset-" });
        const credentialsPath = path.join(configDir, ".credentials.json");
        const accountConfigPath = path.join(configDir, ".claude.json");
        yield* fs.writeFileString(credentialsPath, '{"claudeAiOauth":{"accessToken":"oauth-token"}}');
        yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-1"}}');

        const reads: Array<string> = [];
        const recordingFs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (file, encoding) => {
            reads.push(String(file));
            return fs.readFileString(file, encoding);
          },
          readFile: (file) => {
            reads.push(String(file));
            return fs.readFile(file);
          },
        };
        const requests: Array<string> = [];
        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push(`${request.method} ${request.url} ${request.headers["user-agent"] ?? ""}`);
            return HttpClientResponse.fromWeb(request, Response.json(credits));
          }),
        );
        const withServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provideService(FileSystem.FileSystem, recordingFs),
            Effect.provideService(Path.Path, path),
          );

        const status = yield* checkClaudeProviderStatus(
          Schema.decodeSync(ClaudeSettings)({}),
          () => Effect.succeed(capabilities),
          { PATH: process.env.PATH ?? "", HOME: configDir, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: "" },
          configDir,
          undefined,
          undefined,
          // As ClaudeDriver wires it.
          (version) => withServices(ClaudeResetCredits.readClaudeResetCredits(configDir, version)),
        );
        const claim = yield* withServices(
          ClaudeResetCredits.consumeClaudeResetCredit({
            configDir,
            accountConfigPath,
            version: "2.1.0",
            grantId: "grant_a",
            requestId: "request-1",
          }),
        ).pipe(Effect.result);

        assert.strictEqual(status.status, "ready");
        assert.isUndefined(status.usageLimits?.resetCredits);
        assert.isUndefined(status.usageLimits?.unavailable);
        assert.isAbove(status.usageLimits?.windows.length ?? 0, 0, "Claude's own limits still show");
        assert.strictEqual(claim._tag, "Failure");
        assert.deepStrictEqual(reads.filter((file) => file.endsWith(".credentials.json")), []);
        assert.deepStrictEqual(requests, []);
      }).pipe(Effect.provideService(HostProcess.Platform, platform)),
    );
  });
}
