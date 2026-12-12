// scripts/check-github.ts's checks, on settings as GitHub's API returns them:
// every one of the five rulesets read back in full, the one write deploy key,
// and the repository meant (including allow_rebase_merge disabled).

import assert from "node:assert/strict";
import { test } from "node:test";

import { EXPECTED, checkRepository, deployKeyProblems, repositoryProblems, rulesetProblems, type Ruleset } from "./check-github.ts";

/** The rulesets as the API returns them for a repository set up from .github/rulesets.json: ids, and DeployKey's null actor id. */
const asReadBack = (): Ruleset[] =>
  EXPECTED.map((ruleset, i) => ({ id: 100 + i, source_type: "Repository", ...structuredClone(ruleset), bypass_actors: (ruleset.bypass_actors ?? []).map((actor) => ({ ...actor, actor_id: null })) }) as Ruleset);

test("the five rulesets in .github/rulesets.json allow signed PR branches while locking main to DeployKey", () => {
  assert.deepEqual(EXPECTED.map((ruleset) => [ruleset.name, ruleset.target]), [
    ["main history lock", "branch"],
    ["signed commits", "branch"],
    ["main write access", "branch"],
    ["tag creation", "tag"],
    ["tags immutable and signed", "tag"],
  ]);
  const signed = EXPECTED.find((r) => r.name === "signed commits")!;
  assert.deepEqual(signed.conditions?.ref_name?.include, ["~ALL"]);
  assert.deepEqual(signed.bypass_actors, []);
  assert.ok(EXPECTED.every((ruleset) => (ruleset.bypass_actors ?? []).every((actor) => actor.actor_type === "DeployKey")), "no admin or role bypass anywhere");
  assert.deepEqual(rulesetProblems(asReadBack()), []);
});

test("GitHub's answer for the rulesets as made from .github/rulesets.json passes: its update rules come back with no parameters", () => {
  const live = asReadBack();
  for (const name of ["main write access", "tags immutable and signed"]) {
    const update = live.find((ruleset) => ruleset.name === name)!.rules!.find((rule) => rule.type === "update")!;
    delete update.parameters;
  }
  assert.deepEqual(rulesetProblems(live), [], "the answer GitHub gives is the definition");
  for (const ruleset of EXPECTED) for (const rule of ruleset.rules ?? []) if (rule.type === "update") assert.equal(rule.parameters, undefined, ruleset.name);
});

test("each way a ruleset can be wrong is named: target, enforcement, refs, rules, bypass, missing, doubled, extra", () => {
  const cases: [string, (rulesets: Ruleset[]) => void, RegExp][] = [
    ["a tag ruleset on branches", (r) => void (r[4]!.target = "branch"), /"tags immutable and signed" targets branch, not tag/],
    ["evaluate mode", (r) => void (r[1]!.enforcement = "evaluate"), /"signed commits" is evaluate, not active/],
    ["signed commits narrowed away from ~ALL", (r) => void (r[1]!.conditions = { ref_name: { include: ["refs/heads/main"], exclude: [] } }), /"signed commits" covers \["refs\/heads\/main"\]/],
    ["main excluded from the lock", (r) => void (r[0]!.conditions = { ref_name: { include: ["refs/heads/main"], exclude: ["refs/heads/main"] } }), /"main history lock" leaves out/],
    ["a rule dropped", (r) => void (r[4]!.rules = [{ type: "update" }, { type: "deletion" }]), /"tags immutable and signed" has rules/],
    ["an admin bypass", (r) => void (r[0]!.bypass_actors = [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }]), /"main history lock" lets \["RepositoryRole:5:always"\] bypass it/],
    ["a pull-request-only bypass", (r) => void (r[2]!.bypass_actors = [{ actor_type: "DeployKey", actor_id: null, bypass_mode: "pull_request" }]), /"main write access" lets/],
    ["one missing", (r) => void r.splice(3, 1), /no ruleset is named "tag creation"/],
    ["one doubled", (r) => void r.push(structuredClone(r[1]!)), /2 rulesets are named "signed commits"/],
    ["an extra one", (r) => void r.push({ name: "no other branches", target: "branch", enforcement: "active" }), /an unexpected ruleset "no other branches"/],
    ["an update rule that allows fetch-and-merge", (r) => void (r[2]!.rules = [{ type: "creation" }, { type: "update", parameters: { update_allows_fetch_and_merge: true } }]), /"main write access"'s update rule has parameters \[\["update_allows_fetch_and_merge",true\]\]/],
    ["bypass actors left out of the answer", (r) => void delete r[0]!.bypass_actors, /"main history lock"'s bypass_actors weren't in GitHub's answer/],
    ["conditions left out of the answer", (r) => void delete r[1]!.conditions, /"signed commits"'s conditions weren't in GitHub's answer/],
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

test("the repository meant, by name, id, visibility, and rebase merge disabled", () => {
  const facts = { full_name: "bmjcoding/blacksand", id: 42, visibility: "public", allow_rebase_merge: false };
  assert.deepEqual(repositoryProblems(facts, { name: "bmjcoding/blacksand", id: 42, visibility: "public" }), []);
  assert.match(repositoryProblems(facts, { name: "bmjcoding/blacksand", id: 41 })[0] ?? "", /is repository 42, not 41/);
  assert.match(repositoryProblems({ ...facts, full_name: "example/blacksand-archive" }, { name: "bmjcoding/blacksand" })[0] ?? "", /answered for example\/blacksand-archive/);
  assert.match(repositoryProblems(facts, { name: "bmjcoding/blacksand", visibility: "private" })[0] ?? "", /is public, not private/);
  assert.match(repositoryProblems({ ...facts, allow_rebase_merge: true }, { name: "bmjcoding/blacksand" })[0] ?? "", /allow_rebase_merge enabled/);
});

test("checkRepository checks repo facts, five rulesets, and one write deploy key", () => {
  const push = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPPoNh8EhB1ZC7DHKZJNfF62bRv3Zx0zbWe2xR6txQKp";
  const answers = (change: (a: Record<string, unknown>) => void = () => {}) => {
    const a: Record<string, unknown> = {
      "repos/bmjcoding/blacksand": { full_name: "bmjcoding/blacksand", id: 42, visibility: "public", allow_rebase_merge: false },
      "repos/bmjcoding/blacksand/rulesets?includes_parents=false": asReadBack().map((r, i) => ({ id: 100 + i, name: r.name })),
      ...Object.fromEntries(asReadBack().map((r, i) => [`repos/bmjcoding/blacksand/rulesets/${100 + i}`, r])),
      "repos/bmjcoding/blacksand/keys": [{ key: push, read_only: false, title: "release-push" }],
    };
    change(a);
    return (endpoint: string) => {
      if (!(endpoint in a)) throw new Error(`no answer for ${endpoint}`);
      return a[endpoint];
    };
  };
  const check = (api: (endpoint: string) => unknown) => checkRepository({ repo: "bmjcoding/blacksand", id: 42, visibility: "public", pushKey: push, api }).problems;
  assert.deepEqual(check(answers()), []);
  assert.match(check(answers((a) => void (a["repos/bmjcoding/blacksand"] = { full_name: "bmjcoding/blacksand", id: 7, visibility: "public" })))[0] ?? "", /is repository 7, not 42/);
});
