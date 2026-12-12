// node scripts/check-dco.ts [--repo DIR] <base> <head>
//
// Every commit a pull request adds (base..head, merge commits included: a
// merge's conflict resolution is the contributor's work too) carries a
// Developer Certificate of Origin sign-off (https://developercertificate.org):
// a `Signed-off-by: Name <email>` trailer, as git's own trailer parser reads
// the message's last paragraph, whose email is the commit's author's. A
// matching line elsewhere in the message isn't a trailer and doesn't count.
//
// ci.yml runs the base's copy of this script on the pull request's commits
// (--repo), so a pull request can't change the checker that judges it. The
// maintainer runs it again from a trusted checkout before landing a change
// (CONTRIBUTING.md), which also covers a pull request that edits ci.yml.

import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface PullCommit {
  sha: string;
  /** The author's email, as git records it. */
  email: string;
  /** The Signed-off-by trailers' values, as `git interpret-trailers --parse` reads them. */
  signOffs: string[];
}

const git = (repo: string, args: readonly string[], input?: string) =>
  spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, ...(input === undefined ? {} : { input }) });

/** The Signed-off-by values among a message's trailers, by git's own parser (its last paragraph only). */
export function signOffsOf(repo: string, message: string): string[] {
  const parsed = git(repo, ["interpret-trailers", "--parse", "--no-divider"], message);
  if (parsed.status !== 0) throw new Error(`git interpret-trailers failed: ${parsed.stderr.trim()}`);
  return parsed.stdout
    .split("\n")
    .map((line) => /^signed-off-by:\s*(.*)$/i.exec(line)?.[1]?.trim())
    .filter((value): value is string => Boolean(value));
}

/** Why `commit` has no sign-off by its author, or null when it has one. */
export function signOffProblem({ sha, email, signOffs }: PullCommit): string | null {
  const people = signOffs.map((value) => /^(.*\S)\s*<([^<>\s]+)>$/.exec(value)).filter((match) => match !== null);
  if (!people.length) return `${sha.slice(0, 10)} has no Signed-off-by trailer (commit with git commit -s)`;
  if (!people.some((match) => match[2]!.toLowerCase() === email.trim().toLowerCase())) {
    return `${sha.slice(0, 10)} is signed off by ${people.map((match) => match[2]).join(", ")}, not by its author ${email}`;
  }
  return null;
}

/** Every commit `head` adds over `base`, merges included, in `repo`. */
export function pullCommits(repo: string, base: string, head: string): PullCommit[] {
  const listed = git(repo, ["rev-list", "--reverse", `${base}..${head}`]);
  if (listed.status !== 0) throw new Error(`git rev-list ${base}..${head} failed: ${listed.stderr.trim()}`);
  return listed.stdout.split("\n").filter(Boolean).map((sha) => {
    const shown = git(repo, ["show", "-s", "--format=%ae%x00%B", sha]);
    if (shown.status !== 0) throw new Error(`git show ${sha} failed: ${shown.stderr.trim()}`);
    const at = shown.stdout.indexOf("\0");
    return { sha, email: shown.stdout.slice(0, at), signOffs: signOffsOf(repo, shown.stdout.slice(at + 1)) };
  });
}

if (import.meta.url.startsWith("file:") && process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const repo = args[0] === "--repo" ? path.resolve(args[1] ?? ".") : process.cwd();
  const [base, head] = args[0] === "--repo" ? args.slice(2) : args;
  if (!base || !head) {
    console.error("usage: node scripts/check-dco.ts [--repo DIR] <base> <head>");
    process.exit(2);
  }
  const commits = pullCommits(repo, base, head);
  const problems = commits.map(signOffProblem).filter((problem) => problem !== null);
  for (const problem of problems) console.error(`::error::${problem}`);
  console.log(problems.length ? `${problems.length} of ${commits.length} commit(s) lack their author's sign-off (CONTRIBUTING.md, "Commits and sign-off")` : `all ${commits.length} commit(s) are signed off by their authors`);
  process.exit(problems.length ? 1 : 0);
}
