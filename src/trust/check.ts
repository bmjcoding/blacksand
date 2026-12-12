// Whether a tip may be built: the one check self-update and a fresh clone's
// verifyHead share. Trust comes from main's first-parent history, never from
// HEAD: every first-parent commit since a trusted one is taken by takeHistory,
// verified against its first parent's .allowed_signers list, and the whole
// history behind tip must descend from a single genesis root.

import * as fs from "node:fs";
import * as path from "node:path";

import { REGULAR, catBatch, localGit, objectIds, out, type Git } from "./git.ts";
import { short, takeHistory, type TakenCommit } from "./history.ts";
import { SIGNERS, listedKeys, type ListedKey } from "./signers.ts";
import { compareWorktree, type WorkingTree } from "./worktree.ts";

/** Why a tip isn't verified: "refused" for good. */
export interface Unverified {
  result: "refused";
  message: string;
}

export interface Verified {
  result: "verified";
  message: string;
}

const FULL_CLONE = "make a full clone (git fetch --unshallow)";

/** A first-parent history every commit of which was taken. */
export interface TakenHistory {
  result: "verified";
  commits: TakenCommit[];
}

/**
 * Whether every first-parent commit behind `tip` may be taken. A shallow clone
 * is refused (what it lacks can't be checked), and the history behind `tip`
 * must have a single genesis root (no merged unrelated history). From `start`
 * (a commit already verified here) when it's on tip's first-parent chain, else
 * from the chain's first commit, every first-parent commit since is taken by
 * takeHistory.
 */
export function checkHistory(git: Git, { tip, start }: { tip: string; start: string | null }): Unverified | TakenHistory {
  if (out(git, ["rev-parse", "--is-shallow-repository"]) !== "false") {
    return { result: "refused", message: `this clone is shallow: the history ${short(tip)} is checked along isn't all here; ${FULL_CLONE}` };
  }
  const chain = (out(git, ["rev-list", "--first-parent", "--reverse", tip]) ?? "").split("\n").filter(Boolean);
  if (chain.at(-1) !== tip) return { result: "refused", message: `this clone's history behind ${short(tip)} can't be read; ${FULL_CLONE}` };
  const roots = (out(git, ["rev-list", "--max-parents=0", tip]) ?? "").split("\n").filter(Boolean);
  if (roots.length !== 1 || roots[0] !== chain[0]) {
    return { result: "refused", message: `history behind ${short(tip)} has ${roots.length} root commit(s) (${roots.map(short).join(", ") || "none"}), not only ${short(chain[0] ?? "")}` };
  }
  const from = start === null ? 0 : Math.max(0, chain.indexOf(start));
  const taken = takeHistory(git, from ? [tip, `^${chain[from]}`] : [tip], { root: from ? null : (chain[0] ?? null) });
  if ("problem" in taken) return { result: "refused", message: taken.problem };
  return { result: "verified", commits: taken.commits };
}

/** Whether `tip` may be built: its first-parent history verified from `start` (or root). */
export function checkTip(git: Git, { tip, start }: { tip: string; start: string | null }): Unverified | (Verified & { commits: TakenCommit[] }) {
  const taken = checkHistory(git, { tip, start });
  if (!("commits" in taken)) return taken;
  return { result: "verified", message: `${short(tip)} verified here`, commits: taken.commits };
}

/** Where a clone keeps the last HEAD verified in it, and when: in its git directory, so a fresh clone starts without one. */
export const RECORD = "blacksand-trust-v1-verified";

const recordOf = (git: Git, record: string) => {
  const file = out(git, ["rev-parse", "--path-format=absolute", "--git-path", record]);
  return file ? path.resolve(file) : null;
};

/** The commit recorded as verified, unless the clock now reads earlier than when it was (it was ahead then, or has been set back since). */
export function verifiedHere(git: Git, record: string, now: number): string | null {
  const file = recordOf(git, record);
  if (!file) return null;
  try {
    const [sha = "", at] = fs.readFileSync(file, "utf8").trim().split(" ");
    return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha) && /^\d+$/.test(at ?? "") && Number.isSafeInteger(Number(at)) && Number(at) <= now ? sha : null;
  } catch {
    return null;
  }
}

/** Records only checks made by this verifier; legacy stamps are never read. */
export function writeVerified(git: Git, record: string, head: string, now: number): void {
  const file = recordOf(git, record);
  if (file) fs.writeFileSync(file, `${head} ${Math.floor(now)}\n`, { mode: 0o600 });
}

/**
 * Whether `repo`'s HEAD may be built, worked out as self-update would have for
 * the commits it didn't bring, by the same check (checkTip). It starts at the
 * commit last verified here, when it's on HEAD's first-parent chain, else at the
 * clone's first commit. A HEAD that passes is recorded with the time (`now`, by
 * this machine's clock), so it's checked once.
 */
export function verifyHead({ repo, now, record = RECORD, git = localGit(repo) }: { repo: string; now: number; record?: string; git?: Git }): Unverified | Verified {
  const head = out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head) return { result: "refused", message: "this clone has no commit" };
  const recorded = verifiedHere(git, record, now);
  if (recorded === head) return { result: "verified", message: `${short(head)} was verified here` };
  const verdict = checkTip(git, { tip: head, start: recorded });
  if (out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) !== head) {
    return { result: "refused", message: `HEAD moved while ${short(head)} was checked` };
  }
  if (verdict.result === "verified") writeVerified(git, record, head, now);
  return { result: verdict.result, message: verdict.message };
}

/**
 * What a person compares with the independently published values before
 * trusting a clone: its first commits and the keys listed at the first commit
 * and at HEAD. The clone says this about itself, so it vouches for nothing on
 * its own; it only saves reading the same with git and ssh-keygen.
 */
export interface Anchor {
  /** Every commit behind HEAD with no parent (one, in a clone of a single history). */
  roots: string[];
  /** The keys the first commit's own list names; null unless there's exactly one first commit with a list. */
  rootSigners: ListedKey[] | null;
  /** The keys HEAD's list names: who may sign the next commit. */
  headSigners: ListedKey[] | null;
}

export interface HeadCheck {
  /** The commit checked, or null when there's none. */
  head: string | null;
  /** Its first-parent history, judged by signatures alone (checkHistory). */
  history: Unverified | TakenHistory;
  /** The working tree, file by file, against that commit's tree (compareWorktree). */
  tree: WorkingTree;
  /** The first commit and listed keys, for comparing with what's published (checkHead fills it in). */
  anchor?: Anchor;
}

/** The keys `rev`'s allowed-signers list names, or null when it has none (or it isn't a regular file). */
function signersAt(git: Git, rev: string): ListedKey[] | null {
  const name = `${rev}:${SIGNERS}`;
  if (objectIds(git, [name])?.get(name)?.mode !== REGULAR) return null;
  const blob = catBatch(git, [name])?.get(name);
  return blob?.type === "blob" ? listedKeys(blob.bytes.toString("utf8")) : null;
}

/** `head`'s first commits and the keys listed at the first one and at `head` (Anchor). */
export function anchorOf(git: Git, head: string): Anchor {
  const roots = (out(git, ["rev-list", "--max-parents=0", head]) ?? "").split("\n").filter(Boolean);
  return { roots, rootSigners: roots.length === 1 ? signersAt(git, roots[0]!) : null, headSigners: signersAt(git, head) };
}

/**
 * Whether the clone at `git` runs signed code: HEAD's first-parent history
 * taken from its first commit (judged by its own list), every time, recording
 * nothing, and the working tree compared with that commit's tree, file by file.
 * HEAD is read again at the end: a checkout while this ran is refused, never
 * reported as the commit it left.
 */
export function checkHead(git: Git): HeadCheck {
  const head = out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head) return { head: null, history: { result: "refused", message: "this clone has no commit" }, tree: { refused: "there's no commit to compare the working tree with", differs: [], outside: [] } };
  const history = checkHistory(git, { tip: head, start: null });
  let tree = compareWorktree(git, head);
  const now = out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (now !== head) tree = { refused: `HEAD moved from ${short(head)} to ${now ? short(now) : "nothing"} while it was checked`, differs: [], outside: [] };
  return { head, history, tree, anchor: anchorOf(git, head) };
}
