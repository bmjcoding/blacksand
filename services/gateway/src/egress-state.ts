// Standing egress's private state (addendum v2 §1 "Gateway down", §3.4–3.5, §6 "Offline init only"; fixture `modes`, `egress.init`).
//
// The state directory is private (no group or other bits) and holds exactly one of:
//   scratch.json    scratch mode: the pinned scratch state, which must equal the policy's `scratchState` (dotfiles seeds it)
//   watermark.json  production mode: `{v:1,mode:"production",volume,generation,digest}` written by `egress init` and by each applied
//                   snapshot before its ACK
// plus `log/` (egress-log.ts) and leftover `*.tmp` files of an interrupted atomic write (ignored: the file they were replacing is
// intact). Scratch refuses a watermark, production refuses scratch state, either refuses a missing or malformed file, a watermark
// for another volume, a null digest past generation 0, or any other entry: `state_unavailable`. Nothing is created or repaired at
// start; there is no fallback between modes.
//
// `initEgressState` is the only writer of a first watermark: production policy, the volume the policy pins, an existing empty
// private directory; generation 0 and a null digest (the only state that permits a first binding). A non-empty directory refuses.
// Where protection ends: local files alone cannot prove the state was not rolled back together with the gateway's (§3.7); the
// gateway compares its own pinned evidence.
import path from "node:path";
import { type FsOps, realFs, writeAtomic } from "./atomic.ts";
import type { EgressPolicy } from "./egress-policy.ts";
import { parseStrictJson } from "./json.ts";
import { Fatal } from "./lifecycle.ts";

export interface Watermark {
  v: 1;
  mode: "production";
  volume: string;
  generation: number;
  digest: string | null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const TMP = /^(?:watermark|scratch)\.json\.[0-9a-f]{16}\.tmp$/;
const unavailable = (message: string): never => {
  throw new Fatal("state_unavailable", message);
};

function entries(dir: string, fsOps: FsOps): string[] {
  const st = fsOps.stat(dir);
  if (!st || !st.isDirectory()) return unavailable("the egress state directory does not exist");
  if ((st.mode & 0o077) !== 0) unavailable("the egress state directory is not private (0700)");
  const names = fsOps.readdir(dir).filter((n) => !TMP.test(n));
  for (const name of names) if (!["scratch.json", "watermark.json", "log"].includes(name)) unavailable(`unexpected ${name} in the egress state directory`);
  return names;
}

function readJson(file: string, fsOps: FsOps): unknown {
  try {
    return parseStrictJson(fsOps.readFile(file), { maxBytes: 4096, maxDepth: 3 });
  } catch {
    return unavailable(`${path.basename(file)} is not valid JSON`);
  }
}

/** JSON with object keys sorted, for comparing two parsed values. */
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v !== null && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);

/** Parse a watermark; throws Fatal("state_unavailable"). */
export function parseWatermark(value: unknown): Watermark {
  const w = value as Record<string, unknown> | null;
  const ok = w !== null && typeof w === "object" && !Array.isArray(w) && Object.keys(w).sort().join(",") === "digest,generation,mode,v,volume"
    && w.v === 1 && w.mode === "production" && typeof w.volume === "string" && HEX64.test(w.volume)
    && Number.isSafeInteger(w.generation) && (w.generation as number) >= 0
    && (w.digest === null ? w.generation === 0 : typeof w.digest === "string" && HEX64.test(w.digest));
  if (!ok) unavailable("the watermark is malformed");
  return { v: 1, mode: "production", volume: w!.volume as string, generation: w!.generation as number, digest: w!.digest as string | null };
}

/** Verify the state directory for `policy`'s mode. Production returns its watermark; scratch returns null. */
export function openEgressState(stateDir: string, policy: EgressPolicy, fsOps: FsOps = realFs): Watermark | null {
  const names = entries(stateDir, fsOps);
  if (policy.mode === "scratch") {
    if (names.includes("watermark.json")) unavailable("scratch egress refuses production state");
    if (!names.includes("scratch.json")) unavailable("scratch egress needs its pinned scratch state");
    const state = readJson(path.join(stateDir, "scratch.json"), fsOps);
    if (canonical(state) !== canonical(policy.scratchState)) unavailable("the scratch state does not match the policy's pinned scratchState");
    return null;
  }
  if (names.includes("scratch.json")) unavailable("production egress refuses scratch state");
  if (!names.includes("watermark.json")) unavailable("production egress needs a watermark from egress init");
  const watermark = parseWatermark(readJson(path.join(stateDir, "watermark.json"), fsOps));
  if (watermark.volume !== policy.suspend!.volume) unavailable("the watermark is for another volume");
  return watermark;
}

/** Atomically replace the watermark (synced, directory synced). Throws AtomicError. */
export function persistWatermark(stateDir: string, watermark: Watermark, fsOps: FsOps = realFs): void {
  writeAtomic(path.join(stateDir, "watermark.json"), JSON.stringify(watermark), { fs: fsOps, mode: 0o600 });
}

/** `egress init`: the first watermark in an empty private directory. Throws Fatal. */
export function initEgressState(stateDir: string, policy: EgressPolicy, volume: string, fsOps: FsOps = realFs): Watermark {
  if (policy.mode !== "production" || !policy.suspend) throw new Fatal("invalid_config", "egress init needs a production policy");
  if (!HEX64.test(volume) || volume !== policy.suspend.volume) throw new Fatal("invalid_config", "the volume is not the one the policy pins");
  if (entries(stateDir, fsOps).length !== 0 || fsOps.readdir(stateDir).length !== 0) unavailable("egress init refuses a non-empty state directory");
  const watermark: Watermark = { v: 1, mode: "production", volume, generation: 0, digest: null };
  try {
    persistWatermark(stateDir, watermark, fsOps);
  } catch {
    unavailable("the watermark could not be written");
  }
  return watermark;
}
