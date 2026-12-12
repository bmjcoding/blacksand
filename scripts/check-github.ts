// node scripts/check-github.ts --repo OWNER/NAME [--id N] [--push-key FILE] [--private|--public]
//
// Reads a repository's settings back from GitHub (through `gh api`, as the
// signed-in account) and checks them against what they must be:
//   - it's the repository meant: its full name and, with --id, its numeric id,
//     its visibility (--private or --public), and rebase merges disabled so
//     GitHub never strips commit signatures;
//   - exactly the five rulesets in .github/rulesets.json, each read in full:
//     target, enforcement, the refs it covers and leaves out, its rules and
//     its bypass actors (no admin bypass; the deploy key only where listed);
//   - exactly one deploy key that can write, and (--push-key) it's that public key.
// Commits and refs are checked from git, not here (scripts/push-main.ts and
// scripts/land-pr.ts read them back). Exit 0 when everything matches, 1 when
// something doesn't, 2 on a usage error.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import rulesets from "../.github/rulesets.json" with { type: "json" };

export interface Ruleset {
  name: string;
  target: string;
  enforcement: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules?: { type: string; parameters?: Record<string, unknown> }[];
  bypass_actors?: { actor_type: string; actor_id?: number | null; bypass_mode: string }[];
}

export const EXPECTED: Ruleset[] = rulesets as Ruleset[];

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
    for (const field of ["conditions", "rules", "bypass_actors"] as const) {
      if (!(field in got) || got[field] === null || got[field] === undefined) problems.push(`${label}'s ${field} weren't in GitHub's answer, so they can't be checked`);
    }
    if (got.target !== want.target) problems.push(`${label} targets ${got.target}, not ${want.target}`);
    if (got.enforcement !== "active") problems.push(`${label} is ${got.enforcement}, not active`);
    if (!same(got.conditions?.ref_name?.include, want.conditions?.ref_name?.include)) problems.push(`${label} covers ${JSON.stringify(sorted(got.conditions?.ref_name?.include))}, not ${JSON.stringify(sorted(want.conditions?.ref_name?.include))}`);
    if (!same(got.conditions?.ref_name?.exclude, want.conditions?.ref_name?.exclude)) problems.push(`${label} leaves out ${JSON.stringify(sorted(got.conditions?.ref_name?.exclude))}, not ${JSON.stringify(sorted(want.conditions?.ref_name?.exclude))}`);
    if (!same(got.rules?.map((rule) => rule.type), want.rules?.map((rule) => rule.type))) problems.push(`${label} has rules ${JSON.stringify(sorted(got.rules?.map((rule) => rule.type)))}, not ${JSON.stringify(sorted(want.rules?.map((rule) => rule.type)))}`);
    for (const rule of want.rules ?? []) {
      const found = (got.rules ?? []).find((candidate) => candidate.type === rule.type);
      if (!found) continue;
      const expectedParams = JSON.stringify(Object.entries(rule.parameters ?? {}).sort());
      const actualParams = JSON.stringify(Object.entries(found.parameters ?? {}).sort());
      if (expectedParams !== actualParams) problems.push(`${label}'s ${rule.type} rule has parameters ${actualParams}, not ${expectedParams}`);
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

export interface RepositoryFacts {
  full_name: string;
  id: number;
  visibility: string;
  allow_rebase_merge?: boolean;
}

/** Whether the repository read is the one meant. */
export function repositoryProblems(facts: RepositoryFacts, { name, id = null, visibility = null }: { name: string; id?: number | null; visibility?: string | null }): string[] {
  const problems: string[] = [];
  if (facts.full_name.toLowerCase() !== name.toLowerCase()) problems.push(`GitHub answered for ${facts.full_name}, not ${name}`);
  if (id !== null && facts.id !== id) problems.push(`${facts.full_name} is repository ${facts.id}, not ${id}`);
  if (visibility !== null && facts.visibility !== visibility) problems.push(`${facts.full_name} is ${facts.visibility}, not ${visibility}`);
  if (facts.allow_rebase_merge === true) problems.push(`${facts.full_name} has allow_rebase_merge enabled (GitHub rebase merges strip signatures; disable it in repo settings)`);
  return problems;
}

/** `gh api` on one endpoint of the named repository, every page; parsed JSON. */
function gh(endpoint: string): unknown {
  const ran = spawnSync("gh", ["api", "--paginate", "--slurp", endpoint], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (ran.status !== 0) throw new Error(`gh api ${endpoint} failed: ${ran.stderr.trim()}`);
  const pages = JSON.parse(ran.stdout) as unknown[];
  return pages.length === 1 && !Array.isArray(pages[0]) ? pages[0] : pages.flatMap((page) => (Array.isArray(page) ? page : [page]));
}

export interface RepositoryCheck {
  /** OWNER/NAME. */
  repo: string;
  id?: number | null;
  visibility?: "private" | "public" | null;
  /** The push key's public half, to match the one write deploy key against. */
  pushKey?: string | null;
  /** `gh api` on an endpoint (tests replace it). */
  api?: (endpoint: string) => unknown;
}

/** Every way the repository, as GitHub answers now, differs from what it must be; [] when it doesn't. Throws when GitHub can't be asked. */
export function checkRepository({ repo, id = null, visibility = null, pushKey = null, api = gh }: RepositoryCheck): { problems: string[]; facts: RepositoryFacts } {
  const problems: string[] = [];
  const facts = api(`repos/${repo}`) as RepositoryFacts;
  problems.push(...repositoryProblems(facts, { name: repo, id, visibility }));
  const summaries = api(`repos/${repo}/rulesets?includes_parents=false`);
  if (!Array.isArray(summaries)) throw new Error("GitHub's ruleset list isn't a list");
  problems.push(...rulesetProblems(summaries.map((summary: { id: number }) => api(`repos/${repo}/rulesets/${summary.id}`) as Ruleset)));
  const keys = api(`repos/${repo}/keys`);
  if (!Array.isArray(keys)) throw new Error("GitHub's deploy key list isn't a list");
  problems.push(...deployKeyProblems(keys, pushKey));
  return { problems, facts };
}

export function main(argv: readonly string[]): number {
  let values;
  try {
    ({ values } = parseArgs({ args: [...argv], options: { repo: { type: "string" }, id: { type: "string" }, "push-key": { type: "string" }, private: { type: "boolean", default: false }, public: { type: "boolean", default: false } } }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (!values.repo || !/^[\w.-]+\/[\w.-]+$/.test(values.repo) || (values.id !== undefined && !/^\d+$/.test(values.id)) || (values.private && values.public)) {
    console.error("usage: node scripts/check-github.ts --repo OWNER/NAME [--id N] [--push-key FILE] [--private|--public]");
    return 2;
  }
  const repo = values.repo;
  let checked;
  try {
    checked = checkRepository({ repo, id: values.id ? Number(values.id) : null, visibility: values.private ? "private" : values.public ? "public" : null, pushKey: values["push-key"] ? fs.readFileSync(values["push-key"], "utf8") : null });
  } catch (error) {
    console.log(`FAIL ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const { problems, facts } = checked;
  for (const problem of problems) console.log(`FAIL ${problem}`);
  console.log(problems.length ? `${repo}: ${problems.length} problem(s)` : `${repo} (${facts.id}, ${facts.visibility}): the five rulesets and one write deploy key, as they must be`);
  return problems.length ? 1 : 0;
}

if (import.meta.url.startsWith("file:") && process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
