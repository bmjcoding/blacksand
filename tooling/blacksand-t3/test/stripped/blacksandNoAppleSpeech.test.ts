// Copied to scripts/ in a stripped upstream checkout and run there (rules speech/no-apple-speech-*):
// nothing builds, stages or ships the Apple Speech dictation helper. The Mac package's electron-builder
// configuration has no apple-speech resource, packaging never stages it, and neither the desktop
// bundle's build, dev and dev:bundle tasks nor the two Electron launch scripts compile it. These read
// the real configuration and scripts, so they fail on Linux too when a rule is gone.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { createBuildConfig } from "./build-desktop-artifact.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
const read = (file: string) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
const HELPER = /build-apple-speech/;

it.layer(NodeServices.layer)("blacksand: no Apple Speech helper", (it) => {
  it.effect("the Mac package lists no apple-speech resource", () =>
    Effect.gen(function* () {
      for (const arch of ["arm64", "x64", "universal"] as const) {
        const config = yield* createBuildConfig("mac", "dmg", "0.1.12", false, false, undefined, undefined, false, arch);
        const resources = JSON.stringify(config.extraResources ?? []);
        assert.notMatch(resources, /apple-speech/, arch);
        // The other resources are still there: this read the real list.
        assert.isAbove((config.extraResources as ReadonlyArray<unknown>).length, 0, arch);
      }
    }),
  );

  it("packaging never stages the helper", () => {
    const packaging = read("scripts/build-desktop-artifact.ts");
    assert.notMatch(packaging, /yield\* stageAppleSpeech\(/);
    assert.notMatch(packaging, /\.\.\.\(platform === "mac" \? MAC_APPLE_SPEECH_EXTRA_RESOURCES : \[\]\)/);
  });

  it("no desktop task or launch script compiles it", () => {
    const vite = read("apps/desktop/vite.config.ts");
    assert.notMatch(vite, HELPER, "vite.config.ts");
    // Each task keeps its other steps.
    assert.strictEqual(vite.split("node scripts/build-browser-secret.mjs && node scripts/build-preview-annotation-css.mjs && ").length - 1, 3);
    for (const script of ["apps/desktop/scripts/dev-electron.mjs", "apps/desktop/scripts/start-electron.mjs"]) {
      const text = read(script);
      assert.notMatch(text, HELPER, script);
      assert.match(text, /scripts\/build-browser-secret\.mjs/, script);
    }
  });
});
