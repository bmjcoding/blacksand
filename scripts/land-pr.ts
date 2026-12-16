// node scripts/land-pr.ts (--pr N | --branch REF) [--repo DIR] [--url URL] [--root <sha>]
//                         [--signing-key KEY] [--ssh-program BIN] [--message TEXT]
//                         [--pin-file FILE] [--no-push] [--no-pin-check]
//
// Option A trunk-based PR landing under a hardware-YubiKey final gate. GitHub and PR
// authors are untrusted; main's hardware-signed first-parent chain is the trust root,
// so nothing is signed until everything that can be checked before signing passed:
//   1. Pins base B and PR head H as SHAs in one listing of --url (refs/heads/main and,
//      for --pr, refs/pull/<N>/head; without --url, local main and --branch REF),
//      fetching only objects (never FETCH_HEAD). --expect-pr-head refuses an H that moved.
//   2. Checks B as main: its only first commit is --root and every first-parent commit
//      is signed by a key its first parent lists; and every main this clone already
//      knows (refs/heads/main, refs/remotes/origin/main) is in B's history, refusing a
//      rollback to an older main or a diverged one.
//   3. Checks H: its only first commit is --root, its pin.json is valid (and, when it
//      changes the pin, its tags still name their commits upstream), B is an ancestor
//      of H, and every commit in B..H is signed, carries its author's DCO sign-off
//      (scripts/check-dco.ts), and is NOT signed by a key in B's .allowed_signers.
//   4. In a temporary detached worktree at B, in a new private temp folder (never the
//      caller's checkout, which may be on any branch, dirty, or have main checked out
//      elsewhere, and whose branches and refs aren't touched): `git merge --no-ff
//      --no-commit H`, then the index (`git write-tree`) must be H's tree and the
//      files on disk H's, file by file (src/trust/worktree.ts), blocking evil merges.
//   5. Signs the merge with the hardware YubiKey (gpg.format=ssh, gpg.ssh.program,
//      user.signingkey and `commit -S`), then requires its tree to be H's, its
//      parents exactly B then H, and its signature a key B's .allowed_signers lists
//      (a wrong key, such as an accidental 1Password signature, stops here).
//   6. Pushes exact `<merge>:refs/heads/main` through `pushMain`, which runs the full
//      verify-history and reads main back. GitHub marks the PR Merged. With --no-push
//      the checked commit's SHA is printed and no ref points at it.
// The temporary worktree is removed whatever happens: by `git worktree remove`, or
// failing that by deleting only its own folder under <common dir>/worktrees/.
//
// Signing with no terminal (an agent's shell): --pin-file names a one-use file
// holding the PIN, checked with lstat first (a regular file you own, mode 600 or
// stricter, at most 256 bytes). ssh-keygen gets it through scripts/askpass-pin.sh
// (SSH_ASKPASS), which answers only a PIN prompt and unlinks the file as it reads
// it, so the PIN never appears in argv, logs or output. A checked file is deleted
// however landing ends.

import { spawnSync, type StdioOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { checkHistory } from "../src/trust/check.ts";
import { REGULAR, catBatch, localGit, objectIds, out, type Git } from "../src/trust/git.ts";
import { compareWorktree } from "../src/trust/worktree.ts";
import { pullCommits, signOffProblem } from "./check-dco.ts";
import { pushMain, remoteRefs, signerOf, urlProblem } from "./push-main.ts";
import { pinBlob, trustedPinCheck, type PinCheck } from "./verify-history.ts";

export const GENESIS_ROOT = "0671895645102e3ae5ff9d64437fbe0f8ea1a6e7";
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const short = (sha: string) => sha.slice(0, 10);

export interface LandPrOptions {
  repo: string;
  /** Destination URL (required unless noPush is true). */
  url?: string | null;
  /** Genesis root SHA: the only first commit main's and the PR head's history may have. */
  root?: string;
  /** Pull request number (fetches refs/pull/<pr>/head from url). Mutually exclusive with branch. */
  pr?: number | null;
  /** Branch or commit ref to land. Mutually exclusive with pr. */
  branch?: string | null;
  /** The PR head the caller checked (merge.ts's auto-detected PR); a head that moved since is refused. */
  expectPrHead?: string | null;
  /** Maintainer YubiKey SSH signing key path or literal public key (overrides git's day-to-day key). */
  signingKey?: string | null;
  /** SSH signing program (defaults to ssh-keygen so 1Password's op-ssh-sign does not intercept YubiKey signing). */
  sshProgram?: string;
  /** Merge commit message override. */
  message?: string | null;
  /** Create and verify the signed merge commit and report its SHA, without pushing or moving any ref. */
  noPush?: boolean;
  /** Give `git commit -S` this terminal's stdin and stderr for the YubiKey PIN/touch prompts (stdout stays captured). */
  interactive?: boolean;
  /** One-use file holding the security key's PIN, for signing with no terminal; deleted once landing ends. */
  pinFile?: string | null;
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

/** Variables that would point git at another repository, index or object store than `-C repo`. */
const RETARGET = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR"]);

/**
 * git in `repo` as the maintainer runs it (their configuration, and GIT_SSH_COMMAND for
 * the push key), but with no hooks, fsmonitor, submodule recursion or replace refs, and
 * no variable aiming it at another repository.
 */
export function landGit(repo: string, args: readonly string[], { env = {}, stdio = "pipe" }: { env?: NodeJS.ProcessEnv; stdio?: StdioOptions } = {}) {
  const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !RETARGET.has(name)));
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-C", repo, ...args], {
    encoding: "utf8",
    timeout: 600_000,
    stdio,
    env: { ...kept, GIT_NO_REPLACE_OBJECTS: "1", ...env },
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

/** scripts/askpass-pin.sh: the SSH_ASKPASS helper that answers ssh-keygen's PIN prompt from BLACKSAND_PIN_FILE. */
export const ASKPASS = fileURLToPath(new URL("./askpass-pin.sh", import.meta.url));
const PIN_FILE_MAX = 256;

/**
 * Why `file` can't be a PIN file, from lstat alone (it's never read here): it must be
 * a regular file, not a symlink, owned by `uid`, with no group or other permission
 * bits, and 1 to 256 bytes. Null when it can be used.
 */
export function pinFileProblem(file: string, uid: number | undefined = process.getuid?.()): string | null {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return `--pin-file ${file} doesn't exist`;
  }
  if (!stat.isFile()) return `--pin-file ${file} isn't a regular file (a symlink is refused)`;
  if (uid !== undefined && stat.uid !== uid) return `--pin-file ${file} is owned by uid ${stat.uid}, not you`;
  if (stat.mode & 0o077) return `--pin-file ${file} is mode ${(stat.mode & 0o777).toString(8)}; group or others have access, so it isn't used (chmod 600 it)`;
  if (stat.size === 0 || stat.size > PIN_FILE_MAX) return `--pin-file ${file} is ${stat.size} bytes; a PIN file holds 1 to ${PIN_FILE_MAX}`;
  return null;
}

/** A literal public key (`ssh-ed25519 AAAA…`, `sk-ssh-ed25519@openssh.com AAAA…`), as git's user.signingkey takes one. */
const KEY_LITERAL = /^[a-z0-9-]+(?:@[a-z0-9.-]+)? [A-Za-z0-9+/=]+/;

/** A file path as another directory (the temporary worktree) must get it: `~` or `~/…` expanded with `home`, then resolved against `cwd`. */
export function localPath(file: string, cwd = process.cwd(), home = os.homedir()): string {
  const expanded = file === "~" ? home : file.startsWith("~/") ? path.join(home, file.slice(2)) : file;
  return path.resolve(cwd, expanded);
}

/** A signing key for git from another directory: a literal public key unchanged, a path made absolute (localPath). */
export function signingKeyPath(key: string | null, cwd = process.cwd(), home = os.homedir()): string | null {
  if (!key || key.startsWith("key::") || KEY_LITERAL.test(key)) return key;
  return localPath(key, cwd, home);
}

/** A program for git to run from another directory: a bare name stays one (PATH finds it), a path is made absolute (localPath). */
export function programPath(program: string, cwd = process.cwd(), home = os.homedir()): string {
  return program.includes("/") || program.startsWith("~") ? localPath(program, cwd, home) : program;
}

/** Shown before signing with a security key; `blacksand merge --json` prints it on stderr at once. */
export const TOUCH = "touch your YubiKey when it blinks";

/** `name`'s string value in `argv`, parsed leniently (no throw on unknown or malformed options), or null. */
export function looseOption(argv: readonly string[], options: NonNullable<ParseArgsConfig["options"]>, name: string): string | null {
  try {
    const value = parseArgs({ args: [...argv], options, allowPositionals: true, strict: false }).values[name];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Whether signing with `key` can wait on a security key (FIDO2 `sk-…`) for a PIN:
 * true for an sk key, and for a key whose public half can't be read (git's
 * configured key, or a file with no `.pub` beside it), since that can't be ruled out.
 */
export function securityKey(key: string | null): boolean {
  if (!key) return true;
  const literal = key.startsWith("key::") ? key.slice("key::".length) : key;
  let pub = literal;
  if (!KEY_LITERAL.test(literal)) {
    try {
      pub = fs.readFileSync(literal.endsWith(".pub") ? literal : `${literal}.pub`, "utf8");
    } catch {
      return true;
    }
  }
  return pub.trimStart().startsWith("sk-");
}

/** Why signing can't start: a PIN file that fails its checks, or a security key with no terminal and no PIN file. Null when it can. */
export function signingProblem({ signingKey, pinFile, interactive }: { signingKey: string | null; pinFile: string | null; interactive: boolean }): string | null {
  if (pinFile !== null) return pinFileProblem(pinFile);
  if (!interactive && securityKey(signingKey)) {
    return "there's no terminal for the YubiKey PIN prompt; pass --pin-file FILE (a one-use file holding the PIN, mode 600, deleted after signing), or run from a terminal";
  }
  return null;
}

/** Why `commit`'s history doesn't have `root` as its only first commit, or null. */
function rootProblem(git: Git, commit: string, root: string): string | null {
  const roots = (out(git, ["rev-list", "--max-parents=0", commit]) ?? "").split("\n").filter(Boolean);
  return roots.length === 1 && roots[0] === root ? null : `${short(commit)}'s history has ${roots.length ? roots.map(short).join(", ") : "no readable first commit"} as its first commit(s), not only ${short(root)}`;
}

/** Why `commit` can't be main: its only first commit isn't `root`, or a first-parent commit isn't signed by a key its first parent lists (src/trust/check.ts, as self-update and verify-history check it). */
function mainProblem(git: Git, commit: string, root: string): string | null {
  const rooted = rootProblem(git, commit, root);
  if (rooted) return rooted;
  const history = checkHistory(git, { tip: commit, start: null });
  return "commits" in history ? null : history.message;
}

/** Lands a reviewed PR branch onto `main` via a YubiKey-signed `--no-ff` merge commit made in a temporary worktree, checks it, and pushes. */
export async function landPr({
  repo,
  url = null,
  root = GENESIS_ROOT,
  pr = null,
  branch = null,
  expectPrHead = null,
  signingKey: givenKey = process.env.BLACKSAND_MAINTAINER_KEY ?? null,
  sshProgram: givenProgram = "ssh-keygen",
  message = null,
  noPush = false,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  pinFile = null,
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

  // Resolved once, here: git signs from the temporary worktree, another directory.
  const signingKey = signingKeyPath(givenKey);
  const sshProgram = programPath(givenProgram);
  const cannotSign = signingProblem({ signingKey, pinFile, interactive });
  if (cannotSign) return fail(cannotSign);

  // From here the PIN file has passed its checks: it's one-use, so it's deleted however this ends.
  const burnPin = () => {
    if (pinFile !== null) fs.rmSync(pinFile, { force: true });
  };
  try {
    return await land();
  } finally {
    burnPin();
  }

  async function land(): Promise<LandPrResult> {
    if ((pr === null) === (branch === null)) return fail("specify exactly one of --pr <number> or --branch <ref>");
    if (branch?.startsWith("-")) return fail(`--branch ${branch} looks like an option, not a ref`);
    if (!noPush && !url) return fail("--url is required unless --no-push is set");
    if (pr !== null && !url) return fail("--pr requires --url to fetch refs/pull/<N>/head");
    if (url) {
      const unreachable = urlProblem(repo, url);
      if (unreachable) return fail(unreachable);
    }
    const git = localGit(repo);
    const commit = (rev: string) => out(git, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    const label = pr !== null ? `PR #${pr}` : branch!;

    // 1. Pin base B and PR head H, in one listing of the remote; fetch objects only, never FETCH_HEAD.
    let base: string | null;
    let prHead: string | null;
    if (url) {
      const pullRef = `refs/pull/${pr}/head`;
      const wanted = ["refs/heads/main", ...(pr !== null ? [pullRef] : [])];
      let refs;
      try {
        refs = remoteRefs(repo, url, wanted);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
      base = refs.get("refs/heads/main") ?? null;
      if (!base) return fail(`${url} has no refs/heads/main`);
      prHead = pr !== null ? (refs.get(pullRef) ?? null) : commit(branch!);
      if (!prHead) return fail(`couldn't resolve ${label} to a commit`, { base });
      if (!commit(base) || !commit(prHead)) {
        landGit(repo, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", url, ...wanted]);
        if (!commit(base) || !commit(prHead)) return fail(`couldn't fetch ${short(base)} and ${short(prHead)} from ${url}; they may have moved, so run again`, { base, prHead });
      }
    } else {
      base = commit("refs/heads/main");
      if (!base) return fail("local repository has no main commit");
      prHead = commit(branch!);
      if (!prHead) return fail(`couldn't resolve ${label} to a commit`, { base });
    }
    if (expectPrHead !== null && prHead !== expectPrHead) {
      return fail(`${label} is at ${short(prHead)}, not ${short(expectPrHead)} as checked; it moved, so check it again`, { base, prHead });
    }

    // 2. B must be main: rooted at `root` and hardware-signed along its first parents, and
    //    every main this clone already knows must be in its history (no rollback or divergence).
    const where = url ?? "this clone";
    report(`checking ${where}'s main ${short(base)} from the first commit`);
    const baseProblem = mainProblem(git, base, root);
    if (baseProblem) return fail(`${where}'s main ${short(base)} isn't a verified main, so nothing was signed: ${baseProblem}`, { base, prHead });
    for (const ref of ["refs/heads/main", "refs/remotes/origin/main"]) {
      const known = commit(ref);
      if (known && git.text(["merge-base", "--is-ancestor", known, base]).status !== 0) {
        return fail(`${ref} (${short(known)}) isn't in the history of ${where}'s main (${short(base)}): main would roll back or diverge, so nothing was signed`, { base, prHead });
      }
    }

    // 3. H: rooted at `root`, based on B, a valid pin, and every B..H commit signed, signed off and not hardware-signed.
    if (prHead === base) return fail(`${label} (${short(prHead)}) is already at main (${short(base)})`, { base, prHead });
    const headRooted = rootProblem(git, prHead, root);
    if (headRooted) return fail(`${label}: ${headRooted}`, { base, prHead });
    if (git.text(["merge-base", "--is-ancestor", base, prHead]).status !== 0) {
      return fail(`${label} (${short(prHead)}) is not based on current main (${short(base)}); rebase or update the PR branch first`, { base, prHead });
    }
    const headPin = pinBlob(git, prHead);
    if ("problem" in headPin) return fail(`${label}: ${headPin.problem}`, { base, prHead });
    report(`checking commits in ${short(base)}..${short(prHead)} (${label})`);
    const branchProblems = checkPullBranch(repo, base, prHead);
    if (branchProblems.length) {
      return fail(`PR branch check failed:\n  - ${branchProblems.join("\n  - ")}`, { base, prHead });
    }
    // The online pin check, as verify-history runs it: only when the pin changes.
    const basePin = pinBlob(git, base);
    if (pinCheck && ("problem" in basePin || JSON.stringify(basePin.pin) !== JSON.stringify(headPin.pin))) {
      const problem = await pinCheck(headPin.pin);
      if (problem) return fail(`${label}'s pin ${problem}`, { base, prHead });
    }

    // 4-6 happen in a detached worktree at B in a new private folder (mkdtemp makes it mode 700),
    // removed whatever happens, so the caller's checkout and refs are never touched.
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-merge-")));
    const tree = path.join(temp, "main");
    let added = false;
    let admin: string | null = null;
    try {
      const add = landGit(repo, ["worktree", "add", "--quiet", "--detach", tree, base]);
      if (add.status !== 0) return fail(`couldn't make a temporary worktree at ${short(base)}: ${add.stderr.trim()}`, { base, prHead });
      added = true;
      // Its own folder under <common dir>/worktrees/: the only registration a failed removal may delete by hand.
      const own = out(localGit(tree), ["rev-parse", "--absolute-git-dir"]);
      const common = out(localGit(tree), ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (!own || !common || path.dirname(fs.realpathSync(own)) !== path.join(fs.realpathSync(common), "worktrees")) {
        return fail(`the temporary worktree's git folder (${own ?? "unknown"}) isn't directly under ${common ?? "the repository"}/worktrees`, { base, prHead });
      }
      admin = fs.realpathSync(own);
      return await mergeIn(tree, base, prHead);
    } finally {
      if (added) {
        const removed = landGit(repo, ["worktree", "remove", "--force", "--force", tree]);
        if (removed.status !== 0 && admin) fs.rmSync(admin, { recursive: true, force: true });
      }
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  async function mergeIn(tree: string, base: string, prHead: string): Promise<LandPrResult> {
    const git = localGit(tree);
    const headTree = out(git, ["rev-parse", "--verify", "--quiet", `${prHead}^{tree}`]);

    // 4. Merge --no-ff --no-commit; the index and the files on disk must both be exactly H's tree (no evil merges).
    const merge = landGit(tree, ["merge", "--no-ff", "--no-commit", prHead]);
    if (merge.status !== 0) return fail(`merge failed (conflicts?): ${merge.stderr.trim() || merge.stdout.trim()}`, { base, prHead });
    const indexTree = landGit(tree, ["write-tree"]);
    const files = compareWorktree(git, prHead);
    if (!headTree || indexTree.status !== 0 || indexTree.stdout.trim() !== headTree || files.refused || files.differs.length) {
      const why = files.refused ?? (files.differs.length ? `${files.differs.slice(0, 5).join(", ")} differ on disk` : "the index isn't its tree");
      return fail(`merged tree differs from PR head ${short(prHead)} (evil-merge guard tripped: ${why}); nothing was signed`, { base, prHead });
    }

    // 5. Commit with hardware YubiKey signature.
    const commitMessage = message ?? (pr !== null ? `Merge pull request #${pr} (${short(prHead)})` : `Merge branch '${branch}' (${short(prHead)})`);
    const signArgs = [
      "-c", "gpg.format=ssh",
      "-c", `gpg.ssh.program=${sshProgram}`,
      ...(signingKey ? ["-c", `user.signingkey=${signingKey}`] : []),
      "commit", "-S", "-m", commitMessage,
    ];
    report(`signing merge commit (${signingKey ? `key: ${signingKey}` : "configured git signing key"})`);
    if (pinFile !== null || securityKey(signingKey)) report(TOUCH);
    // With a PIN file, ssh-keygen asks scripts/askpass-pin.sh, never a terminal; the file's path is all that's passed.
    // At a terminal, its stdin and stderr carry the PIN and touch prompts; stdout stays captured (--json).
    const committed = pinFile !== null
      ? landGit(tree, signArgs, { env: { SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: "force", BLACKSAND_PIN_FILE: pinFile } })
      : landGit(tree, signArgs, { stdio: interactive ? ["inherit", "pipe", "inherit"] : "pipe" });
    burnPin();
    if (committed.status !== 0) {
      const detail = (committed.stderr ?? "").trim() || (committed.stdout ?? "").trim() || `git exited ${committed.status ?? "with signal"}`;
      return fail(`signing merge commit failed: ${detail}`, { base, prHead });
    }

    // The commit itself: H's tree, parents exactly B then H, and signed by a key B's .allowed_signers lists.
    const mergeCommit = out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (!mergeCommit) return fail("merge commit could not be read back; nothing was pushed", { base, prHead });
    const parents = (out(git, ["rev-list", "--parents", "-n", "1", mergeCommit]) ?? "").split(" ").slice(1);
    if (out(git, ["rev-parse", "--verify", "--quiet", `${mergeCommit}^{tree}`]) !== headTree || parents.length !== 2 || parents[0] !== base || parents[1] !== prHead) {
      return fail(`merge commit ${short(mergeCommit)} isn't ${short(prHead)}'s tree with parents ${short(base)} then ${short(prHead)}; nothing was pushed`, { base, prHead });
    }
    const signed = checkHistory(git, { tip: mergeCommit, start: base });
    if (!("commits" in signed)) {
      return fail(`merge commit failed verification, so nothing was pushed (${signed.message}). Ensure --signing-key / BLACKSAND_MAINTAINER_KEY points to your hardware YubiKey in .allowed_signers.`, { base, prHead });
    }

    if (noPush) {
      report(`signed and checked ${mergeCommit} (--no-push): nothing was pushed and no ref points at it, so git gc removes it after its prune window`);
      return { landed: true, pushed: false, base, prHead, mergeCommit, problem: null };
    }

    // 6. Push exact SHA via pushMain, which runs the full verify-history first.
    const pushed = await pushMain({ repo: tree, url: url!, root, pinCheck, report });
    if (!pushed.pushed || pushed.problem) {
      return { landed: true, pushed: pushed.pushed, base, prHead, mergeCommit, problem: pushed.problem ?? "push failed" };
    }
    return { landed: true, pushed: true, base, prHead, mergeCommit, problem: null };
  }
}

const USAGE = "usage: node scripts/land-pr.ts (--pr N | --branch REF) [--repo DIR] [--url URL] [--root <sha>] [--expect-pr-head <sha>] [--signing-key KEY] [--ssh-program BIN] [--message TEXT] [--pin-file FILE] [--no-push] [--no-pin-check]";

const OPTIONS = {
  pr: { type: "string" },
  branch: { type: "string" },
  "expect-pr-head": { type: "string" },
  repo: { type: "string" },
  url: { type: "string" },
  root: { type: "string" },
  "signing-key": { type: "string" },
  "ssh-program": { type: "string" },
  message: { type: "string" },
  "pin-file": { type: "string" },
  "no-push": { type: "boolean", default: false },
  "no-pin-check": { type: "boolean", default: false },
} as const;

export async function main(
  argv: readonly string[],
  io = { out: (text: string) => void process.stdout.write(text), err: (text: string) => void process.stderr.write(text) },
  cwd = process.cwd(),
  pinCheck: PinCheck = trustedPinCheck(),
): Promise<number> {
  // A PIN file that passes its checks is one-use: deleted however this ends, even on a command line that
  // doesn't parse (read leniently for that). One that fails the checks is never touched.
  const named = looseOption(argv, OPTIONS, "pin-file");
  const pinFile = named !== null ? localPath(named, cwd) : null;
  const checkedPin = pinFile !== null && pinFileProblem(pinFile) === null;
  try {
    let values;
    try {
      ({ values } = parseArgs({ args: [...argv], options: OPTIONS }));
    } catch (error) {
      io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
      return 2;
    }
    const bad = (why: string) => (io.err(`${why}\n${USAGE}\n`), 2);
    if ((values.pr === undefined) === (values.branch === undefined)) return bad("specify exactly one of --pr <number> or --branch <ref>");
    if (values.pr !== undefined && !/^\d+$/.test(values.pr)) return bad("--pr takes a pull request number");
    const root = values.root ?? GENESIS_ROOT;
    if (!SHA.test(root)) return bad("--root takes a full commit SHA");
    if (values["expect-pr-head"] !== undefined && !SHA.test(values["expect-pr-head"])) return bad("--expect-pr-head takes a full commit SHA");
    if (!values["no-push"] && !values.url) return bad("--url is required unless --no-push is set");

    const result = await landPr({
      repo: path.resolve(cwd, values.repo ?? "."),
      url: values.url ?? null,
      root,
      pr: values.pr !== undefined ? Number(values.pr) : null,
      branch: values.branch ?? null,
      expectPrHead: values["expect-pr-head"] ?? null,
      signingKey: signingKeyPath(values["signing-key"] ?? process.env.BLACKSAND_MAINTAINER_KEY ?? null, cwd),
      sshProgram: programPath(values["ssh-program"] ?? "ssh-keygen", cwd),
      message: values.message ?? null,
      noPush: values["no-push"],
      pinFile,
      pinCheck: values["no-pin-check"] ? null : pinCheck,
      report: (line) => io.out(`${line}\n`),
    });
    if (result.problem) {
      io.err(`land-pr failed: ${result.problem}\n`);
      return 1;
    }
    io.out(result.pushed ? `landed ${result.prHead} onto main as ${result.mergeCommit} and pushed to ${values.url}\n` : `signed and checked merge ${result.mergeCommit} of ${result.prHead}; not pushed\n`);
    return 0;
  } finally {
    if (checkedPin) fs.rmSync(pinFile, { force: true });
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
