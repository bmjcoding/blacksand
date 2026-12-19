// node --test test/: what the build account gets (lib/builder.mjs) and the
// helpers its build relies on (lib/util.mjs).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

import { SNAPSHOT_COMPONENT, SNAPSHOT_FILE, snapshotArchive, verifySnapshot } from "../lib/builder.mjs";
import { buildEnv, prepareOutputForHandoff } from "../lib/build.mjs";
import { capture, redact, run, trackStageDirs } from "../lib/util.mjs";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SHA = "97e35bcf23e4dcf34c2dcffadd37c08db0e01e52";

test("the packager omits web source maps and leaves the server compiler's maps enabled", () => {
  const env = buildEnv();
  assert.equal(env.VP_REMOTE_CACHE, "off");
  assert.equal(env.VP_REMOTE_CACHE_URL, "");
  assert.equal(env.T3CODE_WEB_SOURCEMAP, "0");
  assert.deepEqual(Object.keys(env).filter((key) => key.includes("SOURCEMAP")), ["T3CODE_WEB_SOURCEMAP"]);
});

test("the build cannot inherit selective compiler reuse from the shell", () => {
  for (const key of ["BLACKSAND_T3_REUSE_WEB", "BLACKSAND_T3_REUSE_SERVER", "BLACKSAND_T3_REUSE_DESKTOP", "T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR"]) {
    const original = process.env[key];
    try {
      process.env[key] = "1";
      assert.equal(buildEnv()[key], undefined);
    } finally {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
});

test("the finished export is readable across accounts without opening private sibling paths or symlink targets", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-handoff-"));
  try {
    const output = path.join(root, "out");
    const cache = path.join(output, "app", "cache");
    const mirror = path.join(root, "upstream");
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    fs.mkdirSync(mirror, { mode: 0o700 });
    const cachedFile = path.join(cache, "bytecode");
    const executable = path.join(output, "app", "server");
    const privateFile = path.join(mirror, "private");
    fs.writeFileSync(cachedFile, "warm bytecode", { mode: 0o600 });
    fs.writeFileSync(executable, "fixture executable", { mode: 0o700 });
    fs.writeFileSync(privateFile, "private metadata", { mode: 0o600 });
    fs.symlinkSync(mirror, path.join(output, "private-link"));
    const mode = (file) => fs.statSync(file).mode & 0o777;
    const privateModes = [mode(root), mode(mirror), mode(privateFile)];

    prepareOutputForHandoff(output);

    for (const directory of [output, path.join(output, "app"), cache]) assert.equal(mode(directory), 0o755);
    assert.equal(mode(cachedFile), 0o644);
    assert.equal(mode(executable), 0o755);
    assert.equal(fs.readFileSync(cachedFile, "utf8"), "warm bytecode");
    assert.equal(fs.readFileSync(executable, "utf8"), "fixture executable");
    assert.deepEqual([mode(root), mode(mirror), mode(privateFile)], privateModes);
    assert.equal(fs.readlinkSync(path.join(output, "private-link")), mirror);
    assert.throws(() => prepareOutputForHandoff(path.join(output, "private-link")), /isn't an output directory/);
    assert.throws(() => prepareOutputForHandoff(cachedFile), /isn't an output directory/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/** A stand-in clone: bin/, lib/ and a pin.json pinning SHA. */
function fakeClone({ pin = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-clone-"));
  for (const dir of ["bin", "lib"]) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, "bin", "t3"), "#!/usr/bin/env node\n");
  fs.writeFileSync(path.join(root, "lib", "x.mjs"), "export {};\n");
  if (pin) {
    const value = {
      version: 1,
      channels: { nightly: { ref: "v0.1.6-nightly.20261030.3917", sha: SHA, evaluatedAt: "2026-10-30T17:46:51.852Z", leftOut: [] } },
    };
    fs.writeFileSync(path.join(root, "pin.json"), `${JSON.stringify(value, null, 2)}\n`);
  }
  return root;
}

function unpack(archive) {
  const into = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-code-"));
  const result = spawnSync("tar", ["-C", into, "-xf", "-"], { input: archive });
  assert.equal(result.status, 0, String(result.stderr));
  return path.join(into, SNAPSHOT_COMPONENT);
}

test("the build account's code carries pin.json, bound to the build's commit", () => {
  const clone = fakeClone();
  const repairs = [{ selector: "demo@1.0.0", version: "1.0.1", integrity: "sha512-AAAA" }];
  const advisories = Buffer.from("feed");
  const code = unpack(snapshotArchive({ root: clone, sha: SHA, advisories, repairs }));
  assert.deepEqual(fs.readdirSync(code).sort(), ["advisories.gz", "bin", "lib", "pin.json", SNAPSHOT_FILE].sort());
  assert.deepEqual(verifySnapshot({ root: code, sha: SHA, advisories }).repairs, repairs);
  assert.throws(() => verifySnapshot({ root: code, sha: SHA, advisories: Buffer.from("wrong") }), /snapshot mismatch/);
  assert.equal(fs.readFileSync(path.join(code, "pin.json"), "utf8"), fs.readFileSync(path.join(clone, "pin.json"), "utf8"));
  const snapshot = verifySnapshot({ root: code, sha: SHA });
  assert.equal(snapshot.pinnedBy, "nightly");
  assert.throws(() => verifySnapshot({ root: code, sha: "c".repeat(40) }), /copied to build 97e35bcf/);
  fs.appendFileSync(path.join(code, "pin.json"), " ");
  assert.throws(() => verifySnapshot({ root: code, sha: SHA }), /isn't the one it was sent/);
});

test("no pin, an unpinned commit, or a check: still a snapshot; an invalid pin isn't sent", () => {
  const code = unpack(snapshotArchive({ root: fakeClone({ pin: false }) }));
  assert.deepEqual(fs.readdirSync(code).sort(), ["bin", "lib", SNAPSHOT_FILE].sort());
  assert.equal(verifySnapshot({ root: code }).pin, null);
  assert.equal(verifySnapshot({ root: unpack(snapshotArchive({ root: fakeClone(), sha: "d".repeat(40) })), sha: "d".repeat(40) }).pinnedBy, null);
  const bad = fakeClone();
  fs.writeFileSync(path.join(bad, "pin.json"), '{"version": 2}');
  assert.throws(() => snapshotArchive({ root: bad, sha: SHA }), /pin.json is invalid/);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-code-"));
  assert.throws(() => verifySnapshot({ root: empty }), /no snapshot.json/);
});

test("a failing command's error never shows a secret argument", () => {
  const secret = "s3cret-keychain-pass";
  assert.throws(
    () => run("/bin/sh", ["-c", "exit 3", "sh", "-p", secret], { secrets: [secret], stdio: "ignore" }),
    (error) => !error.message.includes(secret) && /\*\*\* exited with 3/.test(error.message),
  );
  assert.throws(
    () => capture("/bin/sh", ["-c", 'echo "bad password $1" >&2; exit 1', "sh", secret], { secrets: [secret] }),
    (error) => !error.message.includes(secret) && /bad password \*\*\*/.test(error.message),
  );
  assert.equal(redact("a s3 b s3", ["s3", "", null]), "a *** b ***");
});

test("a build's stage folders are its own; another build's in the shared temp folder are left alone", () => {
  const theirs = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-desktop-mac-stage-"));
  const stages = trackStageDirs("mac");
  assert.ok(stages.tmpdir.startsWith(fs.realpathSync(os.tmpdir())) || stages.tmpdir.startsWith(os.tmpdir()));
  assert.equal(fs.statSync(stages.tmpdir).mode & 0o777, 0o700);
  const ours = fs.mkdtempSync(path.join(stages.tmpdir, "t3code-desktop-mac-stage-"));
  fs.mkdirSync(path.join(stages.tmpdir, "unrelated"));
  assert.deepEqual(stages.ours(), [ours]);
  stages.cleanup();
  assert.equal(fs.existsSync(stages.tmpdir), false);
  assert.equal(fs.existsSync(theirs), true);
  fs.rmSync(theirs, { recursive: true, force: true });
});

test("the CLI's root resolves from a clone whose path has a space and a percent sign", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "t3b build %20 clone-"));
  fs.mkdirSync(path.join(parent, "lib"));
  for (const name of ["util.mjs", "events.mjs", "git.mjs"]) {
    if (fs.existsSync(path.join(REPO, "lib", name))) fs.copyFileSync(path.join(REPO, "lib", name), path.join(parent, "lib", name));
  }
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(pathToFileURL(path.join(parent, "lib", "util.mjs")).href)}); console.log(m.ROOT);`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), fs.realpathSync(parent));
  fs.rmSync(parent, { recursive: true, force: true });
});

// Real production archive, extracted without access to the owner clone. Import
// the actual build/verifier graph without executing host-state commands.
test("the extracted isolated worker loads the production build and TS verifier graph", () => {
  const code = unpack(snapshotArchive());
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(path.join(code, "lib/selfupdate.mjs")).href)}); const b = await import(${JSON.stringify(pathToFileURL(path.join(code, "lib/builder.mjs")).href)}); await import(${JSON.stringify(pathToFileURL(path.join(code, "lib/build.mjs")).href)}); b.verifySnapshot(); console.log("worker imports verified");`], {
      encoding: "utf8", timeout: 30_000,
      env: { ...process.env, BLACKSAND_T3_ROLE: "builder" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /worker imports verified/);
    const trust = path.resolve(code, "../../src/trust");
    for (const name of fs.readdirSync(trust)) {
      assert.equal(fs.readFileSync(path.join(trust, name), "utf8"), fs.readFileSync(new URL(`../../../src/trust/${name}`, import.meta.url), "utf8"));
    }
  } finally { fs.rmSync(path.resolve(code, "../.."), { recursive: true, force: true }); }
});
