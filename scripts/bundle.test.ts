// The CLI bundle runs the CLI (Mac Node 26 rerun, S1). esbuild bundles check-dco, check-github, verify-history, push-main and
// land-pr into it; each compared process.argv[1] with its own URL to decide it was the started program, and in one bundle every
// module shares that URL, so `blacksand --help` printed check-dco's usage. Now each runs only `if (import.meta.main)`, which the
// bundle defines false. Breaks if a bundled script runs its own main, or the bundle answers anything but the CLI's help.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bundleCli } from "./bundle.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("S1 the CLI bundle answers --json help as the blacksand CLI, started by its real path from outside the repository", async () => {
  // A real path (no /tmp → /private/tmp symlink): argv[1] then equals the bundle's own URL, as in an installed binary.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-bundle-")));
  try {
    const bundle = path.join(dir, "blacksand.mjs");
    await bundleCli(ROOT, bundle);
    const r = spawnSync(process.execPath, [bundle, "--json", "help"], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal((JSON.parse(r.stdout) as { schema: string }).schema, "blacksand.help/1");
    assert.doesNotMatch(r.stdout + r.stderr, /usage: node scripts\//);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
