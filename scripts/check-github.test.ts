// scripts/check-github.ts's checks, on settings as GitHub's API returns them:
// every one of the six rulesets read back in full, the one write deploy key,
// the repository meant, and an empty private stage.

import assert from "node:assert/strict";
import { test } from "node:test";

import { EXPECTED, checkRepository, count, deployKeyProblems, inventoryProblems, repositoryProblems, rulesetProblems, type Ruleset } from "./check-github.ts";

/** The rulesets as the API returns them for a repository set up from .github/rulesets.json: ids, and DeployKey's null actor id. */
const asReadBack = (): Ruleset[] =>
  EXPECTED.map((ruleset, i) => ({ id: 100 + i, source_type: "Repository", ...structuredClone(ruleset), bypass_actors: (ruleset.bypass_actors ?? []).map((actor) => ({ ...actor, actor_id: null })) }) as Ruleset);

test("the six rulesets in .github/rulesets.json are the decision's", () => {
  assert.deepEqual(EXPECTED.map((ruleset) => [ruleset.name, ruleset.target]), [
    ["main history lock", "branch"],
    ["main signatures", "branch"],
    ["main write access", "branch"],
    ["no other branches", "branch"],
    ["tag creation", "tag"],
    ["tags immutable and signed", "tag"],
  ]);
  assert.ok(EXPECTED.every((ruleset) => (ruleset.bypass_actors ?? []).every((actor) => actor.actor_type === "DeployKey")), "no admin or role bypass anywhere");
  assert.deepEqual(rulesetProblems(asReadBack()), []);
});

test("GitHub's answer for the rulesets as made from .github/rulesets.json passes: its update rules come back with no parameters", () => {
  // Live, from a rehearsal repository (example/rehearsal), made with the rulesets as they were (update_allows_fetch_and_merge: false given):
  // GitHub read every update rule back without parameters, and check-github reported exactly these three problems.
  const live = asReadBack();
  for (const name of ["main write access", "no other branches", "tags immutable and signed"]) {
    const update = live.find((ruleset) => ruleset.name === name)!.rules!.find((rule) => rule.type === "update")!;
    delete update.parameters;
  }
  assert.deepEqual(rulesetProblems(live), [], "the answer GitHub gives is the definition");
  // The definition states those rules as GitHub stores them, and no update rule anywhere allows fetch-and-merge.
  for (const ruleset of EXPECTED) for (const rule of ruleset.rules ?? []) if (rule.type === "update") assert.equal(rule.parameters, undefined, ruleset.name);
  // The same answer against the rulesets as they were: the three problems the live run reported, word for word.
  const before = EXPECTED.map((ruleset) => ({ ...structuredClone(ruleset), rules: (ruleset.rules ?? []).map((rule) => (rule.type === "update" ? { ...rule, parameters: { update_allows_fetch_and_merge: false } } : rule)) }));
  assert.deepEqual(rulesetProblems(live, before), [
    'ruleset "main write access"\'s update rule has parameters [], not [["update_allows_fetch_and_merge",false]]',
    'ruleset "no other branches"\'s update rule has parameters [], not [["update_allows_fetch_and_merge",false]]',
    'ruleset "tags immutable and signed"\'s update rule has parameters [], not [["update_allows_fetch_and_merge",false]]',
  ]);
});

test("each way a ruleset can be wrong is named: target, enforcement, refs, rules, bypass, missing, doubled, extra", () => {
  const cases: [string, (rulesets: Ruleset[]) => void, RegExp][] = [
    ["a tag ruleset on branches", (r) => void (r[5]!.target = "branch"), /"tags immutable and signed" targets branch, not tag/],
    ["evaluate mode", (r) => void (r[1]!.enforcement = "evaluate"), /"main signatures" is evaluate, not active/],
    ["other branches not covered", (r) => void (r[3]!.conditions = { ref_name: { include: ["refs/heads/dev"], exclude: ["refs/heads/main"] } }), /"no other branches" covers \["refs\/heads\/dev"\]/],
    ["main excluded from the lock", (r) => void (r[0]!.conditions = { ref_name: { include: ["refs/heads/main"], exclude: ["refs/heads/main"] } }), /"main history lock" leaves out/],
    ["a rule dropped", (r) => void (r[5]!.rules = [{ type: "update" }, { type: "deletion" }]), /"tags immutable and signed" has rules/],
    ["an admin bypass", (r) => void (r[0]!.bypass_actors = [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }]), /"main history lock" lets \["RepositoryRole:5:always"\] bypass it/],
    ["a pull-request-only bypass", (r) => void (r[2]!.bypass_actors = [{ actor_type: "DeployKey", actor_id: null, bypass_mode: "pull_request" }]), /"main write access" lets/],
    ["one missing", (r) => void r.splice(4, 1), /no ruleset is named "tag creation"/],
    ["one doubled", (r) => void r.push(structuredClone(r[1]!)), /2 rulesets are named "main signatures"/],
    ["an extra one", (r) => void r.push({ name: "allow everything", target: "branch", enforcement: "active" }), /an unexpected ruleset "allow everything"/],
    ["an update rule that allows fetch-and-merge", (r) => void (r[2]!.rules = [{ type: "creation" }, { type: "update", parameters: { update_allows_fetch_and_merge: true } }]), /"main write access"'s update rule has parameters \[\["update_allows_fetch_and_merge",true\]\]/],
    ["an update rule given a parameter it isn't defined with", (r) => void (r[5]!.rules = [{ type: "update", parameters: { update_allows_fetch_and_merge: true } }, { type: "deletion" }, { type: "non_fast_forward" }, { type: "required_signatures" }]), /"tags immutable and signed"'s update rule has parameters \[\["update_allows_fetch_and_merge",true\]\]/],
    ["bypass actors left out of the answer", (r) => void delete r[0]!.bypass_actors, /"main history lock"'s bypass_actors weren't in GitHub's answer/],
    ["conditions left out of the answer", (r) => void delete r[3]!.conditions, /"no other branches"'s conditions weren't in GitHub's answer/],
  ];
  for (const [what, change, why] of cases) {
    const rulesets = asReadBack();
    change(rulesets);
    const problems = rulesetProblems(rulesets);
    assert.ok(problems.some((problem) => why.test(problem)), `${what}: ${JSON.stringify(problems)}`);
  }
});

test("exactly one write deploy key, and it's the push key", () => {
  const push = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPPoNh8EhB1ZC7DHKZJNfF62bRv3Zx0zbWe2xR6txQKp blacksand-release-push";
  assert.deepEqual(deployKeyProblems([{ key: push.split(" ").slice(0, 2).join(" "), read_only: false, title: "release-push" }], push), []);
  assert.deepEqual(deployKeyProblems([{ key: "ssh-ed25519 AAAA", read_only: true }, { key: push, read_only: false }]), [], "a read-only key doesn't count");
  assert.match(deployKeyProblems([])[0] ?? "", /0 deploy keys can write/);
  assert.match(deployKeyProblems([{ key: push, read_only: false }, { key: "ssh-ed25519 BBBB", read_only: false }])[0] ?? "", /2 deploy keys can write/);
  assert.match(deployKeyProblems([{ key: "ssh-ed25519 BBBB", read_only: false, title: "old" }], push)[0] ?? "", /\(old\) isn't the push key given/);
});

test("the repository meant, by name, id and visibility, and an empty private stage", () => {
  const facts = { full_name: "bmjcoding/blacksand", id: 42, visibility: "private" };
  assert.deepEqual(repositoryProblems(facts, { name: "bmjcoding/blacksand", id: 42, visibility: "private" }), []);
  assert.match(repositoryProblems(facts, { name: "bmjcoding/blacksand", id: 41 })[0] ?? "", /is repository 42, not 41/);
  assert.match(repositoryProblems({ ...facts, full_name: "example/blacksand-archive" }, { name: "bmjcoding/blacksand" })[0] ?? "", /answered for example\/blacksand-archive/);
  assert.match(repositoryProblems(facts, { name: "bmjcoding/blacksand", visibility: "public" })[0] ?? "", /is private, not public/);
  assert.deepEqual(inventoryProblems({ pulls: 0, issues: 0, releases: 0, runs: 0, artifacts: 0 }), []);
  assert.deepEqual(inventoryProblems({ pulls: 1, issues: 0, releases: 1, runs: 0, artifacts: 2 }), ["1 pulls (in any state); a new repository has none", "1 releases (in any state); a new repository has none", "2 artifacts (in any state); a new repository has none"]);
});

test("a listing without its list can't show there are none; and the whole check reads the repository as GitHub answers it", () => {
  assert.equal(count([]), 0);
  assert.equal(count([{ workflow_runs: [] }, { workflow_runs: [{}] }], "workflow_runs"), 1);
  assert.throws(() => count({ total_count: 0 }, "workflow_runs"), /has no workflow_runs list/);
  assert.throws(() => count({ message: "Not Found" }), /isn't a list/);
  const push = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPPoNh8EhB1ZC7DHKZJNfF62bRv3Zx0zbWe2xR6txQKp";
  const answers = (change: (a: Record<string, unknown>) => void = () => {}) => {
    const a: Record<string, unknown> = {
      "repos/bmjcoding/blacksand": { full_name: "bmjcoding/blacksand", id: 42, visibility: "private" },
      "repos/bmjcoding/blacksand/rulesets?includes_parents=false": asReadBack().map((r, i) => ({ id: 100 + i, name: r.name })),
      ...Object.fromEntries(asReadBack().map((r, i) => [`repos/bmjcoding/blacksand/rulesets/${100 + i}`, r])),
      "repos/bmjcoding/blacksand/keys": [{ key: push, read_only: false, title: "release-push" }],
      "repos/bmjcoding/blacksand/pulls?state=all&per_page=100": [],
      "repos/bmjcoding/blacksand/issues?state=all&per_page=100": [],
      "repos/bmjcoding/blacksand/releases?per_page=100": [],
      "repos/bmjcoding/blacksand/actions/runs?per_page=100": { total_count: 0, workflow_runs: [] },
      "repos/bmjcoding/blacksand/actions/artifacts?per_page=100": { total_count: 0, artifacts: [] },
    };
    change(a);
    return (endpoint: string) => {
      if (!(endpoint in a)) throw new Error(`no answer for ${endpoint}`);
      return a[endpoint];
    };
  };
  const check = (api: (endpoint: string) => unknown) => checkRepository({ repo: "bmjcoding/blacksand", id: 42, visibility: "private", pushKey: push, empty: true, api }).problems;
  assert.deepEqual(check(answers()), []);
  assert.match(check(answers((a) => void (a["repos/bmjcoding/blacksand"] = { full_name: "bmjcoding/blacksand", id: 7, visibility: "private" })))[0] ?? "", /is repository 7, not 42/);
  assert.throws(() => check(answers((a) => void (a["repos/bmjcoding/blacksand/actions/artifacts?per_page=100"] = { total_count: 0 }))), /has no artifacts list/);
  assert.match(check(answers((a) => void (a["repos/bmjcoding/blacksand/issues?state=all&per_page=100"] = [{ state: "closed" }])))[0] ?? "", /1 issues \(in any state\)/);
});
