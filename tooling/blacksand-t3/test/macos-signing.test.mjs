// The real staging/signing path, with OS commands and dedicated state replaced
// by scratch fixtures. No host keychain, credentials or signing command is used.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const dataModule = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
async function staging(name, configured = true, copyStderr = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-signing-test-"));
  const state = path.join(dir, "state"); fs.mkdirSync(state);
  if (configured) {
    fs.writeFileSync(path.join(state, "signing.keychain-db"), "fixture keychain");
    fs.writeFileSync(path.join(state, "signing.keychain-pass"), "fixture password", { mode: 0o600 });
  }
  const calls = [];
  const command = (cmd, args, options) => {
    calls.push([cmd, args, options]);
    return { status: 0, stdout: cmd === "security" && args[0] === "find-identity" ? `1) ${"A".repeat(40)} "${name}"\n` : "", stderr: cmd === "ditto" ? copyStderr : "" };
  };
  globalThis.__blacksandSigningFixture = { spawnSync: command, run: command, capture: () => '"/fixture/login.keychain-db"', log: () => {} };
  const util = dataModule(`export * from ${JSON.stringify(new URL("../lib/util.mjs", import.meta.url).href)}; export const STATE=${JSON.stringify(state)}; export const {run,capture,log}=globalThis.__blacksandSigningFixture;`);
  const url = new URL("../lib/platform/macos.mjs", import.meta.url);
  let source = fs.readFileSync(url, "utf8").replace('import * as childProcess from "node:child_process";', 'const childProcess = globalThis.__blacksandSigningFixture;');
  source = source.replace(/from "(\.\.?\/[^"\n]+)"/g, (_, relative) => `from ${JSON.stringify(relative === "../util.mjs" ? util : new URL(relative, url).href)}`);
  const before = process.env.BLACKSAND_T3_APPS;
  process.env.BLACKSAND_T3_APPS = path.join(dir, "apps");
  try {
    const { default: platform } = await import(dataModule(source));
    let stageError;
    let signError;
    let stagedPath;
    try { stagedPath = platform.stage(path.join(dir, "fixture.app")); } catch (caught) { stageError = caught; }
    const stageCalls = [...calls];
    if (!stageError) {
      try { platform.sign(stagedPath); } catch (caught) { signError = caught; }
    }
    return { calls, stageCalls, error: stageError ?? signError, stageError, signError };
  } finally {
    if (before === undefined) delete process.env.BLACKSAND_T3_APPS; else process.env.BLACKSAND_T3_APPS = before;
    delete globalThis.__blacksandSigningFixture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
test("stage leaves the app unsigned so scan and tripwire run before sign(), which signs by identity hash", async () => {
  const result = await staging("Blacksand T3 Local Signing");
  assert.equal(result.error, undefined);
  assert.ok(result.stageCalls.every(([cmd]) => cmd !== "codesign"), "stage() never codesigns before scan/tripwire");
  const signatures = result.calls.filter(([cmd]) => cmd === "codesign");
  assert.equal(signatures.length, 1);
  assert.equal(signatures[0][1][signatures[0][1].indexOf("--sign") + 1], "A".repeat(40));
  assert.ok(result.calls.every(([cmd]) => cmd !== "op"));
});
test("missing or unrelated configured identities refuse signing without ad-hoc signing", async () => {
  for (const [name, configured] of [["Other Identity", true], ["Blacksand T3 Local Signing", false]]) {
    const result = await staging(name, configured);
    assert.match(result.signError?.message ?? "", /no configured signing identity/);
    assert.ok(result.calls.every(([cmd]) => cmd !== "codesign" && cmd !== "op"));
  }
});
test("a zero-exit copy with permission errors refuses staging before signing", async () => {
  const result = await staging("Blacksand T3 Local Signing", true, "ditto: cache/bytecode: Permission denied\n");
  assert.match(result.error?.message ?? "", /incomplete app copy: ditto: cache\/bytecode: Permission denied/);
  assert.ok(result.calls.every(([cmd]) => cmd !== "codesign" && cmd !== "security" && cmd !== "xattr"));
  assert.equal(result.calls.find(([cmd]) => cmd === "ditto")[2].stdio[2], "pipe");
});

// `blacksand t3 signing`, with the same fixtures: `op` holds one document, and
// openssl's `-out` writes a placeholder p12.
async function signingCommand(sub, { document = null, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-signing-test-"));
  const state = path.join(dir, "state"); fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "signing.keychain-db"), "fixture keychain");
  fs.writeFileSync(path.join(state, "signing.keychain-pass"), "fixture password", { mode: 0o600 });
  const calls = [];
  const stored = [];
  let held = document;
  const command = (cmd, args, options = {}) => {
    calls.push([cmd, args, options]);
    if (cmd === "op" && args[0] === "item" && args[1] === "get") return { status: held === null ? 1 : 0, stdout: "", stderr: "" };
    if (cmd === "op" && args[0] === "document" && args[1] === "get") fs.writeFileSync(args[args.indexOf("--out-file") + 1], held);
    if (cmd === "op" && args[0] === "document" && (args[1] === "create" || args[1] === "edit")) {
      held = fs.readFileSync(args[args[1] === "create" ? 2 : 3]);
      stored.push({ how: args[1], name: args[args.indexOf("--file-name") + 1], bundle: JSON.parse(held.toString("utf8")) });
    }
    if (cmd === "/usr/bin/openssl" && args.includes("-out")) fs.writeFileSync(args[args.indexOf("-out") + 1], "fixture p12");
    const listing = cmd === "security" && args[0] === "find-identity" ? `1) ${"A".repeat(40)} "Blacksand T3 Local Signing"\n` : "";
    return { status: 0, stdout: listing, stderr: "" };
  };
  globalThis.__blacksandSigningFixture = { spawnSync: command, run: command, capture: (cmd, args, options) => (command(cmd, args, options), "subject=CN=fixture"), log: () => {} };
  const util = dataModule(`export * from ${JSON.stringify(new URL("../lib/util.mjs", import.meta.url).href)}; export const STATE=${JSON.stringify(state)}; export const {run,capture,log}=globalThis.__blacksandSigningFixture;`);
  const url = new URL("../lib/platform/macos.mjs", import.meta.url);
  let source = fs.readFileSync(url, "utf8").replace('import * as childProcess from "node:child_process";', 'const childProcess = globalThis.__blacksandSigningFixture;');
  source = source.replace(/from "(\.\.?\/[^"\n]+)"/g, (_, relative) => `from ${JSON.stringify(relative === "../util.mjs" ? util : new URL(relative, url).href)}`);
  const saved = Object.fromEntries(["BLACKSAND_T3_APPS", ...Object.keys(env)].map((key) => [key, process.env[key]]));
  process.env.BLACKSAND_T3_APPS = path.join(dir, "apps");
  Object.assign(process.env, env);
  const log = console.log;
  console.log = () => {};
  try {
    const { default: platform } = await import(dataModule(source));
    let error;
    try { await platform.commands.signing({ vault: "Fixture" }, sub); } catch (caught) { error = caught; }
    return { calls, stored, error };
  } finally {
    console.log = log;
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    delete globalThis.__blacksandSigningFixture;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** The p12 passphrases a run used: what openssl read from its environment and what `security -i` read from stdin. */
const passphrasesOf = (calls) => ({
  openssl: calls.filter(([cmd, args]) => cmd === "/usr/bin/openssl" && args.some((arg) => /^env:/.test(arg))).map(([, , options]) => options.env.BLACKSAND_T3_P12_PASS),
  imports: calls.filter(([cmd, , options]) => cmd === "security" && /^"import"/.test(options?.input ?? "")).map(([, , options]) => /"-P" "([^"]*)"/.exec(options.input)[1]),
});
const bundle = (passphrase) => Buffer.from(JSON.stringify({ schema: "run.blacksand.signing-bundle/1", passphrase, p12: Buffer.from("fixture p12").toString("base64") }));

test("no p12 passphrase is in source, and none reaches a command line", async () => {
  const source = fs.readFileSync(new URL("../lib/platform/macos.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /pass:/);
  assert.doesNotMatch(source, /"-P", "[^"]/);
  const result = await signingCommand("init");
  assert.equal(result.error, undefined);
  const [passphrase] = result.stored.map((s) => s.bundle.passphrase);
  for (const [, args] of result.calls) assert.ok(args.every((arg) => !String(arg).includes(passphrase)), "the passphrase is never an argument");
});

test("each new bundle gets its own random passphrase, stored with its p12", async () => {
  const first = await signingCommand("init");
  const second = await signingCommand("init");
  for (const result of [first, second]) {
    assert.equal(result.error, undefined);
    assert.equal(result.stored.length, 1);
    const [{ how, name, bundle: stored }] = result.stored;
    assert.equal(how, "create");
    assert.equal(name, "blacksand-signing.json");
    assert.equal(stored.schema, "run.blacksand.signing-bundle/1");
    assert.match(stored.passphrase, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(Buffer.from(stored.p12, "base64").toString(), "fixture p12");
    const used = passphrasesOf(result.calls);
    assert.deepEqual([...new Set([...used.openssl, ...used.imports])], [stored.passphrase]);
    assert.equal(used.imports.length, 1);
  }
  assert.notEqual(first.stored[0].bundle.passphrase, second.stored[0].bundle.passphrase);
});

test("import installs a bundle with the passphrase it carries, and stores nothing", async () => {
  const result = await signingCommand("import", { document: bundle("fixture-bundle-pass") });
  assert.equal(result.error, undefined);
  assert.deepEqual(passphrasesOf(result.calls).imports, ["fixture-bundle-pass"]);
  assert.deepEqual(result.stored, []);
});

test("a bare p12 from before bundles imports only with its passphrase from the environment, then is stored as a bundle", async () => {
  const refused = await signingCommand("import", { document: Buffer.from([0x30, 0x82, 0x01, 0x00]) });
  assert.match(refused.error?.message ?? "", /BLACKSAND_T3_SIGNING_PASSPHRASE/);
  assert.ok(refused.calls.every(([cmd, , options]) => !(cmd === "security" && /^"import"/.test(options?.input ?? ""))));
  const migrated = await signingCommand("import", { document: Buffer.from([0x30, 0x82, 0x01, 0x00]), env: { BLACKSAND_T3_SIGNING_PASSPHRASE: "fixture-legacy-pass" } });
  assert.equal(migrated.error, undefined);
  assert.deepEqual(passphrasesOf(migrated.calls).imports, ["fixture-legacy-pass"]);
  assert.equal(migrated.stored.length, 1);
  assert.equal(migrated.stored[0].how, "edit");
  assert.equal(migrated.stored[0].bundle.passphrase, "fixture-legacy-pass");
  assert.deepEqual([...Buffer.from(migrated.stored[0].bundle.p12, "base64")], [0x30, 0x82, 0x01, 0x00]);
});

test("a document that is JSON but not a signing bundle is refused", async () => {
  const result = await signingCommand("import", { document: Buffer.from('{"schema":"other"}') });
  assert.match(result.error?.message ?? "", /isn't a signing bundle/);
});
