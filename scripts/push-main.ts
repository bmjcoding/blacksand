// node scripts/push-main.ts --repo DIR --url URL --root <sha> [--github OWNER/NAME --github-id N --push-key FILE]
//                           [--tag NAME [--tag-object <sha>]]
//                           [--launch --checkpoint <sha> --maintainer-fingerprint SHA256:… --identity "Name <email>" [--docs-path PATH]]
//                           [--repair --expect-remote <sha> --last-good <sha>]
//
// The only way the maintainer pushes main: run from trusted code (a checkout at
// the last verified commit), never from the publishing clone itself. One
// destination, named once (--url), is listed, pushed to and read back: never
// a remote name whose push URL could differ, and refused if any URL rewrite
// could change it. HEAD is captured once and checked with verify-history;
// a tag (offline, so first) must be a signed tag object whose own target is
// that commit, signed by a listed key. Then those exact object IDs are pushed,
// atomically, with no hooks and no tag following, and the remote's whole ref
// set is read back.
//
// --launch is the first push, to an empty repository, and only of what was
// recorded: HEAD is --checkpoint, whose one parent is the genesis root, which
// has none; the checkpoint changes only --docs-path; both commits are by
// --identity and signed by blacksand-maintainer with the recorded fingerprint,
// and so is the tag, by name and object. The remote must have no refs at all
// before, and exactly main and that tag after. With a GitHub URL, the repository
// is checked by name, id, visibility (private), rulesets, its one write key and
// an empty stage (check-github), right before the push.
//
// --repair is the incident playbook's push (keys-and-incidents.md): the remote's
// main must be --expect-remote now; HEAD must have --last-good in its history and
// pass verify-history from the root; a signed tag marks it; the push replaces
// main only if it's still --expect-remote (a lease), for a repair the history
// lock was lifted for.
// Exit 0 when pushed and read back, 1 when refused or failed, 2 on a usage error.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { REGULAR, catBatch, localGit, objectIds, out } from "../src/trust/git.ts";
import { checkRepository } from "./check-github.ts";
import { trustedPinCheck, verifyHistory, type HistoryReport, type PinCheck } from "./verify-history.ts";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const short = (sha: string) => sha.slice(0, 10);

export interface Launch {
  checkpoint: string;
  fingerprint: string;
  identity: string;
  docsPath?: string;
}

export interface Repair {
  expectRemote: string;
  lastGood: string;
}

export interface PushOptions {
  repo: string;
  /** The one destination: a GitHub SSH or HTTPS URL, or an absolute path (a local mirror). */
  url: string;
  root: string;
  tag?: string | null;
  /** The tag object recorded for --tag (launch requires it). */
  tagObject?: string | null;
  launch?: Launch | null;
  repair?: Repair | null;
  /** For a GitHub URL: the repository it must be, by name and id, and the push key that must be its one writer. */
  github?: { repo: string; id: number; pushKey: string | null } | null;
  /** The check-github run (tests replace it). */
  checkGithub?: typeof checkRepository;
  pinCheck?: PinCheck | null;
  report?: (line: string) => void;
  /** Runs between the checks and the push (tests: something moving the clone's refs meanwhile). */
  beforePush?: () => void;
}

/** git in the publishing clone as the maintainer runs it (their SSH push key), but with no hooks, fsmonitor or tag following. */
function plainGit(repo: string, args: readonly string[]) {
  return spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "push.followTags=false", "-C", repo, ...args], { encoding: "utf8", timeout: 600_000 });
}

/** OWNER/NAME of a GitHub URL, or null for an absolute path; throws for anything else. */
export function destination(url: string): string | null {
  const github = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)\.git$/.exec(url);
  if (github) return github[1]!;
  if (path.isAbsolute(url)) return null;
  throw new Error(`${url} is neither a GitHub repository URL (…github.com…/OWNER/NAME.git) nor an absolute path`);
}

/** Why git in `repo` might not reach `url` as written: a URL rewrite anywhere in its configuration, or a different resolved URL. */
export function urlProblem(repo: string, url: string): string | null {
  const rewrites = plainGit(repo, ["config", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"]);
  if (rewrites.status === 0 && rewrites.stdout.trim()) return `git's configuration rewrites URLs (${rewrites.stdout.trim().split("\n")[0]}); remove the rewrite first`;
  const resolved = plainGit(repo, ["ls-remote", "--get-url", url]);
  if (resolved.status !== 0 || resolved.stdout.trim() !== url) return `git sends ${url} to ${resolved.stdout.trim() || "nothing"}`;
  return null;
}

/** The destination's whole ref set, by `git ls-remote --refs <url>`: ref name -> object id. */
export function remoteRefs(repo: string, url: string): Map<string, string> {
  const listed = plainGit(repo, ["ls-remote", "--refs", url]);
  if (listed.status !== 0) throw new Error(`couldn't list ${url}'s refs: ${listed.stderr.trim()}`);
  return new Map(listed.stdout.split("\n").filter(Boolean).map((line) => {
    const [id = "", ref = ""] = line.split("\t");
    return [ref, id] as const;
  }));
}

/** `commit`'s .allowed_signers, written to a private file for git to check a signature against; null when it has none. */
function signersFile(repo: string, commit: string, dir: string): string | null {
  const git = localGit(repo);
  const name = `${commit}:.allowed_signers`;
  const listed = objectIds(git, [name])?.get(name);
  const blob = listed?.mode === REGULAR ? catBatch(git, [listed.id])?.get(listed.id) : undefined;
  if (blob?.type !== "blob") return null;
  const file = path.join(dir, "allowed_signers");
  fs.writeFileSync(file, blob.bytes, { mode: 0o600 });
  return file;
}

/** Who signed `object` (a commit or a tag), as ssh-keygen reports it against `signers`: principal and key fingerprint; null when the signature isn't good. */
export function signerOf(repo: string, kind: "commit" | "tag", object: string, signers: string): { principal: string; fingerprint: string } | null {
  const verified = localGit(repo).text(["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `gpg.ssh.allowedSignersFile=${signers}`, kind === "commit" ? "verify-commit" : "verify-tag", "--raw", object]);
  if (verified.status !== 0) return null;
  const good = /Good "git" signature for (\S+) with \S+ key (SHA256:[A-Za-z0-9+/]+)/.exec(verified.stderr);
  return good ? { principal: good[1]!, fingerprint: good[2]! } : null;
}

/**
 * Why `tag` isn't a signed tag object named `tag` whose own target is `commit`,
 * signed by a key `commit`'s .allowed_signers lists (by `fingerprint` and
 * blacksand-maintainer, when given); null when it is. Its object id.
 */
export function checkTag(repo: string, tag: string, commit: string, { expected = null, fingerprint = null }: { expected?: string | null; fingerprint?: string | null } = {}): { problem: string } | { id: string } {
  const git = localGit(repo);
  const id = out(git, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]);
  if (!id) return { problem: `there's no tag ${tag}` };
  if (expected !== null && id !== expected) return { problem: `tag ${tag} is ${id}, not the recorded ${expected}` };
  if (out(git, ["cat-file", "-t", id]) !== "tag") return { problem: `${tag} is a lightweight tag, not a signed tag object` };
  const object = catBatch(git, [id])?.get(id)?.bytes.toString("utf8") ?? "";
  const headers = object.slice(0, object.indexOf("\n\n"));
  if (!headers.split("\n").includes(`object ${commit}`) || !headers.split("\n").includes("type commit")) return { problem: `${tag} isn't a tag of ${short(commit)} itself` };
  if (!headers.split("\n").includes(`tag ${tag}`)) return { problem: `the tag object ${short(id)} names another tag` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-tag-"));
  try {
    const signers = signersFile(repo, commit, dir);
    if (!signers) return { problem: `${short(commit)} has no regular .allowed_signers` };
    const signer = signerOf(repo, "tag", id, signers);
    if (!signer) return { problem: `${tag} isn't signed by a key ${short(commit)}'s .allowed_signers lists` };
    if (signer.principal.includes("evaluator")) return { problem: `${tag} is signed by ${signer.principal}, which only moves pins` };
    if (fingerprint !== null && (signer.principal !== "blacksand-maintainer" || signer.fingerprint !== fingerprint)) return { problem: `${tag} is signed by ${signer.principal} ${signer.fingerprint}, not blacksand-maintainer ${fingerprint}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { id };
}

/** Why `commit` isn't the recorded launch checkpoint over the genesis `root`: null when it is. */
export function launchProblem(repo: string, root: string, commit: string, launch: Launch): string | null {
  const git = localGit(repo);
  if (commit !== launch.checkpoint) return `HEAD is ${commit}, not the recorded checkpoint ${launch.checkpoint}`;
  const parents = (out(git, ["rev-list", "--parents", "-n", "1", commit]) ?? "").split(" ").slice(1);
  if (parents.length !== 1 || parents[0] !== root) return `the checkpoint's parents are ${parents.join(", ") || "none"}, not only the root ${root}`;
  if ((out(git, ["rev-list", "--parents", "-n", "1", root]) ?? "").split(" ").length !== 1) return "the root has a parent";
  const changed = (out(git, ["diff-tree", "--no-commit-id", "--name-only", "-r", root, commit]) ?? "").split("\n").filter(Boolean);
  const docs = launch.docsPath ?? "tooling/blacksand-t3/docs/install/clone.md";
  if (changed.length !== 1 || changed[0] !== docs) return `the checkpoint changes ${changed.join(", ") || "nothing"}, not only ${docs}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-launch-"));
  try {
    const signers = signersFile(repo, root, dir);
    if (!signers) return "the root has no regular .allowed_signers";
    for (const [label, sha] of [["root", root], ["checkpoint", commit]] as const) {
      const people = out(git, ["log", "-1", "--format=%an <%ae>%x00%cn <%ce>", sha])?.split("\0") ?? [];
      if (people.length !== 2 || people.some((person) => person !== launch.identity)) return `the ${label}'s author or committer is ${people.join(" / ")}, not ${launch.identity}`;
      const signer = signerOf(repo, "commit", sha, signers);
      if (signer?.principal !== "blacksand-maintainer" || signer.fingerprint !== launch.fingerprint) return `the ${label} is signed by ${signer ? `${signer.principal} ${signer.fingerprint}` : "no listed key"}, not blacksand-maintainer ${launch.fingerprint}`;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return null;
}

export interface PushResult {
  pushed: boolean;
  commit: string | null;
  tagObject: string | null;
  report: HistoryReport | null;
  problem: string | null;
}

/** Checks the destination, the captured commit and its tag, then pushes exactly them, and reads the whole ref set back. */
export async function pushMain({ repo, url, root, tag = null, tagObject: recordedTag = null, launch = null, repair = null, github = null, checkGithub = checkRepository, pinCheck = trustedPinCheck(), report = () => {}, beforePush = () => {} }: PushOptions): Promise<PushResult> {
  const refuse = (problem: string, extra: Partial<PushResult> = {}): PushResult => ({ pushed: false, commit: null, tagObject: null, report: null, ...extra, problem });
  if (launch && repair) return refuse("--launch and --repair don't go together");
  if (launch && (!tag || !recordedTag)) return refuse("--launch needs --tag and the recorded --tag-object");
  if (repair && !tag) return refuse("--repair needs a signed --tag for the repair checkpoint");
  // 1. The destination: one URL, the repository meant, reached as written.
  let named;
  try {
    named = destination(url);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  if (named !== null && (!github || github.repo.toLowerCase() !== named.toLowerCase())) return refuse(`${url} is ${named}; name that repository and its id with --github and --github-id`);
  const unreachable = urlProblem(repo, url);
  if (unreachable) return refuse(unreachable);

  const commit = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!commit) return refuse("the clone has no commit");
  let refs;
  try {
    refs = remoteRefs(repo, url);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  const remoteMain = refs.get("refs/heads/main") ?? null;
  if (launch && refs.size) return refuse(`${url} isn't empty (${[...refs.keys()].join(", ")}); a launch goes to a repository with no refs at all`);
  if (!launch && remoteMain === null) return refuse(`${url} has no main; the first push is --launch`);
  if (repair && remoteMain !== repair.expectRemote) return refuse(`${url}'s main is ${remoteMain}, not the expected ${repair.expectRemote}`);
  if (tag !== null && refs.has(`refs/tags/${tag}`)) return refuse(`${url} has tag ${tag} already; tags are never moved`);
  if (remoteMain !== null && out(localGit(repo), ["rev-parse", "--verify", "--quiet", `${remoteMain}^{commit}`]) === null) {
    const fetched = plainGit(repo, ["fetch", "--quiet", "--no-tags", url, "refs/heads/main"]);
    if (fetched.status !== 0) return refuse(`couldn't fetch ${url}'s main: ${fetched.stderr.trim()}`);
  }

  // 2. Offline: what's recorded for a launch, a repair's last good commit, and the tag.
  if (launch) {
    const problem = launchProblem(repo, root, commit, launch);
    if (problem) return refuse(`${problem}, so nothing was pushed`, { commit });
  }
  if (repair && localGit(repo).text(["merge-base", "--is-ancestor", repair.lastGood, commit]).status !== 0) return refuse(`${short(repair.lastGood)}, the last good commit, isn't in HEAD's history`, { commit });
  let tagObject: string | null = null;
  if (tag !== null) {
    const tagged = checkTag(repo, tag, commit, { expected: recordedTag, fingerprint: launch?.fingerprint ?? null });
    if ("problem" in tagged) return refuse(`${tagged.problem}, so nothing was pushed`, { commit });
    tagObject = tagged.id;
  }

  // 3. The commit's history (from the remote's main, except for a launch or a repair), and then its pin upstream.
  const since = launch || repair ? null : remoteMain;
  report(`checking ${commit}${since ? ` as a fast-forward of ${short(since)}` : " from the root"}`);
  const checked = await verifyHistory({ repo, root, expectHead: commit, since, pinCheck });
  for (const check of checked.checks) report(`${check.ok ? "ok  " : "FAIL"} ${check.id}: ${check.text}`);
  if (checked.result !== "passed") return refuse("the commit didn't pass, so nothing was pushed", { commit, report: checked });

  // 4. The repository, as GitHub answers right before the push.
  if (github) {
    let found;
    try {
      found = checkGithub({ repo: github.repo, id: github.id, visibility: launch ? "private" : null, pushKey: github.pushKey, empty: Boolean(launch) }).problems;
    } catch (error) {
      found = [error instanceof Error ? error.message : String(error)];
    }
    if (found.length) return refuse(`${github.repo} isn't as it must be (${found.join("; ")}), so nothing was pushed`, { commit, report: checked });
  }

  beforePush();
  const refspecs = [`${commit}:refs/heads/main`, ...(tagObject ? [`${tagObject}:refs/tags/${tag}`] : [])];
  const lease = repair ? [`--force-with-lease=refs/heads/main:${repair.expectRemote}`] : [];
  report(`pushing ${refspecs.join(" ")} to ${url}`);
  const pushed = plainGit(repo, ["push", "--atomic", "--porcelain", "--no-follow-tags", "--no-recurse-submodules", ...lease, url, ...refspecs]);
  if (pushed.status !== 0) return refuse(`the push failed: ${pushed.stderr.trim() || pushed.stdout.trim()}`, { commit, tagObject, report: checked });

  // 5. The whole ref set, read back from the same URL.
  let after;
  try {
    after = remoteRefs(repo, url);
  } catch (error) {
    return { pushed: true, commit, tagObject, report: checked, problem: `pushed, but ${url}'s refs couldn't be read back: ${error instanceof Error ? error.message : String(error)}` };
  }
  const want = new Map([...(launch ? [] : [...refs]), ["refs/heads/main", commit], ...(tagObject ? [[`refs/tags/${tag}`, tagObject] as const] : [])]);
  const wrong = [...new Set([...want.keys(), ...after.keys()])].filter((ref) => after.get(ref) !== want.get(ref));
  return { pushed: true, commit, tagObject, report: checked, problem: wrong.length ? `pushed, but ${url}'s refs aren't exactly the ones expected (${wrong.join(", ")})` : null };
}

const USAGE = "usage: node scripts/push-main.ts --repo DIR --url URL --root <sha> [--github OWNER/NAME --github-id N --push-key FILE] [--tag NAME [--tag-object <sha>]] [--launch --checkpoint <sha> --maintainer-fingerprint SHA256:… --identity \"Name <email>\" [--docs-path PATH]] [--repair --expect-remote <sha> --last-good <sha>]";

export async function main(argv: readonly string[], io = { out: (text: string) => void process.stdout.write(text), err: (text: string) => void process.stderr.write(text) }, cwd = process.cwd(), pinCheck: PinCheck = trustedPinCheck(), checkGithub: typeof checkRepository = checkRepository): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        repo: { type: "string" }, url: { type: "string" }, root: { type: "string" }, tag: { type: "string" }, "tag-object": { type: "string" },
        github: { type: "string" }, "github-id": { type: "string" }, "push-key": { type: "string" },
        launch: { type: "boolean", default: false }, checkpoint: { type: "string" }, "maintainer-fingerprint": { type: "string" }, identity: { type: "string" }, "docs-path": { type: "string" },
        repair: { type: "boolean", default: false }, "expect-remote": { type: "string" }, "last-good": { type: "string" },
      },
    }));
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
    return 2;
  }
  const bad = (why: string) => (io.err(`${why}\n${USAGE}\n`), 2);
  if (!values.repo || !values.url || !values.root || !SHA.test(values.root)) return bad("--repo, --url and --root (the first commit's full SHA) are needed");
  if (values.tag !== undefined && !TAG.test(values.tag)) return bad("a tag name is letters, digits, \".\", \"_\" and \"-\"");
  if (values["tag-object"] !== undefined && !SHA.test(values["tag-object"])) return bad("--tag-object takes a full object id");
  if (values.github !== undefined && (!/^[\w.-]+\/[\w.-]+$/.test(values.github) || !/^\d+$/.test(values["github-id"] ?? ""))) return bad("--github takes OWNER/NAME, with --github-id");
  if (values.launch && (!SHA.test(values.checkpoint ?? "") || !FINGERPRINT.test(values["maintainer-fingerprint"] ?? "") || !/^.+ <[^<>\s]+>$/.test(values.identity ?? ""))) return bad("--launch takes --checkpoint, --maintainer-fingerprint and --identity");
  if (values.repair && (!SHA.test(values["expect-remote"] ?? "") || !SHA.test(values["last-good"] ?? ""))) return bad("--repair takes --expect-remote and --last-good, both full SHAs");
  const launch = values.launch ? { checkpoint: values.checkpoint!, fingerprint: values["maintainer-fingerprint"]!, identity: values.identity!, ...(values["docs-path"] ? { docsPath: values["docs-path"] } : {}) } : null;
  const repair = values.repair ? { expectRemote: values["expect-remote"]!, lastGood: values["last-good"]! } : null;
  const github = values.github ? { repo: values.github, id: Number(values["github-id"]), pushKey: values["push-key"] ? fs.readFileSync(values["push-key"], "utf8") : null } : null;
  const result = await pushMain({ repo: path.resolve(cwd, values.repo), url: values.url, root: values.root, tag: values.tag ?? null, tagObject: values["tag-object"] ?? null, launch, repair, github, checkGithub, pinCheck, report: (line) => io.out(`${line}\n`) });
  if (result.problem) io.err(`${result.pushed ? "" : "not pushed: "}${result.problem}\n`);
  else io.out(`pushed ${result.commit}${result.tagObject ? ` and tag ${values.tag} (${result.tagObject})` : ""} to ${values.url}; its refs read back exactly\n`);
  return result.pushed && !result.problem ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
