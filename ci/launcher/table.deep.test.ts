// The job table's cycle check on a dense table, in a child process with a deadline (an unsigned repository's table is
// read as it is, so its writer chooses the shape): 27 jobs, each needing every later one, parse promptly, and a real
// cycle is still refused. Deep: spawns Node.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const TABLE = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "table.ts")).href;

const parse = (jobs: Record<string, unknown>) =>
  spawnSync(process.execPath, ["--input-type=module", "-e", `import { parseTable } from ${JSON.stringify(TABLE)}; try { parseTable(process.argv[1], { signed: false }); console.log("parsed"); } catch (error) { console.log(String(error)); }`, JSON.stringify({ version: 1, jobs })], { encoding: "utf8", timeout: 3_000 });

const job = (needs: string[]) => ({ platform: "linux-x64", size: "small", minutes: 10, needs });

test("a dense acyclic table of 27 jobs, each needing every later one, parses well inside 3 seconds; a cycle is still refused", () => {
  const names = Array.from({ length: 27 }, (_, i) => `j${i}`);
  const dense = Object.fromEntries(names.map((name, i) => [name, job(names.slice(i + 1))]));
  const started = Date.now();
  const ran = parse(dense);
  assert.equal(ran.signal, null, `killed after ${Date.now() - started} ms: the check took too long`);
  assert.equal(ran.stdout.trim(), "parsed");
  const cyclic = { ...dense, j26: job(["j0"]) };
  assert.match(parse(cyclic).stdout, /a cycle in needs: /);
});
