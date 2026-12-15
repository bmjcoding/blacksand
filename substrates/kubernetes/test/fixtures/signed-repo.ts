// A one-commit clone signed the way the owner's tree is: an SSH key made here,
// listed in the commit's own .allowed_signers, signing its genesis commit with
// ssh-keygen. `blacksand verify`'s check (src/trust) accepts it as a verified
// tree, so release tests read a manifest from a real signed commit. Git runs
// with no global or system config, so no signing program of the machine's
// (an agent, a password manager) is ever asked.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const hasSshKeygen = (() => {
  try {
    execFileSync("ssh-keygen", ["-?"], { stdio: "ignore" });
    return true;
  } catch (error) {
    // ssh-keygen -? exits non-zero but runs; only a missing binary is ENOENT.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
})();

const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && k !== "SSH_AUTH_SOCK")), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** A new clone whose one commit, signed by a fresh key its own .allowed_signers lists, holds `files`. Returns its directory. */
export function signedRepo(files: Record<string, string | Buffer>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-signed-"));
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), "bs-signer-"));
  const key = path.join(keys, "id");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "owner", "-f", key], { stdio: "ignore" });
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, ".allowed_signers"), `owner@example.com ${fs.readFileSync(`${key}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ")}\n`);
  for (const [name, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), data);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=owner", "-c", "user.email=owner@example.com", "-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${key}`, ...args], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-S", "-m", "release");
  return repo;
}
