// A watched repository: a bare mirror fetched with a read-only key, its default tip checked with Blacksand's
// commit-trust check (src/trust/) from a first commit the site's owner key signed, and the job table read from
// that verified commit only, so a branch or pull request can't change what runs, where, or with which secret. An
// unsigned repository is read as it is, and may name no secret. Nothing here runs repository code.

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { checkHistory } from "../../src/trust/check.ts";
import { isEvaluator } from "../../src/trust/evaluator.ts";
import { REGULAR, catBatch, gitEnv, localGit, objectIds, out, type Git } from "../../src/trust/git.ts";
import { signatureKind } from "../../src/trust/signers.ts";
import type { Repository } from "./config.ts";
import { ok, type Exec } from "./exec.ts";
import { matches, parseTable, type Table } from "./table.ts";

export const TABLE = "ci/jobs.json";
/** In the mirror's git directory: the last default tip that passed the check here. */
const VERIFIED = "blacksand-ci-verified";
/** Beside it: the last commit whose table could be used. */
const GOOD = "blacksand-ci-table";
const SHA = /^[0-9a-f]{40}$/;

export interface View {
  defaultRef: string;
  /** The default branch's tip now, and whether it passed the check on this pass (always false when unsigned). */
  tip: string | null;
  verified: boolean;
  /** The commit the table came from: the tip when verified (or unsigned), else the last verified tip; null when there's none. */
  tableCommit: string | null;
  table: Table | null;
  tableDigest: string | null;
  refs: Map<string, string>;
  problems: string[];
}

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Fetches `repo` into the bare mirror at `dir`, creating it the first time. `key`, `knownHosts`: files, for an SSH remote. */
export async function fetchMirror(exec: Exec, repo: Repository, dir: string, { key, knownHosts }: { key: string | null; knownHosts: string | null }): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_ALLOW_PROTOCOL: "ssh:https:file", GIT_SSH_COMMAND: "false" };
  if (key && knownHosts) {
    env.GIT_SSH_COMMAND = `ssh -F /dev/null -i ${quote(key)} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${quote(knownHosts)}`;
  }
  if (!fs.existsSync(path.join(dir, "HEAD"))) ok("git init", await exec("git", ["init", "--bare", "-q", dir], { env }));
  const specs = [`refs/heads/${repo.defaultBranch}`, ...repo.refs].map((ref) => `+${ref}:${ref}`);
  ok(`fetching ${repo.name}`, await exec("git", ["-c", "core.hooksPath=/dev/null", "-C", dir, "fetch", "--prune", "--no-tags", "--quiet", "--", repo.url, ...specs], { env, timeoutMs: 600_000 }));
}

/** Why `root` isn't signed by one of `signers` (allowed-signers lines from the site's configuration), or null when it is. */
function anchorProblem(git: Git, root: string, signers: string, dir: string): string | null {
  const raw = catBatch(git, [root])?.get(root);
  if (raw?.type !== "commit" || signatureKind(raw.bytes.toString("utf8")) !== "ssh") return `the first commit, ${root.slice(0, 10)}, isn't SSH-signed`;
  const file = path.join(dir, "blacksand-ci-owner-signers");
  fs.writeFileSync(file, `${signers.trim()}\n`, { mode: 0o600 });
  const ran = git.text(["-c", "gpg.ssh.program=ssh-keygen", "-c", `gpg.ssh.allowedSignersFile=${file}`, "log", "-1", "--no-show-signature", "--format=%G?%x00%GS", root]);
  const [status, principal] = ran.stdout.trim().split("\0");
  return ran.status === 0 && status === "G" && !isEvaluator(principal) ? null : `the first commit, ${root.slice(0, 10)}, isn't signed by an owner key in the site's configuration`;
}

/** Whether `tip` passes the commit-trust check from a first commit an owner key in `signers` signed. A pass is kept, so the next check starts there. */
export function verifyTip(git: Git, tip: string, signers: string): string | null {
  const record = path.join(git.repo, VERIFIED);
  const last = fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim() : "";
  const start = SHA.test(last) && git.text(["merge-base", "--is-ancestor", last, tip]).status === 0 ? last : null;
  const history = checkHistory(git, { tip, start });
  if (!("commits" in history)) return history.message;
  const root = out(git, ["rev-list", "--first-parent", "--max-parents=0", tip]);
  if (!root || !SHA.test(root)) return "the first commit can't be read";
  const problem = anchorProblem(git, root, signers, git.repo);
  if (problem) return problem;
  fs.writeFileSync(record, `${tip}\n`, { mode: 0o600 });
  return null;
}

/** The last default tip that passed here, or null. */
export const lastVerified = (git: Git): string | null => {
  const file = path.join(git.repo, VERIFIED);
  const sha = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  return SHA.test(sha) ? sha : null;
};

/** The repository as this pass sees it, from the mirror at `dir`. */
export function view(repo: Repository, dir: string): View {
  const git = localGit(dir);
  const defaultRef = `refs/heads/${repo.defaultBranch}`;
  const problems: string[] = [];
  const refs = new Map<string, string>();
  for (const line of (out(git, ["for-each-ref", "--format=%(objectname) %(objecttype) %(refname)"]) ?? "").split("\n")) {
    const [sha = "", type, ref = ""] = line.split(" ");
    if (type === "commit" && SHA.test(sha) && !ref.startsWith("refs/ci/") && (ref === defaultRef || repo.refs.some((pattern) => matches(pattern, ref)))) refs.set(ref, sha);
  }
  const tip = refs.get(defaultRef) ?? null;
  let verified = false;
  let tableCommit: string | null = tip;
  if (repo.signers !== null) {
    const problem = tip ? verifyTip(git, tip, repo.signers) : `${defaultRef} isn't there`;
    verified = problem === null;
    if (problem) {
      problems.push(`${repo.name}: ${defaultRef} isn't verified (${problem}); the last verified table stays, and no job gets a secret`);
      tableCommit = lastVerified(git);
    }
  }
  // The table from that commit, or, when it can't be used, the last one that could (kept in the mirror, so a restart keeps it too).
  let table: Table | null = null;
  let tableDigest: string | null = null;
  const good = path.join(dir, GOOD);
  const lastGood = fs.existsSync(good) ? fs.readFileSync(good, "utf8").trim() : "";
  for (const commit of [tableCommit, SHA.test(lastGood) && lastGood !== tableCommit ? lastGood : null]) {
    if (!commit || table) continue;
    const name = `${commit}:${TABLE}`;
    const text = objectIds(git, [name])?.get(name)?.mode === REGULAR ? out(git, ["cat-file", "blob", name]) : null;
    try {
      if (text === null) throw new Error(`${TABLE} isn't a regular file there`);
      table = parseTable(text, { signed: repo.signers !== null });
      tableDigest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
      tableCommit = commit;
      fs.writeFileSync(good, `${commit}\n`, { mode: 0o600 });
    } catch (error) {
      problems.push(`${repo.name}: the job table at ${commit.slice(0, 10)} can't be used (${error instanceof Error ? error.message : String(error)}); the last good one stays`);
    }
  }
  return { defaultRef, tip, verified, tableCommit, table, tableDigest, refs, problems };
}

/** What changed at `tip`: from the nearest first-parent ancestor with a record on the default ref, else from where it left the default tip. */
export function changedSince(dir: string, { tip, ref, defaultRef, defaultTip, recorded }: { tip: string; ref: string; defaultRef: string; defaultTip: string | null; recorded: (sha: string) => boolean }): { base: string | null; files: string[] | null } {
  const git = localGit(dir);
  let base: string | null = null;
  if (ref === defaultRef) {
    base = (out(git, ["rev-list", "--first-parent", "--max-count=100", `${tip}^`]) ?? "").split("\n").find((sha) => SHA.test(sha) && recorded(sha)) ?? null;
  } else if (defaultTip) {
    base = out(git, ["merge-base", tip, defaultTip]);
  }
  if (!base || !SHA.test(base)) return { base: null, files: null };
  const diff = git.text(["diff", "--no-renames", "--name-only", "-z", base, tip]);
  return { base, files: diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null };
}

export const onMain = (dir: string, commit: string, tip: string | null) => tip !== null && localGit(dir).text(["merge-base", "--is-ancestor", commit, tip]).status === 0; // `tip`'s history passed the trust check
/** `commit`'s tree. */
export const treeOf = (dir: string, commit: string) => out(localGit(dir), ["rev-parse", `${commit}^{tree}`]);

/** A git bundle of `commit` and its history, at `file`, for a guest to clone. */
export async function bundle(exec: Exec, dir: string, commit: string, file: string): Promise<void> {
  const ref = `refs/ci/${randomBytes(8).toString("hex")}`;
  const env = gitEnv();
  const git = (args: string[]) => exec("git", ["-c", "core.hooksPath=/dev/null", "-C", dir, ...args], { env, timeoutMs: 600_000 });
  ok("git update-ref", await git(["update-ref", ref, commit]));
  try {
    ok("git bundle", await git(["bundle", "create", "--quiet", file, ref]));
  } finally {
    await git(["update-ref", "-d", ref]);
  }
}
