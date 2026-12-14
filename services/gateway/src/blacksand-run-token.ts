// `blacksand-run-token` (addendum v2 §5; fixture case `expired-file`): what a child of blacksand-run calls for its current carrier.
//
//   blacksand-run-token                         print the run's current JWT (no newline) from BLACKSAND_RUN_TOKEN_FILE
//   blacksand-run-token --git-credential get    Git credential helper: `username=run` and `password=<run key>` for the gateway's Git path
//   blacksand-run-token --git-credential store|erase   accepted and ignored: nothing is stored or erased
//
// The token file is reopened on every call (the signer replaces it on each renewal) and checked before a byte is printed: an
// absolute path, opened without following a symlink, a regular file at exactly 0640, owned by the owner of its directory (the
// signer's), in a directory nobody else may write, named for BLACKSAND_RUN_ID, holding a JWT for that run that has not expired.
// The Git helper never reads the token: it checks the request is for this gateway (protocol and authority of BLACKSAND_GATEWAY_URL)
// and the reviewed path form `/git/<forge>/<owner>/<name>[.git]`, and answers the run key (BLACKSAND_RUN_KEY), which outlives JWT
// rotation. Failure: exit 1, one fixed code plus LF on stderr, and nothing on stdout (`quit=true` for Git, so Git asks no one else).
//
// Where protection ends: whoever can run this as the child (or read the child's environment) has the run's carriers. The checks
// keep it from printing a file the signer did not write (another user's file, a link to a private key); the gateway still decides
// what the carriers may do.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ID_PATTERN, MAX_JWT_BYTES, REPO_KEY } from "./ed25519-jwt.ts";

/** The fixed codes this helper fails with. */
export type TokenCode = "invalid_config" | "invalid_request" | "token_unavailable" | "run_unknown" | "expired";

export class TokenFailure extends Error {
  readonly code: TokenCode;
  constructor(code: TokenCode, message: string = code) {
    super(message);
    this.code = code;
  }
}

const absolute = (value: string | undefined, name: string): string => {
  if (!value || !path.isAbsolute(value) || path.normalize(value) !== value) throw new TokenFailure("invalid_config", `${name} must be an absolute path`);
  return value;
};

/** The current JWT of the run, after every check above. */
export function readRunToken(env: NodeJS.ProcessEnv, nowMs: number): string {
  const file = absolute(env.BLACKSAND_RUN_TOKEN_FILE, "BLACKSAND_RUN_TOKEN_FILE");
  const runId = env.BLACKSAND_RUN_ID ?? "";
  if (!ID_PATTERN.test(runId)) throw new TokenFailure("invalid_config", "BLACKSAND_RUN_ID must be a run ID");
  if (path.basename(file) !== runId) throw new TokenFailure("run_unknown", "the token file is not this run's");
  const dir = path.dirname(file);
  let fd: number;
  let bytes: Buffer;
  try {
    const d = fs.lstatSync(dir);
    if (!d.isDirectory() || (d.mode & 0o022) !== 0) throw new Error("directory");
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    throw new TokenFailure("token_unavailable", "the token file cannot be opened safely");
  }
  try {
    const st = fs.fstatSync(fd);
    const owner = fs.lstatSync(dir).uid;
    if (!st.isFile() || (st.mode & 0o7777) !== 0o640 || st.uid !== owner || st.size > MAX_JWT_BYTES) throw new TokenFailure("token_unavailable", "the token file is not the signer's");
    bytes = Buffer.alloc(st.size);
    if (fs.readSync(fd, bytes, 0, st.size, 0) !== st.size) throw new TokenFailure("token_unavailable", "the token file changed while read");
  } finally {
    fs.closeSync(fd);
  }
  const token = bytes.toString("ascii");
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) throw new TokenFailure("token_unavailable", "the token file holds no JWT");
  let claims: { runId?: unknown; exp?: unknown };
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as typeof claims;
  } catch {
    throw new TokenFailure("token_unavailable", "the token file holds no JWT");
  }
  if (claims.runId !== runId) throw new TokenFailure("run_unknown", "the token is for another run");
  if (!Number.isSafeInteger(claims.exp) || (claims.exp as number) * 1000 <= nowMs) throw new TokenFailure("expired");
  return token;
}

const GIT_KEYS = new Set(["protocol", "host", "path", "username"]);
const GIT_LISTS = new Set(["wwwauth[]", "capability[]", "state[]"]);
const MAX_GIT_INPUT = 8192;

/** The reviewed path form: `git/<forge>/<owner>/<name>` with an optional `.git`, the key matching the policy's repository keys. */
export function gitRepoKey(rawPath: string): string | null {
  const match = /^\/?git\/(.+?)(\.git)?$/.exec(rawPath);
  if (!match) return null;
  const key = match[1]!;
  if (!REPO_KEY.test(key) || key.split("/").some((part) => part === "." || part === ".." || part.endsWith(".git"))) return null;
  return key;
}

/** Answer a Git `get`: the lines to print, after checking protocol, authority and path. */
export function gitCredential(input: string, env: NodeJS.ProcessEnv): string {
  const base = env.BLACKSAND_GATEWAY_URL ?? "";
  let origin: URL;
  try {
    origin = new URL(base);
  } catch {
    throw new TokenFailure("invalid_config", "BLACKSAND_GATEWAY_URL must be the gateway's https origin");
  }
  if (origin.protocol !== "https:" || origin.origin !== base) throw new TokenFailure("invalid_config", "BLACKSAND_GATEWAY_URL must be the gateway's https origin");
  const runKey = env.BLACKSAND_RUN_KEY ?? "";
  if (!/^[0-9a-f]{64}$/.test(runKey)) throw new TokenFailure("invalid_config", "BLACKSAND_RUN_KEY must be a run key");
  if (Buffer.byteLength(input) > MAX_GIT_INPUT || /[\0\r]/.test(input)) throw new TokenFailure("invalid_request");
  const fields = new Map<string, string>();
  for (const line of input.split("\n")) {
    if (line === "") break;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new TokenFailure("invalid_request");
    const [key, value] = [line.slice(0, eq), line.slice(eq + 1)];
    if (GIT_LISTS.has(key)) continue;
    if (!GIT_KEYS.has(key) || fields.has(key)) throw new TokenFailure("invalid_request");
    fields.set(key, value);
  }
  if (fields.get("protocol") !== "https" || fields.get("host") !== origin.host) throw new TokenFailure("invalid_request", "not this gateway");
  const repoPath = fields.get("path");
  if (repoPath === undefined || gitRepoKey(repoPath) === null) throw new TokenFailure("invalid_request", "not a reviewed Git path");
  if (fields.has("username") && fields.get("username") !== "run") throw new TokenFailure("invalid_request");
  return `username=run\npassword=${runKey}\n`;
}

function readStdin(): string {
  const chunks: Buffer[] = [];
  let total = 0;
  const buffer = Buffer.alloc(4096);
  for (;;) {
    let n: number;
    try {
      n = fs.readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") continue;
      if ((error as NodeJS.ErrnoException).code === "EOF") break;
      throw error;
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_GIT_INPUT) throw new TokenFailure("invalid_request");
    chunks.push(Buffer.from(buffer.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The CLI: returns what to write and the exit status. */
export function runTokenCli(argv: readonly string[], env: NodeJS.ProcessEnv, stdin: () => string, nowMs: number): { stdout: string; stderr: string; status: number } {
  const git = argv[0] === "--git-credential";
  try {
    if (argv.length === 0) return { stdout: readRunToken(env, nowMs), stderr: "", status: 0 };
    if (!git || argv.length !== 2) throw new TokenFailure("invalid_request", "usage: blacksand-run-token [--git-credential get|store|erase]");
    const op = argv[1];
    const input = stdin();
    if (op === "store" || op === "erase") return { stdout: "", stderr: "", status: 0 };
    if (op !== "get") throw new TokenFailure("invalid_request");
    return { stdout: gitCredential(input, env), stderr: "", status: 0 };
  } catch (error) {
    const code = error instanceof TokenFailure ? error.code : "token_unavailable";
    return { stdout: git ? "quit=true\n" : "", stderr: `${code}\n`, status: 1 };
  }
}

// The real paths, as egress.ts compares them: started through a symlink (an install's `current` link) it still runs.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const { stdout, stderr, status } = runTokenCli(process.argv.slice(2), process.env, readStdin, Date.now());
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = status;
}
