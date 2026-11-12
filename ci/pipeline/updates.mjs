// `blacksand updates`, on the machine that holds the owner key (docs/decisions/0003-update-pipeline.md): what's held on a channel, worked
// out here from the verified clone and public sources (ci/pipeline/held.mjs: upstream's git and the registries; no
// upstream code runs), with the evidence for each hold, and the exact entry an approval takes. CI's message is only a
// hint for where to look: nothing here reads it.
//
//   blacksand updates [--channel nightly]
//     Lists what's held, and why: an approval (the red flag, what earlier versions showed, what this one shows, and
//     the entry), a fix, or only time.
//   blacksand updates --approve NAME@VERSION --flag FLAG --reason TEXT [--approve … --flag … --reason …]
//     Writes those entries to tooling/blacksand-t3/lib/dependency-approvals.json, each only if this machine's own
//     derivation shows that exact version held on that exact flag, and checks the file still parses.
//   blacksand updates --approve-host HOST | --approve-tool NAME@VERSION | --approve-source KEY  --reason TEXT
//     Writes the one line that settles that hold to lib/known-hosts.txt, lib/known-device-tools.txt or
//     lib/known-resolutions.txt (with the integrity the lockfile states), only if this machine's derivation holds it.
// It runs only in a clone that is the owner's signed code with nothing changed in its working tree (blacksand
// verify's two checks), and checks that again just before it writes.
//
// It signs nothing and commits nothing. The owner reviews the change, signs the commit and pushes: that signature is
// the approval. A rule that no longer matches is a fix a builder drafts; this lists it.

import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { parseDependencyApprovals, readDependencyApprovals } from "../../tooling/blacksand-t3/lib/dependency-approvals.mjs";
import { readPin } from "../../tooling/blacksand-t3/lib/pin.mjs";
import { knownResolutions } from "../../tooling/blacksand-t3/lib/gates.mjs";
import { ENTRY, INTEGRITY, approvalsAsked, deriveHeld, hostsAsked, sourcesAsked, toolsAsked, upstreamGit } from "./held.mjs";
import { ROOT } from "./upstreams.mjs";

export const APPROVALS = "tooling/blacksand-t3/lib/dependency-approvals.json";
export const LISTS = { host: "tooling/blacksand-t3/lib/known-hosts.txt", tool: "tooling/blacksand-t3/lib/known-device-tools.txt", source: "tooling/blacksand-t3/lib/known-resolutions.txt" };

/** Throws unless the clone at `root` is the owner's signed code, history and working tree both (src/trust checkHead). */
export async function verifyClone(root) {
  const { checkHead } = await import("../../src/trust/check.ts");
  const { localGit } = await import("../../src/trust/git.ts");
  const { history, tree } = checkHead(localGit(root));
  if (history.result !== "verified") throw new Error(`this clone isn't the owner's signed code (${history.message}); blacksand verify says more`);
  if (tree.refused) throw new Error(`this clone's files can't be compared with its commit (${tree.refused}); blacksand verify says more`);
  if (tree.differs.length) throw new Error(`this clone's files aren't its signed commit's (${tree.differs.slice(0, 5).map((d) => d.path ?? d).join(", ")}${tree.differs.length > 5 ? ", …" : ""}): commit or discard them first; blacksand verify says more`);
}

/** The entries in a list file (known-hosts.txt and the like): each line's first word, comments left out. */
const entriesOf = (text) => text.split("\n").map((line) => line.replace(/#.*/, "").trim().split(/\s+/)[0]).filter(Boolean);

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Adds the one line that settles a host, device-tool or source hold to its list's text, refusing anything `held`
 * doesn't hold. Every part of the line is checked against its grammar (one host, one name@version, one integrity; a
 * reason on one line), and the finished file is read back: its only change must be exactly the requested entry.
 */
export function addListed(kind, text, item, reason, held) {
  if (typeof reason !== "string" || !reason.trim() || reason.includes("<why") || /[\r\n]/.test(reason)) throw new Error(`refusing: ${item} needs your reason, on one line`);
  const grammar = kind === "host" ? HOST : ENTRY;
  if (!grammar.test(String(item))) throw new Error(`refusing: ${JSON.stringify(item)} isn't one ${kind === "host" ? "hostname" : "name@version"}`);
  const asked = { host: hostsAsked(held).map((h) => h.host), tool: toolsAsked(held), source: sourcesAsked(held).map((x) => x.key) }[kind];
  if (!asked.includes(item)) throw new Error(`refusing: nothing this machine worked out holds ${item} as a ${kind}, so there's nothing to list`);
  if (entriesOf(text).includes(item)) throw new Error(`refusing: ${item} is listed already`);
  const integrity = kind === "source" ? sourcesAsked(held).find((x) => x.key === item).integrity : null;
  if (kind === "source" && !INTEGRITY.test(String(integrity))) throw new Error(`refusing: ${item}'s integrity isn't one`);
  const next = `${text.replace(/\n*$/, "\n")}${kind === "source" ? `${item} ${integrity}` : item} # ${reason.trim()}\n`;
  // Read back as the build reads it: the change is the one entry asked for, and nothing else.
  const added = entriesOf(next).filter((entry) => !entriesOf(text).includes(entry));
  if (added.length !== 1 || added[0] !== item || entriesOf(next).length !== entriesOf(text).length + 1) throw new Error(`refusing: writing ${item} would change more than that one entry`);
  if (kind === "source") {
    const [before, after] = [knownResolutions(text), knownResolutions(next)];
    if (after.size !== before.size + 1 || after.get(item) !== integrity) throw new Error(`refusing: writing ${item} would change more than that one entry`);
  }
  return next;
}

/** The held list as lines for the owner: each release, and each hold with its evidence and what settles it. */
export function describe(held) {
  const lines = [`${held.channel}: pinned ${held.pinned}; ${held.releases.length} newer release(s), ${held.releases.filter((r) => r.held).length} held.`];
  for (const release of held.releases) {
    if (!release.held) {
      lines.push(`  ${release.ref}: passes the dependency checks (any other hold, a rule, a host or the build, shows in \`blacksand t3 check --ref ${release.ref}\`)`);
      continue;
    }
    lines.push(`  ${release.ref}:`);
    for (const a of release.approval) {
      lines.push(`    needs your approval: ${a.package} ${a.flag} (before: ${a.before}; now: ${a.now})`);
      lines.push(`      blacksand updates --approve ${a.package} --flag ${a.flag} --reason "<why you accept it>"`);
    }
    for (const h of release.hosts ?? []) lines.push(`    needs your approval: new host ${h.host} (${h.where}): find what talks to it, then\n      blacksand updates --approve-host ${h.host} --reason "<what reaches it, and why that's fine>"   (or a strip rule)`);
    for (const tool of release.tools ?? []) lines.push(`    needs your review: device tool ${tool}: read it for network calls, then\n      blacksand updates --approve-tool ${tool} --reason "<what you read>"`);
    for (const x of release.sources ?? []) lines.push(`    needs your approval: ${x.key} comes from ${x.from}, not the npm registry\n      blacksand updates --approve-source ${x.key} --reason "<why those exact bytes are fine>"`);
    for (const line of release.rules ?? []) lines.push(`    needs a fix (a builder's rule repair in lib/rules.mjs): ${line}`);
    for (const line of release.fix) lines.push(`    needs a fix: ${line}`);
    for (const t of release.time) lines.push(`    waiting, no action: ${t.pkg} (published ${t.publishedAt})`);
  }
  // The provider lane: each pinned provider CLI's newer versions that wait (lib/gates.mjs providerGate).
  for (const provider of held.providers ?? []) {
    lines.push(`  provider ${provider.name} (pinned ${provider.pinned}${provider.eligible ? `; ${provider.eligible} passes every check, for the evaluator to move to` : ""}):`);
    for (const a of provider.approval) {
      lines.push(`    needs your approval: ${a.package} ${a.flag} (before: ${a.before}; now: ${a.now})`);
      lines.push(`      blacksand updates --approve ${a.package} --flag ${a.flag} --reason "<why you accept it>"`);
    }
    for (const line of provider.fix) lines.push(`    needs a look: ${line}`);
    for (const t of provider.time) lines.push(`    waiting, no action: ${t.pkg} (published ${t.publishedAt})`);
  }
  return lines;
}

/**
 * Adds each of `asked` ([{ package, flag, reason }]) to the approvals file's text, refusing any that `held` (this
 * machine's derivation) doesn't show held, any already there, and any without a reason. Returns the new text.
 */
export function addApprovals(text, asked, held) {
  const open = approvalsAsked(held);
  const file = JSON.parse(text);
  const existing = parseDependencyApprovals(text);
  for (const { package: pkg, flag, reason } of asked) {
    if (!open.some((a) => a.package === pkg && a.flag === flag)) throw new Error(`refusing: nothing this machine worked out holds ${pkg} on ${flag}, so there's nothing to approve`);
    if (existing.some((a) => a.package === pkg && a.flag === flag)) throw new Error(`refusing: ${pkg} ${flag} is approved already`);
    if (typeof reason !== "string" || !reason.trim() || reason.includes("<why")) throw new Error(`refusing: ${pkg} ${flag} needs your reason`);
    file.approvals.push({ package: pkg, flag, reason: reason.trim() });
  }
  const next = `${JSON.stringify(file, null, 2)}\n`;
  parseDependencyApprovals(next);
  return next;
}

/** The command: `verify()` throws unless this clone is the owner's signed code; `derive(channel)` gives the held list. */
export async function updates(argv, { root = ROOT, verify, derive, out = console.log }) {
  const { values } = parseArgs({ args: argv, options: { channel: { type: "string", default: "nightly" }, approve: { type: "string", multiple: true }, flag: { type: "string", multiple: true }, reason: { type: "string", multiple: true }, "approve-host": { type: "string" }, "approve-tool": { type: "string" }, "approve-source": { type: "string" } } });
  const approve = values.approve ?? [];
  const listed = Object.keys(LISTS).filter((kind) => values[`approve-${kind}`] !== undefined);
  if (listed.length && (listed.length > 1 || approve.length || (values.reason ?? []).length !== 1)) throw new Error("--approve-host, --approve-tool and --approve-source each take one item and one --reason, alone");
  if (!listed.length && (approve.length !== (values.flag ?? []).length || approve.length !== (values.reason ?? []).length)) throw new Error("each --approve needs its own --flag and --reason");
  await verify();
  const held = await derive(values.channel);
  for (const line of describe(held)) out(line);
  if (listed.length) {
    const [kind] = listed;
    const item = values[`approve-${kind}`];
    // Checked again just before writing: the derivation can take minutes.
    await verify();
    const file = path.join(root, LISTS[kind]);
    fs.writeFileSync(file, addListed(kind, fs.readFileSync(file, "utf8"), item, values.reason[0], held));
    out(`Wrote ${item} to ${LISTS[kind]}. Nothing is signed or committed: review it (git diff), then sign the commit and push it yourself.`);
    return 0;
  }
  if (!approve.length) return 0;
  await verify();
  const file = path.join(root, APPROVALS);
  const asked = approve.map((pkg, i) => ({ package: pkg, flag: values.flag[i], reason: values.reason[i] }));
  fs.writeFileSync(file, addApprovals(fs.readFileSync(file, "utf8"), asked, held));
  out(`Wrote ${asked.length} entr${asked.length === 1 ? "y" : "ies"} to ${APPROVALS}. Nothing is signed or committed: review it (git diff), then sign the commit and push it yourself.`);
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  const verify = () => verifyClone(ROOT);
  const derive = async (channel) => {
    const { openAdvisories } = await import("../../tooling/blacksand-t3/lib/evaluate.mjs");
    return deriveHeld({ channel, pin: readPin(), approvals: readDependencyApprovals(), providerAdvisories: openAdvisories, ...(await upstreamGit()) });
  };
  try {
    process.exitCode = await updates(process.argv.slice(2), { verify, derive });
  } catch (error) {
    console.error(`blacksand updates: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
