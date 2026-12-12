// node scripts/push-main.ts --repo DIR --url URL --root <sha>
//                           [--check-github --github OWNER/NAME --github-id N [--push-key FILE]]
//                           [--tag NAME [--tag-object <sha>]]
//                           [--repair --expect-remote <sha> --last-good <sha>]
//                           [--no-pin-check]
//
// Pushes a verified, YubiKey-signed commit to `main`: one destination, named
// once (--url), is listed, pushed to and read back (never a remote name whose
// push URL could differ, and refused if any URL rewrite could change it). HEAD
// is captured once and checked with verify-history; an optional tag must be a
// signed tag object whose own target is that commit, signed by a listed key.
// Those exact object IDs are pushed atomically with no hooks and no tag
// following, and `refs/heads/main` (plus the pushed tag, if any) is read back
// without failing on unrelated feature or PR branches.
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
const short = (sha: string) => sha.slice(0, 10);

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
  /** Optional recorded tag object id for --tag. */
  tagObject?: string | null;
  repair?: Repair | null;
  /** Optional GitHub ruleset/deploy-key check before pushing (audit on demand). */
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

/** The destination's refs (or named ref patterns), by `git ls-remote`: ref name -> object id. */
export function remoteRefs(repo: string, url: string, patterns: readonly string[] = []): Map<string, string> {
  const listed = plainGit(repo, ["ls-remote", "--refs", url, ...patterns]);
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
 * signed by a key `commit`'s .allowed_signers lists; null when it is. Its object id.
 */
export function checkTag(repo: string, tag: string, commit: string, { expected = null }: { expected?: string | null } = {}): { problem: string } | { id: string } {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { id };
}

export interface PushResult {
  pushed: boolean;
  commit: string | null;
  tagObject: string | null;
  report: HistoryReport | null;
  problem: string | null;
}

/** Checks the destination, the captured commit and its optional tag, pushes them atomically, and reads back main (and the tag). */
export async function pushMain({ repo, url, root, tag = null, tagObject: recordedTag = null, repair = null, github = null, checkGithub = checkRepository, pinCheck = trustedPinCheck(), report = () => {}, beforePush = () => {} }: PushOptions): Promise<PushResult> {
  const refuse = (problem: string, extra: Partial<PushResult> = {}): PushResult => ({ pushed: false, commit: null, tagObject: null, report: null, ...extra, problem });
  if (repair && !tag) return refuse("--repair needs a signed --tag for the repair checkpoint");

  // 1. The destination: one URL, reached as written.
  let named;
  try {
    named = destination(url);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  if (github && named !== null && github.repo.toLowerCase() !== named.toLowerCase()) {
    return refuse(`${url} is ${named}, not --github ${github.repo}`);
  }
  const unreachable = urlProblem(repo, url);
  if (unreachable) return refuse(unreachable);

  const commit = out(localGit(repo), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!commit) return refuse("the clone has no commit");

  const watchedRefs = ["refs/heads/main", ...(tag ? [`refs/tags/${tag}`] : [])];
  let refs;
  try {
    refs = remoteRefs(repo, url, watchedRefs);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  const remoteMain = refs.get("refs/heads/main") ?? null;
  if (remoteMain === null) return refuse(`${url} has no refs/heads/main`);
  if (repair && remoteMain !== repair.expectRemote) return refuse(`${url}'s main is ${remoteMain}, not the expected ${repair.expectRemote}`);
  if (tag !== null && refs.has(`refs/tags/${tag}`)) return refuse(`${url} has tag ${tag} already; tags are never moved`);
  if (out(localGit(repo), ["rev-parse", "--verify", "--quiet", `${remoteMain}^{commit}`]) === null) {
    const fetched = plainGit(repo, ["fetch", "--quiet", "--no-tags", url, "refs/heads/main"]);
    if (fetched.status !== 0) return refuse(`couldn't fetch ${url}'s main: ${fetched.stderr.trim()}`);
  }

  // 2. Offline: repair ancestor and optional signed tag.
  if (repair && localGit(repo).text(["merge-base", "--is-ancestor", repair.lastGood, commit]).status !== 0) {
    return refuse(`${short(repair.lastGood)}, the last good commit, isn't in HEAD's history`, { commit });
  }
  let tagObject: string | null = null;
  if (tag !== null) {
    const tagged = checkTag(repo, tag, commit, { expected: recordedTag });
    if ("problem" in tagged) return refuse(`${tagged.problem}, so nothing was pushed`, { commit });
    tagObject = tagged.id;
  }

  // 3. The commit's first-parent history (from the remote's main, except for a repair), and then its pin upstream.
  const since = repair ? null : remoteMain;
  report(`checking ${commit}${since ? ` as a fast-forward of ${short(since)}` : " from the root"}`);
  const checked = await verifyHistory({ repo, root, expectHead: commit, since, pinCheck });
  for (const check of checked.checks) report(`${check.ok ? "ok  " : "FAIL"} ${check.id}: ${check.text}`);
  if (checked.result !== "passed") return refuse("the commit didn't pass, so nothing was pushed", { commit, report: checked });

  // 4. Optional on-demand GitHub settings audit (--check-github).
  if (github) {
    let found;
    try {
      found = checkGithub({ repo: github.repo, id: github.id, pushKey: github.pushKey }).problems;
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

  // 5. Read back main (and the pushed tag, if any) from the same URL.
  let after;
  try {
    after = remoteRefs(repo, url, watchedRefs);
  } catch (error) {
    return { pushed: true, commit, tagObject, report: checked, problem: `pushed, but ${url}'s refs couldn't be read back: ${error instanceof Error ? error.message : String(error)}` };
  }
  const want = new Map([["refs/heads/main", commit], ...(tagObject ? [[`refs/tags/${tag}`, tagObject] as const] : [])]);
  const wrong = [...want.keys()].filter((ref) => after.get(ref) !== want.get(ref));
  return { pushed: true, commit, tagObject, report: checked, problem: wrong.length ? `pushed, but ${url}'s refs aren't what was pushed (${wrong.join(", ")})` : null };
}

const USAGE = "usage: node scripts/push-main.ts --repo DIR --url URL --root <sha> [--check-github --github OWNER/NAME --github-id N [--push-key FILE]] [--tag NAME [--tag-object <sha>]] [--repair --expect-remote <sha> --last-good <sha>] [--no-pin-check]";

export async function main(argv: readonly string[], io = { out: (text: string) => void process.stdout.write(text), err: (text: string) => void process.stderr.write(text) }, cwd = process.cwd(), pinCheck: PinCheck = trustedPinCheck(), checkGithub: typeof checkRepository = checkRepository): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        repo: { type: "string" }, url: { type: "string" }, root: { type: "string" }, tag: { type: "string" }, "tag-object": { type: "string" },
        "check-github": { type: "boolean", default: false }, github: { type: "string" }, "github-id": { type: "string" }, "push-key": { type: "string" },
        repair: { type: "boolean", default: false }, "expect-remote": { type: "string" }, "last-good": { type: "string" },
        "no-pin-check": { type: "boolean", default: false },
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
  if ((values["check-github"] || values.github !== undefined) && (!/^[\w.-]+\/[\w.-]+$/.test(values.github ?? "") || !/^\d+$/.test(values["github-id"] ?? ""))) {
    return bad("--check-github / --github takes OWNER/NAME, with --github-id");
  }
  if (values.repair && (!SHA.test(values["expect-remote"] ?? "") || !SHA.test(values["last-good"] ?? ""))) return bad("--repair takes --expect-remote and --last-good, both full SHAs");
  const repair = values.repair ? { expectRemote: values["expect-remote"]!, lastGood: values["last-good"]! } : null;
  const github = values.github ? { repo: values.github, id: Number(values["github-id"]), pushKey: values["push-key"] ? fs.readFileSync(values["push-key"], "utf8") : null } : null;
  const result = await pushMain({
    repo: path.resolve(cwd, values.repo),
    url: values.url,
    root: values.root,
    tag: values.tag ?? null,
    tagObject: values["tag-object"] ?? null,
    repair,
    github,
    checkGithub,
    pinCheck: values["no-pin-check"] ? null : pinCheck,
    report: (line) => io.out(`${line}\n`),
  });
  if (result.problem) io.err(`${result.pushed ? "" : "not pushed: "}${result.problem}\n`);
  else io.out(`pushed ${result.commit}${result.tagObject ? ` and tag ${values.tag} (${result.tagObject})` : ""} to ${values.url}; main read back exactly\n`);
  return result.pushed && !result.problem ? 0 : 1;
}

if (import.meta.url.startsWith("file:") && process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
