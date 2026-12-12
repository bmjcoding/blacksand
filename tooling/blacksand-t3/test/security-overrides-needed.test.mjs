// node --test test/: a release gets only the security overrides its own lockfile
// needs. pnpm applies an override to every dependency whose range overlaps its
// span, so one upstream has moved past would pull the fixed version back down
// (zod ^4.6.5, locked at 4.6.7, back to 4.6.6) and the release's resolution
// would no longer be upstream's.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { addOverrides, neededOverrides, overrideYamlLines, readOverrides } from "../lib/overrides.mjs";
import { makeRules } from "../lib/rules.mjs";
import { applyRules, RuleDrift } from "../lib/strip-engine.mjs";
import { COMMON, lockfile } from "./pipeline-fixtures.mjs";

const ZOD = { selector: "zod@4.6.5", version: "4.6.6", advisories: ["GHSA-mrhx-c7xc-m3w5"] };
const UNDICI = { selector: "undici@7.29.1", version: "7.30.1", advisories: ["GHSA-2m5v-pch6-74hx"] };

/** A lockfile whose app depends on `pkgs` (name@version), each under an alias so a name can come twice. */
const lockWith = (pkgs) => lockfile({ ...COMMON, "app@1.0.0": pkgs.map((pkg, i) => `dep${i}: '${pkg}'`), ...Object.fromEntries(pkgs.map((pkg) => [pkg, []])) });

test("neededOverrides keeps an override only while the lockfile locks a version inside its span", () => {
  assert.deepEqual(neededOverrides(lockWith(["zod@4.6.7", "zod@3.25.76", "undici@7.29.1"]), [ZOD, UNDICI]), [UNDICI], "zod moved past the fix");
  assert.deepEqual(neededOverrides(lockWith(["zod@4.5.4", "undici@7.30.2"]), [ZOD, UNDICI]), [ZOD]);
  assert.deepEqual(neededOverrides(lockWith(["zod@4.6.6", "undici@7.30.1"]), [ZOD, UNDICI]), [], "the fixes themselves");
  assert.deepEqual(neededOverrides(lockWith(["zod@4.0.0-beta.1"]), [ZOD]), [], "a prerelease below the line's floor");
  assert.throws(() => neededOverrides("lockfileVersion: '9.0'\npackages: [", [ZOD]));
});

test("addOverrides writes the overrides at the top of upstream's overrides map, once, and nothing when there are none", () => {
  const yaml = "packages:\n  - apps/*\noverrides:\n  micromark: 4.0.2\n";
  assert.equal(addOverrides(yaml, [ZOD, UNDICI]), `packages:\n  - apps/*\noverrides:\n  # blacksand security overrides (lib/overrides.json)\n${overrideYamlLines([ZOD, UNDICI])}\n  micromark: 4.0.2\n`);
  assert.equal(addOverrides(yaml, []), yaml);
  for (const drifted of ["packages: []\n", `${yaml}catalogs:\n  x:\n    a: 1.0.0\noverrides:\n  b: 1.0.0\n`]) {
    assert.throws(() => addOverrides(drifted, [ZOD]), (error) => error instanceof RuleDrift && /expected 1 match/.test(error.message));
    assert.throws(() => addOverrides(drifted, []), RuleDrift, "drift is drift even with nothing to add");
  }
});

test("the overrides rules write only what the checkout's own lockfile needs, from the file next to it", () => {
  const overrides = readOverrides();
  const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null }).filter((r) => r.id.startsWith("deps/security-overrides"));
  assert.equal(rules.length, 2);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bs-overrides-"));
  try {
    if (overrides.length > 0) {
      const first = overrides[0];
      const name = first.selector.slice(0, first.selector.lastIndexOf("@"));
      const locked = [...new Set([first.selector, ...overrides.slice(1).filter((o) => !o.selector.startsWith(`${name}@`)).map((o) => `${o.selector.slice(0, o.selector.lastIndexOf("@"))}@${o.version}`)])];
      const outgrown = locked.find((pkg) => !pkg.startsWith(`${name}@`));
      const outgrownName = outgrown?.slice(0, outgrown.lastIndexOf("@"));
      fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), `catalog:\n  "${name}": ${first.selector.slice(name.length + 1)}\n${outgrownName ? `  "${outgrownName}": ^${outgrown.slice(outgrownName.length + 1)}\n` : ""}overrides:\n  micromark: 4.0.2\n`);
      fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), lockWith(locked));
      assert.deepEqual(applyRules(root, rules), []);
      const out = fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
      const written = out.split("\n").filter((line) => /^ {2}"[^"]+@>=/.test(line));
      const sameSpan = overrides.filter((o) => o.selector.startsWith(`${name}@`) && o.version === first.version);
      assert.deepEqual(written, overrideYamlLines(sameSpan).split("\n"), "only the override the lockfile still needs");
      assert.match(out, new RegExp(`^ {2}"${name}": ${first.version} # blacksand security override`, "m"), "its catalog entry raised");
    } else {
      fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\noverrides:\n  micromark: 4.0.2\n");
      fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), lockWith(["zod@4.6.6"]));
      assert.deepEqual(applyRules(root, rules), []);
      assert.equal(fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"), "packages:\n  - apps/*\noverrides:\n  micromark: 4.0.2\n");
    }
    // No lockfile next to it: drift, not a build with every override or none.
    fs.rmSync(path.join(root, "pnpm-lock.yaml"));
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "overrides:\n  micromark: 4.0.2\n");
    assert.deepEqual(applyRules(root, rules).map((f) => f.message), ["deps/security-overrides: pnpm-lock.yaml no longer exists", "deps/security-overrides-catalog: pnpm-lock.yaml no longer exists"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
