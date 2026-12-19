// Runs the upstream half of an update (fetch, build, smoke test) as the
// unprivileged BUILDER_USER, so dependency install and build scripts can't read
// your home, keys or credentials. install.sh creates the account and a sudo rule,
// "<you> ALL=(_blacksand-build) NOPASSWD: ALL", which only lets you act as the
// less-privileged account, never the reverse.
//
// The account can't read your clone. Each run gets the component and its TS
// trust modules; an unsigned app comes back in OUT (or OUT_CHECK) for local
// verification, signing and install.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";

import { parseEvent } from "./events.mjs";
import { tryLock } from "./lock.mjs";
import { PIN_FILE, channelEntry, pinReleaseOf, validatePin } from "./pin.mjs";
import { BUILDER_HOME, BUILDER_LOCK, BUILDER_USER, LAUNCHER, ROOT, STATE, builderPath, log, readJson, stableNodePath } from "./util.mjs";

// Every command as the build account starts in /: the folder this one runs in
// (your clone, in your home) is one it can't open, and Node, pnpm and shells
// fail or complain there (process.cwd() is EACCES).
const AS_BUILDER_CWD = "/";

export const builderReachable = () => spawnSync("sudo", ["-n", "-u", BUILDER_USER, "true"], { stdio: "ignore", cwd: AS_BUILDER_CWD }).status === 0;

/**
 * Why the build account's home isn't closed to other accounts, or null. On
 * macOS install.sh makes it 700 with an ACL entry for you (its builder_home);
 * an install from before that, not rerun since, left it 755, readable by agent
 * accounts. `mode`: its stat mode (default: read now).
 */
export function builderHomeProblem(mode = null, platform = process.platform) {
  if (platform !== "darwin") return null;
  let bits = mode;
  try {
    bits ??= fs.statSync(BUILDER_HOME).mode;
  } catch {
    return null;
  }
  return bits & 0o077 ? `${BUILDER_HOME} is open to other accounts (mode ${(bits & 0o777).toString(8)}); rerun ./install.sh` : null;
}

function builderNode() {
  const own = path.join(BUILDER_HOME, "node", "bin", "node");
  return fs.existsSync(own) ? own : stableNodePath();
}

function asBuilder(command, opts = {}) {
  return spawnSync("sudo", ["-n", "-u", BUILDER_USER, "-H", ...command], { encoding: "utf8", ...opts, cwd: AS_BUILDER_CWD });
}

/** Beside the copied code: the upstream commit it was copied to build, and the pin.json it carries. */
export const SNAPSHOT_FILE = "snapshot.json";
export const SNAPSHOT_COMPONENT = "tooling/blacksand-t3";

const SHA40 = /^[0-9a-f]{40}$/;
const digest = (text) => createHash("sha256").update(text).digest("hex");

/** Extracts committed build/policy paths directly from git objects (eliminating TOCTOU between verify and copy). */
function extractFromVerifiedGit(root, verifiedHead, dest) {
  const top = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (top.status !== 0) return false;
  const repoTop = top.stdout.trim();
  const relComponent = path.relative(fs.realpathSync(repoTop), fs.realpathSync(root)).split(path.sep).join("/");
  const prefix = relComponent && !relComponent.startsWith("..") ? `${relComponent}/` : "";
  const paths = [`${prefix}bin`, `${prefix}lib`, "src/trust", "tooling/everblack/policy.mjs"];
  const hasPin = spawnSync("git", ["-C", repoTop, "cat-file", "-e", `${verifiedHead}:${prefix}${PIN_FILE}`]).status === 0;
  if (hasPin) paths.push(`${prefix}${PIN_FILE}`);
  const archive = spawnSync("git", ["-C", repoTop, "archive", "--format=tar", verifiedHead, "--", ...paths], { maxBuffer: 64 << 20 });
  if (archive.status !== 0) return false;
  const unpack = spawnSync("tar", ["-C", dest, "-xf", "-"], { input: archive.stdout, maxBuffer: 64 << 20 });
  if (unpack.status !== 0) return false;
  // Drop test files from src/trust so the builder receives runtime trust modules only.
  const trustDir = path.join(dest, "src/trust");
  if (fs.existsSync(trustDir)) {
    for (const name of fs.readdirSync(trustDir)) {
      if (name.endsWith(".test.ts")) fs.rmSync(path.join(trustDir, name), { force: true });
    }
  }
  // If root was repo root (tests), relocate bin/lib/pin.json into SNAPSHOT_COMPONENT.
  if (!prefix) {
    const component = path.join(dest, SNAPSHOT_COMPONENT);
    fs.mkdirSync(component, { recursive: true });
    for (const part of ["bin", "lib", PIN_FILE]) {
      const from = path.join(dest, part);
      if (fs.existsSync(from)) fs.renameSync(from, path.join(component, part));
    }
  }
  return true;
}

/**
 * What the build account unpacks: tooling/blacksand-t3/{bin,lib,pin.json}
 * with Everblack policy and src/trust, preserving the runtime import paths. When `verifiedHead` is
 * given (a verified 40-char commit SHA), files are read directly from git's
 * immutable object store (`git archive <verifiedHead>`) so nothing edited on
 * disk after verification can enter the builder snapshot.
 */
export function snapshotArchive({ root = ROOT, sha = null, verifiedHead = null, advisories = null, repairs = [] } = {}) {
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-snapshot-"));
  try {
    const component = path.join(extra, SNAPSHOT_COMPONENT);
    if (verifiedHead != null) {
      if (!SHA40.test(verifiedHead) || !extractFromVerifiedGit(root, verifiedHead, extra)) {
        throw new Error("Cannot extract the verified builder snapshot from Git");
      }
    } else {
      // Preserve repository-relative imports, including the one authoritative TS
      // verifier. Never copy the owner clone's .git, state, dependencies or secrets.
      fs.mkdirSync(component, { recursive: true });
      for (const dir of ["bin", "lib"]) fs.cpSync(path.join(root, dir), path.join(component, dir), { recursive: true });
      const policy = path.join(extra, "tooling/everblack/policy.mjs");
      fs.mkdirSync(path.dirname(policy), { recursive: true });
      fs.copyFileSync(new URL("../../everblack/policy.mjs", import.meta.url), policy);
      const trust = path.join(extra, "src/trust");
      fs.mkdirSync(trust, { recursive: true });
      const source = fileURLToPath(new URL("../../../src/trust/", import.meta.url));
      for (const name of fs.readdirSync(source).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
        fs.copyFileSync(path.join(source, name), path.join(trust, name));
      }
      const pinSource = path.join(root, PIN_FILE);
      if (fs.existsSync(pinSource)) fs.copyFileSync(pinSource, path.join(component, PIN_FILE));
    }

    if (advisories) fs.writeFileSync(path.join(component, "advisories.gz"), advisories);
    const pinFile = path.join(component, PIN_FILE);
    const pin = fs.existsSync(pinFile) ? fs.readFileSync(pinFile, "utf8") : null;
    const parsed = pin === null ? null : validatePin(JSON.parse(pin));
    const pinnedBy =
      (sha &&
        Object.keys(parsed?.channels ?? {}).find((ch) => {
          const entry = channelEntry(parsed, ch);
          return entry?.mode === "pinned" && entry.sha === sha;
        })) ||
      null;
    const floatingBy =
      (sha &&
        !pinnedBy &&
        Object.keys(parsed?.channels ?? {}).find((ch) => {
          const entry = channelEntry(parsed, ch);
          return entry?.mode === "floating" && Boolean(pinReleaseOf(entry));
        })) ||
      null;
    const policyMode = pinnedBy ? "pinned" : floatingBy ? "floating" : null;

    fs.writeFileSync(path.join(extra, "package.json"), '{"type":"module"}\n');
    fs.writeFileSync(path.join(component, SNAPSHOT_FILE), `${JSON.stringify({ sha, ...(advisories && { advisories: digest(advisories), repairs }), pin: pin === null ? null : digest(pin), pinnedBy, policyMode })}\n`);
    const tar = spawnSync("tar", ["-C", extra, "-cf", "-", "."], { maxBuffer: 64 << 20 });
    if (tar.status !== 0) throw new Error(`couldn't package bin/, lib/ and pin.json: ${tar.stderr}`);
    return tar.stdout;
  } finally {
    fs.rmSync(extra, { recursive: true, force: true });
  }
}

/**
 * In the build account: throws unless its code is the snapshot made for this
 * run, i.e. for upstream `sha` (when given) and still carrying the pin.json
 * that was validated and sent. Returns snapshot.json.
 */
export function verifySnapshot({ root = ROOT, sha = null, advisories = null } = {}) {
  const snapshot = readJson(path.join(root, SNAPSHOT_FILE), null);
  if (!snapshot) throw new Error(`the build account's code has no ${SNAPSHOT_FILE}; rerun the update`);
  if (advisories && snapshot.advisories !== digest(advisories)) throw new Error("Advisory snapshot mismatch");
  if (sha && snapshot.sha !== sha) throw new Error(`the build account's code was copied to build ${snapshot.sha ?? "nothing in particular"}, not ${sha}`);
  const pinFile = path.join(root, PIN_FILE);
  const pin = fs.existsSync(pinFile) ? digest(fs.readFileSync(pinFile, "utf8")) : null;
  if (pin !== snapshot.pin) throw new Error(`the build account's ${PIN_FILE} isn't the one it was sent`);
  return snapshot;
}

function syncCode(sha, verifiedHead, advisories, repairs) {
  const archive = snapshotArchive({ sha, verifiedHead, advisories, repairs });
  const install = 'rm -rf "$1/code.new" && mkdir -p "$1/code.new" "$1/tmp" && tar -C "$1/code.new" -xf - && rm -rf "$1/code" && mv "$1/code.new" "$1/code"';
  const result = asBuilder(["/bin/sh", "-c", install, "sh", BUILDER_HOME], { input: archive });
  if (result.status !== 0) throw new Error(`couldn't copy the code to ${BUILDER_USER}: ${result.stderr}`);
}

/** What the app's update button runs; the build bakes it into BlacksandUpdater.ts. */
const appUpdaterEnv = () => ({
  BLACKSAND_T3_APP_NODE: stableNodePath(),
  BLACKSAND_T3_APP_LAUNCHER: LAUNCHER,
  BLACKSAND_T3_APP_PATH: process.env.PATH ?? "/usr/bin:/bin",
});

let builderLockDepth = 0;

/**
 * Runs `blacksand <args> --json` as the build account; resolves when it exits
 * cleanly. Serializes on BUILDER_LOCK across distinct BLACKSAND_T3_HOME
 * installations so no two processes can clobber `_blacksand-build`'s `code/`,
 * `work/`, or `out/` concurrently.
 */
export async function runAsBuilder(args, { onEvent = () => {}, verifiedHead = null, advisories = null, repairs = [] } = {}) {
  let releaseBuilderLock = null;
  if (builderLockDepth === 0) {
    const lockDir = path.dirname(BUILDER_LOCK);
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    releaseBuilderLock = await tryLock(BUILDER_LOCK);
    if (!releaseBuilderLock) {
      throw new Error(`another process is using the build account ${BUILDER_USER} (${BUILDER_LOCK})`);
    }
  }
  builderLockDepth++;
  try {
    const ref = args.includes("--ref") ? args[args.indexOf("--ref") + 1] : null;
    syncCode(/^[0-9a-f]{40}$/.test(ref ?? "") ? ref : null, verifiedHead, advisories, repairs);
    const env = {
      PATH: builderPath(),
      HOME: BUILDER_HOME,
      TMPDIR: path.join(BUILDER_HOME, "tmp"),
      LANG: process.env.LANG ?? "en_US.UTF-8",
      BLACKSAND_T3_ROLE: "builder",
      ...appUpdaterEnv(),
    };
    const command = [
      "sudo", "-n", "-u", BUILDER_USER, "-H",
      "/usr/bin/env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
      builderNode(), path.join(BUILDER_HOME, "code", SNAPSHOT_COMPONENT, "bin", "t3"), ...args, "--json",
    ];
    const logFile = path.join(STATE, "blacksand-t3.log");
    await new Promise((resolve, reject) => {
      const child = spawn(command[0], command.slice(1), { stdio: ["ignore", "pipe", "inherit"], cwd: AS_BUILDER_CWD });
      let failure = null;
      readline.createInterface({ input: child.stdout }).on("line", (line) => {
        const event = parseEvent(line);
        if (!event) {
          console.log(line);
          if (line.startsWith("[blacksand-t3 ")) fs.appendFileSync(logFile, line.replace("[blacksand-t3 ", "[blacksand-t3 build ") + "\n");
          return;
        }
        if (event.type === "error") failure = event.message;
        onEvent(event);
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(failure ?? `the build account's ${args[0]} exited with ${code}`));
      });
    });
  } finally {
    builderLockDepth--;
    if (releaseBuilderLock) await releaseBuilderLock();
  }
}
