// A record: the signed result of one job at one site, what ran and how it ended. Each site signs its own
// (`ssh-keygen -Y sign`). Records are evidence for the owner, never authority: nothing grants a secret or
// moves a pin on one. A guest returns one ustar archive (result.json, log, outputs/), written by its own
// start-up script: only its headers, result.json and log are read; the rest stays opaque bytes.

import { createHash } from "node:crypto";
import * as fs from "node:fs";

import type { Exec } from "./exec.ts";
import type { Platform } from "./table.ts";

export const NAMESPACE = "blacksand-ci-record";

export type Outcome = "passed" | "failed" | "missing-outputs" | "timed-out" | "no-result";

export interface JobRecord {
  // What ran: where, which commit and tree, under which job table (its digest), on which image and platform, with which secret.
  version: 1; site: string; repository: string; job: string; key: string; ref: string; commit: string; tree: string;
  table: string; image: string; platform: Platform; secret: string | null;
  // How it ended, when, and the digests of its log and its output archive.
  outcome: Outcome; exit: number | null; detail: string; queued: string; started: string; ended: string; log: string | null; outputs: string | null;
}

export const digest = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const field = (header: Buffer, at: number, length: number) => {
  const raw = header.subarray(at, at + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? length : end).toString("utf8");
};

/** A ustar archive's regular files (name -> bytes) and where it ends; null when it isn't one, or holds a link, a special file, a path outside its root or a folder with a body (which tar reads as headers). Only headers are parsed. */
export function readTar(archive: Buffer): { files: Map<string, Buffer>; names: string[]; end: number } | null {
  const files = new Map<string, Buffer>();
  const names: string[] = [];
  let at = 0;
  while (at + 512 <= archive.length) {
    const header = archive.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) return { files, names, end: Math.min(archive.length, at + 1024) };
    const sizeText = field(header, 124, 12).trim();
    if (!/^[0-7]{1,11}$/.test(sizeText)) return null;
    const size = parseInt(sizeText, 8);
    const prefix = field(header, 345, 155);
    const name = `${prefix ? `${prefix}/` : ""}${field(header, 0, 100)}`.replace(/^\.\//, "");
    const type = String.fromCharCode(header[156] ?? 0);
    if (at + 512 + size > archive.length || !"05\0".includes(type) || (type === "5" && size !== 0) || name.startsWith("/") || name.split("/").includes("..")) return null;
    names.push(name);
    if (type === "0" || type === "\0") files.set(name, archive.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

export interface Judged {
  outcome: Outcome;
  exit: number | null;
  detail: string;
  /** The archive, trimmed to its end, and its log; null when there's none. */
  archive: Buffer | null;
  log: Buffer | null;
}

/** How a run ended, from what its guest returned. `outputs`: the paths the job table says it must leave. */
export function judge(returned: Buffer | null, { timedOut, outputs }: { timedOut: boolean; outputs: readonly string[] }): Judged {
  const tar = returned ? readTar(returned) : null;
  const archive = tar && returned ? returned.subarray(0, tar.end) : null;
  const log = tar?.files.get("log") ?? null;
  const none = { archive, log, exit: null };
  if (timedOut) return { ...none, outcome: "timed-out", detail: "killed at its deadline" };
  if (!tar) return { ...none, outcome: "no-result", detail: returned ? "its output isn't a ustar archive" : "it returned no output" };
  let exit: number | null = null;
  try {
    const parsed: unknown = JSON.parse(tar.files.get("result.json")?.subarray(0, 4096).toString("utf8") ?? "null");
    const value = (parsed as { exit?: unknown } | null)?.exit;
    if (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255) exit = value as number;
  } catch {
    exit = null;
  }
  if (exit === null) return { ...none, outcome: "no-result", detail: "its output has no readable result.json" };
  if (exit !== 0) return { archive, log, exit, outcome: "failed", detail: `ci/run exited ${exit}` };
  const missing = outputs.filter((wanted) => !tar.names.some((name) => name === `outputs/${wanted}` || name.startsWith(`outputs/${wanted}/`)));
  if (missing.length) return { archive, log, exit, outcome: "missing-outputs", detail: `it left no ${missing.join(", ")}` };
  return { archive, log, exit, outcome: "passed", detail: "" };
}

/** Signs the record at `file` with the private key at `key`, beside it as `file`.sig. */
export async function signRecord(exec: Exec, file: string, key: string): Promise<void> {
  fs.rmSync(`${file}.sig`, { force: true });
  const ran = await exec("ssh-keygen", ["-Y", "sign", "-q", "-f", key, "-n", NAMESPACE, file], { timeoutMs: 30_000 });
  if (ran.status !== 0 || !fs.existsSync(`${file}.sig`)) throw new Error(`signing ${file} failed: ${ran.stderr.trim()}`);
}

/** Whether the record at `file` carries a good signature from `site` in the allowed-signers file `signers`. */
export async function verifyRecord(exec: Exec, file: string, { signers, site }: { signers: string; site: string }): Promise<boolean> {
  const ran = await exec("ssh-keygen", ["-Y", "verify", "-f", signers, "-I", site, "-n", NAMESPACE, "-s", `${file}.sig`], { input: fs.readFileSync(file, "utf8"), timeoutMs: 30_000 });
  return ran.status === 0;
}
