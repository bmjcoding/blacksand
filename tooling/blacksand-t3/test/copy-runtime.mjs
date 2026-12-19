// Mirror the shared runtime inputs used by the isolated builder.
import { cpSync } from "node:fs";
import { join } from "node:path";

export function copyRuntime(repo) {
  for (const part of ["src/trust", "tooling/everblack/policy.mjs", "tooling/blacksand-t3/bin", "tooling/blacksand-t3/lib"]) {
    cpSync(new URL("../../../" + part, import.meta.url), join(repo, "../..", part), { recursive: true });
  }
}
