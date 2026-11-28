// node --test test/*.test.mjs: T3 Code (blacksand) has no dictation (rules speech/*). Upstream's
// speech runs native code (transcribe-cpp through koffi), downloads models from Hugging Face,
// and sends audio to OpenAI, xAI or OpenRouter; the rules delete it, cut it out of the server
// and the web app, and keep its native packages out of the packaged app. Every speech rule is
// strict, so upstream moving the code holds the update instead of shipping it.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { verifyStageInstalls } from "../lib/build.mjs";
import { featureIndex } from "../lib/features.mjs";
import { forbiddenInBuild, isSpeechPackage, makeRules } from "../lib/rules.mjs";
import { applyRules, findAbsentViolations } from "../lib/strip-engine.mjs";
import { fakeStage, lockfile } from "./stage-fixtures.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const speech = rules.filter((rule) => rule.id.startsWith("speech/"));
const noneLeft = byId.get("speech/none-left");

const tree = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-no-speech-"));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
};

test("every speech rule is strict, and the final speech check runs after them", () => {
  const index = featureIndex(rules);
  assert.ok(speech.length >= 10, speech.map((rule) => rule.id).join(", "));
  for (const rule of speech) assert.equal(index.get(rule.id), undefined, `${rule.id} must be strict: a feature would be left out, shipping speech`);
  const order = rules.map((rule) => rule.id);
  for (const rule of speech) if (rule !== noneLeft) assert.ok(order.indexOf(rule.id) < order.indexOf("speech/none-left"), rule.id);
  // Every speech file is there at the pin: none may be missing.
  assert.deepEqual(speech.filter((rule) => rule.missingAt).map((rule) => rule.id), []);
  assert.ok(byId.get("speech/remove-0114-tests").paths.every((file) => /\.test\.tsx?$/.test(file)));
  const later = byId.get("speech/remove-later-tests");
  assert.equal(later.kind, "remove");
  assert.ok(later.paths.every((file) => /\.test\.tsx?$/.test(file)), later.paths.join(", "));
  assert.ok(byId.get("speech/no-worker-main").edits.every((edit) => edit.replace === ""), "deletes, never rewrites");
});

test("the removal deletes upstream's speech code, and a path that's gone is drift", () => {
  const remove = byId.get("speech/remove");
  const files = Object.fromEntries(remove.paths.map((relative) => [/\.[a-z]+$/.test(relative) ? relative : `${relative}/index.ts`, "export {};\n"]));
  const root = tree({ ...files, "apps/web/src/keep.ts": "export const keep = 1;\n" });
  assert.deepEqual(applyRules(root, [remove]), []);
  for (const relative of remove.paths) assert.equal(fs.existsSync(path.join(root, relative)), false, relative);
  assert.ok(fs.existsSync(path.join(root, "apps/web/src/keep.ts")));
  // Now gone: upstream moved it, so that's drift.
  const failures = applyRules(root, [remove]);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /speech\/remove: apps\/server\/src\/speech no longer exists/);
  fs.rmSync(root, { recursive: true });
});

test("the removal never follows a symlink out of the checkout", () => {
  const outside = tree({ "keep/a.ts": "export {};\n" });
  const root = tree({ "apps/web/src/a.ts": "export {};\n" });
  fs.mkdirSync(path.join(root, "apps/server/src"), { recursive: true });
  fs.symlinkSync(path.join(outside, "keep"), path.join(root, "apps/server/src/speech"));
  // A linked folder on the way is refused; the link itself as the path is unlinked, never followed.
  assert.throws(() => applyRules(root, [{ id: "speech/x", kind: "remove", paths: ["apps/server/src/speech/a.ts"] }]), /symlink/);
  assert.throws(() => applyRules(root, [{ id: "speech/x", kind: "remove", paths: ["apps/server/src/speech"] }]), /symlink/);
  assert.ok(fs.existsSync(path.join(outside, "keep/a.ts")));
  fs.rmSync(root, { recursive: true });
  fs.rmSync(outside, { recursive: true });
});

test("the final check fails on native speech packages and the speech worker anywhere in shipped source, JSON included", () => {
  const clean = {
    "apps/web/src/a.ts": "export const ok = 1;\n",
    "apps/desktop/src/a.ts": "export const ok = 1;\n",
    "apps/server/src/a.ts": "// transcribe-cpp was here once\nexport const ok = 1;\n",
    "packages/contracts/src/a.ts": "export const ok = 1;\n",
    "scripts/lib/cli-external-packages.ts": 'export const PREFIXES = ["node-pty"];\n',
    "scripts/lib/cli-external-packages.test.ts": 'expect(x).toContain("koffi");\n',
  };
  const root = tree({
    ...clean,
    "apps/server/src/moved/voice.ts": 'const { TranscribeModel } = await import("transcribe-cpp");\n',
    "apps/web/src/data/native.json": '{ "loader": "@koromix/koffi-darwin-arm64" }\n',
    "packages/shared/src/worker.ts": 'if (command === "__speech-worker") run();\n',
    "scripts/lib/cli-external-packages.ts": 'export const PREFIXES = ["node-pty", "koffi"];\n',
  });
  const hits = findAbsentViolations(root, noneLeft).sort();
  assert.deepEqual(hits, [
    "apps/server/src/moved/voice.ts:1 (native speech package)",
    "apps/web/src/data/native.json:1 (native speech package)",
    "packages/shared/src/worker.ts:1 (speech worker)",
    "scripts/lib/cli-external-packages.ts:1 (native speech package)",
  ]);
  assert.equal(applyRules(root, [noneLeft]).length, 1);
  fs.rmSync(root, { recursive: true });
  const ok = tree(clean);
  assert.deepEqual(applyRules(ok, [noneLeft]), []);
  fs.rmSync(ok, { recursive: true });
});

test("the packager stages no native speech package, and the build refuses a staged closure that has one", async () => {
  // Upstream stages runtime externals by name prefix; the rule takes the four speech ones out.
  const edit = byId.get("speech/no-native-packages").edits[0];
  assert.equal(edit.find, '  "transcribe-cpp",\n  "@transcribe-cpp/",\n  "koffi",\n  "@koromix/",\n');
  assert.equal(edit.replace, "");
  for (const name of ["transcribe-cpp", "koffi", "@transcribe-cpp/darwin-arm64-metal", "@koromix/koffi-darwin-arm64", "@handy-computer/models"]) assert.ok(isSpeechPackage(name), name);
  for (const name of ["transcribe", "koffi-extra", "node-pty", "@koromix", "is-number"]) assert.ok(!isSpeechPackage(name), name);
  // Offline: koffi is in the build's own verified lockfile (as in upstream's), so nothing asks the registry.
  const stage = fakeStage(lockfile(["koffi@3.3.6"]), { koffi: "3.3.6" });
  fs.writeFileSync(path.join(stage.root, "verified.yaml"), lockfile(["koffi@3.3.6"]));
  fs.writeFileSync(path.join(stage.app, "package.json"), '{"name":"blacksand-t3","dependencies":{"koffi":"3.3.6"}}\n');
  await stage.install();
  assert.throws(() => verifyStageInstalls(stage.stages, stage.env.BLACKSAND_T3_STAGE_RECORD), /native speech packages T3 Code \(blacksand\) leaves out: koffi@3\.3\.6/);
  const ok = fakeStage();
  await ok.install();
  verifyStageInstalls(ok.stages, ok.env.BLACKSAND_T3_STAGE_RECORD);
  // And the scan of the built output and the packaged app.
  for (const needle of ["api.x.ai/v1/stt", "openrouter.ai/api/v1/audio", "libtranscribe"]) assert.ok(forbiddenInBuild.includes(needle), needle);
});

test("the web stand-in for upstream's speech hooks imports nothing but React", () => {
  const source = fs.readFileSync(new URL("../lib/files/blacksandNoSpeech.tsx", import.meta.url), "utf8");
  assert.deepEqual([...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]), ["react"]);
  assert.doesNotMatch(source, /getUserMedia|AudioWorklet|fetch\(|navigator\./);
  assert.match(source, /available: false/);
});

test("no host is listed only for speech", () => {
  const text = fs.readFileSync(new URL("../lib/known-hosts.txt", import.meta.url), "utf8");
  const listed = text
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
  for (const host of ["huggingface.co", "api.x.ai"]) assert.ok(!listed.includes(host), host);
  // OpenRouter is back as a text generator preset, which you add yourself, not for speech.
  assert.match(text, /^openrouter\.ai # .*Text generators/m);
});

test("the Mac package stages no Apple Speech helper, and a script without it is drift", () => {
  const rule = byId.get("speech/no-apple-speech-helper");
  const file = "scripts/build-desktop-artifact.ts";
  const staged =
    "  const resources = [\n" +
    '      ...(platform === "mac" ? MAC_APPLE_SPEECH_EXTRA_RESOURCES : []),\n' +
    "  ];\n" +
    "  yield* stageAppleSpeech({\n    repoRoot,\n    stageResourcesDir,\n    platform: options.platform,\n    arch: options.arch,\n    verbose: options.verbose,\n  });\n";
  const root = tree({ [file]: staged });
  assert.deepEqual(applyRules(root, [rule]), []);
  const out = fs.readFileSync(path.join(root, file), "utf8");
  assert.doesNotMatch(out, /MAC_APPLE_SPEECH_EXTRA_RESOURCES|stageAppleSpeech/);
  fs.rmSync(root, { recursive: true });
  // A script without the helper is drift, not a pass.
  const moved = tree({ [file]: "  const resources = [];\n" });
  const failures = applyRules(moved, [rule]);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /expected 1 match\(es\)/);
  fs.rmSync(moved, { recursive: true });
});
