// Deep tier: real-process symlink execution sweep for every gateway CLI entry point (moved from validate.test.ts to stay
// within the fast-tier CPU budget; validate.test.ts keeps one real symlink spawn plus source-level entry-guard verification
// of every entry point).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("R1-21 N6 every entry point started through a symlink runs: a bad argument exits 1, never a silent 0", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bs-val-sym-")));
  const src = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
  const entries = [
    ["../src/validate.ts", ["--totally-invalid-arg"]],
    ["../src/signer.ts", ["--totally-invalid-arg"]],
    ["../src/blacksand-run.ts", ["--totally-invalid-arg"]],
    ["../src/blacksand-run-token.ts", ["--totally-invalid-arg"]],
    ["../scripts/pack.ts", ["--manifest", "--platform", "not-a-platform"]],
  ] as const;
  try {
    const results = await Promise.all(entries.map(([name, args]) => new Promise<{ name: string; status: number | null; stderr: string }>((resolve, reject) => {
      const link = path.join(dir, path.basename(name));
      fs.symlinkSync(src(name), link);
      const child = spawn(process.execPath, [link, ...args], { env: { PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ name, status, stderr }));
    })));
    for (const r of results) {
      assert.equal(r.status, 1, `${r.name}: ${r.stderr}`);
      assert.notEqual(r.stderr, "", r.name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
