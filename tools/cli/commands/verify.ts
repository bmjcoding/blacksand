// blacksand verify: whether this machine runs what it should (blacksand.verify/1).
// Read-only, offline. Checks that this clone's HEAD has a signed first-parent
// history from a single genesis root and that the working tree matches HEAD.

import * as path from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";

import { emit, usageError, type Command } from "../../../src/core/command.ts";
import { EXIT, SCHEMA, blacksandInfo, errorEnvelope, type Check, type VerifyEnvelope, type Warning } from "../../../src/core/envelope.ts";
import { checkHead, type Anchor, type HeadCheck } from "../../../src/trust/check.ts";
import type { ListedKey } from "../../../src/trust/signers.ts";
import { localGit } from "../../../src/trust/git.ts";

/** This clone: three folders above tools/cli/commands/verify.ts. */
const ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** How many paths a check's text names. */
const SHOWN = 5;

const listed = (paths: readonly string[]) => `${paths.slice(0, SHOWN).join(", ")}${paths.length > SHOWN ? ", …" : ""}`;

/** The checks a HeadCheck makes, and the commit blacksand runs when they pass. */
export function trustChecks({ head, history, tree }: HeadCheck): { checks: Check[]; commit: string | null } {
  const taken = "commits" in history;
  const at = head ? head.slice(0, 10) : "";
  const ignored = tree.outside.length ? ` (ignored, so outside the comparison: ${listed(tree.outside)})` : "";
  const checks: Check[] = [
    { id: "trust/history", ok: taken, text: taken ? `${at}: the first commit is signed by a key it lists itself, and every later first-parent commit by a key its first parent lists` : history.message },
    {
      id: "trust/working-tree",
      ok: head !== null && tree.refused === null && !tree.differs.length,
      text: tree.refused ?? (tree.differs.length ? `${tree.differs.length} path(s) differ from ${at}, so what runs here isn't only what was verified: ${listed(tree.differs)}` : `every file is ${at}'s${ignored}`),
    },
  ];
  return { checks, commit: checks.every((check) => check.ok) ? head : null };
}

/** Why a single binary doesn't verify: what it would check a clone against doesn't exist yet. */
const NO_ANCHOR =
  "a downloaded blacksand has no trust anchor yet: blacksand init will record your signing key and first commit; until then, verify from a clone (./blacksand verify)";

/** Said beside the anchor lines: they're the clone's own word. */
export const ANCHOR_NOTE =
  "compare the first commit and keys with the published ones before you trust a clone; this clone can't vouch for itself (docs/install/clone.md)";

const keyLine = (key: ListedKey) => `${key.principals} ${key.type || "(no key type)"} ${key.fingerprint ?? "(unreadable key)"}`;

/** The anchor as text lines: the first commit(s), the first commit's keys, and HEAD's when they differ. */
export function anchorLines({ roots, rootSigners, headSigners }: Anchor): string[] {
  const lines = [roots.length === 1 ? `first commit: ${roots[0]}` : `first commits: ${roots.length ? roots.join(", ") : "none"} (a single history has one)`];
  for (const key of rootSigners ?? []) lines.push(`first commit lists: ${keyLine(key)}`);
  const same = JSON.stringify(rootSigners) === JSON.stringify(headSigners);
  if (!same) for (const key of headSigners ?? []) lines.push(`HEAD lists: ${keyLine(key)}`);
  return [...lines, `note: ${ANCHOR_NOTE}`];
}

const NO_RECEIPT: Warning = { code: "verify/no-receipt", text: "nothing has been applied on this machine yet, so there's no receipt to compare it with" };

export const verify: Command = {
  name: "verify",
  summary: "check this machine against what was last applied",
  usage: "blacksand verify [--json]",
  async run(args, ctx) {
    if (args.length) return usageError(ctx, `usage: ${this.usage}`);
    if (isSea()) return emit(ctx, errorEnvelope("verify/no-anchor", NO_ANCHOR), `not verified: ${NO_ANCHOR}`, EXIT.refused);
    const head = (ctx.headCheck ?? (() => checkHead(localGit(ROOT))))();
    const { checks, commit } = trustChecks(head);
    // No receipt yet: whatever the checks say, the machine itself isn't verified.
    const envelope: VerifyEnvelope = { schema: SCHEMA.verify, blacksand: { ...blacksandInfo(), commit }, result: "refused", checks, warnings: [NO_RECEIPT], ...(head.anchor ? { anchor: head.anchor } : {}) };
    const text = [...checks.map((check) => `${check.ok ? "ok  " : "FAIL"} ${check.id}: ${check.text}`), ...(head.anchor ? anchorLines(head.anchor) : []), `not verified: ${NO_RECEIPT.text}`].join("\n");
    return emit(ctx, envelope, text, EXIT.refused);
  },
};
