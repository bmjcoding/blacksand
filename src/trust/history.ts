// Taking a first-parent history commit by commit, as self-update advances main:
// who signed each commit along the first-parent chain, judged by the
// .allowed_signers list its first parent has (the genesis root by its own list).
// Merged PR side branches carry contributor/day-to-day signatures; the owner's
// hardware-signed merge commit on main is the cryptographic adoption gate.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { catBatch, objectIds, out, type Git } from "./git.ts";
import { SIGNERS, signatureKind, type SignatureKind } from "./signers.ts";

export interface TakenCommit {
  sha: string;
  parents: string[];
  /** The principal whose key signed it. */
  principal: string;
}

export type Taken = { problem: string } | { commits: TakenCommit[] };

export const short = (sha: string) => sha.slice(0, 10);

const UNREADABLE = { problem: "this clone's history can't be read; make a full clone (git fetch --unshallow)" };

interface Signed {
  status: string;
  principal: string;
}

/**
 * Checks every signature on `shas` (SSH-signed commits) against the
 * allowed-signers `text`, in one `git log` (ssh-keygen checks each one, about
 * 12 ms apiece, so long histories get time for it). A signature is good ("G")
 * only when ssh-keygen finds its key in the list, for the principal git then
 * names (%GS): that principal is taken byte for byte, with no second reading of
 * the list here. `dir`: a private folder for the list git reads.
 */
function checkSignatures(git: Git, dir: string, name: string, text: string, shas: readonly string[], into: Map<string, Signed>) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${text}\n`, { mode: 0o600 });
  // -z ends each commit's record with NUL too, so the output is NUL-separated
  // (sha, status, principal) triples: nothing a principal can hold splits them.
  const args = ["-c", "gpg.ssh.program=ssh-keygen", "-c", `gpg.ssh.allowedSignersFile=${file}`, "log", "-z", "--no-walk=unsorted", "--stdin", "--no-show-signature", "--format=%H%x00%G?%x00%GS"];
  const checked = git.text(args, { input: `${shas.join("\n")}\n`, timeout: Math.max(60_000, shas.length * 100) });
  if (checked.status !== 0) return;
  const fields = checked.stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  // Anything but whole triples is output this can't read: record nothing, so every commit is refused.
  if (fields.length % 3 !== 0) return;
  for (let i = 0; i < fields.length; i += 3) into.set(fields[i]!, { status: fields[i + 1]!, principal: fields[i + 2]! });
}

/**
 * The first-parent commits `revs` names (rev-list's arguments: the tip, and ^
 * what's already trusted), oldest first. Each commit on the first-parent chain
 * must carry a good SSH signature from a principal its first parent's
 * .allowed_signers lists, so a commit can't change who may sign it, and only an
 * owner-signed commit on main changes who may sign the ones after it. A
 * signature's kind is read from the raw commit first: only SSH signatures go to
 * git to be checked, so no OpenPGP or X.509 program runs.
 * A commit without a parent is refused unless it's `root` (the clone's first
 * commit, judged by its own list).
 */
export function takeHistory(git: Git, revs: readonly string[], { root = null }: { root?: string | null } = {}): Taken {
  const listed = out(git, ["rev-list", "--first-parent", "--reverse", "--parents", ...revs]);
  if (listed === null) return UNREADABLE;
  const commits = listed
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", ...parents] = line.split(" ");
      return { sha, parents };
    });
  // What each commit is judged by: its first parent's .allowed_signers (the genesis root's own).
  const by = (c: { sha: string; parents: string[] }) => c.parents[0] ?? c.sha;
  const names = [...new Set(commits.map((c) => `${by(c)}:${SIGNERS}`))];
  const ids = objectIds(git, names);
  const raw = catBatch(git, commits.map((c) => c.sha));
  if (!ids || !raw) return UNREADABLE;
  const blob = (name: string) => {
    const found = ids.get(name);
    return found?.type === "blob" ? found.id : null;
  };
  const kinds = new Map<string, SignatureKind | null>(commits.map((c) => [c.sha, raw.get(c.sha)?.type === "commit" ? signatureKind(raw.get(c.sha)?.bytes.toString("utf8") ?? "") : null]));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-signers-"));
  try {
    // Each list once, written out for git, with every signature it judges checked in one git call.
    const lists = new Map<string, string[]>();
    for (const c of commits) {
      const list = blob(`${by(c)}:${SIGNERS}`);
      if (list && kinds.get(c.sha) === "ssh") lists.set(list, [...(lists.get(list) ?? []), c.sha]);
    }
    const texts = catBatch(git, [...lists.keys()]);
    if (!texts) return UNREADABLE;
    const signed = new Map<string, Signed>();
    for (const [list, shas] of lists) checkSignatures(git, dir, list, texts.get(list)?.bytes.toString("utf8") ?? "", shas, signed);

    const taken: TakenCommit[] = [];
    for (const c of commits) {
      const [parent] = c.parents;
      if (parent === undefined && c.sha !== root) return { problem: `commit ${short(c.sha)} has no parent: a history that isn't this clone's` };
      const label = parent === undefined ? `the first commit, ${short(c.sha)},` : `commit ${short(c.sha)}`;
      if (!blob(`${by(c)}:${SIGNERS}`)) return { problem: parent === undefined ? `${label} has no ${SIGNERS}` : `${label} follows ${short(parent)}, which has no ${SIGNERS}` };
      const object = raw.get(c.sha);
      if (object?.type !== "commit") return { problem: `${label} can't be read` };
      const kind = kinds.get(c.sha);
      if (kind !== "ssh") return { problem: `${label} ${kind ? `is signed with ${kind === "unknown" ? "an unrecognized signature" : kind}, not an SSH key in ${SIGNERS}` : "isn't signed"}` };
      const { status, principal } = signed.get(c.sha) ?? { status: "E", principal: "" };
      if (status !== "G") return { problem: `${label} isn't signed by a key in ${SIGNERS} (${status})` };
      taken.push({ sha: c.sha, parents: c.parents, principal });
    }
    return { commits: taken };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
