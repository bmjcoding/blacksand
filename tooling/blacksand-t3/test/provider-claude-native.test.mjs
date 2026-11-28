// node --test: a native Claude Code install (lock key claudeAgent-native) installs exactly
// the pinned version (rules provider/updates-exact-version, for the command, and
// provider/pinned-versions, for the version), and asks nothing. The rules are applied to
// upstream's resolver code as it reads at 0.1.7-nightly.20261102.4093 and
// 0.1.8-nightly.20261104.4179 (identical in these functions), and the result runs in a vm
// with lib/files/blacksandReleaseAge.ts and fake services: no upstream package, network or
// CLI. test/stripped/blacksandReleaseAge.test.ts runs the same rules in upstream's checkout.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";

import { makeRules } from "../lib/rules.mjs";
import { applyRules, hostsIn } from "../lib/strip-engine.mjs";
import { featureIndex } from "../lib/features.mjs";
import { isKnownHost } from "../lib/build.mjs";

const EXACT = "provider/updates-exact-version";
const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/blacksand/bin/t3", path: "/usr/bin" }, build: null });
const applied = rules.filter((candidate) => candidate.id === EXACT);

// Upstream's code (the update action is upstream's own: provider/updates-exact-version
// replaces it whole).
const RESOLVER =
  'import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";\n\n' +
  "export function resolveLatestProviderUpdateAction(\n" +
  "  capabilities: ProviderMaintenanceCapabilities,\n" +
  "  latestVersion: string | null,\n" +
  "): ProviderMaintenanceCommandAction | null {\n" +
  "  const update = capabilities.update;\n" +
  '  if (update?.lockKey !== "pnpm-global" || latestVersion === null) return update;\n' +
  "  return makeTargetedProviderUpdateAction(capabilities, latestVersion) ?? update;\n" +
  "}\n\n" +
  'const fetchNpmLatestVersion = Effect.fn("fetchNpmLatestVersion")(function* (packageName: string) {\n' +
  "  const client = yield* HttpClient.HttpClient;\n" +
  "  const request = HttpClientRequest.get(\n" +
  "    `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,\n" +
  '  ).pipe(HttpClientRequest.setHeader("accept", "application/json"));\n' +
  "  // The deadline covers the body too: headers can arrive before the JSON stalls.\n" +
  "  const payload = yield* client.execute(request).pipe(\n" +
  "    Effect.flatMap(HttpClientResponse.filterStatusOk),\n" +
  "    Effect.flatMap(HttpClientResponse.schemaBodyJson(NpmLatestVersionResponse)),\n" +
  "    Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS),\n" +
  "    Effect.orElseSucceed(() => Option.none()),\n" +
  "  );\n" +
  "  return Option.isSome(payload) ? nonEmptyString(payload.value.version) : null;\n" +
  "});\n\n" +
  "function installerLatestVersionKey(capabilities: ProviderMaintenanceCapabilities) {\n" +
  "  if (!capabilities.lookupLatestVersion) return null;\n" +
  "  if (capabilities.latestVersionCacheKey) return capabilities.latestVersionCacheKey;\n" +
  "  const update = capabilities.update;\n" +
  '  if (update) return [update.lockKey, update.executable, ...update.args].join("\\0");\n' +
  "  return capabilities.installPath\n" +
  '    ? ["manual", capabilities.installPath].join("\\0")\n' +
  "    : capabilities.packageName && `npm-registry\\0${capabilities.packageName}`;\n" +
  "}\n\n" +
  'export const resolveLatestProviderVersion = Effect.fn("resolveLatestProviderVersion")(function* (\n' +
  "  maintenanceCapabilities: ProviderMaintenanceCapabilities,\n" +
  ") {\n" +
  "  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;\n" +
  "  const installerKey = installerLatestVersionKey(maintenanceCapabilities);\n" +
  "  if (installerKey && maintenanceCapabilities.lookupLatestVersion) {\n" +
  "    const installable = yield* latestVersions.cached(\n" +
  "      installerKey,\n" +
  "      maintenanceCapabilities.lookupLatestVersion,\n" +
  "    );\n" +
  "    if (installable !== null) return installable;\n" +
  "  }\n" +
  "  if (maintenanceCapabilities.latestVersion !== undefined) {\n" +
  "    return maintenanceCapabilities.latestVersion;\n" +
  "  }\n" +
  "  const packageName = maintenanceCapabilities.packageName;\n" +
  "  if (!packageName) {\n" +
  "    return null;\n" +
  "  }\n\n" +
  "  return yield* latestVersions.cached(packageName, fetchNpmLatestVersion(packageName));\n" +
  "});\n\n" +
  "export const resolveProviderMaintenanceCapabilitiesEffect = Effect.fn(\n" +
  '  "resolveProviderMaintenanceCapabilitiesEffect",\n' +
  // Since 0.1.14 the generator is indented, with an npm cache option.
  ")(\n" +
  "  function* (\n" +
  "    resolver: ProviderMaintenanceCapabilitiesResolver,\n" +
  "    options?: {\n" +
  "      readonly binaryPath?: string | null;\n" +
  "      readonly env?: NodeJS.ProcessEnv;\n" +
  "      /** Where configured npm lookups keep their npm cache, apart from the user's. */\n" +
  "      readonly npmCacheDir?: string;\n" +
  "    },\n" +
  "  ) {\n" +
  "    return yield* resolver.resolve(null);\n" +
  "  },\n" +
  ");\n";

function apply(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-claude-native-"));
  const log = console.log;
  try {
    const file = path.join(root, applied[0].file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    console.log = () => {};
    const failures = applyRules(root, applied);
    return { failures: failures.map((failure) => failure.id), out: fs.readFileSync(file, "utf8") };
  } finally {
    console.log = log;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A tiny synchronous effect interpreter: an effect is a thunk, a failure a throw.
class Thunk {
  constructor(run) {
    this.run = run;
  }
  pipe(...steps) {
    return steps.reduce((value, step) => step(value), this);
  }
  *[Symbol.iterator]() {
    return yield this;
  }
}
const effect = (run) => new Thunk(run);
function runGenerator(generator) {
  let step = generator.next();
  while (!step.done) step = generator.next(step.value.run());
  return step.value;
}
const dataLast = (body) => (...args) => (args[0] instanceof Thunk ? body(...args) : (self) => body(self, ...args));
const Effect = {
  fn: () => (body) => (...args) => effect(() => runGenerator(body(...args))),
  succeed: (value) => effect(() => value),
  flatMap: dataLast((self, f) => effect(() => f(self.run()).run())),
  timeoutOption: dataLast((self) => effect(() => Option.some(self.run()))),
  orElseSucceed: dataLast((self, f) =>
    effect(() => {
      try {
        return self.run();
      } catch {
        return f();
      }
    }),
  ),
};
const Option = { some: (value) => ({ _tag: "Some", value }), none: () => ({ _tag: "None" }), isSome: (option) => option._tag === "Some" };

/** TypeScript as a vm script: imports dropped, exports made plain, types stripped. */
const script = (source) =>
  stripTypeScriptTypes(source.replace(/^import[^;]*;\n/gm, "").replace(/^export /gm, ""));

const NOW = Date.parse("2026-11-05T12:00:00Z");
const HOUR = 3_600_000;
class FixedDate extends Date {
  static now() {
    return NOW;
  }
}

// The provider versions a build of a pin with providers carries (rule provider/pinned-versions-file); a test may change them.
const PINS = {};

const releaseAge = (() => {
  const source = fs.readFileSync(new URL("../lib/files/blacksandReleaseAge.ts", import.meta.url), "utf8");
  const context = { Date: FixedDate, BLACKSAND_PROVIDER_PINS: PINS, BLACKSAND_PROVIDER_PUBLISHED: {} };
  vm.runInNewContext(`${script(source)}\nthis.exports = { exactUpdateAction, onlyExactUpdates, pinnedProviderVersion };`, context);
  return context.exports;
})();

const { out, failures } = apply(RESOLVER);
const services = {
  Effect,
  Option,
  LATEST_VERSION_TIMEOUT_MS: 4_000,
  exactUpdateAction: releaseAge.exactUpdateAction,
  onlyExactUpdates: releaseAge.onlyExactUpdates,
  makeTargetedProviderUpdateAction: () => "targeted",
  HttpClientRequest: {
    get: (url) => ({ url, headers: {}, pipe: Thunk.prototype.pipe }),
    setHeader: (name, value) => (request) => ({ ...request, headers: { ...request.headers, [name]: value } }),
  },
  HttpClientResponse: {
    filterStatusOk: (response) =>
      effect(() => {
        if (response.status !== 200) throw new Error(`status ${response.status}`);
        return response;
      }),
  },
};
vm.runInNewContext(`${script(out)}\nthis.exports = { resolveLatestProviderUpdateAction, resolveLatestProviderVersion };`, services);
const resolver = services.exports;

const CHANNEL_URL = "https://downloads.claude.ai/claude-code-releases/";

/** npm's document for @anthropic-ai/claude-code: { version: hours old, or a raw time }. 2.1.318 is the latest tag. */
const npmDocument = (releases) => ({
  "dist-tags": { latest: "2.1.318" },
  versions: Object.fromEntries(Object.keys(releases).map((version) => [version, {}])),
  time: Object.fromEntries(
    Object.entries(releases).flatMap(([version, age]) =>
      age === undefined ? [] : [[version, typeof age === "number" ? new FixedDate(NOW - age * HOUR).toISOString() : age]],
    ),
  ),
});
const RELEASES = { "2.1.309": 96, "2.1.311": 80, "2.1.316": 32, "2.1.318": 8 };

const native = (command = "/Users/me/.local/bin/claude update", args = ["update"], lockKey = "claudeAgent-native") => ({
  packageName: "@anthropic-ai/claude-code",
  update: { lockKey, executable: "/Users/me/.local/bin/claude", args, command },
});

const run = (thunk) => thunk.run();

test("the rules apply to upstream's resolver at 4093 and at 4179", () => {
  assert.deepEqual(failures, []);
  assert.doesNotMatch(out, /claude update|"update"\]/);
});

test("Update all runs `claude install <exact version>`, never `claude update`", () => {
  const action = resolver.resolveLatestProviderUpdateAction(native(), "2.1.316");
  assert.deepEqual([...action.args], ["install", "2.1.316"]);
  assert.equal(action.command, "/Users/me/.local/bin/claude install 2.1.316");
  assert.equal(action.executable, "/Users/me/.local/bin/claude");
  for (const version of [null, "latest", "stable", "2.1.316-beta.1", "2.1.316 --force", ""]) {
    assert.equal(resolver.resolveLatestProviderUpdateAction(native(), version), null, String(version));
  }
  // An updater upstream changed (other arguments): stop rather than guess.
  assert.equal(resolver.resolveLatestProviderUpdateAction(native("claude update --force", ["update", "--force"]), "2.1.316"), null);
  // npm and pnpm keep their targeted install, and with no version, or none targeted, run nothing.
  for (const lockKey of ["npm-global:/usr/local", "pnpm-global"]) {
    const npm = { packageName: "x", update: { lockKey, args: [], command: "npm" } };
    assert.equal(resolver.resolveLatestProviderUpdateAction(npm, "1.0.0"), "targeted");
    assert.equal(resolver.resolveLatestProviderUpdateAction(npm, null), null);
  }
});

test("the rule stops when upstream's code moves", () => {
  const to = "  version: string | null,\n): ProviderMaintenanceCommandAction | null {\n";
  assert.deepEqual(apply(RESOLVER.replace("  latestVersion: string | null,\n): ProviderMaintenanceCommandAction | null {\n", to)).failures, [EXACT], to);
  assert.deepEqual(apply(RESOLVER + RESOLVER).failures, [EXACT]);
});

test("the native channel lookup and the ADMX namespace are listed, and the rule is strict", () => {
  const listed = fs.readFileSync(new URL("../lib/known-hosts.txt", import.meta.url), "utf8");
  for (const url of ["https://downloads.claude.ai/claude-code-releases/latest", "http://schemas.microsoft.com/GroupPolicy/2006/07/PolicyDefinitions"]) {
    assert.equal(isKnownHost(hostsIn(url)[0].host), true, url);
  }
  assert.match(listed, /^downloads\.claude\.ai # native Claude Code's channel version lookup .*unreachable since the provider lane: the version is pin\.json's \(rule provider\/pinned-versions\)$/m);
  assert.match(listed, /^schemas\.microsoft\.com # XML namespace in the generated Windows Group Policy \(ADMX\) template; never fetched$/m);
  assert.equal(isKnownHost("claude-code-releases.downloads.claude.ai"), false);
  assert.equal(featureIndex(rules).get(EXACT), undefined, `${EXACT} stays strict`);
});

test("with the provider lane, a native install's version is the pinned one, and no lookup or request runs", () => {
  // Every rule the build applies to this code, the provider lane's last (rules run in their list's order).
  const lane = rules.filter((candidate) => [EXACT, "provider/pinned-versions"].includes(candidate.id));
  assert.deepEqual(lane.map((rule) => rule.id), [EXACT, "provider/pinned-versions"]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-pinned-"));
  const log = console.log;
  let pinned;
  try {
    const file = path.join(root, lane[0].file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, RESOLVER);
    console.log = () => {};
    assert.deepEqual(applyRules(root, lane).map((failure) => failure.id), []);
    pinned = fs.readFileSync(file, "utf8");
  } finally {
    console.log = log;
    fs.rmSync(root, { recursive: true, force: true });
  }
  const sent = [];
  const asked = [];
  const laneServices = {
    ...services,
    pinnedProviderVersion: releaseAge.pinnedProviderVersion,
    HttpClient: { HttpClient: effect(() => ({ execute: (request) => effect(() => (sent.push(request.url), { status: 200, json: effect(() => npmDocument(RELEASES)) })) })) },
    ProviderLatestVersions: { ProviderLatestVersions: effect(() => ({ cached: (key, lookup) => effect(() => (asked.push(key), lookup.run())) })) },
  };
  vm.runInNewContext(`${script(pinned)}\nthis.exports = { resolveLatestProviderUpdateAction, resolveLatestProviderVersion };`, laneServices);
  const lookup = { latestVersion: null, latestVersionCacheKey: `${CHANNEL_URL}stable`, lookupLatestVersion: effect(() => (sent.push(`${CHANNEL_URL}stable`), "2.1.318")) };
  const capabilities = { ...native(), ...lookup };
  PINS["@anthropic-ai/claude-code"] = "2.1.311";
  try {
    const version = run(laneServices.exports.resolveLatestProviderVersion(capabilities));
    assert.equal(version, "2.1.311", "the pin, not the channel's 2.1.318 or npm's latest");
    assert.deepEqual([...laneServices.exports.resolveLatestProviderUpdateAction(capabilities, version).args], ["install", "2.1.311"]);
    // Nothing pinned: nothing offered, and still nothing asked.
    delete PINS["@anthropic-ai/claude-code"];
    assert.equal(run(laneServices.exports.resolveLatestProviderVersion(capabilities)), null);
    assert.equal(laneServices.exports.resolveLatestProviderUpdateAction(capabilities, null), null);
    assert.deepEqual(sent, [], "no registry or channel request");
    assert.deepEqual(asked, [], "no lookup, cached or not");
  } finally {
    delete PINS["@anthropic-ai/claude-code"];
  }
});
