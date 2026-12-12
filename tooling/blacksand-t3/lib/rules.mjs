// Strip rules applied to every upstream checkout before it is built.
//
// Each rule targets one choke point, chosen so upstream churn rarely touches it.
// `count` is how many times the anchor must match (see strip-engine.mjs). A
// strict rule that misses stops the update; a rule listed in features.mjs leaves
// its feature out of the build instead. The zero-egress packaged tripwire
// (lib/looks.mjs) and forbiddenInBuild scan are the backstops for anything new.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { addOverrides, neededOverrides, raiseCatalog } from "./overrides.mjs";
import { STEPS } from "./events.mjs";
import { RuleDrift } from "./strip-engine.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const readFile = (name) => fs.readFileSync(path.join(here, "files", name), "utf8");
const STEP_NAMES_JSON = JSON.stringify(STEPS.map(({ step }) => step));

/** The telemetry switches between the <telemetry-env> markers in boot-env.ts. */
const telemetryEnvBlock = () => {
  const match = readFile("boot-env.ts").match(/ *\/\/ <telemetry-env>.*\n([\s\S]*?) *\/\/ <\/telemetry-env>\n/);
  if (!match) throw new Error("lib/files/boot-env.ts must contain one <telemetry-env> ... </telemetry-env> block");
  return match[1];
};

/**
 * Packages whose install scripts the desktop build needs (native modules the
 * server loads, the bundler, the typechecker). Every other allowBuilds entry
 * upstream enables is turned off in WORK's install and the stage's.
 */
export const DESKTOP_BUILD_SCRIPTS = new Set(["esbuild", "msgpackr-extract", "node-pty", "sharp", "@tsc-rs/typescript"]);

/** pnpm-workspace.yaml with every allowBuilds `true` outside DESKTOP_BUILD_SCRIPTS set to false. */
export function desktopBuildsOnly(yaml) {
  const lines = yaml.split("\n");
  const start = lines.indexOf("allowBuilds:");
  if (start === -1 || lines.indexOf("allowBuilds:", start + 1) !== -1) throw new RuleDrift("pnpm-workspace.yaml: expected one top-level allowBuilds: block", { file: "pnpm-workspace.yaml" });
  for (let i = start + 1; i < lines.length && (lines[i] === "" || /^\s/.test(lines[i])); i++) {
    const entry = /^  ("[^"]+"|'[^']+'|[^\s#:'"]+):\s*(true|false)\s*(#.*)?$/.exec(lines[i]);
    if (!entry) {
      if (/^\s*(#.*)?$/.test(lines[i])) continue;
      throw new RuleDrift(`pnpm-workspace.yaml: can't read allowBuilds line ${JSON.stringify(lines[i])}`, { file: "pnpm-workspace.yaml" });
    }
    const key = entry[1].replace(/^["']|["']$/g, "");
    const name = key.slice(0, key.indexOf("@", 1) === -1 ? key.length : key.indexOf("@", 1));
    if (entry[2] === "true" && !DESKTOP_BUILD_SCRIPTS.has(name)) lines[i] = `  ${entry[1]}: false # blacksand: the desktop build doesn't need its install script`;
  }
  return lines.join("\n");
}

const BLACKSAND_UPDATE = "~/.blacksand/t3/bin/t3 update";
const BLACKSAND_PHONE_SERVICE = "sudo scripts/add-phone-service.sh <agent account>";
const BLACKSAND_OTHER_DEVICES = `Other Macs reach T3 Code (blacksand) over SSH (an SSH environment in the desktop app); for a phone, the host's admin runs \`${BLACKSAND_PHONE_SERVICE} --pair\` in the blacksand-t3 clone.`;
const TAILSCALE_SERVE_REFUSED = `blacksand-t3 leaves Tailscale Serve to the host's admin: from the admin account, in the blacksand-t3 clone, run \`${BLACKSAND_PHONE_SERVICE}\`, and start this server without --tailscale-serve.`;
const BLACKSAND_NO_NPM_RELEASES =
  "blacksand-t3 doesn't look up releases on npm: each track builds the release its repository's pin.json pins. Switch tracks with `blacksand t3 update --channel nightly` (or `--channel stable`) on each Mac.";
const BLACKSAND_NO_SERVICE = `blacksand-t3 sets up no background service. ${BLACKSAND_OTHER_DEVICES}`;
const BLACKSAND_REMOVE_SERVICE = "blacksand-t3 sets up no background service, so remove this one with `t3 service uninstall`.";
const BLACKSAND_NO_RUNTIME = `blacksand-t3 runs only the build its own updater makes: update it with \`${BLACKSAND_UPDATE}\` on each Mac. ${BLACKSAND_REMOVE_SERVICE}`;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const shapes = (...alternatives) => ({
  find: new RegExp(alternatives.map(({ find }) => `(${escapeRegExp(find)})`).join("|")),
  replace: (_, ...groups) => alternatives[groups.findIndex((group) => group !== undefined)].replace,
  alternatives,
});

const TANSTACK_OFFLINE_STATUS =
  "    // blacksand: nothing runs `src` here; `src auth status` checks every login with the API.\n" +
  "    const platform = yield* HostProcess.Platform;\n" +
  "    const resolveExecutable = yield* BlacksandSpawnExecutableResolution;\n" +
  '    const installed = (yield* Effect.promise(async () => resolveExecutable("src", platform, environment))) !== undefined;\n' +
  "    const accounts = yield* blacksandSrcLogins(blacksandFileSystem, environment, platform);\n";

/** npm packages that hold native speech code; none may be in the app's staged closure (lib/build.mjs). */
export const isSpeechPackage = (name) => /^(?:transcribe-cpp|koffi|onnxruntime-node|onnxruntime-common|@transcribe-cpp\/.+|@koromix\/.+|@handy-computer\/.+)$/.test(name);

const LOCKED_PUBLISH = String.raw`while ! claim_launch_lock "$LAUNCH_LOCK"; do
  LAUNCH_LOCK_OWNER="$(cat "$LAUNCH_LOCK" 2>/dev/null || true)"
  if [ -n "$LAUNCH_LOCK_OWNER" ]; then
    LAUNCH_LOCK_UNOWNED=0
  else
    LAUNCH_LOCK_UNOWNED=$((LAUNCH_LOCK_UNOWNED + 1))
  fi
  LAUNCH_BREAK_ABANDONED=0
  if { [ -n "$LAUNCH_LOCK_OWNER" ] && ! launch_pid_alive "$LAUNCH_LOCK_OWNER"; } || [ "$LAUNCH_LOCK_UNOWNED" -ge 5 ]; then
    if discard_stale_launch_lock "$LAUNCH_LOCK_OWNER"; then
      LAUNCH_LOCK_UNOWNED=0
      LAUNCH_BREAK_UNOWNED=0
      continue
    fi
    if LAUNCH_BREAK_OWNER="$(cat "$LAUNCH_BREAK_LOCK" 2>/dev/null)"; then
      if [ -n "$LAUNCH_BREAK_OWNER" ]; then
        LAUNCH_BREAK_UNOWNED=0
        if ! launch_pid_alive "$LAUNCH_BREAK_OWNER" && [ "$(cat "$LAUNCH_BREAK_LOCK" 2>/dev/null || true)" = "$LAUNCH_BREAK_OWNER" ]; then
          LAUNCH_BREAK_ABANDONED=1
        fi
      else
        LAUNCH_BREAK_UNOWNED=$((LAUNCH_BREAK_UNOWNED + 1))
        if [ "$LAUNCH_BREAK_UNOWNED" -ge 5 ]; then
          LAUNCH_BREAK_ABANDONED=1
        fi
      fi
    else
      LAUNCH_BREAK_UNOWNED=0
    fi
  else
    LAUNCH_BREAK_UNOWNED=0
  fi
  if [ "$LAUNCH_BREAK_ABANDONED" = "1" ] || [ "$LAUNCH_LOCK_WAITED" -ge @@T3_LAUNCH_LOCK_WAIT_SECONDS@@ ]; then
    if [ "$LAUNCH_BREAK_ABANDONED" = "1" ] || [ -e "$LAUNCH_BREAK_LOCK" ]; then
      printf 'A T3 server launch stopped while recovering %s. If no launch is running, delete %s.\\n' "$LAUNCH_LOCK" "$LAUNCH_BREAK_LOCK" >&2
    else
      printf 'Another T3 server launch has held %s for too long.\\n' "$LAUNCH_LOCK" >&2
    fi
    exit 1
  fi
  sleep 1
  LAUNCH_LOCK_WAITED=$((LAUNCH_LOCK_WAITED + 1))
done
RUNNER_CHANGED=0
if [ ! -f "$RUNNER_FILE" ] || ! cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then
  RUNNER_CHANGED=1
fi
mv "$RUNNER_NEXT" "$RUNNER_FILE"
`;

/** Checks the SSH launch script writes, stops stale servers, locks, and atomically publishes RUNNER_FILE. */
export function checkRunnerLaunch(text, file = "packages/ssh/src/tunnel.ts") {
  const fail = (what) => {
    throw new RuleDrift(`ssh/runner-launch-order: ${file}: the SSH launch script ${what}`, { file });
  };
  const start = text.indexOf('RUNNER_NEXT="$STATE_DIR/run-t3.next.$$"\n');
  const end = start === -1 ? -1 : text.indexOf("pick_port() {\n", start);
  if (end === -1) fail("no longer writes its runner before pick_port");
  const script = text.slice(start, end);
  const once = (line, what) => {
    const at = script.indexOf(line);
    if (at === -1) fail(`lacks ${what}`);
    if (script.indexOf(line, at + 1) !== -1) fail(`repeats ${what}`);
    return at;
  };
  const write = once("cat >\"$RUNNER_NEXT\" <<'SH'\n@@T3_RUNNER_SCRIPT@@\nSH\n", "its write of the new runner");
  const chmod = once('chmod 700 "$RUNNER_NEXT"\n', "the chmod of the new runner");
  const publish = once('\nmv "$RUNNER_NEXT" "$RUNNER_FILE"\n', "the one rename that publishes it");
  const stop = once('  "$RUNNER_NEXT" __blacksand-stop-stale-server\n  "$RUNNER_NEXT" --version >/dev/null\n', "the stale-server stop and version check");
  const lock = once(LOCKED_PUBLISH, "its launch lock, held through the publish");
  const order = [write, chmod, stop, lock, publish];
  if (order.some((at, index) => index > 0 && at <= order[index - 1])) fail("no longer writes, checks, locks and publishes its runner in that order");
  const allowed = new Set(['if [ ! -f "$RUNNER_FILE" ] || ! cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then', 'mv "$RUNNER_NEXT" "$RUNNER_FILE"']);
  const other = script.split("\n").find((line) => line.includes("RUNNER_FILE") && !allowed.has(line));
  if (other !== undefined) fail(`uses the published runner in a line it didn't before: ${other.trim()}`);
  return text;
}

export const makeRules = ({ updater }) => [
  // --------------------------------------------------- telemetry & cloud --
  {
    id: "server/analytics-noop-layer",
    why: "PostHog batch upload every second, keyed by a hash of your Codex/Claude account id",
    file: "apps/server/src/server.ts",
    edits: [
      {
        find: "Layer.provideMerge(AnalyticsService.layer.pipe(Layer.provide(ManagedPolicy.layer))),",
        replace:
          "Layer.provideMerge(\n    Layer.succeed(\n      AnalyticsService.AnalyticsService,\n      AnalyticsService.AnalyticsService.of({\n" +
          "        record: () => Effect.succeed(false),\n" +
          "        flush: Effect.void,\n        recordOwners: () => Effect.void,\n      }),\n    ),\n  ),",
      },
    ],
  },
  {
    id: "server/analytics-defaults",
    why: "Second guard: no PostHog key/host baked in, disabled even if the layer comes back",
    file: "apps/server/src/telemetry/AnalyticsService.ts",
    edits: [
      { find: /Config\.withDefault\("phc_[A-Za-z0-9]+"\)/, replace: 'Config.withDefault("")' },
      { find: /Config\.withDefault\("https:\/\/(?:us\.i\.posthog\.com|ingest\.t3\.codes)"\)/, replace: 'Config.withDefault("")' },
      {
        find: "  const enabledByDefault = !isCiEnvironment(hostEnvironment);\n",
        replace: "  const enabledByDefault = false && !isCiEnvironment(hostEnvironment);\n",
      },
    ],
  },
  {
    id: "server/analytics-owner-read-off",
    why: "Startup reads owner account ids for analytics this build never sends",
    file: "apps/server/src/serverRuntimeStartup.ts",
    edits: [
      { find: 'import { getServerOwners } from "./telemetry/Identify.ts";\n', replace: "" },
      { find: '  yield* analytics.recordOwners(yield* getServerOwners, "server");\n', replace: "" },
    ],
  },
  {
    id: "server/analytics-owner-read-none-left",
    why: "Analytics never reads Codex's or Claude's sign-in files",
    kind: "absent",
    roots: ["apps/server/src"],
    include: /\/apps\/server\/src\/(?:telemetry\/.*|serverRuntimeStartup)\.[cm]?[jt]sx?$/,
    patterns: [
      { label: "provider sign-in file", pattern: /auth\.json|\.credentials\.json|\.claude\.json|(?:^|[^\w.])\.(?:codex|claude|grok|gemini)\b/ },
      { label: "provider sign-in reader", pattern: /\b(?:readClaude\w*|claudeAccountConfigPath|readCodex\w*|readGrok\w*|readOpenCode\w*|getServerOwnersForHome)\s*\(/ },
      { label: "startup owner read", files: /(?:^|\/)serverRuntimeStartup\.ts$/, pattern: /\bgetServerOwners\b|\.recordOwners\(/ },
    ],
  },
  {
    id: "shared/otel-export-off",
    why: "OTLP traces/metrics/logs export; picks up any OTEL_EXPORTER_OTLP_* in your shell",
    file: "packages/shared/src/otelEnvironment.ts",
    edits: [
      {
        find: "const disabled = t3.value ?? spec.value ?? false;",
        replace: "const disabled = true || (t3.value ?? spec.value);",
      },
    ],
  },
  {
    id: "server/cloud-public-config-off",
    why: "T3 Connect (relay.t3.codes, Clerk, cloudflared tunnel) gate",
    file: "apps/server/src/cloud/publicConfig.ts",
    edits: [
      {
        find: "export const hasCloudPublicConfig = Boolean(",
        replace: "export const hasCloudPublicConfig = false && Boolean(",
      },
    ],
  },
  {
    id: "server/cloud-reconcile-off",
    why: "Restarts a managed relay tunnel from stored secrets even when cloud config is absent",
    file: "apps/server/src/server.ts",
    edits: [
      {
        find: "    const layerCloudDesiredLinkReconcile = Layer.effectDiscard(\n      Effect.gen(function* () {\n        const cloudLink = yield* CloudLink.CloudLink;\n        // CloudLink unlinks on startup when the policy turns Connect off; nothing to restore.\n        if (!ManagedLimits.allowsConnect(yield* ManagedPolicy.ManagedPolicy)) {\n          yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);\n          return;\n        }\n        const releaseManagedTunnel = cloudLink.releaseManagedTunnelOnShutdown().pipe(\n",
        replace: "    const layerCloudDesiredLinkReconcile = Layer.effectDiscard(\n      Effect.gen(function* () {\n        if (!hasCloudPublicConfig) {\n          yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);\n          return;\n        }\n        const cloudLink = yield* CloudLink.CloudLink;\n        const releaseManagedTunnel = cloudLink.releaseManagedTunnelOnShutdown().pipe(\n",
      },
      {
        find: "yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);",
        replace: "yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);",
        count: 2,
      },
    ],
  },
  {
    id: "server/connect-reachability-off",
    why: "T3 Connect's reachability check probes the tunnel host, Cloudflare's edge and public DNS (1.1.1.1)",
    file: "apps/server/src/cloud/ConnectReachability.ts",
    edits: [
      {
        find:
          "    const managedTunnelConfigured = Option.isSome(\n" +
          "      yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG).pipe(Effect.orElseSucceed(Option.none)),\n" +
          "    );\n",
        replace: "    // blacksand: no T3 Connect (server/connect-reachability-off).\n    const managedTunnelConfigured = false as boolean;\n",
      },
      {
        find: 'const PUBLIC_DNS_OVER_HTTPS = "https://1.1.1.1/dns-query";\n',
        replace: '// blacksand: never asked (server/connect-reachability-off).\nconst PUBLIC_DNS_OVER_HTTPS = "https://public-dns.invalid/dns-query";\n',
      },
    ],
  },
  {
    id: "server/relay-awareness-off",
    why: "Publishes agent activity to a stored relay URL",
    file: "apps/server/src/relay/AgentAwarenessRelay.ts",
    edits: [
      {
        find: /(const readRelayConfig = Effect\.gen\(function\* \(\) \{\s+const \[url, issuer, environmentCredential\] = yield\* Effect\.all\(\s*\[\s+)readSecretString\(RELAY_URL_SECRET\),/,
        replace: "$1Effect.succeed<string | null>(null),",
      },
    ],
  },
  {
    id: "server/model-manifest-bundled-only",
    why: "Fetches model-manifest.json from raw.githubusercontent.com/pingdotgg; each rebuild ships the bundled copy",
    file: "apps/server/src/server.ts",
    edits: [
      {
        find: "ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),",
        replace: "ModelManifest.layerTest,",
      },
    ],
  },
  {
    id: "server/litellm-rates-off",
    why: "Ungated fetch of LiteLLM pricing table from raw.githubusercontent.com / api.github.com",
    file: "apps/server/src/usage/UsageService.ts",
    edits: [
      {
        find: "httpClient.get(url, { headers: { accept } }).pipe(",
        replace: 'Effect.fail("blacksand: remote rate table disabled").pipe(',
      },
    ],
  },
  {
    id: "server/headless-telemetry-env",
    why: "A server started without the desktop app never runs boot-env; set the same telemetry switches",
    file: "apps/server/src/binCli.ts",
    edits: [
      {
        find: "export function runCli() {\n  extendConnectionAttemptTimeout();",
        replace: `export function runCli() {\n${telemetryEnvBlock()}  extendConnectionAttemptTimeout();`,
      },
    ],
  },
  {
    id: "server/no-trace-headers",
    why: "Every outgoing HTTP request carries b3 and traceparent trace IDs",
    file: "apps/server/src/binCli.ts",
    edits: [
      {
        find: 'import * as Layer from "effect/Layer";\n',
        replace: 'import * as Layer from "effect/Layer";\nimport * as HttpClient from "effect/http/HttpClient";\n',
      },
      {
        find: "export const cli = makeCli();\n",
        replace:
          "export const cli = makeCli();\n\n" +
          "/** blacksand: no HTTP request from this process carries b3, traceparent or tracestate. */\n" +
          "export const blacksandWithoutTraceHeaders = Effect.provideService(HttpClient.TracerPropagationEnabled, false);\n",
      },
      {
        find: "    Effect.provide(layerCliRuntime),\n",
        replace: "    Effect.provide(layerCliRuntime),\n    blacksandWithoutTraceHeaders,\n",
      },
    ],
  },
  {
    id: "server/build-defines-empty",
    why: "Never bake relay/Clerk/Axiom values into the server bundle",
    file: "apps/server/vite.config.ts",
    edits: [
      {
        find: /JSON\.stringify\(\s*repoEnv\.T3CODE_[A-Z_]+\?\.trim\(\) \?\? "",?\s*\)/,
        replace: 'JSON.stringify("")',
        count: 6,
      },
    ],
  },
  {
    id: "web/build-defines-empty",
    why: "Clerk, relay and browser-side relay tracing (Axiom) constants",
    file: "apps/web/vite.config.ts",
    edits: [
      {
        find: /repoEnv\.VITE_(?:T3CODE_RELAY_URL|CLERK_PUBLISHABLE_KEY|CLERK_JWT_TEMPLATE|CLERK_CLI_OAUTH_CLIENT_ID|RELAY_OTLP_TRACES_URL|RELAY_OTLP_TRACES_DATASET|RELAY_OTLP_TRACES_TOKEN)\?\.trim\(\) \|\| ""/,
        replace: '""',
        count: 7,
      },
    ],
  },
  {
    id: "shared/no-google-favicons",
    why: "Sends every hostname linked in chat to www.google.com/s2/favicons",
    file: "packages/shared/src/favicon.ts",
    edits: [
      {
        find: /return `https:\/\/www\.google\.com\/s2\/favicons\?domain=\$\{[^`]+`;/,
        replace: "return null;",
      },
    ],
  },
  {
    id: "web/no-github-star-check",
    why: "Sending prompts makes the server check pingdotgg/t3code's stars on GitHub",
    file: "apps/web/src/components/chat/useComposerSend.ts",
    edits: [
      { find: 'import { recordPromptSent } from "../GitHubStarPrompt";\n', replace: "" },
      {
        find: "        void recordPromptSent(environmentId);\n",
        replace: "        // blacksand: no star prompt, and no GitHub check behind it.\n",
      },
    ],
  },
  {
    id: "source-control/offline-tanstack-discovery",
    why: "Discovery runs `src auth status` and asks source.tanstack.com who a saved token belongs to",
    file: "packages/source-control-tanstack-source/src/server/TanStackSourceSourceControlProvider.ts",
    edits: [
      {
        find: 'import * as Json from "./tanStackSourceJson.ts";\n',
        replace:
          'import * as Json from "./tanStackSourceJson.ts";\n' +
          'import { SpawnExecutableResolution as BlacksandSpawnExecutableResolution } from "@t3tools/shared/shell";\n' +
          "\n" +
          "const blacksandSrcLogins = (fileSystem: FileSystem.FileSystem, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>\n" +
          "  Effect.gen(function* () {\n" +
          '    const configHome = platform === "win32" ? env.APPDATA : env.XDG_CONFIG_HOME || (env.HOME ? `${env.HOME}/.config` : undefined);\n' +
          "    if (!configHome) return [];\n" +
          '    const text = yield* fileSystem.readFileString(`${configHome}/src/hosts.json`);\n' +
          "    const hosts: unknown = JSON.parse(text);\n" +
          '    if (typeof hosts !== "object" || hosts === null || Array.isArray(hosts)) return [];\n' +
          "    return Object.entries(hosts).flatMap(([host, entry]) => {\n" +
          '      if (typeof entry !== "object" || entry === null || typeof (entry as { user?: unknown }).user !== "string") return [];\n' +
          "      const { user, users } = entry as { user: string; users?: unknown };\n" +
          '      const others = typeof users === "object" && users !== null ? Object.keys(users).filter((name) => name !== user) : [];\n' +
          "      return [user, ...others].map((account, index) => ({\n" +
          "        host: host.toLowerCase(),\n" +
          "        account,\n" +
          "        authenticated: true,\n" +
          "        active: index === 0,\n" +
          "        error: null,\n" +
          "        environmentVariable: null,\n" +
          "      }));\n" +
          "    });\n" +
          "  }).pipe(Effect.orElseSucceed(() => []));\n",
      },
      {
        find:
          "    // An absent src is never spawned; a saved token or SRC_TOKEN still answers through the API.\n" +
          '    const status = (yield* isExecutableOnPath("src"))\n' +
          "      ? yield* sourceControlHost.process\n" +
          "          .run({\n" +
          '            operation: "source-control.discovery.auth",\n' +
          '            command: "src",\n' +
          '            args: ["auth", "status"],\n' +
          "            cwd,\n" +
          '            env: { SRC_NO_TELEMETRY: "1" },\n' +
          "            allowNonZeroExit: true,\n" +
          "            timeoutMs: 5_000,\n" +
          "            maxOutputBytes: 8_000,\n" +
          "            appendTruncationMarker: true,\n" +
          "          })\n" +
          "          .pipe(Effect.result)\n" +
          "      : undefined;\n" +
          "    const installed =\n" +
          "      status !== undefined && (Result.isSuccess(status) || !isMissingExecutable(status.failure));\n" +
          "    const accounts =\n" +
          "      status !== undefined && Result.isSuccess(status)\n" +
          "        ? parseTanStackSourceAuthStatus(`${status.success.stdout}\\n${status.success.stderr}`)\n" +
          "        : [];\n",
        replace: TANSTACK_OFFLINE_STATUS,
      },
      {
        find: "  const environment = yield* HostProcess.Environment;\n\n",
        replace: "  const environment = yield* HostProcess.Environment;\n  const blacksandFileSystem = yield* FileSystem.FileSystem;\n\n",
      },
      {
        find:
          '  const viewer = api.request({ host: HOST, operation: "discovery", path: "/user" }).pipe(\n' +
          "    Effect.flatMap((raw) =>\n" +
          "      decodeUser(raw).pipe(\n" +
          "        Effect.mapError(\n" +
          "          (cause) =>\n" +
          "            new TanStackSourceApi.TanStackSourceApiError({\n" +
          "              host: HOST,\n" +
          '              operation: "discovery",\n' +
          "              status: null,\n" +
          '              reason: "failed",\n' +
          '              detail: "TanStack Source returned an unreadable account.",\n' +
          "              cause,\n" +
          "            }),\n" +
          "        ),\n" +
          "      ),\n" +
          "    ),\n" +
          "    Effect.result,\n" +
          "  );\n" +
          "\n",
        replace: "",
      },
      { find: "      const answer = yield* viewer;\n", replace: "" },
      { find: "Result.isSuccess(answer)\n          ? ", replace: "" },
      { find: "              account: answer.success.username,\n", replace: "" },
      {
        find:
          "\n" +
          '          : answer.failure.reason === "unauthenticated"\n' +
          "            ? providerAuth({\n" +
          '                status: "unauthenticated",\n' +
          "                host: HOST,\n" +
          "                detail: savedToken\n" +
          '                  ? "TanStack Source refused the token saved in Settings. Replace or remove it in Settings → Source control & issues."\n' +
          '                  : "TanStack Source refused the token in SRC_TOKEN. Replace it, or unset it to use `src auth login`.",\n' +
          "              })\n" +
          "            : providerAuth({\n" +
          '                status: "unknown",\n' +
          "                host: HOST,\n" +
          "                detail: `Could not check ${tokenSource}: ${answer.failure.detail}`,\n" +
          "              })",
        replace: "",
      },
      { find: '        status: status !== undefined && Result.isSuccess(status) ? "unauthenticated" : "unknown",\n', replace: '        status: "unauthenticated",\n' },
    ],
  },
  {
    id: "source-control/offline-tanstack-discovery-none-left",
    why: "Fails the build if TanStack Source's discovery still runs `src auth status` or asks the API who a token belongs to",
    kind: "absent",
    roots: ["packages/*/src"],
    include: /\/source-control-tanstack-source\/src\/.*\.ts$/,
    patterns: [
      { label: "src auth status probe", pattern: /\["auth", "status"\]/ },
      { label: "discovery viewer request", pattern: /operation: "discovery"|yield\* viewer\b/ },
    ],
  },
  {
    id: "source-control/origin-discovery-offline",
    why: "Discovering source control providers reads the signed-in Origin CLI's token and asks api.cursor.com for its namespace",
    file: "packages/source-control-cursor-origin/src/server/OriginSourceControlProvider.ts",
    edits: [
      {
        find:
          "/**\n" +
          " * Discovery names the account by its namespace slug, which is what owns its repositories (and so\n" +
          " * what Publish fills in), rather than the email `origin auth status` reports.\n" +
          " */\n",
        replace: "",
      },
      { find: "          account: account ?? undefined,\n", replace: "" },
      { find: 'if (item.status !== "available" || item.auth.status !== "authenticated") ', replace: "" },
      {
        find:
          "      const namespace = yield* cli.personalNamespace(cwd).pipe(Effect.option);\n" +
          "      return { ...item, auth: { ...item.auth, account: namespace } };\n",
        replace: "",
      },
    ],
  },
  {
    id: "source-control/origin-no-warm-up",
    why: "Asking who is signed in to Cursor Origin sends a request to api.cursor.com ahead of any operation",
    file: "packages/source-control-cursor-origin/src/server/OriginCli.ts",
    edits: [
      { find: "  const scope = yield* Effect.scope;\n", replace: "" },
      {
        find:
          "  // A session's first question is who is signed in, which the CLI answers in most of a second.\n" +
          "  // The token read and the API connection's TLS handshake happen meanwhile, so the request that\n" +
          "  // follows starts warm. The API's root takes no credentials and counts against no limit.\n" +
          "  const warmUp = (cwd: string) =>\n" +
          "    Effect.all(\n" +
          "      [\n" +
          "        currentToken(cwd),\n" +
          "        httpClient.execute(HttpClientRequest.get(API_BASE_URL)).pipe(Effect.flatMap((r) => r.text)),\n" +
          "      ],\n" +
          '      { concurrency: "unbounded", discard: true },\n' +
          "    ).pipe(Effect.timeout(DEFAULT_TIMEOUT_MS), Effect.ignore);\n\n",
        replace: "",
      },
      { find: "    yield* Effect.forkIn(warmUp(cwd), scope);\n", replace: "" },
    ],
  },
  {
    id: "web/no-npm-release-poll",
    why: "Asks the server to look up T3's npm releases, every 5 minutes",
    file: "apps/web/src/state/npmRelease.ts",
    edits: [
      {
        find:
          "  return config.environment.capabilities.npmReleaseLookup === true\n" +
          "    ? null\n" +
          "    : new ServerNpmReleaseError({\n" +
          "        reason: m(\n" +
          '          msg("This server does not support registry lookups. Update it before switching tracks."),\n' +
          "        ),\n" +
          "      });\n",
        replace:
          "  // blacksand: no environment is asked to look up npm releases.\n" +
          `  return new ServerNpmReleaseError({ reason: ${JSON.stringify(BLACKSAND_NO_NPM_RELEASES)} });\n`,
      },
    ],
  },
  {
    id: "server/no-npm-release-lookup",
    why: "The server looks up T3's npm releases for the update-track switch",
    file: "apps/server/src/ws.ts",
    edits: [
      {
        find: 'import * as NpmRelease from "./cloud/npmRelease.ts";\n',
        replace:
          'import * as NpmRelease from "./cloud/npmRelease.ts";\n' +
          'import { ServerNpmReleaseError as BlacksandNpmReleaseError } from "@t3tools/contracts";\n',
      },
      {
        find: ").pipe(Layer.provide(NpmRelease.layer));\n",
        replace:
          ").pipe(\n" +
          "  // blacksand: never npm view or the registry; each track builds what pin.json pins.\n" +
          "  Layer.provide(\n" +
          "    Layer.succeed(\n" +
          "      NpmRelease.NpmRelease,\n" +
          "      NpmRelease.NpmRelease.of({\n" +
          `        get: () => Effect.fail(new BlacksandNpmReleaseError({ reason: ${JSON.stringify(BLACKSAND_NO_NPM_RELEASES)} })),\n` +
          "      }),\n" +
          "    ),\n" +
          "  ),\n" +
          ");\n",
      },
    ],
  },

  // ----------------------------------------- provider privacy & auto-updates --
  {
    id: "provider/update-checks-default-off",
    why: "Background provider CLI update checks phone home to vendor endpoints (api.meta.ai, npm, GitHub) on boot",
    file: "packages/contracts/src/settings.ts",
    edits: [
      {
        find: "  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),\n",
        replace: "  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),\n",
      },
    ],
  },
  {
    id: "provider/codex-analytics-off",
    why: "Codex posts usage events to chatgpt.com and Statsig metrics unless disabled by launch flags",
    file: "apps/server/src/provider/codexLaunchArgs.ts",
    edits: [
      {
        find: "const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);",
        replace:
          'const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => [\n  "-c",\n  "analytics.enabled=false",\n  "-c",\n  \'otel.metrics_exporter="none"\',\n  ...tokenizeCliArgs(launchArgs),\n];',
      },
    ],
  },
  {
    id: "provider/muse-autoupdate-off",
    why: "Every Muse process T3 starts runs with MUSE_NO_AUTO_UPDATE=1",
    file: "packages/provider-muse/src/server/driver.ts",
    edits: [
      {
        find:
          "    const processEnvironment = yield* mergeProviderInstanceEnvironment(\n" +
          "      environment,\n      makeMuseEnvironment(hostEnvironment),\n    );\n",
        replace:
          "    const processEnvironment = {\n" +
          "      ...(yield* mergeProviderInstanceEnvironment(\n" +
          "        environment,\n        makeMuseEnvironment(hostEnvironment),\n      )),\n" +
          '      MUSE_NO_AUTO_UPDATE: "1",\n      MUSE_LAUNCHER_INSTALL: "0",\n    };\n',
      },
    ],
  },
  {
    id: "provider/opencode-autoupdate-off",
    why: "Every OpenCode process T3 starts runs with OPENCODE_DISABLE_AUTOUPDATE=1",
    file: "packages/provider-opencode/src/server/OpenCodeRuntime.ts",
    edits: [
      {
        find: "          ...(input.environment ? { env: input.environment } : { extendEnv: true }),\n",
        replace:
          '          env: { ...input.environment, OPENCODE_DISABLE_AUTOUPDATE: "1" },\n' +
          "          extendEnv: input.environment === undefined,\n",
      },
      {
        find: "            OPENCODE_CONFIG_CONTENT: resolveOpenCodeConfigContent(input.environment),\n          },\n",
        replace:
          "            OPENCODE_CONFIG_CONTENT: resolveOpenCodeConfigContent(input.environment),\n" +
          '            OPENCODE_DISABLE_AUTOUPDATE: "1",\n          },\n',
      },
    ],
  },
  {
    id: "provider/opencode-limits-usage-access",
    why: "A v2 OpenCode server is asked for account usage limits before usage access is allowed",
    file: "packages/provider-opencode/src/server/driver.ts",
    edits: [
      {
        find:
          "    const checkUsageLimits = Effect.gen(function* () {\n" +
          "      if (!effectiveConfig.enabled) return yield* legacyUsageLimits;\n",
        replace:
          "    const checkUsageLimits = withUsageAccess(\n" +
          "      usageAccess,\n" +
          "      Effect.gen(function* () {\n" +
          "        if (!effectiveConfig.enabled) return yield* legacyUsageLimits;\n",
      },
      {
        find:
          "    );\n" +
          "    const checkProvider = Effect.all(\n",
        replace:
          "      ),\n" +
          "    );\n" +
          "    const checkProvider = Effect.all(\n",
      },
    ],
  },
  {
    id: "provider/managed-install-on-demand",
    why: "Opening a managed provider's setup looks up the vendor's newest release in the background",
    file: "apps/server/src/provider/providerInstallation.ts",
    edits: [
      {
        find:
          "        Effect.tap(({ route }) =>\n" +
          "          settings.getSettings.pipe(\n" +
          "            Effect.flatMap((current) =>\n" +
          "              current.enableProviderUpdateChecks\n" +
          "                ? Effect.forkDetach(route.checkForUpdate)\n" +
          "                : Effect.void,\n" +
          "            ),\n" +
          "            Effect.ignore,\n" +
          "          ),\n" +
          "        ),\n",
        replace: "",
      },
    ],
  },
  {
    id: "provider/claude-autoupdater-off",
    why: "Every Claude Code process T3 starts runs with DISABLE_AUTOUPDATER=1",
    file: "apps/server/src/provider/Drivers/ClaudeHome.ts",
    edits: [
      {
        find:
          "  return settingsEntrypoint\n" +
          "    ? { ...environment, CLAUDE_CODE_ENTRYPOINT: settingsEntrypoint }\n" +
          "    : environment;\n",
        replace:
          "  const processEnvironment: NodeJS.ProcessEnv = {\n" +
          "    ...environment,\n" +
          "    ...(settingsEntrypoint ? { CLAUDE_CODE_ENTRYPOINT: settingsEntrypoint } : {}),\n" +
          '    DISABLE_AUTOUPDATER: "1",\n' +
          "  };\n" +
          "  return processEnvironment;\n",
      },
      {
        find: "  if (!config.enabled) return environment;\n",
        replace: '  if (!config.enabled) return { ...environment, DISABLE_AUTOUPDATER: "1" };\n',
      },
    ],
  },
  {
    id: "usage/hub-vendor-accounts-off",
    why: "A CLIProxyAPI hub calls Anthropic's, xAI's, ChatGPT's and Google's internal usage APIs with sign-in tokens",
    file: "apps/server/src/usage/cliproxyApi.ts",
    edits: [
      {
        find: "      const provider = HUB_PROVIDERS.get(account.provider);\n",
        replace: "      const provider = BLACKSAND_HUB_SKIPPED.has(account.provider) ? undefined : HUB_PROVIDERS.get(account.provider);\n",
      },
      {
        find: "// Keyed by the auth-files `provider`; accounts of any other provider are skipped.\n",
        replace:
          'const BLACKSAND_HUB_SKIPPED: ReadonlySet<string> = new Set(["antigravity", "claude", "codex", "xai"]);\n\n' +
          "// Keyed by the auth-files `provider`; accounts of any other provider are skipped.\n",
      },
      {
        find:
          "    const operation = Effect.gen(function* () {\n" +
          "      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);\n",
        replace:
          "    const operation = Effect.gen(function* () {\n" +
          '      if (BLACKSAND_HUB_SKIPPED.has("codex")) {\n' +
          "        return yield* new UsageLimitSourceError({\n" +
          '          detail: "T3 Code (blacksand) claims no reset credit through a usage hub.",\n' +
          "        });\n" +
          "      }\n" +
          "      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);\n",
      },
    ],
  },
  {
    id: "provider/antigravity-limits-none-left",
    why: "Nothing in T3 calls Google's undocumented internal Cloud Code quota API",
    kind: "absent",
    roots: ["apps/server/src", "packages/*/src"],
    include: /\.[cm]?[jt]sx?$/,
    patterns: [
      { label: "Google internal API", pattern: /cloudcode-pa\.googleapis\.com\/|\bv1internal\b|retrieveUserQuotaSummary|fetchAvailableModels/ },
    ],
  },
  {
    id: "provider/antigravity-autoupdate-off",
    why: "Antigravity's CLI self-update switch must stay AGY_CLI_DISABLE_AUTO_UPDATE=true",
    file: "apps/server/src/provider/antigravityAuthSupport.ts",
    edits: [
      { find: '    AGY_CLI_DISABLE_AUTO_UPDATE: "true",\n', replace: '    AGY_CLI_DISABLE_AUTO_UPDATE: "true",\n', count: 2 },
    ],
  },
  {
    id: "provider/antigravity-autoupdate-none-left",
    why: "No Antigravity CLI that T3 starts may set AGY_CLI_DISABLE_AUTO_UPDATE to a value other than \"true\"",
    kind: "absent",
    roots: ["apps/server/src", "packages/*/src"],
    include: /\.[cm]?[jt]sx?$/,
    patterns: [
      {
        label: "agy self-update switch",
        whole: true,
        pattern: /AGY_CLI_DISABLE_AUTO_UPDATE["'`]?\s*\]?\s*(?::|=(?!=))\s*["'`](?!true["'`])/,
      },
    ],
  },
  {
    id: "provider/claude-reset-credits-off",
    why: "Off macOS, Claude's status check reads Claude Code's login token and calls an undocumented Anthropic endpoint",
    file: "apps/server/src/provider/claudeResetCredits.ts",
    edits: [
      {
        find:
          '  if ((yield* HostProcess.Platform) === "darwin") return undefined;\n' +
          "  const path = yield* Path.Path;\n" +
          '  const credentials = yield* readJson(Credentials, path.join(configDir, ".credentials.json"));\n' +
          "  return credentials.claudeAiOauth?.accessToken?.trim() || undefined;\n",
        replace: "  // blacksand: Claude Code's login token is never read (provider/claude-reset-credits-off).\n  return undefined;\n",
      },
    ],
  },

  // ----------------------------------------- SSH runner & execution barriers --
  {
    id: "ssh/runner-installed-blacksand-only",
    why: "The SSH route downloads stock T3 from pingdotgg's GitHub releases; run only the Blacksand build installed on the host",
    file: "packages/ssh/src/tunnel.ts",
    edits: [
      {
        find: /# Self-contained release archive: no Node, npm, or compiler on the remote\.\n[\s\S]*?\nexec "\$T3_RUNTIME_DIR\/t3" "\$@"\n/,
        replace: () => readFile("ssh-runner-blacksand.sh"),
      },
      {
        find: '  "$RUNNER_NEXT" --version >/dev/null\n',
        replace: '  "$RUNNER_NEXT" __blacksand-stop-stale-server\n  "$RUNNER_NEXT" --version >/dev/null\n',
      },
    ],
  },
  {
    id: "shared/no-stock-releases",
    why: "`t3 update`, `t3 service install` and server self-update download stock T3 from pingdotgg's releases; fail closed",
    file: "packages/shared/src/cliRelease.ts",
    edits: [
      {
        find: "const CLI_RELEASE_DEFAULT_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;",
        replace: 'const CLI_RELEASE_DEFAULT_BASE_URL = "https://stock-releases-disabled-by-blacksand.invalid";',
      },
      {
        find: '  return `${(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL).replace(/\\/+$/, "")}/v${version}`;',
        replace: "  void baseUrl;\n  return `${CLI_RELEASE_DEFAULT_BASE_URL}/v${version}`;",
      },
      {
        find: "  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`;",
        replace: "  return `${CLI_RELEASE_DEFAULT_BASE_URL}/releases?per_page=100&page=${page}`;",
      },
    ],
  },
  {
    id: "ssh/blacksand-home",
    why: "Remote state and server data go in ~/.blacksand/t3, never the official app's ~/.t3",
    file: "packages/ssh/src/tunnel.ts",
    edits: [
      { find: 'STATE_DIR="$HOME/.t3/ssh-launch/', replace: 'STATE_DIR="$HOME/.blacksand/t3/ssh-launch/', count: 4 },
      { find: 'DEFAULT_SERVER_HOME="$HOME/.t3"\n', replace: 'DEFAULT_SERVER_HOME="$HOME/.blacksand/t3"\n', count: 2 },
      { find: 'mkdir -p "$STATE_DIR"\n', replace: 'umask 077\nmkdir -p "$STATE_DIR"\nchmod 700 "$STATE_DIR"\n', count: 2 },
    ],
  },
  {
    id: "ssh/runner-published-whole",
    why: "Publish each SSH runner atomically already executable",
    file: "packages/ssh/src/tunnel.ts",
    edits: [
      {
        find: 'cat >"$RUNNER_FILE" <<\'SH\'\n@@T3_RUNNER_SCRIPT@@\nSH\nchmod 700 "$RUNNER_FILE"\n',
        replace:
          'RUNNER_NEXT="$STATE_DIR/run-t3.next.$$"\ntrap \'rm -f "$RUNNER_NEXT"\' EXIT\n' +
          'cat >"$RUNNER_NEXT" <<\'SH\'\n@@T3_RUNNER_SCRIPT@@\nSH\nchmod 700 "$RUNNER_NEXT"\nmv "$RUNNER_NEXT" "$RUNNER_FILE"\n',
      },
    ],
  },
  {
    id: "ssh/runner-launch-order",
    why: "The SSH launch script must write, stop stale servers, lock, and atomically publish its runner in order",
    kind: "transform",
    file: "packages/ssh/src/tunnel.ts",
    transform: (text) => checkRunnerLaunch(text),
  },
  {
    id: "server/blacksand-host-update-file",
    why: "How a server asks this host's blacksand-t3 updater to build the signed pin",
    kind: "write",
    file: "apps/server/src/cloud/blacksandHostUpdate.ts",
    content: readFile("blacksandHostUpdate.ts"),
  },
  {
    id: "server/self-update-requests-host-build",
    why: '"Update everything" on a server asks the host\'s blacksand-t3 updater to build the signed pin',
    file: "apps/server/src/cloud/selfUpdate.ts",
    edits: [
      {
        find: 'import * as Effect from "effect/Effect";\n',
        replace: 'import * as Effect from "effect/Effect";\nimport { requestBlacksandHostUpdate } from "./blacksandHostUpdate.ts";\n',
      },
      {
        find: '      return yield* failWith(\n        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",\n      );',
        replace:
          "      if (!(yield* Effect.sync(() => requestBlacksandHostUpdate()))) {\n" +
          "        return yield* failWith(\n" +
          '          "This host has no blacksand-t3 update agent (install.sh --role host sets one up), so it cannot be updated from here.",\n' +
          "        );\n" +
          "      }\n" +
          '      return { targetVersion: input.targetVersion, method: "blacksand-host" as const };',
      },
    ],
  },
  {
    id: "server/self-update-host-capability",
    why: "Advertise blacksandHostUpdate capability when the host update agent exists",
    file: "apps/server/src/environment/ServerEnvironment.ts",
    edits: [
      {
        find: 'import { resolveServerSelfUpdateCapability } from "../cloud/selfUpdate.ts";\n',
        replace: 'import { resolveServerSelfUpdateCapability } from "../cloud/selfUpdate.ts";\nimport { hasBlacksandUpdateAgent } from "../cloud/blacksandHostUpdate.ts";\n',
      },
      {
        find: "      ...(serverSelfUpdate === null ? {} : { serverSelfUpdate }),\n",
        replace:
          "      ...(serverSelfUpdate === null ? {} : { serverSelfUpdate }),\n" +
          "      ...(serverSelfUpdate === null && hasBlacksandUpdateAgent() ? { blacksandHostUpdate: true } : {}),\n",
      },
    ],
  },
  {
    id: "contracts/self-update-blacksand-host",
    why: "Add blacksand-host self-update capability/method on the wire",
    file: "packages/contracts/src/environment.ts",
    edits: [
      {
        find: 'export const ServerSelfUpdateMethod = Schema.Literals(["boot-service", "respawn", "desktop-app"]);',
        replace: 'export const ServerSelfUpdateMethod = Schema.Literals(["boot-service", "respawn", "desktop-app", "blacksand-host"]);',
      },
      {
        find: 'export const ServerSelfUpdateCapability = Schema.Literals([\n  "boot-service",\n  "respawn",\n  "desktop-managed",\n]);',
        replace: 'export const ServerSelfUpdateCapability = Schema.Literals([\n  "boot-service",\n  "respawn",\n  "desktop-managed",\n  "blacksand-host",\n]);',
      },
      {
        find: "  serverSelfUpdate: Schema.optionalKey(ServerSelfUpdateCapability),\n",
        replace: "  serverSelfUpdate: Schema.optionalKey(ServerSelfUpdateCapability),\n  blacksandHostUpdate: Schema.optionalKey(Schema.Boolean),\n",
      },
    ],
  },
  {
    id: "client/self-update-blacksand-host-queued",
    why: "A queued host update settles immediately without waiting for a restart",
    file: "packages/client-runtime/src/state/server.ts",
    edits: [
      {
        find: "        // A track switch's desktop host already on its track's newest build only saved the\n",
        replace:
          '        if (result.method === "blacksand-host") {\n' +
          "          atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);\n" +
          "          return result;\n" +
          "        }\n\n" +
          "        // A track switch's desktop host already on its track's newest build only saved the\n",
      },
    ],
  },
  {
    id: "web/self-update-blacksand-host",
    why: "Treat blacksandHostUpdate servers as updatable from Update everything",
    file: "apps/web/src/versionSkew.ts",
    edits: [
      {
        find: "  return serverConfig?.environment.capabilities.serverSelfUpdate ?? null;\n",
        replace:
          "  const capabilities = serverConfig?.environment.capabilities;\n" +
          '  return capabilities?.serverSelfUpdate ?? (capabilities?.blacksandHostUpdate === true ? "blacksand-host" : null);\n',
      },
    ],
  },
  {
    id: "server/no-stock-runtime-self-update",
    why: "A server's self-update switches to another stock T3 runtime",
    file: "apps/server/src/cloud/selfUpdate.ts",
    edits: [
      shapes(
        {
          find: '      return { targetVersion: input.targetVersion, method: "blacksand-host" as const };\n',
          replace: '      return { targetVersion: input.targetVersion, method: "blacksand-host" as const };\n',
        },
        {
          find: '      return yield* failWith(\n        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",\n      );\n',
          replace: `      return yield* failWith(${JSON.stringify(BLACKSAND_NO_RUNTIME)});\n`,
        },
      ),
      {
        find: "    const unsafeCrossing = crossesTrackUnsafely(input);\n    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);\n    const targetVersion = input.targetVersion.trim();\n",
        replace:
          `    yield* failWith(${JSON.stringify(BLACKSAND_NO_RUNTIME)});\n` +
          "    const unsafeCrossing = crossesTrackUnsafely(input);\n    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);\n    const targetVersion = input.targetVersion.trim();\n",
      },
    ],
  },
  {
    id: "server/no-stock-runtime",
    why: "The pinned-runtime installer runs or downloads a stock T3 runtime",
    file: "apps/server/src/cloud/pinnedRuntime.ts",
    edits: [
      {
        find: "  override get message(): string {\n    return this.exitCode === undefined\n      ? `Pinned runtime install failed while ${this.step}.`\n",
        replace:
          "  override get message(): string {\n" +
          `    if (this.step === "blacksand") return ${JSON.stringify(BLACKSAND_NO_RUNTIME)};\n` +
          "    return this.exitCode === undefined\n      ? `Pinned runtime install failed while ${this.step}.`\n",
      },
      {
        find: '  input: PinnedRuntimeInstallInput,\n) {\n  const { fs } = input;\n  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);\n',
        replace:
          "  input: PinnedRuntimeInstallInput,\n) {\n" +
          '  yield* new PinnedRuntimeInstallError({ step: "blacksand" });\n' +
          "  const { fs } = input;\n  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);\n",
      },
    ],
  },
  {
    id: "server/no-stock-service-launcher",
    why: "The service launcher starts or recovers to a cached stock T3 runtime",
    file: "apps/server/src/serviceLauncher.ts",
    edits: [
      {
        find: "export class Launcher {\n  readonly #baseDir: string;\n",
        replace:
          "function refuseStockRuntime(): void {\n" +
          `  throw new Error(${JSON.stringify(BLACKSAND_NO_RUNTIME)});\n` +
          "}\n\n" +
          "export class Launcher {\n  readonly #baseDir: string;\n",
      },
      {
        find: "    } = {},\n  ) {\n    this.#baseDir = baseDir;\n",
        replace: "    } = {},\n  ) {\n    refuseStockRuntime();\n    this.#baseDir = baseDir;\n",
      },
      {
        find: "export async function main(options: LauncherOptions = {}): Promise<void> {\n",
        replace: "export async function main(options: LauncherOptions = {}): Promise<void> {\n  refuseStockRuntime();\n",
      },
    ],
  },
  {
    id: "server/no-stock-update-cli",
    why: "`t3 update` switches this machine to a stock T3 runtime",
    file: "apps/server/src/cli/update.ts",
    edits: [
      {
        find: "    Effect.gen(function* () {\n      const logLevel = yield* GlobalFlag.LogLevel;\n      const config = yield* resolveCliAuthConfig(flags, logLevel);\n      return yield* runUpdate({\n",
        replace:
          "    Effect.gen(function* () {\n" +
          `      yield* new CliUpdateError({ reason: ${JSON.stringify(BLACKSAND_NO_RUNTIME)} });\n` +
          "      const logLevel = yield* GlobalFlag.LogLevel;\n      const config = yield* resolveCliAuthConfig(flags, logLevel);\n      return yield* runUpdate({\n",
      },
    ],
  },
  {
    id: "server/no-stock-service-install",
    why: "Setting up upstream's background service downloads stock T3's runtime",
    file: "apps/server/src/cloud/bootService.ts",
    edits: [
      {
        find: '    return "Could not set up the T3 Code background service.";\n',
        replace: `    return this.cause === "blacksand" ? ${JSON.stringify(BLACKSAND_NO_SERVICE)} : "Could not set up the T3 Code background service.";\n`,
      },
      {
        find: '  }) {\n    let manager = yield* requireManager;\n',
        replace: '  }) {\n    yield* new BootServiceInstallError({ cause: "blacksand" });\n    let manager = yield* requireManager;\n',
      },
    ],
  },
  {
    id: "server/no-tailscale-serve-config",
    why: "T3 must never write or remove Tailscale Serve configuration; leave Tailscale Serve to the host's admin",
    file: "packages/tailscale/src/tailscale.ts",
    edits: [
      {
        find: 'export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (input: {\n',
        replace:
          "const blacksandRefuseTailscaleServe = (args: ReadonlyArray<string>) =>\n" +
          `  Effect.logWarning(${JSON.stringify(TAILSCALE_SERVE_REFUSED)}).pipe(\n` +
          "    Effect.andThen(\n" +
          "      Effect.fail(\n" +
          "        new TailscaleCommandExitError({\n" +
          '          executable: "tailscale",\n' +
          '          subcommand: "serve",\n' +
          "          argumentCount: args.length,\n" +
          "          exitCode: 1,\n" +
          "          stderrLength: 0,\n" +
          '          stderrDiagnostic: "permission-denied",\n' +
          "        }),\n" +
          "      ),\n" +
          "    ),\n" +
          "  );\n\n" +
          'export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (input: {\n',
      },
      {
        find: "  return yield* runTailscaleCommand(args, TAILSCALE_SERVE_TIMEOUT);\n",
        replace: "  return yield* blacksandRefuseTailscaleServe(args);\n",
      },
      {
        find:
          "  return yield* runTailscaleCommand(\n" +
          "    tailscaleServeOffArgs({\n" +
          "      servePort: input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT,\n" +
          '      mount: input.mount ?? "/",\n' +
          "    })!,\n" +
          "    TAILSCALE_SERVE_TIMEOUT,\n" +
          "  );\n",
        replace:
          "  return yield* blacksandRefuseTailscaleServe(\n" +
          "    tailscaleServeOffArgs({\n" +
          "      servePort: input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT,\n" +
          '      mount: input.mount ?? "/",\n' +
          "    })!,\n" +
          "  );\n",
      },
      {
        find: "  runTailscaleCommand(tailscaleServeOffArgs({ servePort })!, TAILSCALE_SERVE_TIMEOUT);\n",
        replace: "  blacksandRefuseTailscaleServe(tailscaleServeOffArgs({ servePort })!);\n",
      },
    ],
  },

  // ----------------------------------------- dependency & device-tool guards --
  {
    id: "deps/security-overrides",
    why: "Vulnerable dependency versions upstream hasn't fixed, replaced with vetted fixes (lib/overrides.json)",
    kind: "transform",
    file: "pnpm-workspace.yaml",
    transform: (yaml, { read }) => addOverrides(yaml, neededOverrides(read("pnpm-lock.yaml"))),
  },
  {
    id: "deps/security-overrides-catalog",
    why: "Raise catalog entries inside the span of a needed security override",
    kind: "transform",
    file: "pnpm-workspace.yaml",
    transform: (yaml, { read }) => raiseCatalog(yaml, neededOverrides(read("pnpm-lock.yaml"))),
  },
  {
    id: "deps/desktop-build-scripts-only",
    why: "Install scripts run only for packages the desktop build needs (DESKTOP_BUILD_SCRIPTS)",
    kind: "transform",
    file: "pnpm-workspace.yaml",
    transform: (yaml) => desktopBuildsOnly(yaml),
  },
  {
    id: "server/device-tools-disabled",
    why: "Device tools (agent-device, expo-device-hub) npm-install outside the lockfile; disabled in T3 Code (blacksand)",
    file: "apps/server/src/device/DeviceToolchain.ts",
    edits: [
      {
        find: "  if (yield* isInstalled(fs, paths, spec.version)) return paths;\n",
        replace: '  return yield* new DeviceToolchainInstallError({ tool: spec.name, step: "disabled in T3 Code (blacksand)" });\n',
      },
    ],
  },
  {
    id: "server/device-tools-ssh-disabled",
    why: "SSH device host script npm-installs device tools outside the lockfile; disabled in T3 Code (blacksand)",
    file: "apps/server/src/device/sshDeviceScript.ts",
    edits: [
      {
        find: "async function install(name, version, entry) {\n",
        replace: 'async function install(name, version, entry) {\n  throw new Error("Device tools are disabled in T3 Code (blacksand).");\n',
      },
    ],
  },

  // ------------------------------------------------------------------- CSP --
  {
    id: "shared/csp-policy-file",
    why: "One fail-closed CSP for the page, the server's static files and the desktop protocol",
    kind: "write",
    file: "packages/shared/src/blacksandCsp.ts",
    content: readFile("blacksandCsp.ts"),
  },
  {
    id: "shared/csp-policy-export",
    why: "The web build, server and desktop import it from @t3tools/shared",
    file: "packages/shared/package.json",
    edits: [
      {
        find: '  "exports": {\n',
        replace: '  "exports": {\n    "./blacksandCsp": {\n      "types": "./src/blacksandCsp.ts",\n      "import": "./src/blacksandCsp.ts"\n    },\n',
      },
    ],
  },
  {
    id: "server/static-assets-csp",
    why: "Send the UI's loopback-only CSP with every static file and granted asset",
    file: "apps/server/src/http.ts",
    edits: [
      {
        find: 'import { isDevProxiedPath } from "@t3tools/shared/devProxy";\n',
        replace:
          'import { isDevProxiedPath } from "@t3tools/shared/devProxy";\n' +
          'import { BLACKSAND_T3_ASSET_CSP, blacksandGrantedFileCsp } from "@t3tools/shared/blacksandCsp";\n',
      },
      {
        find: "export function assetResponseHeaders(\n  filePath: string,\n",
        replace: "function upstreamAssetResponseHeaders(\n  filePath: string,\n",
      },
      {
        find: "function assetByteRange(header: string, size: bigint) {\n",
        replace:
          "export function assetResponseHeaders(\n" +
          "  filePath: string,\n" +
          "  options?: Parameters<typeof upstreamAssetResponseHeaders>[1],\n" +
          "): Record<string, string> {\n" +
          "  const { \"Content-Security-Policy\": upstream, ...headers } = upstreamAssetResponseHeaders(filePath, options);\n" +
          "  const policy = blacksandGrantedFileCsp({ upstream, contentType: headers[\"Content-Type\"], path: filePath });\n" +
          "  return policy === undefined ? headers : { ...headers, \"Content-Security-Policy\": policy };\n" +
          "}\n\n" +
          "function assetByteRange(header: string, size: bigint) {\n",
      },
      ...[
        ["    const headers: Record<string, string> = {\n", "      "],
        ["        headers: {\n", "          "],
      ].map(([start, indent]) => ({
        find: `${start}${indent}"Cache-Control": cacheControl,\n${indent}...(isHtml ? SPA_FRAME_HEADERS : {}),\n`,
        replace:
          `${start}${indent}"Cache-Control": cacheControl,\n${indent}...(isHtml ? SPA_FRAME_HEADERS : {}),\n` +
          `${indent}"Content-Security-Policy": isHtml\n` +
          `${indent}  ? \`\${BLACKSAND_T3_ASSET_CSP}, \${SPA_FRAME_HEADERS["Content-Security-Policy"]}\`\n` +
          `${indent}  : BLACKSAND_T3_ASSET_CSP,\n`,
      })),
    ],
  },
  {
    id: "web/csp-plugin-file",
    why: "Fail-closed CSP for the UI: only loopback is reachable from the page",
    kind: "write",
    file: "apps/web/vite/blacksand-csp.ts",
    content: readFile("blacksand-csp.ts"),
  },
  {
    id: "web/csp-plugin-register",
    why: "Wire the CSP plugin into the web build",
    file: "apps/web/vite.config.ts",
    edits: [
      {
        find: 'import { tailwindPlugins } from "./vite/tailwind";',
        replace: 'import { tailwindPlugins } from "./vite/tailwind";\nimport { blacksandCspPlugin } from "./vite/blacksand-csp";',
      },
      {
        find: "    plugins: [\n      bootstrapTitlePlugin(),\n",
        replace: "    plugins: [\n      blacksandCspPlugin(),\n      bootstrapTitlePlugin(),\n",
      },
    ],
  },

  // --------------------------------------------------------------- desktop --
  {
    id: "desktop/boot-env",
    why: "Telemetry env off for the app and every CLI it spawns; own data dir ~/.blacksand/t3; WebRTC locked to loopback",
    file: "apps/desktop/src/boot.ts",
    edits: [{ find: 'require("./compileCache.cjs");', replace: readFile("boot-env.ts") + 'require("./compileCache.cjs");' }],
  },
  {
    id: "desktop/server-system-ca",
    why: "The server trusts the OS's root certificates as well as Node's bundled ones",
    file: "apps/desktop/src/backend/DesktopBackendConfiguration.ts",
    edits: [
      {
        find: '        ...(environment.isPackaged ? ["--require", environment.compileCachePath] : []),\n        environment.backendEntryPath,\n',
        replace: '        ...(environment.isPackaged ? ["--require", environment.compileCachePath] : []),\n        "--use-system-ca",\n        environment.backendEntryPath,\n',
      },
    ],
  },
  {
    id: "desktop/cli-shim-system-ca",
    why: "The app's t3 CLI launchers start the server's CLI trusting the OS's root certificates",
    file: "apps/desktop/src/app/DesktopCliShim.ts",
    edits: [
      {
        find: "      `${cmdWord(target.executable)} ${cmdWord(target.entry)} %*`,\n",
        replace: "      `${cmdWord(target.executable)} --use-system-ca ${cmdWord(target.entry)} %*`,\n",
      },
      {
        find: '    return [...header, `exec "$app" ${shellWord(target.entry)} "$@"`, ""].join("\\n");\n',
        replace: '    return [...header, `exec "$app" --use-system-ca ${shellWord(target.entry)} "$@"`, ""].join("\\n");\n',
      },
      {
        find: '    `"${root}/${target.executableName}" "${root}/resources/app.asar/${SERVER_ENTRY}" "$@"`;\n',
        replace: '    `"${root}/${target.executableName}" --use-system-ca "${root}/resources/app.asar/${SERVER_ENTRY}" "$@"`;\n',
      },
    ],
  },
  {
    id: "desktop/context-menu-image-session",
    why: "Copy Image fetches a subframe's image through the session that showed it",
    file: "apps/desktop/src/window/ContextMenuImage.ts",
    edits: [
      {
        find: '  const fetchImage = url.protocol === "data:" ? globalThis.fetch : Electron.net.fetch;\n',
        replace:
          '  const imageSession = contents.session;\n' +
          '  const fetchImage = url.protocol === "data:" ? globalThis.fetch : imageSession.fetch.bind(imageSession);\n',
      },
    ],
  },
  {
    id: "desktop/updater-file",
    why: "Updates are rebuilt from source by bin/t3; this drives it from upstream's update UI",
    kind: "write",
    file: "apps/desktop/src/electron/BlacksandUpdater.ts",
    content: readFile("BlacksandUpdater.ts")
      .replace("__BLACKSAND_T3_NODE__", () => JSON.stringify(updater.node))
      .replace("__BLACKSAND_T3_LAUNCHER__", () => JSON.stringify(updater.launcher))
      .replace("__BLACKSAND_T3_PATH__", () => JSON.stringify(updater.path))
      .replace("__BLACKSAND_T3_STEPS__", () => STEP_NAMES_JSON),
  },
  {
    id: "desktop/updater-layer",
    why: "electron-updater polls the pingdotgg GitHub feed; swap in the blacksand updater",
    file: "apps/desktop/src/main.ts",
    edits: [
      {
        find: 'import * as ElectronUpdater from "./electron/ElectronUpdater.ts";',
        replace: 'import * as ElectronUpdater from "./electron/ElectronUpdater.ts";\nimport * as BlacksandUpdater from "./electron/BlacksandUpdater.ts";',
      },
      { find: "\n  ElectronUpdater.layer,\n", replace: "\n  BlacksandUpdater.layer,\n" },
    ],
  },
  {
    id: "desktop/no-trace-headers",
    why: "The desktop app's HTTP requests carry b3 and traceparent trace IDs",
    file: "apps/desktop/src/main.ts",
    edits: [
      {
        find: 'import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";\n',
        replace: 'import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";\nimport * as HttpClient from "effect/http/HttpClient";\n',
      },
      {
        find: "DesktopApp.program.pipe(Effect.provide(layerDesktopRuntime), NodeRuntime.runMain);\n",
        replace:
          "DesktopApp.program.pipe(\n" +
          "  Effect.provide(layerDesktopRuntime),\n" +
          "  Effect.provideService(HttpClient.TracerPropagationEnabled, false),\n" +
          "  NodeRuntime.runMain,\n" +
          ");\n",
      },
    ],
  },
  {
    id: "desktop/updater-enabled",
    why: "Re-enable upstream's update UI in packaged builds",
    file: "apps/desktop/src/updates/DesktopUpdates.ts",
    edits: [
      {
        find: '    return args.policy.message ?? "Updates are turned off on this machine.";\n  }\n  if (!args.hasUpdateFeedConfig) {',
        replace: '    return args.policy.message ?? "Updates are turned off on this machine.";\n  }\n  if (args.isPackaged && !args.isDevelopment) return null;\n  if (!args.hasUpdateFeedConfig) {',
      },
    ],
  },
  {
    id: "desktop/updater-manual-checks-only",
    why: "Only checks you start reach GitHub; startup and background polls read local state",
    file: "apps/desktop/src/updates/DesktopUpdates.ts",
    edits: [
      {
        find: 'import * as ElectronUpdater from "../electron/ElectronUpdater.ts";',
        replace: 'import * as ElectronUpdater from "../electron/ElectronUpdater.ts";\nimport * as BlacksandUpdater from "../electron/BlacksandUpdater.ts";',
      },
      {
        find:
          "    allowDowngrade: boolean,\n  ) {\n" +
          "    const restoreDowngrade = yield* electronUpdater.allowDowngrade;\n" +
          "    if (allowDowngrade) yield* electronUpdater.setAllowDowngrade(true);\n" +
          "    return yield* electronUpdater.checkForUpdates.pipe(",
        replace:
          "    allowDowngrade: boolean,\n" +
          "    reason?: string,\n" +
          "  ) {\n" +
          "    const restoreDowngrade = yield* electronUpdater.allowDowngrade;\n" +
          "    if (allowDowngrade) yield* electronUpdater.setAllowDowngrade(true);\n" +
          "    return yield* (\n      reason !== undefined && BlacksandUpdater.isManualCheck(reason)\n        ? BlacksandUpdater.checkUpstream\n        : electronUpdater.checkForUpdates\n    ).pipe(",
      },
      {
        find: "      return yield* runUpdaterCheck(allowDowngrade).pipe(\n",
        replace: "      return yield* runUpdaterCheck(allowDowngrade, reason).pipe(\n",
      },
      {
        find: /checkForUpdates\(\s*"channel-change",\s*"held"/,
        replace: (call) => call,
      },
    ],
  },
  {
    id: "desktop/updater-reason-web-ui",
    why: "Sidebar and Settings checks are user actions",
    file: "apps/desktop/src/ipc/methods/updates.ts",
    edits: [{ find: 'updates.check("web-ui")', replace: 'updates.check("web-ui")' }],
  },
  {
    id: "desktop/updater-reason-menu",
    why: 'App menu "Check for Updates" is a user action',
    file: "apps/desktop/src/window/DesktopApplicationMenu.ts",
    edits: [{ find: 'updates.check("menu")', replace: 'updates.check("menu")' }],
  },
  {
    id: "desktop/no-publish-feed",
    why: "Never package app-update.yml",
    file: "scripts/build-desktop-artifact.ts",
    edits: [
      {
        find: "if (!isDesktopPreviewVersion(version)) {\n    const publishConfig",
        replace: "if (false as boolean) {\n    const publishConfig",
      },
    ],
  },
  {
    id: "desktop/csp-no-cloudflare",
    why: "Drop the Turnstile script origin from the desktop CSP",
    file: "apps/desktop/src/electron/ElectronProtocol.ts",
    edits: [{ find: /\n\s+"https:\/\/challenges\.cloudflare\.com",/, replace: "" }],
  },
  {
    id: "desktop/protocol-csp",
    why: "Send the UI's loopback-only CSP on every t3code:// response",
    file: "apps/desktop/src/electron/ElectronProtocol.ts",
    edits: [
      {
        find: 'import * as Electron from "electron";\n',
        replace: 'import * as Electron from "electron";\n\nimport { BLACKSAND_T3_ASSET_CSP } from "@t3tools/shared/blacksandCsp";\n',
      },
      {
        find: "      const contentSecurityPolicy = makeDesktopContentSecurityPolicy(input);\n",
        replace: "      const contentSecurityPolicy = BLACKSAND_T3_ASSET_CSP;\n",
      },
    ],
  },
  {
    id: "desktop/identity-app-id",
    why: "Separate bundle id so it never collides with official T3 Code",
    file: "scripts/build-desktop-artifact.ts",
    edits: [
      { find: 'const DESKTOP_APP_ID = "com.t3tools.t3code";', replace: 'const DESKTOP_APP_ID = "run.blacksand.t3";' },
      { find: /(export function resolveDesktopProductName\(version: string\): string \{\n)/, replace: '$1  if (version) return "T3 Code (blacksand)";\n' },
    ],
  },
  {
    id: "desktop/identity-runtime-name",
    why: "Separate runtime name shown in macOS Keychain prompts, menu bar, and window title",
    file: "apps/desktop/src/app/DesktopEnvironment.ts",
    edits: [
      { find: 'const APP_BASE_NAME = "T3 Code";', replace: 'const APP_BASE_NAME = "T3 Code (blacksand)";' },
      { find: "    displayName: `${APP_BASE_NAME} (${stageLabel})`,\n", replace: "    displayName: APP_BASE_NAME,\n" },
    ],
  },
  {
    id: "desktop/identity-package-name",
    why: "Separate Electron Keychain Safe Storage item name",
    file: "scripts/build-desktop-artifact.ts",
    edits: [{ find: '    name: "t3code",\n    version: appVersion,', replace: '    name: "blacksand-t3",\n    version: appVersion,' }],
  },
  {
    id: "desktop/stage-install-guarded",
    why: "The packager's lockfile-free production installs of the stage run Blacksand's guard explicitly",
    file: "scripts/build-desktop-artifact.ts",
    edits: [
      {
        find: 'export const STAGE_INSTALL_ARGS = ["install", "--prod"] as const;\n',
        replace:
          'export const STAGE_INSTALL_ARGS = ["install", "--prod"] as const;\n' +
          "const blacksandStageInstall = () => {\n" +
          '  const guard: unknown = JSON.parse(process.env.BLACKSAND_T3_STAGE_GUARD ?? "null");\n' +
          '  if (!Array.isArray(guard) || guard.length < 2 || !guard.every((part) => typeof part === "string")) {\n' +
          '    throw new Error("blacksand: the staged install guard (BLACKSAND_T3_STAGE_GUARD) isn\'t set; build with bin/t3");\n' +
          "  }\n" +
          "  return { command: guard[0] as string, args: [...(guard.slice(1) as string[]), ...STAGE_INSTALL_ARGS], shell: false };\n" +
          "};\n",
      },
      { find: '  const installCommand = yield* resolveSpawnCommand("vp", [...STAGE_INSTALL_ARGS]);\n', replace: "  const installCommand = blacksandStageInstall();\n", count: 2 },
      { find: "STAGE_INSTALL_ARGS", replace: "STAGE_INSTALL_ARGS", count: 2 },
    ],
  },
  {
    id: "desktop/identity-user-data",
    why: "Separate Chromium profile and single-instance lock from official T3 Code",
    file: "apps/desktop/src/app/DesktopUserData.ts",
    edits: [
      {
        find: '{ current: "t3code-v2", legacy: "T3 Code (Alpha)" }',
        replace: '{ current: "blacksand-t3", legacy: "blacksand-t3-legacy" }',
      },
    ],
  },

  // ----------------------------------------- speech (server & packager only) --
  {
    id: "speech/no-server-api",
    why: "Expose a server-only EnvironmentHttpApi without EnvironmentVoiceHttpApi, keeping client-runtime and web UI compiling untouched",
    kind: "transform",
    file: "packages/contracts/src/environmentHttp.ts",
    transform: (source) => {
      const match = /export class EnvironmentHttpApi extends HttpApi\.make\("environment"\)[\s\S]*?\{\}/.exec(source);
      if (!match || !match[0].includes("  .add(EnvironmentVoiceHttpApi)\n")) {
        throw new RuleDrift("speech/no-server-api: packages/contracts/src/environmentHttp.ts: EnvironmentHttpApi with EnvironmentVoiceHttpApi not found", {
          file: "packages/contracts/src/environmentHttp.ts",
        });
      }
      const serverApi = match[0]
        .replace("export class EnvironmentHttpApi ", "export class BlacksandServerEnvironmentHttpApi ")
        .replace("  .add(EnvironmentVoiceHttpApi)\n", "");
      return `${source}\n// blacksand: server HTTP API without voice routes (speech/no-server-api).\n${serverApi}\n`;
    },
  },
  {
    id: "speech/no-server-export",
    why: "Re-export BlacksandServerEnvironmentHttpApi from @t3tools/contracts",
    file: "packages/contracts/src/index.ts",
    edits: [
      {
        find: 'export * from "./environmentHttp.ts";\n',
        replace: 'export * from "./environmentHttp.ts";\n',
      },
    ],
  },
  {
    id: "speech/no-server",
    why: "Remove voice routes, audio streams, native speech models and cloud speech from the server bundle",
    file: "apps/server/src/server.ts",
    edits: [
      {
        find: 'import { EnvironmentHttpApi, type RepositoryIdentity } from "@t3tools/contracts";\n',
        replace: 'import { BlacksandServerEnvironmentHttpApi, type RepositoryIdentity } from "@t3tools/contracts";\n',
      },
      {
        find: /^(?:import [^\n]+ from "\.\/speech\/[^"]+";\n)+/m,
        replace: "",
      },
      { find: "    HttpApiBuilder.layer(EnvironmentHttpApi).pipe(\n", replace: "    HttpApiBuilder.layer(BlacksandServerEnvironmentHttpApi).pipe(\n" },
      { find: "      Layer.provide(speechHttpApiLayer),\n", replace: "" },
      { find: "    speechStreamRouteLayer,\n    SpeechSynthesisStreams.speechSynthesisAudioRouteLayer,\n", replace: "" },
      {
        find: /  \/\/ Grouped because `\.pipe` is only typed up to 20 steps\.\n  Layer\.provide\(\n    SpeechSynthesisStreams\.layer\.pipe\([\s\S]*?OpenRouterSignIn\.layer\.pipe\([\s\S]*?\n  \),\n(?=\s+Layer\.provide\(layerServerSettings\))/,
        replace: "",
      },
    ],
  },
  {
    id: "speech/no-worker-cli",
    why: "`t3 __speech-worker` loads native speech code",
    file: "apps/server/src/binCli.ts",
    edits: [
      { find: 'import { speechWorkerCommand } from "./cli/speechWorker.ts";\n', replace: "" },
      { find: "      speechWorkerCommand,\n", replace: "" },
    ],
  },
  {
    id: "speech/no-worker-main",
    why: "The CLI's fast path starts native speech/synthesis workers for `__speech-worker`",
    file: "apps/server/src/binMain.ts",
    edits: [
      {
        find:
          '  } else if (command === "__speech-worker") {\n' +
          "    const mode = process.argv[3];\n" +
          '    if (mode === "synthesis") {\n' +
          '      const { runLocalSynthesisWorker } = await import("./speech/localSynthesisWorker.ts");\n' +
          "      await runLocalSynthesisWorker();\n" +
          "      return;\n" +
          "    }\n" +
          '    if (mode !== "discover" && mode !== "model") throw new Error("Unknown speech worker mode.");\n' +
          '    const { runNativeSpeechWorker } = await import("./speech/native.ts");\n' +
          "    await runNativeSpeechWorker(mode, process.argv[4]);\n",
        replace: "",
      },
    ],
  },
  {
    id: "speech/no-capability",
    why: "Advertise no voice/speech capabilities so the UI hides dictation without patching web components",
    file: "apps/server/src/environment/ServerEnvironment.ts",
    edits: [
      { find: 'import { isSpeechPlatformSupported } from "../speech/platform.ts";\n', replace: "" },
      { find: '  const hostLibc = hostPlatform === "linux" ? yield* HostProcess.LinuxLibc : undefined;\n', replace: "" },
      {
        find: "      voiceTranscription: isSpeechPlatformSupported(hostPlatform, hostArchitecture, hostLibc),\n      cloudVoiceTranscription: true,\n",
        replace: "",
      },
    ],
  },
  {
    id: "speech/no-native-packages",
    why: "Stop staging native speech and dictation-cleanup packages (transcribe-cpp, koffi, onnxruntime-node)",
    file: "scripts/lib/cli-external-packages.ts",
    edits: [
      {
        find: '  "transcribe-cpp",\n  "@transcribe-cpp/",\n  "koffi",\n  "@koromix/",\n',
        replace: "",
      },
      {
        find: '  // The dictation cleanup worker requires it from disk and it loads per-platform binaries.\n  "onnxruntime-node",\n  "onnxruntime-common",\n',
        replace: "",
      },
    ],
  },
  {
    id: "speech/no-apple-speech-helper",
    why: "Skip building/staging the macOS Apple Speech helper and guard ONNX binding pruning when onnxruntime-node is omitted",
    file: "scripts/build-desktop-artifact.ts",
    edits: [
      { find: '      ...(platform === "mac" ? MAC_APPLE_SPEECH_EXTRA_RESOURCES : []),\n', replace: "" },
      {
        find:
          "  yield* stageAppleSpeech({\n" +
          "    repoRoot,\n" +
          "    stageResourcesDir,\n" +
          "    platform: options.platform,\n" +
          "    arch: options.arch,\n" +
          "    verbose: options.verbose,\n" +
          "  });\n",
        replace: "",
      },
      {
        find: '  const bin = path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6");\n',
        replace: '  const bin = path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6");\n  if (!(yield* fs.exists(bin))) return;\n',
      },
    ],
  },
  {
    id: "speech/no-apple-speech-build",
    why: "Desktop bundle build skips compiling the Apple Speech dictation helper",
    file: "apps/desktop/vite.config.ts",
    edits: [
      {
        find: '"node scripts/build-browser-secret.mjs && node scripts/build-apple-speech.mjs && node scripts/build-preview-annotation-css.mjs && vp pack",',
        replace: '"node scripts/build-browser-secret.mjs && node scripts/build-preview-annotation-css.mjs && vp pack",',
      },
    ],
  },

  // ----------------------------------------- optional functional features --
  {
    id: "desktop/stage-pin-patched",
    why: "Pin patched dependencies in the lockfile-free stage install",
    file: "scripts/build-desktop-artifact.ts",
    edits: [
      {
        find: "  const { platform, arch, allowBuilds, patchedDependencies, overrides } = input;\n",
        replace:
          "  const { platform, arch, allowBuilds, patchedDependencies } = input;\n" +
          "  const overrides = {\n" +
          "    ...Object.fromEntries(\n" +
          "      Object.keys(patchedDependencies ?? {})\n" +
          "        .map((key) => [getPatchedDependencyPackageName(key), key.slice(getPatchedDependencyPackageName(key).length + 1)] as const)\n" +
          '        .filter(([, version]) => version !== ""),\n' +
          "    ),\n" +
          "    ...input.overrides,\n" +
          "  };\n",
      },
    ],
  },
  {
    id: "build/linux-glibc-ceiling",
    why: "Allow scanGlibcNeeds to take this machine's glibc ceiling",
    file: "scripts/linux-glibc.ts",
    edits: [
      {
        find: "export async function scanGlibcNeeds(appOutDir: string): Promise<{\n",
        replace: "export async function scanGlibcNeeds(\n  appOutDir: string,\n  ceiling: string = GLIBC_BUILD_CEILING,\n): Promise<{\n",
      },
      { find: "compareVersions(required, GLIBC_BUILD_CEILING) > 0", replace: "compareVersions(required, ceiling) > 0" },
      { find: "build ceiling ${GLIBC_BUILD_CEILING}", replace: "build ceiling ${ceiling}", count: 2 },
    ],
  },
  {
    id: "build/linux-glibc-local",
    why: "Check local Linux folder builds against this host's glibc",
    file: "scripts/linux-after-pack.ts",
    edits: [
      {
        find: 'import { scanGlibcNeeds } from "./linux-glibc.ts";\n',
        replace:
          'import * as BlacksandChildProcess from "node:child_process";\n' +
          'import { scanGlibcNeeds } from "./linux-glibc.ts";\n' +
          "\n" +
          "export function blacksandHostGlibc(): string {\n" +
          '  const output = BlacksandChildProcess.execFileSync("getconf", ["GNU_LIBC_VERSION"], {\n' +
          '    encoding: "utf8",\n' +
          '    env: { ...process.env, LC_ALL: "C" },\n' +
          "  });\n" +
          "  const version = /^glibc (\\d+\\.\\d+)\\s*$/.exec(output)?.[1];\n" +
          "  if (!version) throw new Error(`Cannot read this machine's glibc version: ${output.trim()}`);\n" +
          "  return version;\n" +
          "}\n",
      },
      {
        find: "  const { minimum } = await scanGlibcNeeds(context.appOutDir);\n",
        replace:
          '  const local = context.targets.every((target) => target.name === "dir");\n' +
          "  const { minimum } = await scanGlibcNeeds(context.appOutDir, local ? blacksandHostGlibc() : undefined);\n",
      },
    ],
  },
  {
    id: "web/preview-pdf-viewer",
    why: "Use upstream's PDF.js viewer under strict object-src 'none' CSP",
    file: "apps/web/src/browser/ServerBrowserSurface.tsx",
    edits: [
      {
        find: 'import { AgentCursorMark } from "~/components/preview/AgentBrowserCursor";\n',
        replace: 'import { AgentCursorMark } from "~/components/preview/AgentBrowserCursor";\nimport { BrowserDocumentFrame } from "~/components/files/BrowserDocumentFrame";\n',
      },
      {
        find:
          "        {pdfUrl ? (\n" +
          "          <embed\n" +
          "            src={pdfUrl}\n" +
          '            type="application/pdf"\n' +
          "            title={gt`PDF document`}\n" +
          '            className="absolute inset-0 z-10 size-full border-0"\n' +
          "          />\n" +
          "        ) : null}\n",
        replace:
          "        {pdfUrl ? (\n" +
          '          <div className="absolute inset-0 z-10 flex size-full flex-col bg-background">\n' +
          "            <BrowserDocumentFrame src={pdfUrl} title={gt`PDF document`} pdf />\n" +
          "          </div>\n" +
          "        ) : null}\n",
      },
    ],
  },
];

/**
 * Strings that must not appear anywhere in the built output. Catches both rule
 * regressions and new phone-homes upstream adds with the same infrastructure.
 */
export const forbiddenInBuild = [
  "us.i.posthog.com",
  "ingest.t3.codes",
  "phc_XOWci4",
  "relay.t3.codes",
  "clerk.t3.codes",
  "pk_live_Y2xlcmsudDMuY29kZXMk",
  "Y2xlcmsudDMuY29kZXMk",
  "hzxSgY2cH10sDU2r",
  "api.axiom.co",
  "www.google.com/s2/favicons",
  "api.x.ai/v1/stt",
  "openrouter.ai/api/v1/audio",
  "libtranscribe",
];
