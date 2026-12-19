import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a two-file vendor copy distinguishes successful scans, holds and missing coverage", t => {
  const cwd = mkdtempSync(join(tmpdir(), "everblack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["everblack.mjs", "policy.mjs"]) {
    copyFileSync(new URL("../" + file, import.meta.url), join(cwd, file));
  }
  const run = (...files) => spawnSync(process.execPath, ["everblack.mjs", ...files], { cwd, encoding: "utf8" });
  const pkg = { name: "demo", version: "1.0.0", ecosystem: "crates.io" };
  for (const [file, vulnerabilities] of [["ok.json", []], ["hold.json", [{ id: "MAL-1" }]]]) {
    writeFileSync(join(cwd, file), JSON.stringify({ results: [
      { source: { path: "Cargo.lock" }, packages: [{ package: pkg, vulnerabilities }] },
    ] }));
  }
  assert.equal(run("ok.json").status, 0);
  const hold = run("ok.json", "hold.json");
  assert.equal(hold.status, 1);
  assert.equal(JSON.parse(hold.stdout).blocked, true);
  assert.equal(run("ok.json", "missing.json").status, 2);
  assert.equal(run().status, 2);
});
