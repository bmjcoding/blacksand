// The key and incident playbooks (tooling/blacksand-t3/docs/security/keys-and-incidents.md)
// keep the order of steps that matters: a key is enrolled before it signs
// anything pushed, every signer-list change gets a signed tag, a replacement
// push key is set up on a clean publisher before the repair push, an evaluator
// key lives in the one active publisher's store, and the recovery drill judges
// Blacksand's check and GitHub's rules separately.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

const DOC = fs.readFileSync(new URL("../tooling/blacksand-t3/docs/security/keys-and-incidents.md", import.meta.url), "utf8");

/** A section's text, from its heading to the next of the same level. */
function section(heading: string): string {
  const start = DOC.indexOf(`### ${heading}\n`);
  assert.ok(start !== -1, `the playbooks have "${heading}"`);
  const next = DOC.indexOf("\n### ", start + 1);
  return DOC.slice(start, next === -1 ? undefined : next);
}

const before = (text: string, first: RegExp, then: RegExp, what: string) => {
  const [a, b] = [text.search(first), text.search(then)];
  assert.ok(a !== -1 && b !== -1, `${what}: both steps are there`);
  assert.ok(a < b, what);
};

test("a rotation enrolls the new key first and tags each signer-list change", () => {
  const rotation = section("Rotating the maintainer key");
  before(rotation, /add it to the GitHub account as a\s+signing key \*\*before\*\* anything is pushed/, /Commit A, signed with the \*\*old\*\* key/, "the new key is enrolled before A is pushed");
  assert.match(rotation, /Commit A[\s\S]*?Tag it with a\s+signed tag made with the old key/);
  assert.match(rotation, /Commit B[\s\S]*?Tag it with a signed\s+tag made with the new key/);
  assert.match(rotation, /push-main\.ts --tag/);
  const lost = section("The maintainer key is lost");
  before(lost, /Add the new key to the GitHub account as a signing key, before anything is pushed/, /push both with/, "a lost-key rotation enrolls before it pushes");
});

test("a stolen key's repair is pushed from a clean publisher whose key is the only one", () => {
  const stolen = section("The maintainer key is stolen, or a hostile signed commit landed");
  before(stolen, /\*\*Stop the pushes\.\*\* .*remove the write\s+deploy key/, /\*\*Make a clean publisher\.\*\*/, "the old push key goes first");
  before(stolen, /\*\*Make a clean publisher\.\*\*/, /\*\*Repair `main`\*\*/, "the replacement push key is in place before the repair push");
  assert.match(stolen, /check-github\.ts --repo <owner>\/<repo> --id <id> --push-key/);
  // The replacement key is enrolled before any push; a rewind goes through the guarded repair, with a signed tag, and the rules are read back.
  before(stolen, /enroll it on the\s+GitHub account as a signing key before anything is pushed/, /\*\*Repair `main`\*\*/, "the replacement key is enrolled first");
  assert.match(stolen, /push-main\.ts --repair --expect-remote <main as it is now> --last-good\s+<SHA> --tag <repair tag>/);
  assert.match(stolen, /restore the ruleset\s+at once, and read every ruleset back with `check-github\.ts`/);
  assert.doesNotMatch(stolen, /pushing from that clean publisher with `push-main\.ts`\. If/, "no plain fast-forward push for a rewind");
  assert.match(stolen, /remove the stolen key, so GitHub refuses what it signs too/);
});

test("an evaluator key is rotated in the one active publisher's store, with the other checked empty", () => {
  const leaked = section("The evaluator key leaked");
  assert.match(leaked, /There is one pin publisher at a time/);
  assert.match(leaked, /\*\*that publisher's\s+store only\*\*/);
  assert.match(leaked, /Check the other store holds no evaluator key/);
  assert.match(leaked, /maintainer-signed commit[\s\S]*?signed tag[\s\S]*?push-main\.ts --tag/);
  assert.doesNotMatch(leaked, /^1\. Generate a new key pair .*replace the `BLACKSAND_EVALUATOR_SIGNING_KEY` secret/m, "not straight to the Actions secret");
});

test("the recovery drill judges Blacksand's check and GitHub's rules separately", () => {
  const drill = section("The recovery drill");
  assert.match(drill, /\*\*Blacksand's check\*\*[\s\S]*?a commit by the replaced key after it is refused, even though it's signed/);
  assert.match(drill, /\*\*GitHub's rules\*\*[\s\S]*?accepted until that key is removed from the account/);
  assert.match(drill, /its own deploy key, never the real push key/);
  assert.match(drill, /including a valid `pin\.json`/);
});

test("the push gate's page says what GitHub's signature rule does and doesn't check, and how independent CI detection is", () => {
  const gate = section("Before every push to `main`");
  assert.match(gate, /--url git@github\.com:<owner>\/<repo>\.git/);
  assert.match(gate, /The first push is `--launch`/);
  assert.match(gate, /knows nothing of `\.allowed_signers`, of which keys are\s+maintainer, recovery or evaluator, or of tag signatures, and a commit it verified once can stay\s+verified after its key is removed/);
  assert.match(gate, /only as independent\s+as the reviewed `ci\.yml`/);
});

test("CONTRIBUTING lands a pull request against its tested base and head, merge commits included", () => {
  const guide = fs.readFileSync(new URL("../CONTRIBUTING.md", import.meta.url), "utf8");
  assert.match(guide, /both recorded as SHAs, never a branch that can move/);
  assert.match(guide, /a branch with merge commits \(whose conflict resolutions `git range-diff` doesn't show\) is\s+compared against the integration tree CI tested: the pull request's merge commit\s+\(`refs\/pull\/<n>\/merge` at the tested SHA\), with `git diff --exit-code <that commit> HEAD`/);
  assert.match(guide, /if `main` moved since the test, they land on the new `main`, run the test tiers again on\s+the result, and only then push/);
  assert.match(guide, /with `--repo <clone>` when the\s+pull request's objects are in another clone/);
  assert.doesNotMatch(guide, /git range-diff <base>\.\.<your head commit>/, "range-diff alone isn't the comparison");
});
