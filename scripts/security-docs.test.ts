// The key and incident playbooks (tooling/blacksand-t3/docs/security/keys-and-incidents.md)
// keep the order of steps that matters: a key is enrolled before it signs
// anything pushed, every signer-list change gets a signed tag, a replacement
// push key is set up on a clean publisher before the repair push, two-key
// custody separates PR branch signing from main landings, and the recovery
// drill judges Blacksand's check and GitHub's rules separately.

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
  before(stolen, /enroll it on the\s+GitHub account as a signing key before anything is pushed/, /\*\*Repair `main`\*\*/, "the replacement key is enrolled first");
  assert.match(stolen, /push-main\.ts --repair --expect-remote <main as it is now> --last-good\s+<SHA> --tag <repair tag>/);
  assert.match(stolen, /restore the ruleset\s+at once, and read every ruleset back with `check-github\.ts`/);
  assert.doesNotMatch(stolen, /pushing from that clean publisher with `push-main\.ts`\. If/, "no plain fast-forward push for a rewind");
  assert.match(stolen, /remove the stolen key, so GitHub refuses what it signs too/);
});

test("the recovery drill judges Blacksand's check and GitHub's rules separately", () => {
  const drill = section("The recovery drill");
  assert.match(drill, /\*\*Blacksand's check\*\*[\s\S]*?a commit by the replaced key after it is refused, even\s+though it's signed/);
  assert.match(drill, /\*\*GitHub's rules\*\*[\s\S]*?accepted until that key is removed from the account/);
  assert.match(drill, /its own deploy key, never the real push key/);
  assert.match(drill, /including a valid `pin\.json`/);
});

test("the push gate's page documents land-pr.ts, push-main.ts, two-key custody, and GitHub's signature rule limits", () => {
  assert.match(DOC, /Two-key custody between branches and `main`/);
  const gate = section("Before every push to `main`");
  assert.match(gate, /land-pr\.ts/);
  assert.match(gate, /--url git@github\.com:<owner>\/<repo>\.git/);
  assert.match(gate, /--first-parent/);
  assert.match(gate, /knows nothing of `\.allowed_signers`, of which keys are\s+maintainer, recovery, or day-to-day PR keys, or of tag signatures, and a commit it verified\s+once can stay verified after its key is removed/);
});

test("CONTRIBUTING documents Option A local PR landings with pinned SHAs, two-key custody, and evil-merge check", () => {
  const guide = fs.readFileSync(new URL("../CONTRIBUTING.md", import.meta.url), "utf8");
  assert.match(guide, /both recorded as SHAs, never a branch that can move/);
  assert.match(guide, /scripts\/land-pr\.ts/);
  assert.match(guide, /git merge --no-ff --no-commit <head>/);
  assert.match(guide, /the index\s+\(`git write-tree`\) must be exactly the head's tree and the files on disk the head's, file by file/);
  assert.match(guide, /its tree is the head's, its parents are exactly the base then the head/);
  assert.match(guide, /a remote serving an older or diverged\s+`main` is refused/);
  assert.match(guide, /If `main` moved since\s+the test, the base is no longer an ancestor of the head and landing refuses: update the PR branch onto\s+the new `main`, run the test tiers again, then land/);
  assert.match(guide, /temporary detached worktree at the base, in a new private folder \(mode 700\)/);
  assert.match(guide, /Your checkout is never switched, reset or updated/);
  assert.match(guide, /`blacksand merge <PR> --pin-file <file>`/);
  assert.match(guide, /with `--repo <clone>` when the pull request's objects are in another\s+clone/);
  assert.match(guide, /Never sign branch or PR commits with a\s+hardware key listed in `\.allowed_signers`/);
});
