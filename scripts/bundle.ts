// The CLI bundle (scripts/build-sea.ts step 1): esbuild bundles cli/main.ts into one ESM file. Every script the CLI imports runs
// its own `main` only `if (import.meta.main)`; in one bundle every module shares the bundle's URL, so the bundle defines
// `import.meta.main` as false for all of them and only cli/main.ts's own code runs. Used by build-sea.ts and its test.

import * as path from "node:path";

/** Bundle cli/main.ts under `root` into `outfile`; returns the files the bundle read. */
export async function bundleCli(root: string, outfile: string): Promise<string[]> {
  const { build } = await import("esbuild");
  const bundled = await build({
    absWorkingDir: root, entryPoints: [path.join(root, "cli", "main.ts")], outfile, bundle: true, platform: "node", format: "esm", target: "node26",
    define: { "import.meta.main": "false" }, metafile: true, logLevel: "warning",
  });
  return Object.keys(bundled.metafile.inputs);
}
