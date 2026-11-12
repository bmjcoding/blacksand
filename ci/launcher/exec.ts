// Running the four programs the launcher uses (git, ssh-keygen, tart, aws):
// argv as data, no shell, a deadline on every call, and output kept to a bound.

import { spawn } from "node:child_process";

export interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Whether this call's own deadline killed it (not some other signal, nor an early exit). */
  timedOut?: boolean;
}

export interface ExecOptions {
  input?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export type Exec = (command: string, args: readonly string[], options?: ExecOptions) => Promise<Ran>;

const KEEP = 16 << 20;

export const exec: Exec = (command, args, { input = "", timeoutMs = 120_000, env = process.env, signal } = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], ...(signal ? { signal } : {}) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => void (stdout.length < KEEP && (stdout += chunk.toString("utf8"))));
    child.stderr.on("data", (chunk: Buffer) => void (stderr.length < KEEP && (stderr += chunk.toString("utf8"))));
    let timedOut = false;
    const timer = setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), timeoutMs);
    const done = (status: number | null, extra = "") => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr: stderr + extra, timedOut });
    };
    child.on("error", (error) => done(null, String(error)));
    child.on("close", (status) => done(status));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

/** `ran`'s stdout, trimmed, or an error with its stderr. */
export function ok(what: string, ran: Ran): string {
  if (ran.status !== 0) throw new Error(`${what} failed (${ran.status ?? "killed"}): ${ran.stderr.trim().slice(0, 2000)}`);
  return ran.stdout.trim();
}
