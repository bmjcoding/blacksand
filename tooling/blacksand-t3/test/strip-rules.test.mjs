// node --test test/*.test.mjs: the rules fit the pinned upstream release, stay strict when
// upstream moves on (a rename or a move is drift), and keep upstream's npm and GitHub lookups
// and `t3 up` out of the build. The snippets are upstream's code as the pin ships it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { featureIndex } from "../lib/features.mjs";
import { STOCK_GUIDANCE, makeRules } from "../lib/rules.mjs";
import { applyRules, findAbsentViolations } from "../lib/strip-engine.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const index = featureIndex(rules);
const matchesStock = (text) => STOCK_GUIDANCE.some(({ pattern }) => pattern.test(text));

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** Runs `fn` with console.log quiet (applyRules reports each rule it applies). */
function quiet(fn) {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

/**
 * Applies rule `id` to `source` written at its file; returns { out, failures }.
 * `audited`: `source` stands in for an audited upstream file from before the code
 * an addedAfter edit expects (its digest replaces the rule's own).
 */
function apply(id, source, { audited = false } = {}) {
  const real = byId.get(id);
  const audit = (edit) => ({ ...edit, ...(audited && edit.absentIn ? { absentIn: [sha256(source)] } : {}) });
  const rule = { ...real, edits: real.edits.map(audit) };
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

const applies = (id, source, options) => {
  const { out, failures } = apply(id, source, options);
  assert.deepEqual(failures.map((failure) => failure.message), [], `${id} should apply`);
  return out;
};
const drifts = (id, source, pattern, options) => {
  const { failures } = apply(id, source, options);
  assert.equal(failures.length, 1, `${id} should stop`);
  if (pattern) assert.match(failures[0].message, pattern);
};

// ----------------------------------------------------- provider version check --

const RESOLVER_HEAD = 'import * as HttpClientRequest from "effect/http/HttpClientRequest";\n';
/** Every other anchor of provider/updates-minimum-age. */
const RESOLVER_COMMON =
  "const LATEST_VERSION_TIMEOUT_MS = 4_000;\n" +
  "        `--allow-scripts=${packageName}`,\n" +
  'updateArgs: ["add", "-g", ...allowBuild, `${packageName}@latest`],\n' +
  '["outdated", "-g", "--reporter=silent", "--format", "json", packageName],\n' +
  '  const update = capabilities.update;\n  if (update?.lockKey !== "pnpm-global" || latestVersion === null) return update;\n' +
  "  if (!/^\\d+\\.\\d+\\.\\d+$/.test(version)) return null;\n" +
  "    !/^(?:npm-global:|bun-global$|pnpm-global$|vite-plus-global$|yarn-global$|volta$)/.test(\n" +
  byId
    .get("provider/updates-minimum-age")
    .edits.filter((edit) => typeof edit.replace === "string" && edit.replace.includes(" blacksandUngatedInstall(manual, "))
    .map((edit) => edit.find)
    .join("") +
  "function manualUpdateMessage(latestVersion: string, installPath: string | undefined): string {\n" +
  "          ? manualUpdateMessage(input.latestVersion, input.capabilities.installPath)\n" +
  "    `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,\n";

const FETCH =
  "  // The deadline covers the body too: headers can arrive before the JSON stalls.\n" +
  "  const payload = yield* client.execute(request).pipe(\n" +
  "    Effect.flatMap(HttpClientResponse.filterStatusOk),\n" +
  "    Effect.flatMap(HttpClientResponse.schemaBodyJson(NpmLatestVersionResponse)),\n" +
  "    Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS),\n" +
  "    Effect.orElseSucceed(() => Option.none()),\n" +
  "  );\n" +
  "  return Option.isSome(payload) ? nonEmptyString(payload.value.version) : null;\n";
const NPM_VIEW =
  "const withConfiguredNpmVersionLookup = Effect.fn(\"withConfiguredNpmVersionLookup\")(function* (\n" +
  "  const lookup = runProbe(\n    npmPath,\n    [\n      \"view\",\n      \"--global\",\n      \"--json\",\n      `${packageName}@latest`,\n      \"version\",\n    ],\n" +
  "    return yield* resolver.resolve({ binaryPath });\n" +
  "  },\n" +
  "  (effect, _resolver, options) =>\n" +
  "    Effect.flatMap(effect, (capabilities) =>\n" +
  "      withConfiguredNpmVersionLookup(capabilities, options?.npmCacheDir),\n" +
  "    ),\n" +
  ");\n";

test("the `npm view <package>@latest` lookup never replaces the release-age check", () => {
  const out = applies("provider/updates-minimum-age", RESOLVER_HEAD + RESOLVER_COMMON + FETCH + NPM_VIEW);
  assert.match(out, /return yield\* resolver\.resolve\(\{ binaryPath \}\);\n {2}\},\n\);\n/);
  assert.doesNotMatch(out, /withConfiguredNpmVersionLookup\(capabilities/);
  // npm view still in the file, but wired in some other way: stop, don't guess.
  const rewired = NPM_VIEW.replace("withConfiguredNpmVersionLookup(capabilities, options?.npmCacheDir)", "withNpmLookup(capabilities, options?.npmCacheDir)");
  drifts("provider/updates-minimum-age", RESOLVER_HEAD + RESOLVER_COMMON + FETCH + rewired, /found 0/);
  // Renamed: the wrapper and its quoting changed, the lookup kept. Drift, not "not added yet".
  const renamed = NPM_VIEW.replaceAll("withConfiguredNpmVersionLookup", "withNpmVersionLookup").replace('"view",', "'view',");
  drifts("provider/updates-minimum-age", RESOLVER_HEAD + RESOLVER_COMMON + FETCH + renamed, /withConfiguredNpmVersionLookup[\s\S]*found 0/);
});

// ---------------------------------------------------------- npm release lookups --

const WEB =
  "function unsupportedLookup(config: ServerConfig | null): ServerNpmReleaseError | null {\n" +
  "  if (config === null) {\n" +
  "    return new ServerNpmReleaseError({\n" +
  '      reason: m(msg("Connect to this server to check releases.")),\n' +
  "    });\n" +
  "  }\n" +
  "  return config.environment.capabilities.npmReleaseLookup === true\n" +
  "    ? null\n" +
  "    : new ServerNpmReleaseError({\n" +
  "        reason: m(\n" +
  '          msg("This server does not support registry lookups. Update it before switching tracks."),\n' +
  "        ),\n" +
  "      });\n" +
  "}\n";

test("the web never looks up T3's npm releases through a server", () => {
  const next = applies("web/no-npm-release-poll", WEB);
  assert.match(next, /return new ServerNpmReleaseError\(\{ reason: "blacksand-t3 doesn't look up releases on npm: .*`blacksand t3 update --channel nightly`/);
  assert.doesNotMatch(next, /npmReleaseLookup === true/);
  drifts("web/no-npm-release-poll", WEB + WEB, /found 2/);
  drifts("web/no-npm-release-poll", "export const npmReleaseAtom = 1;\n", /found 0/);
});

const WS =
  'import * as NpmRelease from "./cloud/npmRelease.ts";\n' +
  "      const npmRelease = yield* NpmRelease.NpmRelease;\n" +
  "        [WS_METHODS.serverGetNpmRelease]: (input) => npmRelease.get(input),\n" +
  "export const layer = Layer.unwrap(\n  Effect.gen(function* () {\n    return HttpRouter.add();\n  }),\n).pipe(Layer.provide(NpmRelease.layer));\n";

test("the server answers every npm release lookup itself, never with npm or the registry", () => {
  const next = applies("server/no-npm-release-lookup", WS);
  assert.match(next, /import \* as NpmRelease from "\.\/cloud\/npmRelease\.ts";\nimport \{ ServerNpmReleaseError as BlacksandNpmReleaseError \} from "@t3tools\/contracts";\n/);
  assert.match(next, /Layer\.succeed\(\n {6}NpmRelease\.NpmRelease,\n {6}NpmRelease\.NpmRelease\.of\(\{\n {8}get: \(\) => Effect\.fail\(new BlacksandNpmReleaseError\(\{ reason: "blacksand-t3 doesn't look up releases on npm/);
  assert.doesNotMatch(next, /Layer\.provide\(NpmRelease\.layer\)/);
  // The RPC method still served, the service renamed or provided elsewhere: stop.
  drifts("server/no-npm-release-lookup", WS.replace(").pipe(Layer.provide(NpmRelease.layer));\n", ");\n"), /found 0/);
  drifts("server/no-npm-release-lookup", WS + ").pipe(Layer.provide(NpmRelease.layer));\n", /found 2/);
  // Renamed: the service and its RPC method, the registry layer kept.
  drifts("server/no-npm-release-lookup", WS.replaceAll("NpmRelease", "ReleaseLookup").replaceAll("serverGetNpmRelease", "serverGetRelease"), /found 0/);
  assert.equal(index.get("server/no-npm-release-lookup"), undefined, "strict");
  assert.ok(rules.findIndex((rule) => rule.id === "server/no-npm-release-lookup") > rules.findIndex((rule) => rule.id === "web/no-npm-release-poll"));
});

// ---------------------------------------------------------------- GitHub star --

const COMPOSER =
  'import { type ChatMessage } from "../../types";\nimport { recordPromptSent } from "../GitHubStarPrompt";\nimport { stackedThreadToast, toastManager } from "../ui/toast";\n' +
  "          handleNewThreadInActiveProject();\n        }\n        void recordPromptSent(environmentId);\n      }\n";

test("no GitHub star prompt, and no automatic GitHub check of the server's account behind it", () => {
  // Renamed: module and function, the trigger kept.
  drifts("web/no-github-star-check", COMPOSER.replaceAll("GitHubStarPrompt", "ProjectSupportPrompt").replaceAll("recordPromptSent", "recordConversationSent"), /found 0/);
  const next = applies("web/no-github-star-check", COMPOSER);
  assert.doesNotMatch(next, /recordPromptSent|GitHubStarPrompt/, "nothing imports the prompt, so none of it ships");
  drifts("web/no-github-star-check", COMPOSER + "        void recordPromptSent(environmentId);\n", /found 2/);
  drifts("web/no-github-star-check", COMPOSER.replace("        void recordPromptSent(environmentId);\n", "        queueMicrotask(() => recordPromptSent(environmentId));\n"), /found 0/);
  assert.equal(index.get("web/no-github-star-check"), undefined, "strict");
});

// ------------------------------------------------- t3 up and how devices pair --

const BINCLI_4838 =
  'import { connectCommand, statusCommand, upCommand } from "./cli/up.ts";\n' +
  '    Command.withDescription(\n      "Run T3 Code in this terminal and open it in your browser. To use it from your other devices, run `t3 up`.",\n    ),\n' +
  "      threadCommand,\n      upCommand,\n      statusCommand,\n      serviceCommand,\n";
const SERVE_4838 =
  '    "Run T3 Code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `t3 pair`. To set up access from your other devices, run `t3 up`.",\n';
const SERVICE_4838 =
  '  Command.withDescription(\n    "Install T3 Code as a background service for this user. `t3 up` also chooses how your other devices reach it.",\n  ),\n' +
  "        yield* Console.log(formatServiceChange(result));\n" +
  "        if (!result.previouslyInstalled) {\n" +
  '          const upCommand = yield* resolveHostCliHint("up", flags.baseDir);\n' +
  "          yield* Console.log(`Run \\`${upCommand}\\` to choose how your other devices reach it.`);\n" +
  "        }\n";
const noT3Up = (text) => assert.doesNotMatch(text, /`t3 up\b|\bt3 up --|upCommand|statusCommand,/);

test("`t3 up` and `t3 status` leave the CLI, and nothing points to them", () => {
  const cli = applies("server/no-t3-up", BINCLI_4838);
  noT3Up(cli.replace('import { connectCommand, statusCommand, upCommand } from "./cli/up.ts";\n', ""));
  assert.match(cli, /Other Macs reach T3 Code \(blacksand\) over SSH[^"]*sudo scripts\/add-phone-service\.sh <agent account> --pair/);
  // Renamed, the commands are still registered: drift.
  drifts("server/no-t3-up", BINCLI_4838.replaceAll("upCommand", "setupCommand").replaceAll("statusCommand", "showCommand"), /found 0/);
  noT3Up(applies("server/no-t3-up-serve", SERVE_4838));
  noT3Up(applies("server/no-t3-up-service", SERVICE_4838 + SERVICE_TEXTS));
  drifts("server/no-t3-up-service", SERVICE_4838.replace("        if (!result.previouslyInstalled) {\n", "        if (result.previouslyInstalled === false) {\n") + SERVICE_TEXTS, /found 0/);
  for (const id of ["server/no-t3-up", "server/no-t3-up-serve", "server/no-t3-up-service"]) assert.equal(index.get(id), undefined, `${id} is strict`);
});

// `t3 pair` as the pin ships it: the rule's own anchors, which the 4838 apply checks.
const PAIR = byId.get("server/pair-blacksand-routes").edits.map((edit) => edit.find).join("");

test("`t3 pair` points to SSH and the host's phone service, and never writes a Tailscale Serve mapping", () => {
  const out = applies("server/pair-blacksand-routes", PAIR);
  noT3Up(out);
  assert.doesNotMatch(out, /T3 Connect|re-run with --tailscale|ensureTailscaleServe\(/);
  assert.match(out, /\n {4}if \(holder !== "ours"\) \{\n {6}return yield\* new TailscaleServeFailedError\(\{ servePort: input\.servePort, cause: localTarget \}\);\n/);
  assert.match(out, /leaves Serve to the host's admin\. From the admin account, in the blacksand-t3 clone, run \\`sudo scripts\/add-phone-service\.sh <agent account> --https-port \$\{String\(this\.servePort\)\}\\`/);
  assert.equal((out.match(/sudo scripts\/add-phone-service\.sh <agent account> --pair/g) ?? []).length, 2, "both notes name the phone service");
  drifts("server/pair-blacksand-routes", PAIR.replace("    yield* ensureTailscaleServe({\n", "    yield* configureServe({\n"), /found 0/);
  assert.equal(index.get("server/pair-blacksand-routes"), undefined, "strict");
});

// --------------------------------------------- upstream's background service --

/** service.ts's texts and reconcileService. */
const SERVICE_TEXTS =
  'export const reconcileService = Effect.fn("cli.service.reconcile")(function* (options?: {\n  readonly allowDowngrade?: boolean;\n  readonly start?: boolean;\n}) {\n' +
  "    return `T3 Code service\\n  Status: not installed\\n  Next: Run \\`${commands.install}\\`.`;\n" +
  "      `  Next: Run \\`${commands.update}\\` to match it, or pass \\`--allow-downgrade\\` to \\`${commands.install}\\` explicitly.`,\n" +
  "    ...(status.current ? [] : [`  Next: Run \\`${commands.install}\\` to repair it.`]),\n" +
  '          "`t3 service update` is deprecated: run `t3 update` to move to a newer release, or `t3 service install` to repair the service. Repairing now.",\n';
const BOOT_SERVICE =
  '    return "Could not set up the T3 Code background service.";\n' +
  '    install: "t3 service install",\n' +
  "      return `The service is not enabled to start automatically. Run \\`${commands.install}\\` to repair it.`;\n" +
  "      return `The service is not running. Check the service log (on Linux, also \\`systemctl --user status t3code.service\\`), then run \\`${commands.install}\\`.`;\n" +
  '  }) {\n    let manager = yield* requireManager;\n    if (manager.kind === "systemd" && systemdUnsafeValue(plan)) {\n';
const serviceGuidance = (text) => STOCK_GUIDANCE.find(({ label }) => label === "t3 service install").pattern.test(text);

test("`t3 service install` and its repair route say what blacksand-t3 does instead, and the install itself is refused", () => {
  // The guidance pattern: the service's install and repair, not its removal or restart.
  for (const text of ["run `t3 service install`", "~/.local/bin/t3 service install", "`t3 service update` repairs"]) assert.ok(serviceGuidance(text), text);
  for (const text of ["remove it with `t3 service uninstall`", "`t3 service restart`", "`t3 service status`"]) assert.ok(!serviceGuidance(text), text);
  const out = applies("server/no-t3-up-service", SERVICE_4838 + SERVICE_TEXTS);
  assert.ok(!out.split("\n").some(serviceGuidance), out);
  assert.match(out, /Command\.withDescription\("Not in T3 Code \(blacksand\)\. blacksand-t3 sets up no background service\. Other Macs reach T3 Code \(blacksand\) over SSH/);
  assert.match(out, /Status: not installed\\n {2}blacksand-t3 sets up no background service\./);
  assert.equal((out.match(/blacksand-t3 sets up no background service, so remove this one with `t3 service uninstall`\./g) ?? []).length, 2, "the downgrade and repair hints");
  assert.match(out, /reconcileService = Effect\.fn\("cli\.service\.reconcile"\)\(function\* \(options\?: \{\n[^]*?\}\) \{\n {2}\/\/ blacksand: no background service[^\n]*\n {2}yield\* new BootService\.BootServiceInstallError\(\{ cause: "blacksand" \}\);\n/, "install and update stop before anything is written");
  const boot = applies("server/no-stock-service-install", BOOT_SERVICE);
  assert.ok(!boot.split("\n").some(serviceGuidance), boot);
  assert.match(boot, /\}\) \{\n {4}\/\/ blacksand: no background service[^\n]*\n {4}yield\* new BootServiceInstallError\(\{ cause: "blacksand" \}\);\n {4}let manager = yield\* requireManager;/, "refused before anything is set up or downloaded");
  assert.match(boot, /return this\.cause === "blacksand" \? "blacksand-t3 sets up no background service\. Other Macs/);
  assert.equal((boot.match(/blacksand-t3 sets up no background service, so remove this one with `t3 service uninstall`\./g) ?? []).length, 2, "the disabled and stopped problems");
  assert.equal(index.get("server/no-stock-service-install"), undefined, "strict");
  const order = rules.map((rule) => rule.id);
  for (const id of ["server/no-stock-service-install", "server/no-t3-up-service"]) assert.ok(order.indexOf(id) < order.indexOf("stock/no-stock-guidance"));
});

test("the server never writes Tailscale Serve itself; `--tailscale-serve` says the admin does", () => {
  const server = applies("server/no-tailscale-serve-config", byId.get("server/no-tailscale-serve-config").edits.map((edit) => edit.find).join("") + "              return yield* ensureTailscaleServe({\n");
  assert.match(server, /import \{\n {2}disableTailscaleServe,\n {2}ensureTailscaleServe as upstreamEnsureTailscaleServe,\n/);
  assert.match(server, /\n {2}Effect\.fail\(new BlacksandTailscaleServeRefused\("blacksand-t3 leaves Tailscale Serve to the host's admin: [^"]*sudo scripts\/add-phone-service\.sh <agent account>[^"]*without --tailscale-serve\."\)\);\n/);
  assert.doesNotMatch(server, /closeTailscaleServeTo/, "the admin's Serve routes are never changed at startup");
  assert.doesNotMatch(server.slice(server.indexOf("const ensureTailscaleServe")), /upstreamEnsureTailscaleServe\(/, "upstream's writer is never called");
  const flag = applies("server/no-tailscale-serve-flag", '    "Configure Tailscale Serve to expose this backend over HTTPS on the Tailnet.",\n');
  assert.match(flag, /"Not in T3 Code \(blacksand\), which leaves Tailscale Serve to the host's admin \(`sudo scripts\/add-phone-service\.sh <agent account>`\)\.",/);
  for (const id of ["server/no-tailscale-serve-config", "server/no-tailscale-serve-flag"]) assert.equal(index.get(id), undefined, `${id} is strict`);
});

// ------------------------------------------------- audited upstream files --

test("an addedAfter edit skips only an audited upstream file, digested before any rule wrote it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-strip-rules-"));
  try {
    const file = "src/a.ts";
    const upstream = "export const a = 1;\n";
    fs.mkdirSync(path.join(root, "src"));
    const run = (rules, source = upstream) => {
      fs.writeFileSync(path.join(root, file), source);
      return quiet(() => applyRules(root, rules)).map((failure) => failure.message);
    };
    const earlier = { id: "earlier", file, edits: [{ find: "= 1", replace: "= 2" }] };
    const later = (absentIn) => ({ id: "later", file, edits: [{ find: "added();\n", replace: "", absentIn }] });
    // Its digest is upstream's file, though an earlier rule already changed it.
    assert.deepEqual(run([earlier, later([sha256(upstream)])]), []);
    assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "export const a = 2;\n");
    // Any other file must have the code: here it doesn't.
    assert.match(run([earlier, later([sha256("something else\n")])])[0], /later: expected 1 match\(es\) of added\(\);\n in src\/a\.ts, found 0 \(and this file is none of the audited/);
    // An audited file that has the code after all is drift too: exactly 0 there.
    assert.match(run([later([sha256("added();\n")])], "added();\n")[0], /expected 0 match\(es\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an absent rule's leftIn skips only the audited file, digested before any rule wrote it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-strip-rules-"));
  try {
    const file = "src/old.ts";
    const upstream = "callHome();\n";
    fs.mkdirSync(path.join(root, "src"));
    const run = (rules, source = upstream) => {
      fs.writeFileSync(path.join(root, file), source);
      return quiet(() => applyRules(root, rules)).map((failure) => failure.message);
    };
    const backstop = (leftIn) => ({ id: "backstop", kind: "absent", roots: ["src"], include: /\.ts$/, patterns: [{ label: "call", pattern: /callHome\(/ }], leftIn });
    // An earlier rule's edit doesn't change which file it is.
    const earlier = { id: "earlier", file, edits: [{ find: "callHome();\n", replace: "callHome(); // uncalled\n" }] };
    assert.deepEqual(run([earlier, backstop({ [file]: sha256(upstream) })]), []);
    // Any other content, or another file, is checked.
    assert.match(run([backstop({ [file]: sha256(upstream) })], "callHome(1);\n")[0], /src\/old\.ts:1 \(call\)/);
    assert.match(run([backstop({ "src/other.ts": sha256(upstream) })])[0], /src\/old\.ts:1 \(call\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an absent pattern may span lines (whole) and name the files it applies to (files)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-strip-rules-"));
  try {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "// read(token) in a comment\nconst x = 1;\nread(\n  token,\n);\n");
    fs.writeFileSync(path.join(root, "src/b.ts"), "read(token);\n");
    const rule = (pattern) => ({ id: "backstop", kind: "absent", roots: ["src"], include: /\.ts$/, patterns: [pattern] });
    const hits = (pattern) => findAbsentViolations(root, rule(pattern)).sort();
    // Comment-only lines are blanked; the line is where the match starts.
    assert.deepEqual(hits({ label: "read", whole: true, pattern: /read\(\s*token/ }), ["src/a.ts:3 (read)", "src/b.ts:1 (read)"]);
    assert.deepEqual(hits({ label: "read", pattern: /read\(\s*token/ }), ["src/b.ts:1 (read)"]);
    assert.deepEqual(hits({ label: "read", whole: true, files: /(?:^|\/)a\.ts$/, pattern: /read\(\s*token/ }), ["src/a.ts:3 (read)"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("no rule names releases older than the pin: only the pinned release's audited files and commit", () => {
  // During a port the rules fit the pin and the release it moves to: a file new in that
  // release names the pin's commit (missingAt), an anchor new in it the pin's file (absentIn),
  // an anchor of the pin's it removed that release's file (absentIn), and code it removed, left
  // uncalled at the pin, the pin's file (an absent rule's leftIn). The cleanup after the pin
  // moves removes them all.
  const pinned = JSON.parse(fs.readFileSync(new URL("../pin.json", import.meta.url), "utf8")).channels.nightly.sha;
  const naming = rules.filter((rule) => "missingAt" in rule || "leftIn" in rule || (rule.edits ?? []).some((edit) => "absentIn" in edit));
  assert.deepEqual(naming.map((rule) => rule.id), []);
  for (const rule of naming.filter((rule) => "missingAt" in rule)) assert.deepEqual(rule.missingAt, [pinned], rule.id);
  // Each absentIn names the digest of that rule's file at the pin, or at the release the port
  // moves to (`next`); each leftIn the pin's (an audited fixture, read from upstream's git).
  const audited = JSON.parse(fs.readFileSync(new URL("./fixtures/pin-file-digests.json", import.meta.url), "utf8"));
  assert.equal(audited.sha, pinned, "test/fixtures/pin-file-digests.json names the pinned release's files");
  const next = audited.next?.files ?? {};
  for (const rule of naming) {
    for (const edit of (rule.edits ?? []).filter((edit) => "absentIn" in edit)) {
      const digests = [audited.files[rule.file], next[rule.file]].filter(Boolean).map((digest) => [digest]);
      assert.ok(digests.length, `${rule.id}: no audited digest of ${rule.file}`);
      assert.ok(digests.some((digest) => JSON.stringify(digest) === JSON.stringify(edit.absentIn)), `${rule.id}: absentIn isn't ${rule.file} as the pin or the next release ships it`);
    }
    for (const [file, digest] of Object.entries(rule.leftIn ?? {})) {
      assert.equal(digest, audited.files[file], `${rule.id}: leftIn isn't ${file} as the pin ships it`);
    }
  }
});

// ------------------------------------------------------- no stock T3 runtime --

const NO_RUNTIME = /blacksand-t3 runs only the build its own updater makes: update it with `~\/\.blacksand\/t3\/bin\/t3 update` on each Mac\. blacksand-t3 sets up no background service, so remove this one with `t3 service uninstall`\./;
const PINNED_RUNTIME =
  "  override get message(): string {\n    return this.exitCode === undefined\n      ? `Pinned runtime install failed while ${this.step}.`\n      : `Pinned runtime install failed while ${this.step} (exit code ${this.exitCode}).`;\n  }\n" +
  'const installPinnedRuntime = Effect.fn("cloud.pinned_runtime.ensure_installed")(function* (\n  input: PinnedRuntimeInstallInput,\n) {\n  const { fs } = input;\n  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);\n' +
  "  const [versionDirExists, entryExists, sentinel] = yield* Effect.all([\n    fs.exists(paths.versionDir),\n";
const UPDATE_CLI =
  '  Command.withDescription(\n    "Download a newer t3 and switch this machine to it, including the background service when one is installed.",\n  ),\n' +
  "  Command.withHandler((flags) =>\n    Effect.gen(function* () {\n      const logLevel = yield* GlobalFlag.LogLevel;\n      const config = yield* resolveCliAuthConfig(flags, logLevel);\n      return yield* runUpdate({\n";
const SELF_UPDATE_TAIL = "\n    const unsafeCrossing = crossesTrackUnsafely(input);\n    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);\n    const targetVersion = input.targetVersion.trim();\n";
const SELF_UPDATE_DESKTOP =
  '    if (capability === "desktop-managed") {\n      const unsafeCrossing = input.channel === undefined ? null : crossesTrackUnsafely(input);\n      if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);\n' +
  '      return yield* failWith(\n        "This server is managed by the T3 Code desktop app on its machine; update the desktop app to update it.",\n      );\n    }\n    if (capability === null) {\n';
const SELF_UPDATE_STOCK = SELF_UPDATE_DESKTOP + '      return yield* failWith(\n        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",\n      );\n    }\n' + SELF_UPDATE_TAIL;
const SELF_UPDATE_HOST = SELF_UPDATE_DESKTOP + '      return { targetVersion: input.targetVersion, method: "blacksand-host" as const };\n    }\n' + SELF_UPDATE_TAIL;

test("the pinned-runtime installer refuses before its cache lookup, so no cached stock runtime runs", () => {
  const out = applies("server/no-stock-runtime", PINNED_RUNTIME);
  const refusal = out.indexOf('  yield* new PinnedRuntimeInstallError({ step: "blacksand" });\n');
  assert.ok(refusal > 0, out);
  for (const later of ["const { fs } = input;", "pinnedRuntimePaths(", "fs.exists(paths.versionDir)"]) assert.ok(out.indexOf(later) > refusal, `${later} comes after the refusal`);
  assert.match(out, /if \(this\.step === "blacksand"\) return "blacksand-t3 runs only the build/);
  assert.match(JSON.parse(/return ("[^\n]*");\n/.exec(out)[1]), NO_RUNTIME);
  assert.match(out, /Pinned runtime install failed while \$\{this\.step\}\./, "its other failures read as before");
  drifts("server/no-stock-runtime", PINNED_RUNTIME.replace("  const { fs } = input;\n", "  const { fs, path } = input;\n"), /found 0/);
  assert.equal(index.get("server/no-stock-runtime"), undefined, "strict");
});

test("`t3 update` says what blacksand-t3 does and is refused before it looks anything up", () => {
  const out = applies("server/no-stock-update-cli", UPDATE_CLI);
  assert.match(out, /"Not in T3 Code \(blacksand\)\. blacksand-t3 runs only the build its own updater makes/);
  assert.doesNotMatch(out, /Download a newer t3/);
  const refusal = out.indexOf("      yield* new CliUpdateError({ reason: ");
  assert.ok(refusal > 0 && refusal < out.indexOf("resolveCliAuthConfig(") && refusal < out.indexOf("runUpdate("), out);
  for (const line of out.split("\n")) assert.ok(!matchesStock(line), `stock guidance: ${line}`);
  drifts("server/no-stock-update-cli", UPDATE_CLI.replace("      return yield* runUpdate({\n", "      return yield* runUpdateCommand({\n"), /found 0/);
  assert.equal(index.get("server/no-stock-update-cli"), undefined, "strict");
});

test("a server's self-update never switches runtimes, with host-update-requests built in or left out", () => {
  for (const [shape, source] of [["host update built in", SELF_UPDATE_HOST], ["host update left out", SELF_UPDATE_STOCK]]) {
    const out = applies("server/no-stock-runtime-self-update", source);
    const refusal = out.indexOf("    yield* failWith(");
    assert.ok(refusal > 0 && refusal < out.indexOf("    const unsafeCrossing = crossesTrackUnsafely(input);\n"), `${shape}: refused before the boot-service switch`);
    assert.match(JSON.parse(/ {4}yield\* failWith\(("[^\n]*")\);\n/.exec(out)[1]), NO_RUNTIME, shape);
    assert.match(out, /This server is managed by the T3 Code desktop app/, `${shape}: the desktop app's own update stays`);
    for (const line of out.split("\n")) assert.ok(!matchesStock(line), `${shape}: stock guidance: ${line}`);
  }
  assert.match(applies("server/no-stock-runtime-self-update", SELF_UPDATE_HOST), /method: "blacksand-host" as const/, "the host build request stays");
  drifts("server/no-stock-runtime-self-update", SELF_UPDATE_HOST.replace("crossesTrackUnsafely(input);\n    if", "crossesTrackUnsafely(input, track);\n    if"), /found 0/);
  assert.equal(index.get("server/no-stock-runtime-self-update"), undefined, "strict");
  // It runs after host-update-requests, which rewrites the text the left-out shape expects.
  const order = rules.map((rule) => rule.id);
  assert.ok(order.indexOf("server/self-update-requests-host-build") < order.indexOf("server/no-stock-runtime-self-update"));
});

const SERVICE_LAUNCHER =
  "export class Launcher {\n  readonly #baseDir: string;\n  readonly #statePath: string;\n" +
  "  constructor(\n    baseDir: string,\n    state: ServiceState,\n    options: {\n      readonly environment?: Readonly<NodeJS.ProcessEnv>;\n    } = {},\n  ) {\n    this.#baseDir = baseDir;\n  }\n}\n\n" +
  "export async function main(options: LauncherOptions = {}): Promise<void> {\n  const baseDir = options.baseDir ?? process.env.T3CODE_HOME;\n  const state = await readServiceState(statePath);\n  await new Launcher(baseDir, state, { environment }).run();\n}\n";

test("upstream's service launcher refuses before it reads the T3 home, and no Launcher can start or recover a cached runtime", () => {
  const out = applies("server/no-stock-service-launcher", SERVICE_LAUNCHER);
  assert.match(JSON.parse(/function refuseStockRuntime\(\): void \{\n {2}throw new Error\(("[^\n]*")\);\n\}\n/.exec(out)[1]), NO_RUNTIME);
  assert.ok(out.indexOf("function refuseStockRuntime") < out.indexOf("export class Launcher {"), "declared before the class");
  assert.match(out, /export async function main\(options: LauncherOptions = \{\}\): Promise<void> \{\n {2}refuseStockRuntime\(\);\n {2}const baseDir = options\.baseDir/, "first in main, before T3CODE_HOME and the state");
  assert.match(out, /\) \{\n {4}refuseStockRuntime\(\);\n {4}this\.#baseDir = baseDir;/, "first in the constructor");
  assert.equal(out.match(/refuseStockRuntime\(\);/g).length, 2);
  for (const line of out.split("\n")) assert.ok(!matchesStock(line), `stock guidance: ${line}`);
  drifts("server/no-stock-service-launcher", SERVICE_LAUNCHER.replace("export async function main(options: LauncherOptions = {}): Promise<void> {\n", "export async function main(options?: LauncherOptions): Promise<void> {\n"), /found 0/);
  drifts("server/no-stock-service-launcher", SERVICE_LAUNCHER.replace("    this.#baseDir = baseDir;\n", "    this.#baseDir = NodePath.resolve(baseDir);\n"), /found 0/);
  assert.equal(index.get("server/no-stock-service-launcher"), undefined, "strict");
});

// ---------------------------------------------------- fail-open features too --

test("the update-track note says how tracks are switched, not npm's latest", () => {
  const out = applies(
    "web/update-track-pinned",
    "  // npm dist-tags match the desktop channel names.\n  const release = useAtomValue(npmReleaseAtom(channel));\n  if (AsyncResult.isSuccess(release) && release.value !== null) {\n    return <SwitchPlan release={{ channel, ...release.value }} onClose={onClose} />;\n  }\n" +
      "            {AsyncResult.isFailure(release)\n" +
      "              ? npmReleaseFailureMessage(release.cause, m)\n" +
      "              : AsyncResult.isSuccess(release)\n" +
      "                ? gt(\n" +
      '                    "Could not find the latest {label} release in this environment\'s npm registry.",\n' +
      "                    {\n" +
      "                      label,\n" +
      "                    },\n" +
      "                  )\n" +
      '                : gt("Checking releases…")}\n',
  );
  assert.match(out, /pin\.json pins for each track[\s\S]*blacksand t3 update --channel \$\{channel === "nightly" \? "nightly" : "stable"\}/);
  assert.doesNotMatch(out, /npmReleaseAtom\(|release\.cause|Try again later/);
});

// ------------------------------------------------------------------- the helpers --

test("every shaped edit is text in, text out, and none writes stock T3 guidance", () => {
  const shaped = rules.flatMap((rule) => (rule.edits ?? []).filter((edit) => edit.alternatives).map((edit) => [rule.id, edit]));
  assert.ok(shaped.length >= 1, `${shaped.length} shaped edits`);
  for (const [id, edit] of shaped) {
    assert.ok(edit.find instanceof RegExp && !edit.find.flags.includes("m"), `${id}: ^ must mean the file's start`);
    for (const shape of edit.alternatives) {
      assert.equal(typeof shape.find, "string", id);
      assert.equal(typeof shape.replace, "string", id);
      assert.ok(!shape.replace.split("\n").some(matchesStock), `${id} writes stock text: ${shape.replace}`);
    }
  }
});

test("each ungated installer gets Update to latest only, and changed commands stop", () => {
  const id = "provider/updates-minimum-age";
  const source = RESOLVER_HEAD + RESOLVER_COMMON + FETCH + NPM_VIEW;
  const out = applies(id, source);
  for (const label of ["Vite+", "bun", "yarn", "Volta"]) {
    assert.ok(new RegExp(`(?:return |const capabilities = )blacksandUngatedInstall\\(manual, "${label.replace("+", "\\+")}", makeProviderMaintenanceCapabilities\\(\\{\\n`).test(out), label);
  }
  // Upstream's install is never returned as it is: only through the wrapper.
  assert.doesNotMatch(out, /(?:return |const capabilities = )makeProviderMaintenanceCapabilities\(\{\n      provider: definition\.provider,\n      packageName,\n      updateExecutable: "(?:vp|bun|yarn|volta)"/);
  assert.equal(out.match(/updateExecutable: "(?:vp|bun|yarn|volta)"/g).length, 4);
  for (const executable of ["vp", "bun", "yarn", "volta"]) {
    drifts(id, source.replace(`updateExecutable: "${executable}"`, 'updateExecutable: "unknown"'));
  }
  drifts(id, source.replace('updateLockKey: "bun-global"', 'updateLockKey: "yarn-global"'));
  drifts(id, source.replace('updateArgs: ["install", `${packageName}@latest`]', 'updateArgs: ["install", "--new", `${packageName}@latest`]'));
  drifts(id, source.replace("env: context.env,", "env: unknown.env,"));
  const bun = /    return makeProviderMaintenanceCapabilities\(\{\n      provider: definition\.provider,\n      packageName,\n      updateExecutable: "bun",[^]*?    \}\);\n/.exec(source)[0];
  drifts(id, source + bun);
  drifts(id, source.replace(bun, ""));
});

// ------------------------------------------------------------- calls at the pin --

test("T3 Connect's reachability check reaches nothing: no tunnel probe, no edge test, no public DNS", () => {
  const id = "server/connect-reachability-off";
  const stored =
    "    const managedTunnelConfigured = Option.isSome(\n" +
    "      yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG).pipe(Effect.orElseSucceed(Option.none)),\n" +
    "    );\n";
  const dns = 'const PUBLIC_DNS_OVER_HTTPS = "https://1.1.1.1/dns-query";\n';
  const out = applies(id, dns + stored);
  assert.match(out, /const managedTunnelConfigured = false as boolean;\n/);
  assert.doesNotMatch(out, /secrets\.get\(|1\.1\.1\.1/);
  drifts(id, stored, /found 0/);
  assert.equal(index.get(id), undefined, "strict");
});

test("opening a managed provider's setup looks nothing up; Install and Update still do", () => {
  const id = "provider/managed-install-on-demand";
  const lookup =
    "        Effect.tap(({ installation }) =>\n" +
    "          settings.getSettings.pipe(\n" +
    "            Effect.flatMap((current) =>\n" +
    "              current.enableProviderUpdateChecks\n" +
    "                ? Effect.forkDetach(installation.checkForUpdate)\n" +
    "                : Effect.void,\n" +
    "            ),\n" +
    "            Effect.ignore,\n" +
    "          ),\n" +
    "        ),\n";
  const subscribe = `    Stream.unwrap(\n      requireInstance(input.instanceId, "observe-install").pipe(\n${lookup}        Effect.map(({ installation }) => installation.changes),\n`;
  assert.doesNotMatch(applies(id, subscribe), /checkForUpdate/);
  drifts(id, subscribe.replace(lookup, ""));
  assert.equal(index.get(id), undefined, "strict");
});

test("an automatic update's last check runs inside the installation gate, just before its command, and ran-nothing leaves no state", () => {
  const gated = byId.get("provider/automatic-updates-last-check").edits.at(-1);
  assert.ok(gated.find.includes("installationGate.update("));
  assert.match(gated.replace, /Effect\.gen\(function\* \(\) \{\n {16}if \(beforeRun && !\(yield\* beforeRun\(command, candidateVersion\)\)\) return null;\n {16}return yield\* setRunningMessage/);
  assert.match(gated.replace, /\n {12}if \(result === null\) return \{ providers: yield\* setUpdateState\(null\) \};\n$/);
});

test("`t3 pair --tailscale` pairs only through the admin's Serve mapping, and writes none", () => {
  const shape = byId.get("server/pair-blacksand-routes").edits.find((edit) => edit.find.includes("TailscaleOperatorRequiredError"));
  assert.ok(shape);
  assert.doesNotMatch(shape.replace, /ensureTailscaleServe/);
  assert.match(shape.replace, /if \(holder !== "ours"\) \{\n {6}return yield\* new TailscaleServeFailedError/);
});

test("TanStack Source discovery's networked checks are refused if left: the status probe and the viewer", () => {
  const backstop = byId.get("source-control/offline-tanstack-discovery-none-left");
  const file = "packages/source-control-tanstack-source/src/server/TanStackSourceSourceControlProvider.ts";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-tanstack-left-"));
  try {
    for (const [line, label] of [['        args: ["auth", "status"],', "src auth status probe"], ['  const viewer = api.request({ host: HOST, operation: "discovery", path: "/user" }).pipe(', "discovery viewer request"], ["      const answer = yield* viewer;", "discovery viewer request"]]) {
      fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), `${line}\n`);
      const failures = applyRules(root, [backstop]);
      assert.equal(failures.length, 1, line);
      assert.match(failures[0].message, new RegExp(`\\(${label}\\)`));
    }
    // Another package's own status command is none of its business.
    fs.writeFileSync(path.join(root, file), "export {};\n");
    fs.mkdirSync(path.join(root, "packages/other/src"), { recursive: true });
    fs.writeFileSync(path.join(root, "packages/other/src/a.ts"), '        args: ["auth", "status"],\n');
    assert.deepEqual(applyRules(root, [backstop]), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("no provider sign-in is read for limits or analytics: Antigravity's quota, a hub's Antigravity accounts, Claude's resets, startup's owners", () => {
  // Upstream's own fix (#42545): its line is checked as it is, and any other value, or none, stops the update.
  const env = '    AGY_ACP_FORCE_FILE_STORAGE: "1",\n    AGY_CLI_DISABLE_AUTO_UPDATE: "true",\n';
  assert.equal(applies("provider/antigravity-autoupdate-off", env), env);
  for (const other of ['UPDATE: "1"', 'UPDATE: "0"']) drifts("provider/antigravity-autoupdate-off", env.replace('UPDATE: "true"', other), /found 0/);
  drifts("provider/antigravity-autoupdate-off", env.replace('    AGY_CLI_DISABLE_AUTO_UPDATE: "true",\n', ""), /found 0/);

  const token =
    '  if ((yield* HostProcess.Platform) === "darwin") return undefined;\n  const path = yield* Path.Path;\n' +
    '  const credentials = yield* readJson(Credentials, path.join(configDir, ".credentials.json"));\n' +
    "  return credentials.claudeAiOauth?.accessToken?.trim() || undefined;\n";
  assert.doesNotMatch(applies("provider/claude-reset-credits-off", token), /credentials|Platform/);
  drifts("provider/claude-reset-credits-off", token.replace("darwin", "win32"), /found 0/);

  const startup =
    'import { getServerOwners } from "./telemetry/Identify.ts";\n' +
    '  yield* analytics.record("server.boot.heartbeat", {});\n  yield* analytics.recordOwners(yield* getServerOwners, "server");\n';
  assert.doesNotMatch(applies("server/analytics-owner-read-off", startup), /getServerOwners|recordOwners/);

  for (const id of [
    "usage/hub-vendor-accounts-off",
    "provider/grok-limits-off",
    "provider/grok-limits-off-driver",
    "provider/opencode-limits-usage-access",
    "client/privacy-text-usage-access-label",
    "usage/privacy-text-usage-access-reads",
    "provider/antigravity-autoupdate-off",
    "provider/claude-reset-credits-off",
    "server/analytics-owner-read-off",
    "provider/antigravity-limits-none-left",
    "provider/antigravity-autoupdate-none-left",
    "server/analytics-owner-read-none-left",
  ]) {
    assert.equal(index.get(id), undefined, `${id} is strict`);
  }
});

test("no vendor's sign-in token is reused on its internal API: a hub's vendor accounts, its Codex credits, Grok's limits", () => {
  const hub =
    "// Keyed by the auth-files `provider`; accounts of any other provider are skipped.\n" +
    "      const provider = HUB_PROVIDERS.get(account.provider);\n" +
    "    const operation = Effect.gen(function* () {\n" +
    "      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);\n";
  const out = applies("usage/hub-vendor-accounts-off", hub);
  assert.match(out, /new Set\(\["antigravity", "claude", "codex", "xai"\]\)/);
  assert.match(out, /BLACKSAND_HUB_SKIPPED\.has\(account\.provider\) \? undefined : HUB_PROVIDERS\.get/);
  // The claim is refused before the hub's accounts are listed.
  assert.ok(out.indexOf("claims no reset credit through a usage hub") < out.indexOf("authFiles(hub)"), out);

  const grok =
    'export const readGrokAccount = Effect.fn("readGrokAccount")(function* (\n' +
    "  const credential = yield* Effect.option(\n" +
    '    readGrokCredential(environment).pipe(Effect.timeout("10 seconds")),\n' +
    "  );\n";
  const limits = applies("provider/grok-limits-off", grok);
  assert.ok(limits.indexOf('reason: "unsupported"') < limits.indexOf("readGrokCredential(environment)"), limits);
  assert.match(limits, /const BLACKSAND_GROK_SIGN_IN_LIMITS: boolean = false;/);
});

test("OpenCode's account allowance waits for usage access, the server's included", () => {
  const rule = byId.get("provider/opencode-limits-usage-access");
  const current = rule.edits[1];
  const gate = "      if (!(yield* usageAccess)) return yield* needsUsageAccessLimits;\n";
  assert.ok(current.replace.includes(gate));
  assert.ok(current.replace.indexOf(gate) < current.replace.indexOf("legacyUsageLimits"), "before anything else, the server's request included");
});

test("allowing usage access says what this build then reads: Muse's allowance from Meta, no Grok sign-in, no Claude reset credits", () => {
  const label = byId.get("client/privacy-text-usage-access-label").edits[0].replace;
  assert.match(label, /case "muse":\n {6}return "Session history, and Muse's allowance from Meta";/);
  assert.doesNotMatch(label, /case "grok"/);
  const reads = byId.get("usage/privacy-text-usage-access-reads").edits[0].replace;
  assert.match(reads, /Muse's own allowance command, which uses Muse's login to ask\n {10}Meta for your limits\./);
  assert.doesNotMatch(reads, /reset credits|ask xAI/);
});

/** Writes `files` ({ path: text }) to a scratch checkout and runs `rule` there; returns the failures' messages. */
function absentIn(rule, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-absent-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    return quiet(() => applyRules(root, [rule])).map((failure) => failure.message);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("what upstream deleted stays deleted: Antigravity's quota calls and sign-in reads, agy's self-update, analytics' sign-in reads", () => {
  const limits = byId.get("provider/antigravity-limits-none-left");
  const roots = { "apps/server/src/a.ts": "export {};\n", "packages/shared/src/a.ts": "export {};\n" };
  const refused = (rule, file, source, label) => {
    const failures = absentIn(rule, { ...roots, [file]: `${source}\n` });
    assert.equal(failures.length, 1, source);
    assert.match(failures[0], new RegExp(`\\(${label}\\)`), source);
  };
  for (const [source, label] of [
    ['const SUMMARY = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";', "Google internal API"],
    ['  const url = `https://cloudcode-pa.googleapis.com/${method}`;', "Google internal API"],
    ['  yield* post("fetchAvailableModels", body);', "Google internal API"],
    ['  const file = path.join(acp, "antigravity-oauth-token");', "Antigravity sign-in file"],
    ['  new AsyncEntry("gemini", "antigravity").getSecret();', "Antigravity sign-in file"],
    ['  const target = "gemini:antigravity";', "Antigravity sign-in file"],
    // The cases a check of these found passing before (critique-port-0114-1, absent-probes.mjs).
    ['const token = yield* fs.readFileString(path.join(acpDirectory, "acp_token.json"));', "Antigravity sign-in file"],
    ["const token = yield* fs.readFileString(\n  profile.tokenPath,\n);", "Antigravity sign-in read"],
    ["  const token = yield* fs.readFileString(profile.tokenPath);", "Antigravity sign-in read"],
  ]) {
    refused(limits, "apps/server/src/provider.ts", source, label);
  }
  // In Antigravity's own files, any token path read.
  refused(limits, "apps/server/src/provider/antigravityAuthSupport.ts", "  const token = yield* fs.readFileString(\n    tokenPath,\n  );", "Antigravity sign-in read");
  // Upstream's own text that isn't a call or a read: an error domain it parses, the unused token
  // path; and an unrelated token path elsewhere.
  assert.deepEqual(absentIn(limits, { ...roots, "apps/server/src/provider/acp/AntigravityTurnOutcome.ts": '    domain: Schema.Literal("cloudcode-pa.googleapis.com"),\n' }), []);
  assert.deepEqual(absentIn(limits, { ...roots, "apps/server/src/provider/antigravityAuthSupport.ts": '    tokenPath: path.join(acpDirectory, "acp_token.json"),\n' }), []);
  assert.deepEqual(absentIn(limits, { ...roots, "apps/server/src/provider.ts": "const connectToken = yield* fs.readFileString(tokenPath);\n" }), []);
  // Upstream's deleted quota module, back at its old path, is checked like any other file.
  assert.equal(absentIn(limits, { ...roots, "apps/server/src/provider/antigravityUsageLimits.ts": '"antigravity-oauth-token";\n' }).length, 1);

  const update = byId.get("provider/antigravity-autoupdate-none-left");
  for (const source of [
    '    AGY_CLI_DISABLE_AUTO_UPDATE: "1",',
    '  env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "0";',
    '  env["AGY_CLI_DISABLE_AUTO_UPDATE" ] = "1";',
    '  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true" + suffix;',
    'const env = {\n AGY_CLI_DISABLE_AUTO_UPDATE\n : "1"\n};',
    "    AGY_CLI_DISABLE_AUTO_UPDATE: value,",
  ]) {
    refused(update, "apps/server/src/provider.ts", source, "agy self-update switch");
  }
  for (const source of [
    '    AGY_CLI_DISABLE_AUTO_UPDATE: "true",',
    '  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";',
    '  "AGY_CLI_DISABLE_AUTO_UPDATE",',
    '  if (env.AGY_CLI_DISABLE_AUTO_UPDATE === "1") return;',
  ]) {
    assert.deepEqual(absentIn(update, { ...roots, "apps/server/src/provider.ts": `${source}\n` }), [], source);
  }

  const owners = byId.get("server/analytics-owner-read-none-left");
  for (const [file, source, label] of [
    ["apps/server/src/telemetry/Identify.ts", '    path.join(homeDirectory, ".codex", "auth.json"),', "provider sign-in file"],
    ["apps/server/src/telemetry/Identify.ts", '    path.join(homeDirectory, ".claude.json"),', "provider sign-in file"],
    ["apps/server/src/telemetry/Identify.ts", "const auth = yield* fs.readFileString(`${home}/.codex/auth.json`);", "provider sign-in file"],
    ["apps/server/src/telemetry/Identify.ts", "const auth = yield* readClaudeOrganizationId(accountConfigPath);", "provider sign-in reader"],
    ["apps/server/src/serverRuntimeStartup.ts", '  yield* analytics.recordOwners(yield* getServerOwners, "server");', "startup owner read"],
    ["apps/server/src/serverRuntimeStartup.ts", "  const path = yield* claudeAccountConfigPath(undefined);", "provider sign-in reader"],
  ]) {
    refused(owners, file, source, label);
  }
  assert.deepEqual(absentIn(owners, { ...roots, "apps/server/src/telemetry/Identify.ts": "  const connectUser = yield* secrets.get(CLOUD_LINKED_USER_ID);\n" }), []);
  // Provider code reads its own sign-in, behind usage access: not analytics.
  assert.deepEqual(absentIn(owners, { ...roots, "apps/server/src/provider/Drivers/ClaudeDriver.ts": "  yield* readClaudeOrganizationId(accountConfigPath);\n" }), []);
});
