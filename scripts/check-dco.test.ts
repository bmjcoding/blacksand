// scripts/check-dco.ts: what counts as a commit's sign-off by its author. Git's
// own trailer parser decides what a trailer is, and every commit a pull request
// adds is read, merges included.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { pullCommits, signOffProblem, signOffsOf } from "./check-dco.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-dco-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const git = (args: string[], email = "ada@example.org") => {
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: email };
  const ran = spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout.trim();
};
git(["init", "-q", "-b", "main"]);

const SHA = "0123456789".repeat(4);
const problem = (message: string, email = "ada@example.org") => signOffProblem({ sha: SHA, email, signOffs: signOffsOf(dir, message) });

test("a commit needs a Signed-off-by trailer, in its last paragraph, with its author's email", () => {
  assert.equal(problem("Fix the thing\n\nSigned-off-by: Ada Lovelace <ada@example.org>\n"), null);
  assert.equal(problem("Fix\n\nCo-authored-by: B <b@example.org>\nSigned-off-by: Ada <ADA@example.org>\n"), null, "the email's case doesn't matter");
  assert.equal(problem("Fix\n\nSigned-off-by: Someone <b@example.org>\nSigned-off-by: Ada <ada@example.org>\n"), null, "one of several is the author's");
  assert.equal(problem("Fix the thing\n"), "0123456789 has no Signed-off-by trailer (commit with git commit -s)");
  assert.equal(problem("Fix\n\nSigned-off-by: <ada@example.org>\n"), "0123456789 has no Signed-off-by trailer (commit with git commit -s)", "a sign-off names someone");
  assert.equal(problem("Fix\n\nSigned-off-by: Bob <bob@example.org>\n"), "0123456789 is signed off by bob@example.org, not by its author ada@example.org");
});

test("a sign-off line in the body, not the trailers, doesn't count", () => {
  // A line of its own, but in a paragraph git doesn't read as trailers.
  assert.match(problem("Fix\n\nSigned-off-by: Ada <ada@example.org>\n\nMore explanation after it.\n") ?? "", /has no Signed-off-by trailer/);
  // (A last paragraph mixing prose with a Signed-off-by line is a trailer block by git's own rule, so it counts.)
  assert.equal(problem("Fix\n\nThis paragraph has prose\nSigned-off-by: Ada <ada@example.org>\nand more prose.\n"), null);
  assert.match(problem("Signed-off-by: Ada <ada@example.org>\n") ?? "", /has no Signed-off-by trailer/, "a subject isn't a trailer");
});

test("every commit a pull request adds is read, merges included, with its author's email", () => {
  git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  git(["switch", "-q", "-c", "side"]);
  git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-s", "-m", "side, signed off"]);
  git(["switch", "-q", "main"]);
  git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-s", "-m", "signed off"]);
  git(["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "not signed off"], "bob@example.org");
  git(["merge", "-q", "--no-ff", "--no-gpg-sign", "-m", "a merge without a sign-off", "side"]);
  const commits = pullCommits(dir, base, "HEAD");
  assert.equal(commits.length, 4);
  const failing = commits.filter((c) => signOffProblem(c) !== null).map((c) => git(["log", "-1", "--format=%s", c.sha]));
  assert.deepEqual(failing.sort(), ["a merge without a sign-off", "not signed off"]);
});
