// Test fixtures for CI: throwaway folders, SSH keys, signed git repositories
// and ustar archives. Every value is synthetic.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const made: string[] = [];

/** A new folder, removed by `cleanup`. */
export function scratch(name = "ci"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `blacksand-${name}-`)));
  made.push(dir);
  return dir;
}

export function cleanup() {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

/** git with no configuration but its own, and no environment that steers it. */
export const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: os.tmpdir(),
  LANG: "C",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export function git(cwd: string, args: string[], input?: string): string {
  const ran = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: GIT_ENV, encoding: "utf8", timeout: 30_000, ...(input === undefined ? {} : { input }) });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr ?? ran.error}`);
  return ran.stdout.trim();
}

export interface Key {
  private: string;
  public: string;
}

/** A new ed25519 key pair in `dir`. */
export function key(dir: string, name: string): Key {
  const file = path.join(dir, name);
  const ran = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", file], { encoding: "utf8", timeout: 30_000 });
  if (ran.status !== 0) throw new Error(ran.stderr);
  return { private: file, public: fs.readFileSync(`${file}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ") };
}

export const signersLine = (principal: string, of: Key) => `${principal} namespaces="git" ${of.public}`;

/** A repository at `dir` whose commits are signed (or, with no key, not), on branch main. */
export function repository(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  return {
    dir,
    /** Writes `files` (null removes one) and commits them on the current branch, signed by `by` unless it's null. */
    commit(files: Record<string, string | null>, by: Key | null, message = "change"): string {
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(dir, name);
        if (text === null) fs.rmSync(file, { force: true });
        else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, text);
        }
      }
      git(dir, ["add", "-A"]);
      const sign = by ? ["-c", "gpg.format=ssh", "-c", `user.signingkey=${by.private}`, "commit", "-q", "-S"] : ["commit", "-q", "--no-gpg-sign"];
      git(dir, [...sign, "--allow-empty", "-m", message]);
      return git(dir, ["rev-parse", "HEAD"]);
    },
    branch: (name: string) => git(dir, ["checkout", "-q", "-B", name]),
    head: () => git(dir, ["rev-parse", "HEAD"]),
  };
}

/** A ustar archive of `files` (name -> text; a name ending in / is a folder). */
export function ustar(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    const body = Buffer.from(name.endsWith("/") ? "" : text);
    header.write(name, 0, 100);
    header.write("0000644\0", 100);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write(name.endsWith("/") ? "5" : "0", 156);
    header.write("ustar\u000000", 257);
    header.fill(" ", 148, 156);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

/**
 * A self-signed certificate and key for 127.0.0.1, made by openssl in `dir`, for an HTTPS server a test runs:
 * synthetic, made fresh each time, and trusted only where a test says so.
 */
export function selfSigned(dir: string): { cert: string; key: string; certFile: string } {
  const [keyFile, certFile] = [path.join(dir, "tls-key.pem"), path.join(dir, "tls-cert.pem")];
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", certFile], { encoding: "utf8", timeout: 30_000 });
  if (made.status !== 0) throw new Error(`openssl couldn't make a certificate: ${made.stderr ?? made.error}`);
  return { cert: fs.readFileSync(certFile, "utf8"), key: fs.readFileSync(keyFile, "utf8"), certFile };
}
