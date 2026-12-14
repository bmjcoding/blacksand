// The one temporary root for socket tests (round 1 A13): a fresh 0700 directory whose every ancestor passes listen.ts's own
// ancestor rule (root- or binder-owned, not group- or other-writable), so real binds reach their assertions on Linux as on the Mac.
// The Mac's per-user temporary directory passes; Linux's /tmp (1777) does not, so there the root goes under the first trusted
// base of BLACKSAND_TEST_ROOT, XDG_RUNTIME_DIR and the home directory (short paths first: sun_path is 104/108 bytes).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SHARED_LEAF_MODE, checkAncestors, realSystem } from "../src/listen.ts";

/** The shared leaf mode for the platform the tests bind on. */
export const SHARED_LEAF = SHARED_LEAF_MODE[realSystem.platform];

let base: string | null = null;

function trusted(dir: string): boolean {
  try {
    checkAncestors(path.join(dir, "leaf"), realSystem); // every directory from `dir` up
    return true;
  } catch {
    return false;
  }
}

/** A fresh 0700 directory `<trusted base>/<prefix>XXXXXX`, real path. Throws naming the candidates when none is trusted. */
export function testRoot(prefix: string): string {
  if (base === null) {
    const candidates = [process.env.BLACKSAND_TEST_ROOT, os.tmpdir(), process.env.XDG_RUNTIME_DIR, os.homedir()].filter((d): d is string => !!d && fs.existsSync(d)).map((d) => fs.realpathSync(d));
    base = candidates.find(trusted) ?? null;
    if (base === null) throw new Error(`no trusted test root among ${candidates.join(", ")}: set BLACKSAND_TEST_ROOT to a directory no other user can write`);
  }
  return fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
}
