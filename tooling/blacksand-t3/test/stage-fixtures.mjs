import { gzipSync as gzipIndex } from "node:zlib";
// Shared by the staged-install tests: a stage folder with a fake vp, the lockfiles it
// resolves, and a way to run the guard quietly.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { findOnPath, guardedInstall } from "../lib/stage-install.mjs";


export const scratch = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `t3b-stage-${name}-`)));

/** A pnpm 9.0 lockfile (as pnpm 12 writes it) with `packages` (name@version) as direct dependencies. */
export function lockfile(packages) {
  const split = (pkg) => [pkg.slice(0, pkg.lastIndexOf("@")), pkg.slice(pkg.lastIndexOf("@") + 1)];
  const quote = (key) => (key.startsWith("@") ? `'${key}'` : key);
  return [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: true",
    "  excludeLinksFromLockfile: false",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    ...packages.flatMap((pkg) => [`      ${quote(split(pkg)[0])}:`, `        specifier: ${split(pkg)[1]}`, `        version: ${split(pkg)[1]}`]),
    "",
    "packages:",
    "",
    ...packages.flatMap((pkg) => [`  ${quote(pkg)}:`, "    resolution: {integrity: sha512-AAAA}", ""]),
    "snapshots:",
    "",
    ...packages.flatMap((pkg) => [`  ${quote(pkg)}: {}`, ""]),
  ].join("\n");
}

/**
 * A stage folder in a build's temp folder, with a fake vp: its lockfile-only resolution
 * writes `resolved`, its frozen install lays `installed` out as pnpm does. It records its
 * calls. The verified lockfile it's checked against has is-number@7.0.0.
 */
export function fakeStage(resolved = lockfile(["is-number@7.0.0"]), installed = { "is-number": "7.0.0" }) {
  const root = scratch("root");
  fs.writeFileSync(path.join(root, "advisories.gz"), gzipIndex("[]"));
  const app = path.join(root, "t3code-desktop-mac-stage-x", "app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, "package.json"), '{"name":"blacksand-t3","dependencies":{"is-number":"^7.0.0"}}\n');
  fs.writeFileSync(path.join(app, "pnpm-workspace.yaml"), "supportedArchitectures:\n  os:\n    - darwin\n");
  const resolvedFile = path.join(root, "resolved.yaml");
  fs.writeFileSync(resolvedFile, resolved);
  const callsFile = path.join(root, "calls.log");
  const installSteps = Object.entries(installed).map(([name, version]) => {
    const store = `node_modules/.pnpm/${name}@${version}/node_modules/${name}`;
    const pkgJson = JSON.stringify({ name, version });
    return [
      `mkdir -p ${JSON.stringify(store)}`,
      `printf '%s' ${JSON.stringify(pkgJson)} > ${JSON.stringify(`${store}/package.json`)}`,
      `printf '%s\\n' "module.exports = (n) => typeof n === 'number';" > ${JSON.stringify(`${store}/index.js`)}`,
      `ln -s ${JSON.stringify(`.pnpm/${name}@${version}/node_modules/${name}`)} ${JSON.stringify(`node_modules/${name}`)}`,
    ].join("\n  ");
  }).join("\n  ");
  const real = path.join(root, "vp");
  fs.writeFileSync(
    real,
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> ${JSON.stringify(callsFile)}
case " $* " in
  *" --lockfile-only "*)
    cp ${JSON.stringify(resolvedFile)} pnpm-lock.yaml
    ;;
  *)
    ${installSteps}
    mkdir -p node_modules/.pnpm
    printf '%s' "lockfileVersion: '9.0'" > node_modules/.pnpm/lock.yaml
    ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(root, "verified.yaml"), lockfile(["is-number@7.0.0"]));
  const env = {
    PATH: process.env.PATH,
    BLACKSAND_T3_REAL_VP: real,
    BLACKSAND_T3_REAL_NPM: findOnPath("npm", process.env.PATH, "/nonexistent") ?? "",
    BLACKSAND_T3_SHIM_DIR: path.join(root, "shims"),
    BLACKSAND_T3_STAGE_ROOT: root,
    BLACKSAND_T3_VERIFIED_LOCK: path.join(root, "verified.yaml"),
    BLACKSAND_T3_STAGE_RECORD: path.join(root, "record.jsonl"),
  };
  const calls = () => fs.readFileSync(path.join(root, "calls.log"), "utf8").trim().split("\n");
  // Runs the guard on `dir` (the app folder by default), quietly: it reports what it checked.
  const install = (dir = app, options = env) => quietly(() => guardedInstall(dir, options, { installer: () => real }));
  return { root, app, env, calls, install, stages: { tmpdir: root } };
}

let quietDepth = 0;
let savedConsole = null;

/** Runs `step` with console.log and console.error quiet (ref-counted for concurrent callers). */
export async function quietly(step) {
  if (quietDepth++ === 0) {
    savedConsole = { log: console.log, error: console.error };
    console.log = () => {};
    console.error = () => {};
  }
  try {
    return await step();
  } finally {
    if (--quietDepth === 0) {
      Object.assign(console, savedConsole);
      savedConsole = null;
    }
  }
}
