// What every long-running role (gateway, egress, signer) tells its supervisor, and the one way each of them starts and stops
// (addendum v2 §6 "Emit JSON lines…", "Fatal startup…", "SIGTERM…" and the per-role environment allowlists).
//
// API (egress.ts, signer.ts and main.ts code against exactly this):
//
//   const life = createLifecycle({ role: "egress", mode: "production" });       // stdout and process.exit by default
//   life.emitReady({ policySha256, listeners: ["cli-out", "apps-out"] });         // {"event":"ready",…} once per transition
//   life.emitUnavailable({ code: "suspend_unavailable" });                       // {"event":"unavailable",…,"code"} once per transition
//   life.onSigterm({ close: async () => { … }, timeoutMs: 10000 });              // withdraw readiness, close, exit 0 / 1
//   life.fatal("bind_unsafe");                                                    // stderr "bind_unsafe\n", exit 1, never returns
//
//   const env = checkRoleEnv("signer", process.env);   // { policyFile, policySha256, stateDir } or throws Fatal("invalid_config")
//
//   try { … } catch (e) { life.fatal(fatalCode(e)); }  // a Fatal keeps its code; anything else is invalid_config
//
// The JSON line is `{event:"ready"|"unavailable",role,mode,policySha256,listeners,code?}`; `policySha256` and `listeners` are the
// last ones reported ready (null and [] before the first ready). A repeated call in the same state writes nothing, so a
// supervisor sees transitions only. `fatal` writes exactly one fixed code plus LF on stderr and nothing on stdout: no message, no
// partial service. `onSigterm` writes `unavailable` with code `shutdown` first, then runs the role's close (which cuts work,
// syncs records and removes owned sockets); it exits 0 when close resolves within `timeoutMs`, 1 when it rejects or overruns.
//
// Where protection ends: this module only reports and exits. Readiness means what the caller checked before calling
// `emitReady` (verified state, all binds, log capacity, sync). Restart throttling and fencing a replacement are the supervisor's.
// The gateway's own environment (S §3.1, with TLS, image digest, MCP and hook inputs) stays in config.ts; egress and signer take
// exactly the three inputs below and refuse every other BLACKSAND_* variable, so a gateway-only input never reaches them.
import { writeSync } from "node:fs";
import path from "node:path";

export type Role = "gateway" | "egress" | "signer";
export type Mode = "scratch" | "production" | "cluster";
/** The fixed codes a role may die with at startup (addendum §6). */
export const FATAL_CODES = ["bind_unsafe", "state_unavailable", "invalid_config", "pin_mismatch", "incompatible_version"] as const;
export type FatalCode = (typeof FATAL_CODES)[number];

/** A startup failure with its fixed exit code. The message is for tests and logs written by the caller, never for stderr. */
export class Fatal extends Error {
  readonly code: FatalCode;
  constructor(code: FatalCode, message: string = code) {
    super(message);
    this.name = "Fatal";
    this.code = code;
  }
}

/** The code to die with for `error`: a Fatal (or anything carrying a fatal `code`) keeps it, anything else is invalid_config. */
export function fatalCode(error: unknown): FatalCode {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (FATAL_CODES as readonly string[]).includes(code) ? (code as FatalCode) : "invalid_config";
}

/** The environment egress and signer accept: exactly these, every one required. */
export const ROLE_ENV = ["BLACKSAND_POLICY_FILE", "BLACKSAND_POLICY_SHA256", "BLACKSAND_STATE_DIR"] as const;

export interface RoleEnv {
  policyFile: string;
  policySha256: string;
  stateDir: string;
}

/**
 * Check the environment of `role` (egress or signer): exactly BLACKSAND_POLICY_FILE (absolute, normalized), BLACKSAND_POLICY_SHA256
 * (64 lowercase hex) and BLACKSAND_STATE_DIR (absolute, normalized); any other BLACKSAND_* variable, including the gateway's image,
 * TLS, MCP and hook inputs, is refused. Throws Fatal("invalid_config"). Variables outside the BLACKSAND_ prefix are not inputs.
 */
export function checkRoleEnv(role: Exclude<Role, "gateway">, env: NodeJS.ProcessEnv): RoleEnv {
  if (role !== "egress" && role !== "signer") throw new Fatal("invalid_config", `${String(role)} has no role environment here`);
  for (const name of Object.keys(env)) {
    if (name.startsWith("BLACKSAND_") && !(ROLE_ENV as readonly string[]).includes(name)) throw new Fatal("invalid_config", `${name} is not a ${role} input`);
  }
  const absolute = (name: string): string => {
    const value = env[name];
    if (!value || !path.isAbsolute(value) || path.normalize(value) !== value) throw new Fatal("invalid_config", `${name} must be an absolute, normalized path`);
    return value;
  };
  const policySha256 = env.BLACKSAND_POLICY_SHA256 ?? "";
  if (!/^[0-9a-f]{64}$/.test(policySha256)) throw new Fatal("invalid_config", "BLACKSAND_POLICY_SHA256 must be 64 lowercase hex digits");
  return { policyFile: absolute("BLACKSAND_POLICY_FILE"), policySha256, stateDir: absolute("BLACKSAND_STATE_DIR") };
}

export interface LifecycleOptions {
  role: Role;
  mode: Mode;
  /** Where JSON lines go (default process.stdout). */
  stdout?: { write(line: string): unknown };
  /** Where the fatal code goes (default process.stderr). */
  stderr?: { write(line: string): unknown };
  /** How the process ends (default process.exit). */
  exit?: (code: number) => void;
  /** What delivers SIGTERM (default process). */
  signals?: { on(signal: "SIGTERM", listener: () => void): unknown };
}

export interface Lifecycle {
  emitReady(report: { policySha256: string; listeners: readonly string[] }): void;
  emitUnavailable(report: { code: string }): void;
  /** Install the SIGTERM handler: withdraw readiness, run `close`, exit 0, or 1 on rejection or after `timeoutMs`. */
  onSigterm(options: { close: () => Promise<void>; timeoutMs: number }): void;
  /** Write `code` plus LF on stderr and exit 1. */
  fatal(code: FatalCode): never;
  /** The last event written, or null before any (for tests and health). */
  readonly state: "ready" | "unavailable" | null;
}

const CODE = /^[a-z][a-z0-9_-]{0,63}$/;

export function createLifecycle(options: LifecycleOptions): Lifecycle {
  // Written synchronously to the descriptors: the line before an exit is never lost in an async pipe (Darwin).
  const stdout = options.stdout ?? { write: (line: string) => writeSync(1, line) };
  const stderr = options.stderr ?? { write: (line: string) => writeSync(2, line) };
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const signals = options.signals ?? process;
  let state: "ready" | "unavailable" | null = null;
  let lastKey = "";
  let policySha256: string | null = null;
  let listeners: string[] = [];
  let shuttingDown = false;

  const write = (event: "ready" | "unavailable", code?: string): void => {
    const line = { event, role: options.role, mode: options.mode, policySha256, listeners, ...(code === undefined ? {} : { code }) };
    const key = JSON.stringify(line);
    if (key === lastKey) return;
    lastKey = key;
    state = event;
    stdout.write(`${key}\n`);
  };

  const life: Lifecycle = {
    get state() {
      return state;
    },
    emitReady(report) {
      if (shuttingDown) return;
      if (!/^[0-9a-f]{64}$/.test(report.policySha256)) throw new TypeError("policySha256 must be 64 lowercase hex digits");
      policySha256 = report.policySha256;
      listeners = [...report.listeners];
      write("ready");
    },
    emitUnavailable(report) {
      if (!CODE.test(report.code)) throw new TypeError("an unavailable code is a short lowercase identifier");
      if (shuttingDown && report.code !== "shutdown") return;
      write("unavailable", report.code);
    },
    onSigterm({ close, timeoutMs }) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError("timeoutMs must be a positive integer");
      // Held for the process's life: a second SIGTERM during shutdown is ignored, never the default kill without cleanup.
      signals.on("SIGTERM", () => {
        if (shuttingDown) return;
        life.emitUnavailable({ code: "shutdown" });
        shuttingDown = true;
        let done = false;
        const finish = (code: number): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          exit(code);
        };
        const timer = setTimeout(() => finish(1), timeoutMs);
        let closing: Promise<void>;
        try {
          closing = Promise.resolve(close());
        } catch (error) {
          closing = Promise.reject(error);
        }
        closing.then(() => finish(0), () => finish(1));
      });
    },
    fatal(code) {
      if (!(FATAL_CODES as readonly string[]).includes(code)) code = "invalid_config";
      stderr.write(`${code}\n`);
      exit(1);
      // exit is process.exit in service; a test double returns, so stop the caller here either way.
      throw new Fatal(code);
    },
  };
  return life;
}
