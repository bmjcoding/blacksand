// node --test test/*.test.mjs: the slimmed strip rules fit upstream, stay strict
// when upstream moves, and enforce every privacy and execution barrier.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { featureIndex } from "../lib/features.mjs";
import { makeRules } from "../lib/rules.mjs";
import { applyRules, findAbsentViolations } from "../lib/strip-engine.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const index = featureIndex(rules);

function quiet(fn) {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

function apply(id, source) {
  const rule = byId.get(id);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-strip-rules-"));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rule.file)), { recursive: true });
    fs.writeFileSync(path.join(root, rule.file), source);
    const failures = quiet(() => applyRules(root, [rule]));
    return { out: fs.readFileSync(path.join(root, rule.file), "utf8"), failures };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const applies = (id, source) => {
  const { out, failures } = apply(id, source);
  assert.deepEqual(failures.map((failure) => failure.message), [], `${id} should apply`);
  return out;
};
const drifts = (id, source, pattern) => {
  const { failures } = apply(id, source);
  assert.equal(failures.length, 1, `${id} should stop`);
  if (pattern) assert.match(failures[0].message, pattern);
};

test("the web never looks up T3's npm releases through a server", () => {
  const source =
    "  return config.environment.capabilities.npmReleaseLookup === true\n" +
    "    ? null\n" +
    "    : new ServerNpmReleaseError({\n" +
    "        reason: m(\n" +
    '          msg("This server does not support registry lookups. Update it before switching tracks."),\n' +
    "        ),\n" +
    "      });\n";
  const out = applies("web/no-npm-release-poll", source);
  assert.match(out, /return new ServerNpmReleaseError\(/);
  assert.doesNotMatch(out, /npmReleaseLookup/);
  drifts("web/no-npm-release-poll", source.replace("npmReleaseLookup", "releaseLookup"));
});

test("the server answers every npm release lookup itself, never with npm or the registry", () => {
  const source = 'import * as NpmRelease from "./cloud/npmRelease.ts";\nconst layer = live.pipe(\n).pipe(Layer.provide(NpmRelease.layer));\n';
  const out = applies("server/no-npm-release-lookup", source);
  assert.match(out, /Layer\.succeed\(\n\s+NpmRelease\.NpmRelease,/);
  assert.doesNotMatch(out, /Layer\.provide\(NpmRelease\.layer\)/);
  drifts("server/no-npm-release-lookup", source.replace("NpmRelease.layer", "NpmRelease.live"));
});

test("no GitHub star prompt, and no automatic GitHub check behind it", () => {
  const source = 'import { recordPromptSent } from "../GitHubStarPrompt";\nfunction send() {\n        void recordPromptSent(environmentId);\n}\n';
  const out = applies("web/no-github-star-check", source);
  assert.doesNotMatch(out, /recordPromptSent|GitHubStarPrompt/);
  drifts("web/no-github-star-check", source.replace("recordPromptSent(environmentId)", "recordPromptSent()"));
});

test("packages/tailscale never mutates Tailscale Serve configuration", () => {
  const source =
    'export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (input: {\n' +
    "  return yield* runTailscaleCommand(args, TAILSCALE_SERVE_TIMEOUT);\n" +
    "});\n" +
    "export const disableTailscaleServe = () => {\n" +
    "  return yield* runTailscaleCommand(\n" +
    "    tailscaleServeOffArgs({\n" +
    "      servePort: input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT,\n" +
    '      mount: input.mount ?? "/",\n' +
    "    })!,\n" +
    "    TAILSCALE_SERVE_TIMEOUT,\n" +
    "  );\n" +
    "};\n" +
    "export const disableTailscaleServeTcp = (servePort: number) =>\n" +
    "  runTailscaleCommand(tailscaleServeOffArgs({ servePort })!, TAILSCALE_SERVE_TIMEOUT);\n";
  const out = applies("server/no-tailscale-serve-config", source);
  assert.doesNotMatch(out, /runTailscaleCommand\(/);
  assert.match(out, /blacksandRefuseTailscaleServe/);
  assert.equal(index.get("server/no-tailscale-serve-config"), undefined);
});

test("stock runtime installers, updaters, launchers and service installs fail closed", () => {
  const pinned =
    "  override get message(): string {\n    return this.exitCode === undefined\n      ? `Pinned runtime install failed while ${this.step}.`\n" +
    "  input: PinnedRuntimeInstallInput,\n) {\n  const { fs } = input;\n  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);\n";
  assert.match(applies("server/no-stock-runtime", pinned), /step: "blacksand"/);

  const launcher = "export class Launcher {\n  readonly #baseDir: string;\n    } = {},\n  ) {\n    this.#baseDir = baseDir;\nexport async function main(options: LauncherOptions = {}): Promise<void> {\n";
  assert.equal(applies("server/no-stock-service-launcher", launcher).match(/refuseStockRuntime\(\);/g).length, 2);

  const cliUpdate = "    Effect.gen(function* () {\n      const logLevel = yield* GlobalFlag.LogLevel;\n      const config = yield* resolveCliAuthConfig(flags, logLevel);\n      return yield* runUpdate({\n";
  assert.match(applies("server/no-stock-update-cli", cliUpdate), /new CliUpdateError/);

  const boot = '    return "Could not set up the T3 Code background service.";\n  }) {\n    let manager = yield* requireManager;\n';
  assert.match(applies("server/no-stock-service-install", boot), /new BootServiceInstallError\(\{ cause: "blacksand" \}\)/);
});

test("T3 Connect reachability reaches nothing: no tunnel probe, no public DNS", () => {
  const source =
    'const PUBLIC_DNS_OVER_HTTPS = "https://1.1.1.1/dns-query";\n' +
    "    const managedTunnelConfigured = Option.isSome(\n" +
    "      yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG).pipe(Effect.orElseSucceed(Option.none)),\n" +
    "    );\n";
  const out = applies("server/connect-reachability-off", source);
  assert.doesNotMatch(out, /1\.1\.1\.1/);
  assert.match(out, /const managedTunnelConfigured = false as boolean;/);
});

test("opening a managed provider's setup looks nothing up in the background", () => {
  const source =
    "        Effect.tap(({ route }) =>\n" +
    "          settings.getSettings.pipe(\n" +
    "            Effect.flatMap((current) =>\n" +
    "              current.enableProviderUpdateChecks\n" +
    "                ? Effect.forkDetach(route.checkForUpdate)\n" +
    "                : Effect.void,\n" +
    "            ),\n" +
    "            Effect.ignore,\n" +
    "          ),\n" +
    "        ),\n";
  assert.equal(applies("provider/managed-install-on-demand", source), "");
});

test("device tools are disabled both locally and over SSH", () => {
  assert.match(applies("server/device-tools-disabled", "  if (yield* isInstalled(fs, paths, spec.version)) return paths;\n"), /DeviceToolchainInstallError/);
  assert.match(applies("server/device-tools-ssh-disabled", "async function install(name, version, entry) {\n"), /throw new Error\("Device tools are disabled/);
});

test("absent guards catch Google internal API, non-true agy autoupdate, and analytics sign-in reads", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-absent-"));
  try {
    fs.mkdirSync(path.join(root, "apps/server/src/provider"), { recursive: true });
    fs.mkdirSync(path.join(root, "apps/server/src/telemetry"), { recursive: true });
    fs.mkdirSync(path.join(root, "packages/shared/src"), { recursive: true });
    fs.writeFileSync(path.join(root, "apps/server/src/provider/bad.ts"), 'const u = "https://cloudcode-pa.googleapis.com/v1internal";\nconst env = { AGY_CLI_DISABLE_AUTO_UPDATE: "1" };\n');
    fs.writeFileSync(path.join(root, "apps/server/src/telemetry/bad.ts"), 'const p = ".credentials.json";\n');
    assert.ok(findAbsentViolations(root, byId.get("provider/antigravity-limits-none-left")).length > 0);
    assert.ok(findAbsentViolations(root, byId.get("provider/antigravity-autoupdate-none-left")).length > 0);
    assert.ok(findAbsentViolations(root, byId.get("server/analytics-owner-read-none-left")).length > 0);
    // Clearing AGY_CLI_DISABLE_AUTO_UPDATE to undefined for explicit `agy update` is allowed.
    fs.writeFileSync(path.join(root, "apps/server/src/provider/bad.ts"), 'const env = { AGY_CLI_DISABLE_AUTO_UPDATE: undefined };\nconst ok = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };\n');
    assert.deepEqual(findAbsentViolations(root, byId.get("provider/antigravity-autoupdate-none-left")), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
