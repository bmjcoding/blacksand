// Entry guards (round 1 A7): a script started through a symlink (a linked bin, a `/tmp` that is `/private/tmp`) still runs its
// main. Each compared process.argv[1] with its own resolved URL, which differ through a link, so a linked `scripts/test.ts fast`
// ran no tests and exited 0. Both now run `if (import.meta.main)`.
// Breaks if either script's entry check stops recognising a linked start: it would exit 0 silently instead of its usage error.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("A7 scripts/test.ts and qualify-capture.ts give their usage errors when started through a symlink", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "entry-guards-")));
  try {
    for (const [script, usage] of [
      ["scripts/test.ts", /^usage: node scripts\/test\.ts /m],
      ["services/gateway/scripts/qualify-capture.ts", /^qualify-capture: --image-digest is required$/m],
    ] as const) {
      const link = path.join(dir, path.basename(script));
      fs.symlinkSync(path.join(ROOT, script), link);
      const run = spawnSync(process.execPath, [link], { cwd: dir, encoding: "utf8" });
      assert.equal(run.status, 2, `${script} through a link: ${run.stdout}${run.stderr}`);
      assert.match(run.stderr, usage, script);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
