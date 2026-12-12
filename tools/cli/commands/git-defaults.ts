// Shared repository and maintainer defaults for `blacksand merge` and `blacksand push`.
// Zero side effects at import time: everything is resolved only when a command runs.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { GENESIS_ROOT } from "../../../scripts/land-pr.ts";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const HOMEBREW_SSH_KEYGEN = "/opt/homebrew/bin/ssh-keygen";

/** The clone that owns this CLI (three folders above tools/cli/commands/git-defaults.ts). */
export function cloneRoot(): string {
  return import.meta.url.startsWith("file:")
    ? path.resolve(fileURLToPath(new URL("../../..", import.meta.url)))
    : process.cwd();
}

/** Expands a leading `~` or `~/` to `home`. */
export function expandHome(value: string, home = os.homedir()): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/**
 * Normalizes a GitHub HTTPS or SSH remote URL into the exact SSH push URL
 * (`git@github.com:OWNER/REPO.git`) accepted by scripts/push-main.ts, or
 * preserves an absolute local path (mirror). Returns null for anything else.
 */
export function normalizePushUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) return trimmed;
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(trimmed);
  return match ? `git@github.com:${match[1]}.git` : null;
}

/** Top-level git repository containing `cwd`, falling back to this Blacksand clone. */
export function findRepoRoot(cwd = process.cwd()): string {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const top = result.status === 0 ? result.stdout.trim() : "";
  return top || cloneRoot();
}

/** Default SSH push URL derived from `origin` in `repo`. */
export function defaultPushUrl(repo: string): string | null {
  const result = spawnSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  return normalizePushUrl(result.stdout);
}

/** Single genesis root commit of `repo`, falling back to Blacksand's pinned genesis SHA. */
export function defaultGenesisRoot(repo: string): string {
  const result = spawnSync("git", ["-C", repo, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8" });
  if (result.status !== 0) return GENESIS_ROOT;
  const roots = result.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  return roots.length === 1 && SHA.test(roots[0]!) ? roots[0]! : GENESIS_ROOT;
}

/** Maintainer hardware YubiKey handle: $BLACKSAND_MAINTAINER_KEY, else ~/.ssh/blacksand-maintainer if present. */
export function defaultSigningKey(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): string | null {
  const fromEnv = env.BLACKSAND_MAINTAINER_KEY?.trim();
  if (fromEnv) return expandHome(fromEnv, home);
  const candidate = path.join(home, ".ssh", "blacksand-maintainer");
  return exists(candidate) ? candidate : null;
}

/** FIDO2-capable ssh-keygen: $BLACKSAND_SSH_PROGRAM, else Homebrew's on macOS (Apple's lacks sk support). */
export function defaultSshProgram(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const fromEnv = env.BLACKSAND_SSH_PROGRAM?.trim();
  if (fromEnv) return fromEnv;
  if (platform === "darwin" && exists(HOMEBREW_SSH_KEYGEN)) return HOMEBREW_SSH_KEYGEN;
  return "ssh-keygen";
}

/** Write deploy public key for 1Password SSH agent selection: $BLACKSAND_PUSH_KEY, else ~/.ssh/blacksand-release-push.pub if present. */
export function defaultPushKey(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): string | null {
  const fromEnv = env.BLACKSAND_PUSH_KEY?.trim();
  if (fromEnv) return expandHome(fromEnv, home);
  const candidate = path.join(home, ".ssh", "blacksand-release-push.pub");
  return exists(candidate) ? candidate : null;
}

/** Single-quotes a value for POSIX sh (used inside GIT_SSH_COMMAND). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Runs `fn` with `GIT_SSH_COMMAND` pinned to `pushKey` (`-i <key> -o IdentitiesOnly=yes`)
 * when the caller didn't already set `GIT_SSH_COMMAND` and `pushKey` exists on disk.
 */
export async function withPushKeyEnv<T>(
  pushKey: string | null,
  fn: () => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = fs.existsSync,
): Promise<T> {
  if (env.GIT_SSH_COMMAND || !pushKey || !exists(pushKey)) return fn();
  env.GIT_SSH_COMMAND = `ssh -i ${shellQuote(pushKey)} -o IdentitiesOnly=yes`;
  try {
    return await fn();
  } finally {
    delete env.GIT_SSH_COMMAND;
  }
}
