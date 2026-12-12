// blacksand merge [PR|BRANCH]: land a reviewed, signed PR or branch onto main
// under your hardware YubiKey gate (wraps scripts/land-pr.ts with local defaults).
//
// Run with no arguments from a feature branch to auto-detect its open PR (or
// land the branch directly), switch to main, fast-forward main if behind
// origin, create the YubiKey-signed --no-ff merge commit, verify history, push
// via the write deploy key, and delete the merged remote and local branch
// (pass --keep-branch to keep it).

import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { isSea } from "node:sea";
import { parseArgs } from "node:util";

import { landPr } from "../../scripts/land-pr.ts";
import { remoteRefs } from "../../scripts/push-main.ts";
import { usageError, type Command } from "../../src/core/command.ts";
import { EXIT } from "../../src/core/envelope.ts";
import { localGit, out } from "../../src/trust/git.ts";
import {
  defaultGenesisRoot,
  defaultPushKey,
  defaultPushUrl,
  defaultSigningKey,
  defaultSshProgram,
  expandHome,
  findRepoRoot,
  withPushKeyEnv,
} from "./git-defaults.ts";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const short = (sha: string) => sha.slice(0, 10);

export interface MergeTarget {
  pr: number | null;
  branch: string | null;
}

/** Interprets a positional argument (`42`, `#42` -> PR number; anything else -> branch/ref). */
export function parseTarget(raw: string): MergeTarget {
  const prMatch = /^#?(\d+)$/.exec(raw.trim());
  if (prMatch) return { pr: Number(prMatch[1]), branch: null };
  return { pr: null, branch: raw.trim() };
}

/** Extracts a deletable same-repo branch name from a user-supplied branch ref, or null for SHAs / main. */
export function deletableBranchName(ref: string | null): string | null {
  if (!ref) return null;
  const trimmed = ref.trim().replace(/^refs\/heads\//, "");
  const normalized = trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
  if (!normalized || normalized === "main" || normalized === "HEAD" || SHA.test(normalized)) return null;
  return normalized;
}

interface PrInfo {
  number: number;
  state: string;
  headRefName: string | null;
  headRefOid: string | null;
  isCrossRepository: boolean;
}

/** Queries `gh pr view <selector>` for PR metadata; returns null if unavailable or not found. */
function inspectPr(repo: string, selector: string): PrInfo | null {
  const result = spawnSync("gh", ["pr", "view", selector, "--json", "number,state,headRefName,headRefOid,isCrossRepository"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout) as {
      number?: unknown;
      state?: unknown;
      headRefName?: unknown;
      headRefOid?: unknown;
      isCrossRepository?: unknown;
    };
    if (typeof parsed.number !== "number" || typeof parsed.state !== "string") return null;
    return {
      number: parsed.number,
      state: parsed.state,
      headRefName: typeof parsed.headRefName === "string" && parsed.headRefName ? parsed.headRefName : null,
      headRefOid: typeof parsed.headRefOid === "string" && SHA.test(parsed.headRefOid) ? parsed.headRefOid : null,
      isCrossRepository: parsed.isCrossRepository === true,
    };
  } catch {
    return null;
  }
}

function gitPlain(repo: string, args: readonly string[]) {
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repo, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
}

/** Fast-forwards local `main` to `url`'s `refs/heads/main` when local `main` is strictly behind. */
function fastForwardMainIfBehind(repo: string, url: string, report: (line: string) => void): string | null {
  const fetched = gitPlain(repo, ["fetch", "--quiet", "--no-tags", url, "refs/heads/main"]);
  if (fetched.status !== 0) return null;
  const localMain = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const remoteMain = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"]);
  if (!localMain || !remoteMain || localMain === remoteMain) return null;
  if (localGit(repo).text(["merge-base", "--is-ancestor", localMain, remoteMain]).status !== 0) return null;
  const ff = gitPlain(repo, ["merge", "--ff-only", "--quiet", remoteMain]);
  if (ff.status !== 0) return `couldn't fast-forward local main to ${short(remoteMain)}: ${ff.stderr.trim()}`;
  report(`fast-forwarded local main ${short(localMain)} -> ${short(remoteMain)}`);
  return null;
}

export interface CleanupOptions {
  repo: string;
  url: string | null;
  /** Exact PR/branch head SHA that was merged into main. */
  prHead: string;
  /** Same-repo branch name to delete on remote and locally (never "main"). */
  branchName: string | null;
  /** True when the PR originated from a fork (never delete a same-named branch in this repo). */
  isCrossRepository?: boolean;
  report?: (line: string) => void;
}

export interface CleanupResult {
  remoteDeleted: boolean;
  localDeleted: boolean;
  warnings: string[];
}

/**
 * Deletes a merged feature branch on the remote (guarded by `--force-with-lease`
 * against `prHead` so newer commits pushed concurrently are never lost) and
 * locally (with safe `git branch -d`, which refuses unmerged or worktree-checked-out
 * branches). Failures become non-fatal warnings since `main` already landed.
 */
export function cleanupMergedBranch({
  repo,
  url,
  prHead,
  branchName,
  isCrossRepository = false,
  report = () => {},
}: CleanupOptions): CleanupResult {
  const warnings: string[] = [];
  let remoteDeleted = false;
  let localDeleted = false;
  const safeName = deletableBranchName(branchName);
  if (!safeName || isCrossRepository) return { remoteDeleted, localDeleted, warnings };

  const remoteRef = `refs/heads/${safeName}`;
  if (url) {
    let remoteSha: string | null | undefined;
    try {
      remoteSha = remoteRefs(repo, url, [remoteRef]).get(remoteRef) ?? null;
    } catch (error) {
      warnings.push(`couldn't check remote branch ${safeName}: ${error instanceof Error ? error.message : String(error)}`);
      remoteSha = undefined;
    }

    if (remoteSha === null) {
      // Already deleted remotely (e.g. by GitHub's delete_branch_on_merge) or local-only.
      if (out(localGit(repo), ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${safeName}^{commit}`])) {
        gitPlain(repo, ["update-ref", "-d", `refs/remotes/origin/${safeName}`]);
      }
    } else if (typeof remoteSha === "string") {
      if (remoteSha !== prHead) {
        warnings.push(`kept remote branch ${safeName}: moved to ${short(remoteSha)} (merged ${short(prHead)})`);
      } else {
        const deleted = gitPlain(repo, [
          "-c", "push.followTags=false",
          "push", "--no-follow-tags", "--no-recurse-submodules",
          `--force-with-lease=${remoteRef}:${prHead}`,
          url,
          `:${remoteRef}`,
        ]);
        if (deleted.status === 0) {
          remoteDeleted = true;
          report(`deleted remote branch ${safeName}`);
          if (out(localGit(repo), ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${safeName}^{commit}`])) {
            gitPlain(repo, ["update-ref", "-d", `refs/remotes/origin/${safeName}`]);
          }
        } else {
          // GitHub's delete_branch_on_merge can delete the branch between our check and push.
          let gone = false;
          try {
            gone = !remoteRefs(repo, url, [remoteRef]).has(remoteRef);
          } catch {
            gone = false;
          }
          if (gone) {
            remoteDeleted = true;
            report(`remote branch ${safeName} already deleted`);
            if (out(localGit(repo), ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${safeName}^{commit}`])) {
              gitPlain(repo, ["update-ref", "-d", `refs/remotes/origin/${safeName}`]);
            }
          } else {
            warnings.push(`couldn't delete remote branch ${safeName}: ${deleted.stderr.trim() || deleted.stdout.trim()}`);
          }
        }
      }
    }
  }

  if (out(localGit(repo), ["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`])) {
    const deleted = gitPlain(repo, ["branch", "-d", safeName]);
    if (deleted.status === 0) {
      localDeleted = true;
      report(`deleted local branch ${safeName}`);
    } else {
      warnings.push(`couldn't delete local branch ${safeName}: ${deleted.stderr.trim() || deleted.stdout.trim()}`);
    }
  }

  return { remoteDeleted, localDeleted, warnings };
}

const USAGE =
  "blacksand merge [PR|BRANCH] [--pr N] [--branch REF] [-m|--message TEXT] [--keep-branch] [--no-push] [--no-pin-check] [--signing-key KEY] [--ssh-program BIN] [--push-key FILE] [--url URL] [--root SHA] [--repo DIR]";

export const merge: Command = {
  name: "merge",
  summary: "land a signed PR or branch onto main with your YubiKey (--no-ff, verify, push, delete branch)",
  usage: USAGE,
  async run(args, ctx) {
    if (isSea()) {
      ctx.io.err("blacksand: blacksand merge runs from a clone of the repository, not from this single binary\n");
      return EXIT.refused;
    }

    let values;
    let positionals: string[];
    try {
      ({ values, positionals } = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: {
          pr: { type: "string" },
          branch: { type: "string" },
          message: { type: "string", short: "m" },
          "keep-branch": { type: "boolean", default: false },
          "no-push": { type: "boolean", default: false },
          "no-pin-check": { type: "boolean", default: false },
          "signing-key": { type: "string" },
          "ssh-program": { type: "string" },
          "push-key": { type: "string" },
          url: { type: "string" },
          root: { type: "string" },
          repo: { type: "string" },
        },
      }));
    } catch (error) {
      return usageError(ctx, `${error instanceof Error ? error.message : String(error)}\nusage: ${USAGE}`);
    }

    if (positionals.length > 1) return usageError(ctx, `expected at most one target (PR number or branch), got ${positionals.length}\nusage: ${USAGE}`);
    if (values.pr !== undefined && values.branch !== undefined) return usageError(ctx, "specify --pr or --branch, not both");
    if (positionals.length === 1 && (values.pr !== undefined || values.branch !== undefined)) {
      return usageError(ctx, "give either a positional target or --pr/--branch, not both");
    }
    if (values.pr !== undefined && !/^\d+$/.test(values.pr)) return usageError(ctx, "--pr takes a pull request number");
    if (values.root !== undefined && !SHA.test(values.root)) return usageError(ctx, "--root takes a full commit SHA");

    let pr: number | null = values.pr !== undefined ? Number(values.pr) : null;
    let branch: string | null = values.branch ?? null;
    if (positionals[0] !== undefined) {
      ({ pr, branch } = parseTarget(positionals[0]));
    }

    const repo = values.repo ? path.resolve(expandHome(values.repo)) : findRepoRoot();
    const noPush = values["no-push"];
    const keepBranch = values["keep-branch"];
    const url = values.url ?? defaultPushUrl(repo);
    const root = values.root ?? defaultGenesisRoot(repo);
    const signingKey = values["signing-key"] ? expandHome(values["signing-key"]) : defaultSigningKey();
    const sshProgram = values["ssh-program"] ?? defaultSshProgram();
    const pushKey = values["push-key"] ? expandHome(values["push-key"]) : defaultPushKey();

    if (!noPush && !url) return usageError(ctx, "couldn't determine push URL from origin; pass --url git@github.com:OWNER/REPO.git");

    const log: string[] = [];
    const report = (line: string) => {
      log.push(line);
      if (!ctx.json) ctx.io.out(`${line}\n`);
    };

    // Refuse before touching branches if the working tree has edits.
    const dirty = out(localGit(repo), ["status", "--porcelain", "--untracked-files=all"]);
    if (dirty) {
      const msg = "working tree has uncommitted or untracked changes; commit or stash them before merging";
      if (ctx.json) ctx.io.out(`${JSON.stringify({ ok: false, problem: msg, log }, null, 2)}\n`);
      else ctx.io.err(`blacksand merge: ${msg}\n`);
      return EXIT.drift;
    }

    const currentBranch = out(localGit(repo), ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    let cleanupBranchName: string | null = null;
    let isCrossRepository = false;

    // No explicit target -> auto-detect from the current feature branch.
    if (pr === null && branch === null) {
      if (!currentBranch || currentBranch === "main") {
        return usageError(ctx, `specify a PR number or branch (or run from a feature branch)\nusage: ${USAGE}`);
      }
      const prInfo = url ? inspectPr(repo, currentBranch) : null;
      if (prInfo && prInfo.state === "OPEN") {
        const localHead = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
        if (localHead && prInfo.headRefOid && localHead !== prInfo.headRefOid) {
          const msg = `local branch ${currentBranch} (${short(localHead)}) differs from open PR #${prInfo.number} (${short(prInfo.headRefOid)}); push your branch first or pass --branch ${currentBranch}`;
          if (ctx.json) ctx.io.out(`${JSON.stringify({ ok: false, problem: msg, log }, null, 2)}\n`);
          else ctx.io.err(`blacksand merge: ${msg}\n`);
          return EXIT.drift;
        }
        pr = prInfo.number;
        cleanupBranchName = prInfo.headRefName ?? currentBranch;
        isCrossRepository = prInfo.isCrossRepository;
        report(`detected open PR #${pr} for ${currentBranch}`);
      } else {
        branch = currentBranch;
        cleanupBranchName = currentBranch;
        report(`no open PR found for ${currentBranch}; landing branch directly`);
      }
    } else if (pr !== null) {
      const prInfo = url ? inspectPr(repo, String(pr)) : null;
      if (prInfo) {
        cleanupBranchName = prInfo.headRefName;
        isCrossRepository = prInfo.isCrossRepository;
      }
    } else {
      cleanupBranchName = deletableBranchName(branch);
    }

    if (pr !== null && !url) return usageError(ctx, "--pr requires a push URL (set origin or pass --url)");

    const previousBranch = currentBranch && currentBranch !== "main" ? currentBranch : null;
    if (previousBranch) {
      report(`switching ${previousBranch} -> main`);
      const sw = gitPlain(repo, ["checkout", "--quiet", "main"]);
      if (sw.status !== 0) {
        const msg = `couldn't checkout main: ${sw.stderr.trim() || sw.stdout.trim()}`;
        if (ctx.json) ctx.io.out(`${JSON.stringify({ ok: false, problem: msg, log }, null, 2)}\n`);
        else ctx.io.err(`blacksand merge: ${msg}\n`);
        return EXIT.drift;
      }
    }

    const restoreBranch = () => {
      if (previousBranch) gitPlain(repo, ["checkout", "--quiet", previousBranch]);
    };

    let cleanup: CleanupResult = { remoteDeleted: false, localDeleted: false, warnings: [] };
    const result = await withPushKeyEnv(pushKey, async () => {
      if (url) {
        const ffProblem = fastForwardMainIfBehind(repo, url, report);
        if (ffProblem) {
          return { landed: false, pushed: false, base: null, prHead: null, mergeCommit: null, problem: ffProblem };
        }
      }
      const landed = await landPr({
        repo,
        url,
        root,
        pr,
        branch,
        signingKey,
        sshProgram,
        message: values.message ?? null,
        noPush,
        ...(values["no-pin-check"] ? { pinCheck: null } : {}),
        report,
      });
      if (landed.landed && landed.pushed && !landed.problem && !keepBranch && landed.prHead) {
        cleanup = cleanupMergedBranch({
          repo,
          url,
          prHead: landed.prHead,
          branchName: cleanupBranchName,
          isCrossRepository,
          report,
        });
      }
      return landed;
    });

    if (!result.landed) restoreBranch();

    if (ctx.json) {
      ctx.io.out(`${JSON.stringify({ ok: !result.problem, ...result, cleanup, log }, null, 2)}\n`);
      return result.problem ? EXIT.drift : EXIT.ok;
    }

    for (const warning of cleanup.warnings) ctx.io.err(`blacksand merge: warning: ${warning}\n`);

    if (result.problem) {
      ctx.io.err(`blacksand merge: ${result.problem}\n`);
      return EXIT.drift;
    }

    ctx.io.out(
      `landed ${short(result.prHead ?? "")} onto main as ${short(result.mergeCommit ?? "")}${result.pushed ? ` and pushed to ${url}` : " (local only)"}\n`,
    );
    return EXIT.ok;
  },
};
