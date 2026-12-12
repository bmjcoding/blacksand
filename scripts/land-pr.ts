// node scripts/land-pr.ts (--pr N | --branch REF) [--repo DIR] [--url URL] [--root <sha>]
//                         [--signing-key KEY] [--ssh-program BIN] [--message TEXT]
//                         [--no-push] [--no-pin-check]
//
// Option A trunk-based PR landing under a hardware-YubiKey final gate:
//   1. Pins base B (remote refs/heads/main when pushing, or local main with --no-push)
//      and PR head H (--pr fetches refs/pull/<N>/head from --url; --branch resolves REF).
//   2. Requires a clean working tree on `main` at B, and requires B to be an ancestor of H
//      (clean fast-forwardable PR base, so the merge introduces zero conflict resolution).
//   3. Verifies every commit in B..H:
//        - carries a commit signature (not unsigned, %G? != N);
//        - carries its author's DCO Signed-off-by trailer (scripts/check-dco.ts);
//        - is NOT signed by a hardware key in .allowed_signers (two-key custody).
//   4. Runs `git merge --no-ff --no-commit H`, then asserts `git diff --quiet H`
//      (mechanically blocking evil merges: the merged tree equals H byte for byte).
//   5. Commits the merge signed with the hardware YubiKey (`-c gpg.format=ssh
//      -c gpg.ssh.program=ssh-keygen -c user.signingkey=... -S`), immediately verifies
//      the result via `verifyHistory` (rolling back `HEAD` to B on any mismatch so an
//      accidental 1Password signature can never remain on `main`), and pushes exact
//      `<mergeSha>:refs/heads/main` through `pushMain`. GitHub marks the PR Merged.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { REGULAR, catBatch, localGit, objectIds, out } from "../src/trust/git.ts";
import { pullCommits, signOffProblem } from "./check-dco.ts";
import { pushMain, remoteRefs, signerOf, urlProblem } from "./push-main.ts";
import { trustedPinCheck, verifyHistory, type PinCheck } from "./verify-history.ts";

export const GENESIS_ROOT = "0671895645102e3ae5ff9d64437fbe0f8ea1a6e7";
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const short = (sha: string) => sha.slice(0, 10);

export interface LandPrOptions {
  repo: string;
  /** Destination URL (required unless noPush is true). */
  url?: string | null;
  /** Genesis root SHA for verifyHistory. */
  root?: string;
  /** Pull request number (fetches refs/pull/<pr>/head from url). Mutually exclusive with branch. */
  pr?: number | null;
  /** Branch or commit ref to land. Mutually exclusive with pr. */
  branch?: string | null;
  /** Maintainer YubiKey SSH signing key path or literal public key (overrides git's day-to-day key). */
  signingKey?: string | null;
  /** SSH signing program (defaults to ssh-keygen so 1Password's op-ssh-sign does not intercept YubiKey signing). */
  sshProgram?: string;
  /** Merge commit message override. */
  message?: string | null;
  /** Create and verify the local signed merge commit on main, without pushing. */
  noPush?: boolean;
  /** Inherit stdio during `git commit -S` so hardware YubiKey PIN/touch prompts appear interactively. */
  interactive?: boolean;
  pinCheck?: PinCheck | null;
  report?: (line: string) => void;
}

export interface LandPrResult {
  landed: boolean;
  pushed: boolean;
  base: string | null;
  prHead: string | null;
  mergeCommit: string | null;
  problem: string | null;
}

function gitRun(repo: string, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repo, ...args], {
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, ...extraEnv },
  });
}

function gitRunInherit(repo: string, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repo, ...args], {
    stdio: "inherit",
    timeout: 600_000,
    env: { ...process.env, ...extraEnv },
  });
}

function writeSignersTemp(repo: string, commit: string, dir: string): string | null {
  const git = localGit(repo);
  const name = `${commit}:.allowed_signers`;
  const listed = objectIds(git, [name])?.get(name);
  const blob = listed?.mode === REGULAR ? catBatch(git, [listed.id])?.get(listed.id) : undefined;
  if (blob?.type !== "blob") return null;
  const file = path.join(dir, "allowed_signers");
  fs.writeFileSync(file, blob.bytes, { mode: 0o600 });
  return file;
}

/**
 * Checks every commit in `base..prHead`:
 *   - at least one commit;
 *   - every commit has a cryptographic signature (`%G? != N`);
 *   - every commit passes DCO (`Signed-off-by` matching author);
 *   - no commit was signed by a hardware key in `base:.allowed_signers` (two-key custody).
 */
export function checkPullBranch(repo: string, base: string, prHead: string): string[] {
  const problems: string[] = [];
  const git = localGit(repo);
  const listed = git.text(["rev-list", "--reverse", `${base}..${prHead}`]);
  if (listed.status !== 0) return [`couldn't inspect commits in ${short(base)}..${short(prHead)}: ${listed.stderr.trim()}`];
  const shas = listed.stdout.split("\n").filter(Boolean);
  if (!shas.length) return [`${short(prHead)} adds no commits over ${short(base)}`];

  const objects = catBatch(git, shas);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-land-"));
  try {
    const signers = writeSignersTemp(repo, base, dir);
    for (const sha of shas) {
      const raw = objects?.get(sha)?.bytes.toString("utf8") ?? "";
      const headers = raw.slice(0, raw.indexOf("\n\n"));
      const hasSig = headers.split("\n").some((line) => line.startsWith("gpgsig "));
      if (!hasSig) {
        problems.push(`${short(sha)} is unsigned (all PR commits must be signed)`);
        continue;
      }
      if (signers) {
        const hw = signerOf(repo, "commit", sha, signers);
        if (hw) {
          problems.push(`${short(sha)} is signed with hardware key ${hw.principal} (${hw.fingerprint}) from .allowed_signers; PR branch commits must use a separate day-to-day key`);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  for (const commit of pullCommits(repo, base, prHead)) {
    const dco = signOffProblem(commit);
    if (dco) problems.push(dco);
  }
  return problems;
}

/** Lands a reviewed PR branch onto local `main` via a YubiKey-signed `--no-ff` merge commit, verifies it, and pushes. */
export async function landPr({
  repo,
  url = null,
  root = GENESIS_ROOT,
  pr = null,
  branch = null,
  signingKey = process.env.BLACKSAND_MAINTAINER_KEY ?? null,
  sshProgram = "ssh-keygen",
  message = null,
  noPush = false,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  pinCheck = trustedPinCheck(),
  report = () => {},
}: LandPrOptions): Promise<LandPrResult> {
  const fail = (problem: string, extra: Partial<LandPrResult> = {}): LandPrResult => ({
    landed: false,
    pushed: false,
    base: null,
    prHead: null,
    mergeCommit: null,
    ...extra,
    problem,
  });

  if ((pr === null) === (branch === null)) return fail("specify exactly one of --pr <number> or --branch <ref>");
  if (!noPush && !url) return fail("--url is required unless --no-push is set");
  if (pr !== null && !url) return fail("--pr requires --url to fetch refs/pull/<N>/head");

  if (url) {
    const unreachable = urlProblem(repo, url);
    if (unreachable) return fail(unreachable);
  }

  // 1. Clean working tree on local `main`.
  const currentBranch = out(localGit(repo), ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (currentBranch !== "main") return fail(`checkout main before landing a PR (currently on ${currentBranch ?? "detached HEAD"})`);
  const dirty = out(localGit(repo), ["status", "--porcelain", "--untracked-files=all"]);
  if (dirty) return fail("working tree has uncommitted or untracked changes; clean it before landing a PR");

  const localMain = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"]);
  if (!localMain) return fail("local repository has no main commit");

  let base = localMain;
  if (url) {
    let refs;
    try {
      refs = remoteRefs(repo, url, ["refs/heads/main"]);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    const remoteMain = refs.get("refs/heads/main") ?? null;
    if (!remoteMain) return fail(`${url} has no refs/heads/main`);
    if (remoteMain !== localMain) {
      return fail(`local main (${short(localMain)}) differs from ${url}'s main (${short(remoteMain)}); sync main first`);
    }
    base = remoteMain;
  }

  // 2. Pin PR head H.
  let prHead: string | null = null;
  let label = branch ?? "";
  if (pr !== null) {
    label = `PR #${pr}`;
    const fetched = gitRun(repo, ["fetch", "--quiet", "--no-tags", url!, `refs/pull/${pr}/head`]);
    if (fetched.status !== 0) return fail(`couldn't fetch refs/pull/${pr}/head from ${url}: ${fetched.stderr.trim()}`, { base });
    prHead = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"]);
  } else {
    prHead = out(localGit(repo), ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]);
  }
  if (!prHead) return fail(`couldn't resolve ${label} to a commit`, { base });

  // 3. Require clean base ancestry (B ancestor of H, B != H).
  if (prHead === base) return fail(`${label} (${short(prHead)}) is already at main (${short(base)})`, { base, prHead });
  if (localGit(repo).text(["merge-base", "--is-ancestor", base, prHead]).status !== 0) {
    return fail(`${label} (${short(prHead)}) is not based on current main (${short(base)}); rebase or update the PR branch first`, { base, prHead });
  }

  // 4. Verify every commit in B..H (signed, DCO, two-key custody).
  report(`checking commits in ${short(base)}..${short(prHead)} (${label})`);
  const branchProblems = checkPullBranch(repo, base, prHead);
  if (branchProblems.length) {
    return fail(`PR branch check failed:\n  - ${branchProblems.join("\n  - ")}`, { base, prHead });
  }

  // 5. Merge --no-ff --no-commit and mechanically assert zero diff against H (no evil merges).
  const merge = gitRun(repo, ["merge", "--no-ff", "--no-commit", prHead]);
  if (merge.status !== 0) {
    gitRun(repo, ["merge", "--abort"]);
    return fail(`merge failed (conflicts?): ${merge.stderr.trim() || merge.stdout.trim()}`, { base, prHead });
  }
  const treeDiff = gitRun(repo, ["diff", "--quiet", "--cached", prHead]);
  const wtDiff = gitRun(repo, ["diff", "--quiet", prHead]);
  if (treeDiff.status !== 0 || wtDiff.status !== 0) {
    gitRun(repo, ["merge", "--abort"]);
    return fail(`merged tree differs from PR head ${short(prHead)} (evil-merge guard tripped); aborted`, { base, prHead });
  }

  // 6. Commit with hardware YubiKey signature.
  const commitMessage = message ?? (pr !== null ? `Merge pull request #${pr} (${short(prHead)})` : `Merge branch '${branch}' (${short(prHead)})`);
  const signArgs = [
    "-c", "gpg.format=ssh",
    "-c", `gpg.ssh.program=${sshProgram}`,
    ...(signingKey ? ["-c", `user.signingkey=${signingKey}`] : []),
    "commit", "-S", "-m", commitMessage,
  ];
  report(`signing merge commit on main (${signingKey ? `key: ${signingKey}` : "configured git signing key"})`);
  const committed = interactive ? gitRunInherit(repo, signArgs) : gitRun(repo, signArgs);
  if (committed.status !== 0) {
    gitRun(repo, ["merge", "--abort"]);
    const detail = (typeof committed.stderr === "string" ? committed.stderr.trim() : "")
      || (typeof committed.stdout === "string" ? committed.stdout.trim() : "")
      || `git exited ${committed.status ?? "with signal"}`;
    return fail(`signing merge commit failed: ${detail}`, { base, prHead });
  }

  const mergeCommit = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!mergeCommit) {
    gitRun(repo, ["reset", "--hard", base]);
    return fail("merge commit could not be read back; rolled back main", { base, prHead });
  }

  // 7. Verify the resulting first-parent history with verifyHistory BEFORE pushing (rolls back if wrong key signed it!).
  const checked = await verifyHistory({ repo, root, expectHead: mergeCommit, since: base, pinCheck: noPush ? pinCheck : null });
  for (const check of checked.checks) report(`${check.ok ? "ok  " : "FAIL"} ${check.id}: ${check.text}`);
  if (checked.result !== "passed") {
    gitRun(repo, ["reset", "--hard", base]);
    const failed = checked.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.text}`).join("; ");
    return fail(`merge commit failed verification and was rolled back to ${short(base)} (${failed}). Ensure --signing-key / BLACKSAND_MAINTAINER_KEY points to your hardware YubiKey in .allowed_signers.`, { base, prHead });
  }

  if (noPush) {
    report(`landed locally at ${mergeCommit} (--no-push); push with scripts/push-main.ts when ready`);
    return { landed: true, pushed: false, base, prHead, mergeCommit, problem: null };
  }

  // 8. Push exact SHA via pushMain.
  const pushed = await pushMain({ repo, url: url!, root, pinCheck, report });
  if (!pushed.pushed || pushed.problem) {
    return { landed: true, pushed: pushed.pushed, base, prHead, mergeCommit, problem: pushed.problem ?? "push failed" };
  }
  return { landed: true, pushed: true, base, prHead, mergeCommit, problem: null };
}

const USAGE = "usage: node scripts/land-pr.ts (--pr N | --branch REF) [--repo DIR] [--url URL] [--root <sha>] [--signing-key KEY] [--ssh-program BIN] [--message TEXT] [--no-push] [--no-pin-check]";

export async function main(
  argv: readonly string[],
  io = { out: (text: string) => void process.stdout.write(text), err: (text: string) => void process.stderr.write(text) },
  cwd = process.cwd(),
  pinCheck: PinCheck = trustedPinCheck(),
): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        pr: { type: "string" },
        branch: { type: "string" },
        repo: { type: "string" },
        url: { type: "string" },
        root: { type: "string" },
        "signing-key": { type: "string" },
        "ssh-program": { type: "string" },
        message: { type: "string" },
        "no-push": { type: "boolean", default: false },
        "no-pin-check": { type: "boolean", default: false },
      },
    }));
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
    return 2;
  }
  const bad = (why: string) => (io.err(`${why}\n${USAGE}\n`), 2);
  if ((values.pr === undefined) === (values.branch === undefined)) return bad("specify exactly one of --pr <number> or --branch <ref>");
  if (values.pr !== undefined && !/^\d+$/.test(values.pr)) return bad("--pr takes a pull request number");
  const root = values.root ?? GENESIS_ROOT;
  if (!SHA.test(root)) return bad("--root takes a full commit SHA");
  if (!values["no-push"] && !values.url) return bad("--url is required unless --no-push is set");

  const result = await landPr({
    repo: path.resolve(cwd, values.repo ?? "."),
    url: values.url ?? null,
    root,
    pr: values.pr !== undefined ? Number(values.pr) : null,
    branch: values.branch ?? null,
    signingKey: values["signing-key"] ?? process.env.BLACKSAND_MAINTAINER_KEY ?? null,
    sshProgram: values["ssh-program"] ?? "ssh-keygen",
    message: values.message ?? null,
    noPush: values["no-push"],
    pinCheck: values["no-pin-check"] ? null : pinCheck,
    report: (line) => io.out(`${line}\n`),
  });
  if (result.problem) {
    io.err(`land-pr failed: ${result.problem}\n`);
    return 1;
  }
  io.out(`landed ${result.prHead} onto main as ${result.mergeCommit}${result.pushed ? ` and pushed to ${values.url}` : " (local only)"}\n`);
  return 0;
}

if (import.meta.url.startsWith("file:") && process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
