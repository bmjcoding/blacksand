// blacksand merge [PR|BRANCH]: land a reviewed, signed PR or branch onto main
// under your hardware YubiKey gate (wraps scripts/land-pr.ts with local defaults).
//
// Run with no arguments from a feature branch to auto-detect its open PR (or
// land the branch directly). The YubiKey-signed --no-ff merge commit is made in
// a temporary worktree at the remote's main, verified, and pushed via the write
// deploy key; your checkout, its branch, its files and your local main are left
// as they are. Then the merged remote and local branch are deleted (pass
// --keep-branch to keep them). With no terminal, pass --pin-file FILE.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isSea } from "node:sea";
import { parseArgs } from "node:util";

import { TOUCH, landGit, landPr, localPath, looseOption, pinFileProblem, programPath, signingKeyPath, signingProblem } from "../../scripts/land-pr.ts";
import { remoteRefs } from "../../scripts/push-main.ts";
import { usageError, type Command, type Context } from "../../src/core/command.ts";
import { EXIT } from "../../src/core/envelope.ts";
import { localGit, out, type Git } from "../../src/trust/git.ts";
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

/** Extracts a deletable same-repo branch name from a user-supplied branch ref, or null for SHAs, main, or a name git would read as an option. */
export function deletableBranchName(ref: string | null): string | null {
  if (!ref) return null;
  const trimmed = ref.trim().replace(/^refs\/heads\//, "");
  const normalized = trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
  if (!normalized || normalized.startsWith("-") || normalized === "main" || normalized === "HEAD" || SHA.test(normalized)) return null;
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
  const result = spawnSync("gh", ["pr", "view", "--json", "number,state,headRefName,headRefOid,isCrossRepository", "--", selector], {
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

/**
 * Why `name` can't be deleted because a worktree uses it, or null: checked out, the branch of a
 * paused rebase (rebase-merge/ or rebase-apply/ head-name), the branch a bisect started from
 * (BISECT_START), or the worktrees can't be read at all.
 */
export function branchInUse(git: Git, name: string): string | null {
  const ref = `refs/heads/${name}`;
  const listed = git.text(["worktree", "list", "--porcelain"]);
  if (listed.status !== 0) return "the worktrees using it couldn't be listed";
  if (listed.stdout.split("\n").includes(`branch ${ref}`)) return "a worktree has it checked out";
  const common = out(git, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) return "the repository's git folder couldn't be found";
  let linked: string[];
  try {
    linked = fs.readdirSync(path.join(common, "worktrees")).map((id) => path.join(common, "worktrees", id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "the worktrees using it couldn't be read";
    linked = [];
  }
  for (const admin of [common, ...linked]) {
    for (const [file, what] of [["rebase-merge/head-name", "a paused rebase"], ["rebase-apply/head-name", "a paused rebase"], ["BISECT_START", "a bisect"]] as const) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(admin, file), "utf8").trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return `${path.join(admin, file)} couldn't be read`;
      }
      if (text === ref || text === name) return `${what} in a worktree uses it`;
    }
  }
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
 * locally (only when its tip is in `prHead`, no worktree has it checked out, and
 * it's still at the tip inspected). Failures become non-fatal warnings since
 * `main` already landed.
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

  const git = localGit(repo);
  const remoteRef = `refs/heads/${safeName}`;
  const tracking = `refs/remotes/origin/${safeName}`;
  // Deleted only if it's still what it was before the remote branch was deleted.
  const trackedAt = out(git, ["rev-parse", "--verify", "--quiet", tracking]);
  const dropTracking = () => {
    if (trackedAt) landGit(repo, ["update-ref", "-d", tracking, trackedAt]);
  };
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
      dropTracking();
    } else if (typeof remoteSha === "string") {
      if (remoteSha !== prHead) {
        warnings.push(`kept remote branch ${safeName}: moved to ${short(remoteSha)} (merged ${short(prHead)})`);
      } else {
        const deleted = landGit(repo, [
          "-c", "push.followTags=false",
          "push", "--no-follow-tags", "--no-recurse-submodules",
          `--force-with-lease=${remoteRef}:${prHead}`,
          url,
          `:${remoteRef}`,
        ]);
        // GitHub's delete_branch_on_merge can delete the branch between our check and push.
        let gone = deleted.status === 0;
        if (!gone) {
          try {
            gone = !remoteRefs(repo, url, [remoteRef]).has(remoteRef);
          } catch {
            gone = false;
          }
        }
        if (gone) {
          remoteDeleted = true;
          report(deleted.status === 0 ? `deleted remote branch ${safeName}` : `remote branch ${safeName} already deleted`);
          dropTracking();
        } else {
          warnings.push(`couldn't delete remote branch ${safeName}: ${deleted.stderr.trim() || deleted.stdout.trim()}`);
        }
      }
    }
  }

  // Merged means the local tip is in what landed (not `git branch -d`, which judges by this
  // checkout's HEAD, and landing doesn't move that). A branch any worktree uses is kept, and so is
  // one whose use can't be read; the deletion is against the tip inspected, so one that moved is kept.
  const localTip = out(git, ["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`]);
  if (localTip) {
    const inUse = branchInUse(git, safeName);
    if (git.text(["merge-base", "--is-ancestor", localTip, prHead]).status !== 0) {
      warnings.push(`kept local branch ${safeName}: ${short(localTip)} has commits that didn't land`);
    } else if (inUse) {
      warnings.push(`kept local branch ${safeName}: ${inUse} (when it's free: git branch -d ${safeName})`);
    } else {
      const deleted = landGit(repo, ["update-ref", "-d", remoteRef, localTip]);
      if (deleted.status === 0) {
        localDeleted = true;
        // Its tracking settings go with it, as `git branch -d` does; a branch with none has no section.
        landGit(repo, ["config", "--remove-section", `branch.${safeName}`]);
        report(`deleted local branch ${safeName}`);
      } else {
        warnings.push(`kept local branch ${safeName}: ${deleted.stderr.trim() || "it moved while it was checked"}`);
      }
    }
  }

  return { remoteDeleted, localDeleted, warnings };
}

const USAGE =
  "blacksand merge [PR|BRANCH] [--pr N] [--branch REF] [-m|--message TEXT] [--pin-file FILE] [--keep-branch] [--no-push] [--no-pin-check] [--signing-key KEY] [--ssh-program BIN] [--push-key FILE] [--url URL] [--root SHA] [--repo DIR]";

const OPTIONS = {
  pr: { type: "string" },
  branch: { type: "string" },
  message: { type: "string", short: "m" },
  "pin-file": { type: "string" },
  "keep-branch": { type: "boolean", default: false },
  "no-push": { type: "boolean", default: false },
  "no-pin-check": { type: "boolean", default: false },
  "signing-key": { type: "string" },
  "ssh-program": { type: "string" },
  "push-key": { type: "string" },
  url: { type: "string" },
  root: { type: "string" },
  repo: { type: "string" },
} as const;

export const merge: Command = {
  name: "merge",
  summary: "land a signed PR or branch onto main with your YubiKey (--no-ff, verify, push, delete branch)",
  usage: USAGE,
  async run(args, ctx) {
    if (isSea()) {
      ctx.io.err("blacksand: blacksand merge runs from a clone of the repository, not from this single binary\n");
      return EXIT.refused;
    }

    // A PIN file that passes its checks is one-use: deleted however this ends, even on a command line that
    // doesn't parse (read leniently for that; landPr deletes it too, right after signing). One that fails
    // the checks is never touched.
    const named = looseOption(args, OPTIONS, "pin-file");
    const pinFile = named !== null ? localPath(named) : null;
    const checkedPin = pinFile !== null && pinFileProblem(pinFile) === null;
    try {
      let parsed;
      try {
        parsed = parseArgs({ args: [...args], allowPositionals: true, options: OPTIONS });
      } catch (error) {
        return usageError(ctx, `${error instanceof Error ? error.message : String(error)}\nusage: ${USAGE}`);
      }
      return await mergeCommand(parsed.values, parsed.positionals, pinFile, ctx);
    } finally {
      if (checkedPin) fs.rmSync(pinFile, { force: true });
    }
  },
};

type MergeValues = {
  pr?: string;
  branch?: string;
  message?: string;
  "keep-branch"?: boolean;
  "no-push"?: boolean;
  "no-pin-check"?: boolean;
  "signing-key"?: string;
  "ssh-program"?: string;
  "push-key"?: string;
  url?: string;
  root?: string;
  repo?: string;
};

async function mergeCommand(values: MergeValues, positionals: string[], pinFile: string | null, ctx: Context): Promise<number> {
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
  const noPush = values["no-push"] === true;
  const keepBranch = values["keep-branch"] === true;
  const url = values.url ?? defaultPushUrl(repo);
  const root = values.root ?? defaultGenesisRoot(repo);
  // Paths resolved once, here: git signs and pushes from the temporary worktree, another directory.
  const signingKey = signingKeyPath(values["signing-key"] ?? defaultSigningKey());
  const sshProgram = programPath(values["ssh-program"] ?? defaultSshProgram());
  const givenPushKey = values["push-key"] ?? defaultPushKey();
  const pushKey = givenPushKey === null ? null : localPath(givenPushKey);

  if (!noPush && !url) return usageError(ctx, "couldn't determine push URL from origin; pass --url git@github.com:OWNER/REPO.git");

  const log: string[] = [];
  const report = (line: string) => {
    log.push(line);
    if (!ctx.json) ctx.io.out(`${line}\n`);
    else if (line === TOUCH) ctx.io.err(`${line}\n`);
  };
  const refuse = (msg: string, code: number) => {
    if (ctx.json) ctx.io.out(`${JSON.stringify({ ok: false, problem: msg, log }, null, 2)}\n`);
    else ctx.io.err(`blacksand merge: ${msg}\n`);
    return code;
  };

  // Before any network call: a PIN file that fails its checks, or a YubiKey with no terminal and no PIN file.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const cannotSign = signingProblem({ signingKey, pinFile, interactive });
  if (cannotSign) return refuse(cannotSign, EXIT.refused);

  const currentBranch = out(localGit(repo), ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  let cleanupBranchName: string | null = null;
  let isCrossRepository = false;
  let expectPrHead: string | null = null;

  // No explicit target -> auto-detect from the current feature branch.
  if (pr === null && branch === null) {
    if (!currentBranch || currentBranch === "main") {
      return usageError(ctx, `specify a PR number or branch (or run from a feature branch)\nusage: ${USAGE}`);
    }
    const prInfo = url ? inspectPr(repo, currentBranch) : null;
    if (prInfo && prInfo.state === "OPEN") {
      const localHead = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      if (localHead && prInfo.headRefOid && localHead !== prInfo.headRefOid) {
        return refuse(`local branch ${currentBranch} (${short(localHead)}) differs from open PR #${prInfo.number} (${short(prInfo.headRefOid)}); push your branch first or pass --branch ${currentBranch}`, EXIT.drift);
      }
      pr = prInfo.number;
      // The head checked here is the one that lands: a PR that moves after this check is refused.
      expectPrHead = localHead;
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

  let cleanup: CleanupResult = { remoteDeleted: false, localDeleted: false, warnings: [] };
  const result = await withPushKeyEnv(pushKey, async () => {
    const landed = await landPr({
      repo,
      url,
      root,
      pr,
      branch,
      expectPrHead,
      signingKey,
      sshProgram,
      message: values.message ?? null,
      noPush,
      interactive,
      pinFile,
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
    result.pushed
      ? `landed ${short(result.prHead ?? "")} onto main as ${short(result.mergeCommit ?? "")} and pushed to ${url}; your local main is unchanged (git pull where it's checked out)\n`
      : `signed and checked merge ${result.mergeCommit} of ${short(result.prHead ?? "")}; not pushed (--no-push), and no ref points at it\n`,
  );
  return EXIT.ok;
}
