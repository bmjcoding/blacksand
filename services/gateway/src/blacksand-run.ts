// `blacksand-run [--profile NAME] -- COMMAND …` (addendum v2 §5): start a run at the local signer, run COMMAND as its child with the
// run's carriers, and stop the run when the child ends. The signer's socket is BLACKSAND_SIGNER_SOCKET (an absolute path); nothing
// else is read from the environment, and nothing is signed here.
//
// The child gets the caller's environment plus:
//   BLACKSAND_RUN_TOKEN_FILE  the signer's token file for this run (read it with blacksand-run-token; the signer rotates it)
//   BLACKSAND_RUN_ID          the run ID
//   BLACKSAND_RUN_KEY         the run key (the data-plane carrier; also Git's password through blacksand-run-token)
//   BLACKSAND_GATEWAY_URL     the gateway's data base URL
//
// The start connection is held open for the child's whole life: if this process dies, the signer sees EOF and stops the run. If
// the signer ends the run first (stop elsewhere, a refusal, the deadline), the child is sent SIGTERM. The exit status is
// the child's (128 + signal when it was killed). A failure before the child starts exits 1 with one fixed code plus LF on stderr
// and nothing on stdout.
//
// The child stays in this process's terminal, process group and session (an interactive agent keeps its TUI, Ctrl-C, job control
// and /dev/tty prompts). SIGTERM sent to this process is forwarded to the child; so are SIGINT and SIGHUP, except when they come
// from the terminal: with a terminal on stdin the kernel already delivers those to the whole foreground group, the child included,
// and forwarding them again would deliver them twice (two Ctrl-Cs read as "exit" by many TUIs). On this process's own error (or an
// uncaught exception) the child is killed; then the run is stopped (the stop RPC, or the held connection's EOF when this process
// is exiting). A normal exit of the child stops the run and kills nothing else.
//
// The guarantee is authority: once the run stops, every process it started loses gateway access (the run key and token stop
// working at once). Processes the child leaves behind, and the child itself after a SIGKILL of this process (which can't be
// caught), keep running locally with no gateway authority until they exit. To have them reaped, start launches in a systemd
// scope (or the platform's equivalent) and stop the scope.
//
// Where protection ends: the child holds the run key and may pass it on; the gateway limits it to its listener, live lease and
// granted routes. The signer's socket admits every process in its connector group (one trust domain).
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROFILE = /^[a-z][a-z0-9-]{0,31}$/;
/** Signals this process takes on the child's behalf (see the header for SIGINT and SIGHUP from a terminal). */
const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const MAX_LINE = 16_384;

export class RunFailure extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}

export interface StartedRun {
  runId: string;
  tokenFile: string;
  runKey: string;
  leaseExpiresAt: string;
  gateway: string;
  /** Resolves when the signer ends the held connection. */
  ended: Promise<void>;
  /** Drop the held connection. */
  release(): void;
}

/** Parse `[--profile NAME] -- COMMAND …`. */
export function parseArgs(argv: readonly string[]): { profile: string | null; command: string[] } {
  let i = 0;
  let profile: string | null = null;
  if (argv[i] === "--profile") {
    profile = argv[i + 1] ?? "";
    if (!PROFILE.test(profile)) throw new RunFailure("invalid_request", "--profile takes a profile name");
    i += 2;
  }
  if (argv[i] !== "--" || argv.length <= i + 1) throw new RunFailure("invalid_request", "usage: blacksand-run [--profile NAME] -- COMMAND …");
  return { profile, command: argv.slice(i + 1) };
}

/** POST /v1/start and read the first line; the connection stays open. Throws RunFailure with the signer's refusal code. */
export function startRun(socket: string, profile: string | null): Promise<StartedRun> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(profile === null ? {} : { profile });
    const req = http.request({ socketPath: socket, path: "/v1/start", method: "POST", agent: false, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } });
    let settled = false;
    const fail = (error: RunFailure) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(error);
    };
    req.on("error", () => fail(new RunFailure("state_unavailable", "the signer cannot be reached")));
    req.on("response", (res) => {
      let text = "";
      let endedResolve!: () => void;
      const ended = new Promise<void>((r) => (endedResolve = r));
      res.on("close", endedResolve);
      res.on("end", endedResolve);
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        text += chunk.toString("utf8");
        if (text.length > MAX_LINE) return fail(new RunFailure("state_unavailable", "the signer's answer is too long"));
        if (res.statusCode !== 200) return;
        const nl = text.indexOf("\n");
        if (nl < 0) return;
        let line: Record<string, unknown>;
        try {
          line = JSON.parse(text.slice(0, nl)) as Record<string, unknown>;
        } catch {
          return fail(new RunFailure("state_unavailable", "the signer's answer is not JSON"));
        }
        const { runId, tokenFile, runKey, leaseExpiresAt, gateway } = line;
        if (typeof runId !== "string" || typeof tokenFile !== "string" || !path.isAbsolute(tokenFile) || typeof runKey !== "string" || !/^[0-9a-f]{64}$/.test(runKey) || typeof leaseExpiresAt !== "string" || typeof gateway !== "string") {
          return fail(new RunFailure("state_unavailable", "the signer's answer has another form"));
        }
        settled = true;
        resolve({ runId, tokenFile, runKey, leaseExpiresAt, gateway, ended, release: () => req.destroy() });
      });
      res.on("end", () => {
        if (settled) return;
        const header = res.headers["x-blacksand-refusal"];
        fail(new RunFailure(typeof header === "string" && /^[a-z_]{1,64}$/.test(header) ? header : "state_unavailable"));
      });
    });
    req.end(data);
  });
}

/** POST /v1/stop; errors are ignored (the held connection's EOF stops the run too). */
export function stopRun(socket: string, runId: string): Promise<void> {
  return new Promise((resolve) => {
    const data = JSON.stringify({ runId });
    const req = http.request({ socketPath: socket, path: "/v1/stop", method: "POST", agent: false, timeout: 30_000, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } }, (res) => {
      res.resume();
      res.on("end", () => resolve());
      res.on("error", () => resolve());
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve());
    req.end(data);
  });
}

/** Signal `child` if it is still running. */
function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
}

/** Run the command under a fresh run; resolves with the exit status this process should end with. */
export async function blacksandRun(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const { profile, command } = parseArgs(argv);
  const socket = env.BLACKSAND_SIGNER_SOCKET;
  if (!socket || !path.isAbsolute(socket) || path.normalize(socket) !== socket) throw new RunFailure("invalid_config", "BLACKSAND_SIGNER_SOCKET must be an absolute path");
  const run = await startRun(socket, profile);
  const forward = new Map<string, () => void>();
  let child: ChildProcess | null = null;
  // An uncaught exception skips `finally`, but not this: the child is killed; the dying process's EOF then stops the run.
  const onExit = () => child && signalChild(child, "SIGKILL");
  process.on("exit", onExit);
  // Terminal-generated SIGINT and SIGHUP already reach the child (same foreground group): forwarding them would double them.
  const terminal = process.stdin.isTTY === true;
  let exited = false;
  try {
    const c = spawn(command[0]!, command.slice(1), {
      stdio: "inherit",
      env: { ...env, BLACKSAND_RUN_TOKEN_FILE: run.tokenFile, BLACKSAND_RUN_ID: run.runId, BLACKSAND_RUN_KEY: run.runKey, BLACKSAND_GATEWAY_URL: run.gateway },
    });
    child = c;
    for (const signal of FORWARDED) {
      // Handled here even when not forwarded, so this process outlives the child and stops the run.
      const handler = () => (signal === "SIGTERM" || !terminal) && signalChild(c, signal);
      forward.set(signal, handler);
      process.on(signal, handler);
    }
    // The signer ended the run (stop elsewhere, a refusal, the deadline): its authority is gone, so the child is asked to stop.
    void run.ended.then(() => signalChild(c, "SIGTERM"));
    const status = await new Promise<number>((resolve) => {
      c.on("error", () => resolve(127));
      c.on("exit", (code, signal) => resolve(code ?? 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0)));
    });
    exited = true;
    return status;
  } finally {
    for (const [signal, handler] of forward) process.off(signal, handler);
    // This process's own error before the child ended: the child goes too. After a normal exit nothing else is killed.
    if (!exited && child) signalChild(child, "SIGKILL");
    process.off("exit", onExit);
    await stopRun(socket, run.runId);
    run.release();
  }
}

async function main(): Promise<void> {
  try {
    process.exitCode = await blacksandRun(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof RunFailure ? error.code : "state_unavailable"}\n`);
    process.exitCode = 1;
  }
}

// The real paths, as egress.ts compares them: started through a symlink (an install's `current` link) it still runs.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) await main();
