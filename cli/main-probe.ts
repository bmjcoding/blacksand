// Shared child-process probe helper for cli/main.test.ts and cli/main.deep.test.ts:
// runs cli/main.ts under a preload that refuses and records every filesystem change
// and child process, and lists the repository modules that load.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MAIN = join(ROOT, "cli", "main.ts");

const PRELOAD = `
import fs from "node:fs";
import childProcess from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
const tried = [];
const loaded = [];
const SEA = "data:text/javascript,export const isSea = () => true; export const getAsset = () => { throw new Error('probe: no assets'); };";
registerHooks({
  resolve: (specifier, context, next) => (specifier === "node:sea" && process.env.PROBE_SEA === "1" ? { url: SEA, shortCircuit: true } : next(specifier, context)),
  load(url, context, next) { if (url.startsWith("file:")) loaded.push(url); return next(url, context); },
});
const refuse = (what) => (target) => { tried.push(what + " " + String(target)); throw Object.assign(new Error("probe: " + what + " refused"), { code: "EPERM" }); };
for (const name of ["mkdirSync", "mkdtempSync", "writeFileSync", "appendFileSync", "rmSync", "rmdirSync", "unlinkSync", "renameSync", "copyFileSync", "cpSync", "symlinkSync", "linkSync", "chmodSync", "chownSync", "truncateSync", "utimesSync", "mkdir", "mkdtemp", "writeFile", "appendFile", "rm", "rename", "chmod"]) fs[name] = refuse("fs." + name);
const openSync = fs.openSync;
fs.openSync = (file, flags = "r", ...rest) => (flags === "r" || flags === 0 ? openSync(file, flags, ...rest) : refuse("fs.openSync " + flags)(file));
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) childProcess[name] = refuse("child_process." + name);
if (process.env.PROBE_UID0 === "1") process.getuid = process.geteuid = () => 0;
syncBuiltinESMExports();
process.on("exit", () => fs.writeSync(2, "\\nPROBE " + JSON.stringify({ tried, loaded }) + "\\n"));
`;

export interface ProbeResult {
  exit: number | null;
  out: string;
  err: string;
  tried: string[];
  loaded: string[];
}

/** Runs cli/main.ts with `args` under the preload, from an empty folder; returns its exit code, output, what it tried and what loaded (paths in this repository). */
export async function probe(args: string[], env: Record<string, string> = {}): Promise<ProbeResult> {
  const away = mkdtempSync(join(tmpdir(), "blacksand-entry-"));
  try {
    const raw = await new Promise<{ status: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(PRELOAD)}`, MAIN, ...args], {
        cwd: away,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, out, err });
      });
    });
    const line = raw.err.split("\n").find((text) => text.startsWith("PROBE "));
    if (!line) throw new Error(`cli/main probe missing PROBE line (exit ${raw.status}): ${raw.err}`);
    const parsed = JSON.parse(line.slice("PROBE ".length)) as { tried: string[]; loaded: string[] };
    return {
      exit: raw.status,
      out: raw.out,
      err: raw.err.replace(line, "").trim(),
      tried: parsed.tried,
      loaded: parsed.loaded.map((url) => fileURLToPath(url).slice(ROOT.length)),
    };
  } finally {
    rmSync(away, { recursive: true, force: true });
  }
}
