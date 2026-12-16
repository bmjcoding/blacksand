// Runs a test tier: node scripts/test.ts fast|deep|all [node --test options]
//
// Test files are *.test.ts beside the code (src/, cli/, scripts/) and *.test.mjs or
// *.test.ts in a component's test/ folder (tooling/*/test/, services/*/test/). A file named *.deep.test.* is deep;
// every other one is fast.
// - fast (npm test, the pre-push hook): under 10 s on a recent Mac. Nothing
//   waits on wall time (inject a Clock from src/core/clock.ts, or use
//   mock.timers); no signed git histories, installer runs or property sweeps.
// - deep (npm run test:deep): what fast leaves out. A test that outgrows the
//   fast tier moves to a *.deep.test.* file, with the reason in its header.
// Each file runs in its own process, as many at once as there are cores:
// --test-isolation=none measured slower here, since it runs files one at a time.
// Every run gets one private temporary root (0700, short, beside the system's own
// so socket paths still fit sun_path's 104 bytes) as TMPDIR, removed when the run
// ends however it ends: a test's leftover temp files go with it (runTests).

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAST_BUDGET_MS = 10_000;
const TIERS = ["fast", "deep", "all"] as const;
type Tier = (typeof TIERS)[number];

const isTest = (name: string) => /\.test\.(?:ts|mjs)$/.test(name);
const isDeep = (name: string) => /\.deep\.test\.(?:ts|mjs)$/.test(name);

/** Every test file under `dir`, recursively. */
function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.isFile() && isTest(entry.name) ? [full] : [];
  });
}

/** The folders that hold components, each with its tests in test/. */
const COMPONENT_AREAS = ["tooling", "services"];

/**
 * A component's test/ folder, not its subfolders. tooling/blacksand-t3/test/stripped/
 * holds upstream's tests, which run inside a stripped upstream checkout. A test
 * file in any other subfolder would never run, so it's an error, not a skip.
 */
function componentTests(area: string, component: string): string[] {
  const dir = path.join(ROOT, area, component, "test");
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const nested = entries.filter((e) => e.isDirectory() && e.name !== "stripped").flatMap((e) => walk(path.join(dir, e.name)));
  if (nested.length) throw new Error(`test files in a subfolder of ${path.relative(ROOT, dir)} never run; move them up a level: ${nested.map((f) => path.relative(ROOT, f)).join(", ")}`);
  return entries.filter((e) => e.isFile() && isTest(e.name)).map((e) => path.join(dir, e.name));
}

export function testFiles(tier: Tier): string[] {
  const components = COMPONENT_AREAS.flatMap((area) => fs.readdirSync(path.join(ROOT, area)).map((component) => componentTests(area, component)).flat());
  const all = [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "cli")), ...walk(path.join(ROOT, "scripts")), ...components];
  return all.filter((file) => tier === "all" || isDeep(file) === (tier === "deep")).sort();
}

/**
 * Removes `dir` and everything in it. A macOS "deny delete" ACL a test left blocks that, so on macOS the ACLs are then cleared
 * on what is in `dir` and only that: find -P never follows a link, and links themselves are skipped (chmod -N would follow one).
 */
export function removeTree(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch (error) {
    if (process.platform !== "darwin") throw error;
  }
  spawnSync("/usr/bin/find", ["-P", dir, "!", "-type", "l", "-exec", "/bin/chmod", "-N", "{}", "+"], { stdio: "ignore" });
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Runs `node --test` on `files` in its own process group, with a private TMPDIR, then exits with its status. `report` gets the
 * time a run took that wasn't stopped by a signal. A first SIGINT, SIGTERM or SIGHUP (the terminal closing) goes to the whole group; a second, or the runner's
 * exit after one, ends the run with 128 + the signal's number. However it ends, the group is SIGKILLed before the root is
 * removed, so nothing left running writes into it as it goes.
 */
export function runTests(files: string[], options: string[], report: (ms: number) => void = () => {}): void {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bst-")); // mkdtemp makes it 0700
  const started = performance.now();
  const child = spawn(process.execPath, ["--test", `--test-concurrency=${os.availableParallelism()}`, ...options, ...files], { cwd: ROOT, stdio: "inherit", env: { ...process.env, TMPDIR: tmp }, detached: true });
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // The group is gone already.
    }
  };
  const finish = (status: number) => {
    signalGroup("SIGKILL");
    try {
      removeTree(tmp);
    } catch (error) {
      console.error(`could not remove the test run's temporary root ${tmp}: ${(error as Error).message}`);
    }
    process.exit(status);
  };
  let stopped: NodeJS.Signals | null = null;
  const stoppedStatus = () => 128 + os.constants.signals[stopped!];
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (stopped) return finish(stoppedStatus());
      stopped = signal;
      signalGroup(signal);
    });
  }
  child.on("error", (error) => {
    console.error(`could not start node --test: ${error.message}`);
    finish(1);
  });
  child.on("exit", (status) => {
    if (stopped) return finish(stoppedStatus());
    report(Math.round(performance.now() - started));
    finish(status ?? 1);
  });
}

if (import.meta.main) {
  const [tier, ...options] = process.argv.slice(2);
  if (!TIERS.includes(tier as Tier)) {
    console.error(`usage: node scripts/test.ts ${TIERS.join("|")} [node --test options]`);
    process.exit(2);
  }
  const files = testFiles(tier as Tier).map((file) => path.relative(ROOT, file));
  runTests(files, options, (ms) => {
    console.error(`${tier} tier: ${files.length} files in ${(ms / 1000).toFixed(1)} s`);
    if (tier === "fast" && ms > FAST_BUDGET_MS) console.error(`the fast tier took over ${FAST_BUDGET_MS / 1000} s: move the slowest tests to a *.deep.test.* file`);
  });
}
