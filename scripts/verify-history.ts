// node scripts/verify-history.ts --root <sha> [--repo DIR] [--expect-head <sha>] [--since <sha>] [--no-pin-check] [--json]
//
// Whether a clone's HEAD may be pushed to main, or (in CI, after the push) is
// what main should be. Run it from trusted code (a checkout at the last
// verified commit, or an installed verifier) on the candidate clone (--repo).
// Nothing from the candidate runs: its objects are read with git, and its pin
// is judged by this script's own copy of the upstream tag check. HEAD is
// captured once, and everything is about that commit:
//   - with --expect-head, HEAD is exactly that commit (what a push will send);
//   - HEAD's history has exactly one first commit, the one given (--root), so a
//     signed history from somewhere else isn't taken for this one;
//   - every commit is signed by a key its first parent's .allowed_signers lists,
//     and evaluator commits only move the pin (src/trust checkHistory);
//   - the working tree is HEAD's, file by file (compareWorktree);
//   - HEAD's pin.json is a regular file holding a valid pin (validatePin);
//   - with --since (what main was before), HEAD fast-forwards it;
//   - only once all of those pass: each tag the pin names, read from HEAD's pin
//     blob, still names its commit upstream (this reaches the network). With
//     --since, only when the pin changed since then; never with --no-pin-check;
//   - HEAD is still that commit at the end.
// Exit 0 when every check passes, 1 when one fails, 2 on a usage error.
// `./blacksand verify` isn't this: it always exits 4 (verify/no-receipt), so its
// exit code can't gate anything.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkHistory, layoutAt } from "../src/trust/check.ts";
import { REGULAR, catBatch, localGit, objectIds, out, type Git } from "../src/trust/git.ts";
import { pinPath } from "../src/trust/layout.ts";
import { validatePin, type Pin } from "../src/trust/pin.ts";
import { compareWorktree } from "../src/trust/worktree.ts";

export const SCHEMA = "blacksand.verify-history/1" as const;

export interface HistoryCheck {
  id: string;
  ok: boolean;
  text: string;
}

export interface HistoryReport {
  schema: typeof SCHEMA;
  head: string | null;
  result: "passed" | "failed";
  checks: HistoryCheck[];
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const short = (sha: string) => sha.slice(0, 10);

/** `rev`'s pin, read from its blob in `rev`'s own layout: the pin, or why it isn't a regular file holding a valid one. */
export function pinBlob(git: Git, rev: string): { pin: Pin; file: string } | { problem: string } {
  const layout = layoutAt(git, rev);
  if (layout === null) return { problem: `${short(rev)} has more than one package folder, so where its pin is can't be told` };
  const file = pinPath(layout);
  const name = `${rev}:${file}`;
  const id = objectIds(git, [name])?.get(name);
  if (!id) return { problem: `${short(rev)} has no ${file}` };
  if (id.mode !== REGULAR) return { problem: `${file} at ${short(rev)} is mode ${id.mode}, not a regular file (${REGULAR})` };
  const blob = catBatch(git, [id.id])?.get(id.id);
  if (blob?.type !== "blob") return { problem: `${file} at ${short(rev)} can't be read` };
  try {
    return { pin: validatePin(JSON.parse(blob.bytes.toString("utf8"))), file };
  } catch (error) {
    return { problem: `${file} at ${short(rev)} isn't a valid pin: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Why `rev`'s pin isn't a regular file holding a valid pin, or null when it is. */
export function pinProblem(git: Git, rev: string): string | null {
  const read = pinBlob(git, rev);
  return "problem" in read ? read.problem : null;
}

/** Judges a pin online: why a tag it names doesn't name its commit upstream, or null. */
export type PinCheck = (pin: Pin) => Promise<string | null>;

/**
 * This script's own upstream tag check (lib/pin.mjs unreleasedPin, from the
 * checkout this script runs from, never the candidate's), on every channel the
 * pin names. `upstream`: where upstream is (tests); by default upstream's GitHub URL.
 */
export function trustedPinCheck(upstream?: string): PinCheck {
  return async (pin) => {
    const { unreleasedPin } = (await import(new URL("../tooling/blacksand-t3/lib/pin.mjs", import.meta.url).href)) as { unreleasedPin(previous: unknown, next: unknown, url?: string): string | null };
    try {
      return upstream === undefined ? unreleasedPin(null, pin) : unreleasedPin(null, pin, upstream);
    } catch (error) {
      return `upstream couldn't be asked about the pin (${error instanceof Error ? error.message : String(error)}); try again`;
    }
  };
}

export interface Options {
  /** The clone to check (its working tree). */
  repo: string;
  /** The full SHA of the only first commit HEAD's history may have. */
  root: string;
  /** The commit HEAD must be: the one a push will send. */
  expectHead?: string | null;
  /** What main was before this push, when there was one. */
  since?: string | null;
  /** The online check of HEAD's pin; null skips it (--no-pin-check). Runs only after every offline check passed. */
  pinCheck?: PinCheck | null;
}

/** Every offline check, in order, naming everything wrong; then, only if they all passed, the online one. */
export async function verifyHistory({ repo, root, expectHead = null, since = null, pinCheck = trustedPinCheck() }: Options): Promise<HistoryReport> {
  const git = localGit(repo);
  const checks: HistoryCheck[] = [];
  const add = (id: string, problem: string | null, passed: string) => checks.push({ id, ok: problem === null, text: problem ?? passed });
  const done = (head: string | null): HistoryReport => ({ schema: SCHEMA, head, result: checks.length && checks.every((check) => check.ok) ? ("passed" as const) : ("failed" as const), checks });
  const head = out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head) {
    add("history/head", "this clone has no commit", "");
    return done(null);
  }
  if (expectHead !== null) add("history/head", head === expectHead ? null : `HEAD is ${head}, not ${expectHead}`, `HEAD is ${head}, the commit expected`);

  const roots = (out(git, ["rev-list", "--max-parents=0", head]) ?? "").split("\n").filter(Boolean);
  add(
    "history/root",
    roots.length === 1 && roots[0] === root ? null : `HEAD's history has ${roots.length === 1 ? `first commit ${roots[0]}` : roots.length ? `${roots.length} first commits (${roots.join(", ")})` : "no first commit that can be read"}, not only ${root}`,
    `HEAD's only first commit is ${root}`,
  );

  const history = checkHistory(git, { tip: head, start: null });
  add("history/signatures", "commits" in history ? null : history.message, `every one of ${"commits" in history ? history.commits.length : 0} commit(s) is signed by a key its first parent lists (the first commit by its own list), and evaluator commits only move the pin`);

  let tree;
  try {
    tree = compareWorktree(git, head);
  } catch (error) {
    tree = { refused: `the working tree couldn't be read: ${error instanceof Error ? error.message : String(error)}`, differs: [], outside: [] };
  }
  add("history/working-tree", tree.refused ?? (tree.differs.length ? `${tree.differs.length} path(s) differ from ${short(head)}: ${tree.differs.slice(0, 5).join(", ")}${tree.differs.length > 5 ? ", …" : ""}` : null), `every file is ${short(head)}'s`);

  const pinned = pinBlob(git, head);
  add("pin/valid", "problem" in pinned ? pinned.problem : null, "problem" in pinned ? "" : `${pinned.file} at ${short(head)} is a regular file holding a valid pin`);

  let pinChanged = true;
  if (since !== null) {
    const known = out(git, ["rev-parse", "--verify", "--quiet", `${since}^{commit}`]);
    const ancestry = known === null ? null : git.text(["merge-base", "--is-ancestor", known, head]).status;
    add("history/fast-forward", known === null ? `${since} isn't in this clone` : ancestry === 0 ? null : ancestry === 1 ? `HEAD doesn't fast-forward ${short(known)}` : `whether HEAD fast-forwards ${short(known)} can't be read`, `HEAD fast-forwards ${short(since)}`);
    if (known !== null && ancestry === 0 && !("problem" in pinned)) {
      const before = pinBlob(git, known);
      pinChanged = "problem" in before || JSON.stringify(before.pin) !== JSON.stringify(pinned.pin) || before.file !== pinned.file;
    }
  }

  // The network, and anything that judges the pin, only for a candidate that passed every offline check.
  if (pinCheck && pinChanged) {
    if (!checks.every((check) => check.ok) || "problem" in pinned) add("pin/upstream", "not checked upstream: an offline check above failed", "");
    else {
      const problem = await pinCheck(pinned.pin);
      add("pin/upstream", problem ? `the pin ${problem}` : null, `every tag the pin at ${short(head)} names still names its commit upstream`);
    }
  } else if (pinChanged) {
    checks.push({ id: "pin/upstream", ok: true, text: "not checked upstream (--no-pin-check): check the pin's tags before relying on it" });
  }

  const now = out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (now !== head) add("history/head", `HEAD moved from ${short(head)} to ${now ? short(now) : "nothing"} while it was checked`, "");
  return done(head);
}

const USAGE = "usage: node scripts/verify-history.ts --root <sha> [--repo DIR] [--expect-head <sha>] [--since <sha>] [--no-pin-check] [--json]";

type Io = { out: (text: string) => void; err: (text: string) => void };
const STDIO: Io = { out: (text) => void process.stdout.write(text), err: (text) => void process.stderr.write(text) };

/** The parsed command line, or a usage error's text. */
function parse(argv: readonly string[], cwd: string): { repo: string; root: string; expectHead: string | null; since: string | null; pinCheck: boolean; json: boolean } | string {
  let values;
  try {
    ({ values } = parseArgs({ args: [...argv], options: { root: { type: "string" }, repo: { type: "string" }, "expect-head": { type: "string" }, since: { type: "string" }, "no-pin-check": { type: "boolean", default: false }, json: { type: "boolean", default: false } } }));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!values.root || !SHA.test(values.root)) return "--root takes the first commit's full SHA (40 or 64 lowercase hex characters)";
  if (values["expect-head"] !== undefined && !SHA.test(values["expect-head"])) return "--expect-head takes a full commit SHA";
  const repo = path.resolve(cwd, values.repo ?? ".");
  if (!fs.existsSync(repo)) return `${repo} doesn't exist`;
  return { repo, root: values.root, expectHead: values["expect-head"] ?? null, since: values.since ?? null, pinCheck: !values["no-pin-check"], json: values.json };
}

/** The command line: the exit code (0 passed, 1 failed, 2 usage). `pinCheck`: the online check (tests replace it). */
export async function main(argv: readonly string[], io: Io = STDIO, cwd = process.cwd(), pinCheck: PinCheck = trustedPinCheck()): Promise<number> {
  const args = parse(argv, cwd);
  if (typeof args === "string") {
    io.err(`${args}\n${USAGE}\n`);
    return 2;
  }
  const report = await verifyHistory({ repo: args.repo, root: args.root, expectHead: args.expectHead, since: args.since, pinCheck: args.pinCheck ? pinCheck : null });
  if (args.json) io.out(`${JSON.stringify(report, null, 2)}\n`);
  else io.out(`${[...report.checks.map((check) => `${check.ok ? "ok  " : "FAIL"} ${check.id}: ${check.text}`), report.result === "passed" ? `passed: ${report.head}` : "failed"].join("\n")}\n`);
  return report.result === "passed" ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
