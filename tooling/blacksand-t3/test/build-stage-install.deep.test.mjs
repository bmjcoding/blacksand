// node --test test/ (deep): a local tarball install through the real npm:
// refused by the stage shim before npm or its install script runs, and caught
// by verifyStageInstalls if an unchecked package is installed past the shim.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { verifyStageInstalls } from "../lib/build.mjs";
import { findOnPath, main } from "../lib/stage-install.mjs";
import { fakeStage, quietly } from "./stage-fixtures.mjs";

test("a tarball install through npm is refused by the shim without running scripts, and adding an unchecked package past the shim fails verification", async (t) => {
  const npm = findOnPath("npm", process.env.PATH, "/nonexistent");
  if (!npm) return t.skip("no npm on PATH");
  const stage = fakeStage();
  await stage.install();
  verifyStageInstalls(stage.stages, stage.env.BLACKSAND_T3_STAGE_RECORD);
  // An unreviewed local tarball with an install script.
  const pkg = path.join(stage.root, "fixture", "package");
  fs.mkdirSync(pkg, { recursive: true });
  const marker = path.join(stage.root, "script-ran");
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "unreviewed-extra", version: "1.0.0", scripts: { install: "node install.cjs" } }));
  fs.writeFileSync(path.join(pkg, "install.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  fs.writeFileSync(path.join(pkg, "index.js"), "module.exports = () => 'unreviewed';\n");
  const tarball = path.join(stage.root, "replacement.tgz");
  assert.equal(spawnSync("tar", ["-czf", tarball, "-C", path.dirname(pkg), "package"]).status, 0);
  const args = ["ins", "--no-save", "--package-lock=false", "--no-audit", "--no-fund", "--offline", "--cache", path.join(stage.root, "npm-cache"), tarball];
  // Through the shim (the PATH the packager has): refused before npm runs.
  assert.equal(await quietly(() => main("npm", args, { cwd: stage.app, env: stage.env })), 1);
  assert.equal(fs.existsSync(marker), false);
  verifyStageInstalls(stage.stages, stage.env.BLACKSAND_T3_STAGE_RECORD);
  // By absolute path, past the shims: npm adds the package, and verifyStageInstalls catches it.
  const real = spawnSync(npm, [...args.slice(0, -1), "--ignore-scripts", tarball], { cwd: stage.app, encoding: "utf8", env: { ...process.env, npm_config_update_notifier: "false" } });
  assert.equal(real.status, 0, real.stderr);
  assert.throws(() => verifyStageInstalls(stage.stages, stage.env.BLACKSAND_T3_STAGE_RECORD), /has packages its checked lockfile doesn't: unreviewed-extra@1\.0\.0/);
});
