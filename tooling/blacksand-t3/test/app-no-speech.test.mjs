// node --test test/*.test.mjs: T3 Code (blacksand) strips speech at the server
// and packager boundaries (no voice HTTP routes, no speech worker, no native
// speech packages, no Apple Speech helper, and forbiddenInBuild literals).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { verifyStageInstalls } from "../lib/build.mjs";
import { featureIndex } from "../lib/features.mjs";
import { forbiddenInBuild, isSpeechPackage, makeRules } from "../lib/rules.mjs";
import { applyRules } from "../lib/strip-engine.mjs";
import { fakeStage, lockfile } from "./stage-fixtures.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const speech = rules.filter((rule) => rule.id.startsWith("speech/"));

const tree = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-no-speech-"));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
};

test("every speech rule is strict and stays on the server/packager boundary", () => {
  const index = featureIndex(rules);
  assert.equal(speech.length, 9, speech.map((rule) => rule.id).join(", "));
  for (const rule of speech) assert.equal(index.get(rule.id), undefined, `${rule.id} must be strict`);
  assert.ok(byId.get("speech/no-worker-main").edits.every((edit) => edit.replace === ""), "deletes, never rewrites");
});

test("the packager stages no native speech package, and the build refuses a staged closure that has one", async () => {
  const edit = byId.get("speech/no-native-packages").edits[0];
  assert.equal(edit.find, '  "transcribe-cpp",\n  "@transcribe-cpp/",\n  "koffi",\n  "@koromix/",\n');
  assert.equal(edit.replace, "");
  for (const name of ["transcribe-cpp", "koffi", "onnxruntime-node", "onnxruntime-common", "@transcribe-cpp/darwin-arm64-metal", "@koromix/koffi-darwin-arm64", "@handy-computer/models"]) assert.ok(isSpeechPackage(name), name);
  for (const name of ["transcribe", "koffi-extra", "node-pty", "@koromix", "is-number"]) assert.ok(!isSpeechPackage(name), name);
  const stage = fakeStage(lockfile(["koffi@3.3.6"]), { koffi: "3.3.6" });
  fs.writeFileSync(path.join(stage.root, "verified.yaml"), lockfile(["koffi@3.3.6"]));
  fs.writeFileSync(path.join(stage.app, "package.json"), '{"name":"blacksand-t3","dependencies":{"koffi":"3.3.6"}}\n');
  await stage.install();
  assert.throws(() => verifyStageInstalls(stage.stages, stage.env.BLACKSAND_T3_STAGE_RECORD), (error) => {
    assert.match(error.message, /native speech packages T3 Code \(blacksand\) leaves out: koffi@3\.3\.6/);
    assert.equal(error.needs, "maintainer");
    assert.equal(error.reasonClass, "forbidden_package");
    assert.deepEqual(error.diagnostics, [{
      kind: "forbidden_package", target: "koffi@3.3.6", direct: true, installed: true, inStageLock: true, added: false,
    }]);
    return true;
  });
  const ok = fakeStage();
  await ok.install();
  verifyStageInstalls(ok.stages, ok.env.BLACKSAND_T3_STAGE_RECORD);
  for (const needle of ["api.x.ai/v1/stt", "openrouter.ai/api/v1/audio", "libtranscribe"]) assert.ok(forbiddenInBuild.includes(needle), needle);
});

test("the Mac package stages no Apple Speech helper, and a script without it is drift", () => {
  const rule = byId.get("speech/no-apple-speech-helper");
  const file = "scripts/build-desktop-artifact.ts";
  const staged =
    "  const resources = [\n" +
    '      ...(platform === "mac" ? MAC_APPLE_SPEECH_EXTRA_RESOURCES : []),\n' +
    "  ];\n" +
    "  yield* stageAppleSpeech({\n    repoRoot,\n    stageResourcesDir,\n    platform: options.platform,\n    arch: options.arch,\n    verbose: options.verbose,\n  });\n" +
    "  const bin = yield* assertStagedPathWithinStageDir(\n" +
    "    stageDir,\n" +
    '    path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6"),\n' +
    '    "prune onnxruntime-node bindings",\n' +
    "  );\n";
  const root = tree({ [file]: staged });
  assert.deepEqual(applyRules(root, [rule]), []);
  const out = fs.readFileSync(path.join(root, file), "utf8");
  assert.doesNotMatch(out, /MAC_APPLE_SPEECH_EXTRA_RESOURCES|stageAppleSpeech/);
  assert.ok(out.indexOf("if (!(yield* fs.exists(rawBin))) return;") < out.indexOf("assertStagedPathWithinStageDir"), "checks existence before realPath");
  fs.rmSync(root, { recursive: true });
  const moved = tree({ [file]: "  const resources = [];\n" });
  const failures = applyRules(moved, [rule]);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /expected 1 match\(es\)/);
  fs.rmSync(moved, { recursive: true });
});
