// node scripts/check-github.ts --repo OWNER/NAME [--id N] [--push-key FILE] [--empty] [--private|--public]
//
// Reads a repository's settings back from GitHub (through `gh api`, as the
// signed-in account) and checks them against what they must be, before the
// repository is used and before it's made public:
//   - it's the repository meant: its full name and, with --id, its numeric id
//     (so a renamed or recreated repository isn't checked by mistake), and its
//     visibility (--private or --public);
//   - exactly the six rulesets in .github/rulesets.json, each read in full:
//     target, enforcement, the refs it covers and leaves out, its rules and
//     its bypass actors (no admin bypass; the deploy key only where listed);
//   - exactly one deploy key that can write, and (--push-key) it's that public key;
//   - with --empty, nothing a private stage could have leaked: no pull request
//     or issue in any state, no release (drafts included), no workflow run and
//     no artifact.
// Commits and refs are checked from git, not here (scripts/push-main.ts reads
// them back). Exit 0 when everything matches, 1 when something doesn't, 2 on a
// usage error.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export interface Ruleset {
  name: string;
  target: string;
  enforcement: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules?: { type: string; parameters?: Record<string, unknown> }[];
  bypass_actors?: { actor_type: string; actor_id?: number | null; bypass_mode: string }[];
}

export const EXPECTED: Ruleset[] = JSON.parse(fs.readFileSync(new URL("../.github/rulesets.json", import.meta.url), "utf8"));

const sorted = (values: readonly string[] = []) => [...values].sort();
const same = (a: readonly string[] = [], b: readonly string[] = []) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** Each way the rulesets read back (each one in full) differ from `expected`. */
export function rulesetProblems(actual: readonly Ruleset[], expected: readonly Ruleset[] = EXPECTED): string[] {
  const problems: string[] = [];
  for (const want of expected) {
    const found = actual.filter((ruleset) => ruleset.name === want.name);
    if (found.length !== 1) {
      problems.push(`${found.length ? `${found.length} rulesets are` : "no ruleset is"} named "${want.name}"`);
      continue;
    }
    const got = found[0]!;
    const label = `ruleset "${want.name}"`;
    // A field the answer leaves out can't show that what it holds is absent: the API omits bypass actors for a token that can't see them.
    for (const field of ["conditions", "rules", "bypass_actors"] as const) {
      if (!(field in got) || got[field] === null || got[field] === undefined) problems.push(`${label}'s ${field} weren't in GitHub's answer, so they can't be checked`);
    }
    if (got.target !== want.target) problems.push(`${label} targets ${got.target}, not ${want.target}`);
    if (got.enforcement !== "active") problems.push(`${label} is ${got.enforcement}, not active`);
    if (!same(got.conditions?.ref_name?.include, want.conditions?.ref_name?.include)) problems.push(`${label} covers ${JSON.stringify(sorted(got.conditions?.ref_name?.include))}, not ${JSON.stringify(sorted(want.conditions?.ref_name?.include))}`);
    if (!same(got.conditions?.ref_name?.exclude, want.conditions?.ref_name?.exclude)) problems.push(`${label} leaves out ${JSON.stringify(sorted(got.conditions?.ref_name?.exclude))}, not ${JSON.stringify(sorted(want.conditions?.ref_name?.exclude))}`);
    if (!same(got.rules?.map((rule) => rule.type), want.rules?.map((rule) => rule.type))) problems.push(`${label} has rules ${JSON.stringify(sorted(got.rules?.map((rule) => rule.type)))}, not ${JSON.stringify(sorted(want.rules?.map((rule) => rule.type)))}`);
    // Each rule's parameters as well, compared exactly: a parameter changes what the rule allows (update_allows_fetch_and_merge:
    // true lets a branch take its upstream's changes). GitHub stores an update rule whose update_allows_fetch_and_merge is false
    // with no parameters and reads it back that way, so .github/rulesets.json states those rules without parameters too.
    for (const rule of want.rules ?? []) {
      const found = (got.rules ?? []).find((candidate) => candidate.type === rule.type);
      if (!found) continue;
      const expected = JSON.stringify(Object.entries(rule.parameters ?? {}).sort());
      const actual = JSON.stringify(Object.entries(found.parameters ?? {}).sort());
      if (expected !== actual) problems.push(`${label}'s ${rule.type} rule has parameters ${actual}, not ${expected}`);
    }
    const actors = (list: Ruleset["bypass_actors"] = []) => list.map((actor) => `${actor.actor_type}:${actor.actor_id ?? "null"}:${actor.bypass_mode}`);
    if (!same(actors(got.bypass_actors), actors(want.bypass_actors))) problems.push(`${label} lets ${JSON.stringify(sorted(actors(got.bypass_actors)))} bypass it, not ${JSON.stringify(sorted(actors(want.bypass_actors)))}`);
  }
  for (const extra of actual.filter((ruleset) => !expected.some((want) => want.name === ruleset.name))) problems.push(`there's an unexpected ruleset "${extra.name}"`);
  return problems;
}

/** Each way the deploy keys differ from one write key (and, given, that public key). */
export function deployKeyProblems(keys: readonly { key: string; read_only: boolean; title?: string }[], pushKey: string | null = null): string[] {
  const writers = keys.filter((key) => !key.read_only);
  if (writers.length !== 1) return [`${writers.length} deploy keys can write; there must be exactly one`];
  const bytes = (key: string) => key.trim().split(/\s+/).slice(0, 2).join(" ");
  if (pushKey !== null && bytes(writers[0]!.key) !== bytes(pushKey)) return [`the deploy key that can write (${writers[0]!.title ?? "untitled"}) isn't the push key given`];
  return [];
}

export interface Inventory {
  pulls: number;
  issues: number;
  releases: number;
  runs: number;
  artifacts: number;
}

/** What a repository about to be made public still holds from its private stage. */
export function inventoryProblems(inventory: Inventory): string[] {
  return Object.entries(inventory).filter(([, count]) => count !== 0).map(([kind, count]) => `${count} ${kind} (in any state); a new repository has none`);
}

export interface RepositoryFacts {
  full_name: string;
  id: number;
  visibility: string;
}

/** Whether the repository read is the one meant. */
export function repositoryProblems(facts: RepositoryFacts, { name, id = null, visibility = null }: { name: string; id?: number | null; visibility?: string | null }): string[] {
  const problems: string[] = [];
  if (facts.full_name.toLowerCase() !== name.toLowerCase()) problems.push(`GitHub answered for ${facts.full_name}, not ${name}`);
  if (id !== null && facts.id !== id) problems.push(`${facts.full_name} is repository ${facts.id}, not ${id}`);
  if (visibility !== null && facts.visibility !== visibility) problems.push(`${facts.full_name} is ${facts.visibility}, not ${visibility}`);
  return problems;
}

/** `gh api` on one endpoint of the named repository, every page; parsed JSON. */
function gh(endpoint: string): unknown {
  const ran = spawnSync("gh", ["api", "--paginate", "--slurp", endpoint], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (ran.status !== 0) throw new Error(`gh api ${endpoint} failed: ${ran.stderr.trim()}`);
  const pages = JSON.parse(ran.stdout) as unknown[];
  return pages.length === 1 && !Array.isArray(pages[0]) ? pages[0] : pages.flatMap((page) => (Array.isArray(page) ? page : [page]));
}

/**
 * How many items a listing holds: a plain list, or pages each holding `key`
 * (workflow_runs, artifacts). A page without the list can't show there are
 * none, so it throws rather than counting it as empty.
 */
export function count(value: unknown, key: string | null = null): number {
  const pages = Array.isArray(value) && key ? value : [value];
  if (!key) {
    if (!Array.isArray(value)) throw new Error("GitHub's answer isn't a list");
    return value.length;
  }
  return pages.reduce((sum: number, page) => {
    const list = page && typeof page === "object" ? (page as Record<string, unknown>)[key] : undefined;
    if (!Array.isArray(list)) throw new Error(`GitHub's answer has no ${key} list, so whether there are any can't be told`);
    return sum + list.length;
  }, 0);
}

export interface RepositoryCheck {
  /** OWNER/NAME. */
  repo: string;
  id?: number | null;
  visibility?: "private" | "public" | null;
  /** The push key's public half, to match the one write deploy key against. */
  pushKey?: string | null;
  /** Also check nothing from a private stage is there. */
  empty?: boolean;
  /** `gh api` on an endpoint (tests replace it). */
  api?: (endpoint: string) => unknown;
}

/** Every way the repository, as GitHub answers now, differs from what it must be; [] when it doesn't. Throws when GitHub can't be asked. */
export function checkRepository({ repo, id = null, visibility = null, pushKey = null, empty = false, api = gh }: RepositoryCheck): { problems: string[]; facts: RepositoryFacts } {
  const problems: string[] = [];
  const facts = api(`repos/${repo}`) as RepositoryFacts;
  problems.push(...repositoryProblems(facts, { name: repo, id, visibility }));
  // The list gives summaries; each ruleset is read in full by its id.
  const summaries = api(`repos/${repo}/rulesets?includes_parents=false`);
  if (!Array.isArray(summaries)) throw new Error("GitHub's ruleset list isn't a list");
  problems.push(...rulesetProblems(summaries.map((summary: { id: number }) => api(`repos/${repo}/rulesets/${summary.id}`) as Ruleset)));
  const keys = api(`repos/${repo}/keys`);
  if (!Array.isArray(keys)) throw new Error("GitHub's deploy key list isn't a list");
  problems.push(...deployKeyProblems(keys, pushKey));
  if (empty) {
    problems.push(...inventoryProblems({
      pulls: count(api(`repos/${repo}/pulls?state=all&per_page=100`)),
      // Issues include pull requests; both must be none.
      issues: count(api(`repos/${repo}/issues?state=all&per_page=100`)),
      releases: count(api(`repos/${repo}/releases?per_page=100`)),
      runs: count(api(`repos/${repo}/actions/runs?per_page=100`), "workflow_runs"),
      artifacts: count(api(`repos/${repo}/actions/artifacts?per_page=100`), "artifacts"),
    }));
  }
  return { problems, facts };
}

export function main(argv: readonly string[]): number {
  let values;
  try {
    ({ values } = parseArgs({ args: [...argv], options: { repo: { type: "string" }, id: { type: "string" }, "push-key": { type: "string" }, empty: { type: "boolean", default: false }, private: { type: "boolean", default: false }, public: { type: "boolean", default: false } } }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (!values.repo || !/^[\w.-]+\/[\w.-]+$/.test(values.repo) || (values.id !== undefined && !/^\d+$/.test(values.id)) || (values.private && values.public)) {
    console.error("usage: node scripts/check-github.ts --repo OWNER/NAME [--id N] [--push-key FILE] [--empty] [--private|--public]");
    return 2;
  }
  const repo = values.repo;
  let checked;
  try {
    checked = checkRepository({ repo, id: values.id ? Number(values.id) : null, visibility: values.private ? "private" : values.public ? "public" : null, pushKey: values["push-key"] ? fs.readFileSync(values["push-key"], "utf8") : null, empty: values.empty });
  } catch (error) {
    console.log(`FAIL ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const { problems, facts } = checked;
  for (const problem of problems) console.log(`FAIL ${problem}`);
  console.log(problems.length ? `${repo}: ${problems.length} problem(s)` : `${repo} (${facts.id}, ${facts.visibility}): the six rulesets, one write deploy key${values.empty ? ", and nothing from a private stage" : ""}, as they must be`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
