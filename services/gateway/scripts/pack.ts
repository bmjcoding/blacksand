// Packs the gateway into one tarball another repository can vendor and install (addendum v2 §6: one build, one package):
//
//   node services/gateway/scripts/pack.ts [--out DIR] [--manifest --platform P [--platform P …]]
//
// It compiles src/ to JavaScript with type declarations (tsconfig.build.json), checks every entry point the release manifest
// names was written (dist/main.js, egress.js, signer.js, blacksand-run.js, blacksand-run-token.js, validate.js), adds
// package.json, README.md, the example policy and the license, and runs `npm pack` on the result. The tarball lands in DIR, by
// default dist/ at the repository root, as blacksand-gateway-<version>.tgz. The second line printed names the commit it was
// packed from and whether the tree had uncommitted changes, for the vendoring repository's record.
//
// With --manifest it also writes the unsigned release manifest (src/manifest.ts) beside the tarball as manifest.json, for the
// tested platforms named by --platform: the artifact's SHA-256, the revision, the entry points, config and state versions and
// the pinned contract fixture's digest. A tree with uncommitted changes is refused (exit 1, nothing written): a release names
// one exact revision. The owner signs the manifest's exact bytes on a trusted machine (`ssh-keygen -Y sign -n git`).
// Needs `npm ci` at the repository root first: the compiler is the repository's pinned TypeScript.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { ENTRY_POINTS, MANIFEST_FILE, PLATFORMS, buildManifest, manifestBytes } from "../src/manifest.ts";
import { FIXTURE_SHA256 } from "../test/contract.ts";

const SERVICE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(path.dirname(SERVICE));

function main(argv: string[]): void {
  const outFlag = argv.indexOf("--out");
  const out = path.resolve(outFlag === -1 ? path.join(ROOT, "dist") : (argv[outFlag + 1] ?? ""));
  const wantManifest = argv.includes("--manifest");
  const platforms = argv.flatMap((arg, i) => (arg === "--platform" ? [argv[i + 1] ?? ""] : []));
  if (wantManifest && (platforms.length === 0 || !platforms.every((p) => (PLATFORMS as readonly string[]).includes(p)))) throw new Error(`--manifest needs the tested platforms: --platform ${PLATFORMS.join("|")}`);
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  const dirty = git("status", "--porcelain", "--", "services/gateway", "tsconfig.json", "package-lock.json", "LICENSE") !== "";
  const revision = git("rev-parse", "HEAD");
  // Refused before anything is built: a manifest names one exact, committed revision.
  if (wantManifest && dirty) throw new Error("a release manifest is built from a clean revision: commit or remove the changes first");
  const tsc = path.join(ROOT, "node_modules", ".bin", "tsc");
  if (!fs.existsSync(tsc)) throw new Error("run npm ci at the repository root first (the package is compiled with its TypeScript)");

  const manifest = JSON.parse(fs.readFileSync(path.join(SERVICE, "package.json"), "utf8")) as { name: string; version: string; scripts?: unknown };

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-gateway-pack-"));
  try {
    execFileSync(tsc, ["-p", path.join(SERVICE, "tsconfig.build.json"), "--outDir", path.join(stage, "dist")], { cwd: ROOT, stdio: "inherit" });
    for (const entry of Object.values(ENTRY_POINTS)) if (!fs.existsSync(path.join(stage, entry))) throw new Error(`the build wrote no ${entry}`);
    // The package's own scripts run from this repository, not from an installed copy.
    delete manifest.scripts;
    fs.writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    for (const file of ["README.md", "policy.example.json"]) fs.copyFileSync(path.join(SERVICE, file), path.join(stage, file));
    fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(stage, "LICENSE"));

    fs.mkdirSync(out, { recursive: true });
    const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", out], { cwd: stage, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })) as { filename: string }[];
    const filename = packed[0]?.filename;
    if (!filename) throw new Error("npm pack reported no tarball");

    console.log(path.join(out, filename));
    console.log(`${manifest.name} ${manifest.version} at ${revision}${dirty ? " (with uncommitted changes)" : ""}`);
    if (wantManifest) {
      const sha256 = createHash("sha256").update(fs.readFileSync(path.join(out, filename))).digest("hex");
      const release = buildManifest({ revision, dirty, artifact: filename, sha256, platforms, fixtureSha256: FIXTURE_SHA256 });
      fs.writeFileSync(path.join(out, MANIFEST_FILE), manifestBytes(release));
      console.log(path.join(out, MANIFEST_FILE));
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

// The real paths, as egress.ts compares them: started through a symlink it still runs.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`pack: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
