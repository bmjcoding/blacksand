// Packs the gateway into one tarball another repository can vendor and install:
//
//   node services/gateway/scripts/pack.ts [--out DIR]
//
// It compiles src/ to JavaScript with type declarations (tsconfig.build.json), adds package.json, README.md, the example policy
// and the license, and runs `npm pack` on the result. The tarball lands in DIR, by default dist/ at the repository root, as
// blacksand-gateway-<version>.tgz. The last line printed names the commit it was packed from, for the vendoring repository's record.
// Needs `npm ci` at the repository root first: the compiler is the repository's pinned TypeScript.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { SERVICE_VERSION } from "../src/telemetry.ts";

const SERVICE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(path.dirname(SERVICE));

function main(argv: string[]): void {
  const outFlag = argv.indexOf("--out");
  const out = path.resolve(outFlag === -1 ? path.join(ROOT, "dist") : (argv[outFlag + 1] ?? ""));
  const tsc = path.join(ROOT, "node_modules", ".bin", "tsc");
  if (!fs.existsSync(tsc)) throw new Error("run npm ci at the repository root first (the package is compiled with its TypeScript)");

  const manifest = JSON.parse(fs.readFileSync(path.join(SERVICE, "package.json"), "utf8")) as { name: string; version: string; scripts?: unknown };
  // The version is written in two places: the package's, and the one the service reports in its spans.
  if (manifest.version !== SERVICE_VERSION) throw new Error(`package.json says ${manifest.version} and src/telemetry.ts says ${SERVICE_VERSION}; they are one version`);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-gateway-pack-"));
  try {
    execFileSync(tsc, ["-p", path.join(SERVICE, "tsconfig.build.json"), "--outDir", path.join(stage, "dist")], { cwd: ROOT, stdio: "inherit" });
    // The package's own scripts run from this repository, not from an installed copy.
    delete manifest.scripts;
    fs.writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    for (const file of ["README.md", "policy.example.json"]) fs.copyFileSync(path.join(SERVICE, file), path.join(stage, file));
    fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(stage, "LICENSE"));

    fs.mkdirSync(out, { recursive: true });
    const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", out], { cwd: stage, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })) as { filename: string }[];
    const filename = packed[0]?.filename;
    if (!filename) throw new Error("npm pack reported no tarball");

    const git = (...args: string[]): string => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
    const dirty = git("status", "--porcelain", "--", "services/gateway", "tsconfig.json", "package-lock.json") !== "";
    console.log(path.join(out, filename));
    console.log(`${manifest.name} ${manifest.version} at ${git("rev-parse", "HEAD")}${dirty ? " (with uncommitted changes)" : ""}`);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
