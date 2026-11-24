// .github/workflows/ci.yml's trust jobs, read as text: the post-push history
// check runs a verifier the push can't change, on the event's commit, with the
// pin's tags checked; the DCO check runs the base's checker on the pull
// request's commits. (actionlint checks the syntax; these check what the
// steps run.)

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

const CI = fs.readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

/** A job's text: from its key to the next job's (or the end). */
function job(name: string): string {
  const start = CI.indexOf(`\n  ${name}:\n`);
  assert.ok(start !== -1, `ci.yml has a ${name} job`);
  const next = CI.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? CI.slice(start) : CI.slice(start, start + 1 + next);
}

test("history: the verifier at BLACKSAND_VERIFIER_COMMIT checks the event's commit, pin tags included", () => {
  const history = job("history");
  assert.match(history, /if: github\.event_name != 'pull_request'/);
  assert.match(history, /fetch-depth: 0/);
  assert.match(history, /persist-credentials: false/);
  assert.match(history, /BLACKSAND_ROOT_COMMIT: \$\{\{ vars\.BLACKSAND_ROOT_COMMIT \}\}/);
  assert.match(history, /BLACKSAND_VERIFIER_COMMIT: \$\{\{ vars\.BLACKSAND_VERIFIER_COMMIT \}\}/);
  assert.match(history, /EVENT_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(history, /for name in BLACKSAND_ROOT_COMMIT BLACKSAND_VERIFIER_COMMIT; do\n\s+if \[ -z "\$\{!name\}" \]; then[\s\S]*?exit 1/);
  assert.match(history, /git merge-base --is-ancestor "\$BLACKSAND_VERIFIER_COMMIT" "\$EVENT_SHA"/);
  assert.match(history, /git archive "\$BLACKSAND_VERIFIER_COMMIT" package\.json scripts src tooling\/blacksand-t3\/lib \| tar -x -C "\$verifier"/);
  assert.match(history, /node "\$verifier\/scripts\/verify-history\.ts" --repo \. --root "\$BLACKSAND_ROOT_COMMIT" --expect-head "\$EVENT_SHA"/);
  assert.doesNotMatch(history, /--no-pin-check/, "the pin's tags are checked");
  assert.doesNotMatch(history, /node scripts\/verify-history\.ts/, "never the pushed copy of the verifier");
  assert.doesNotMatch(history, /secrets\./);
});

test("dco: the base's checker reads every commit of the pull request", () => {
  const dco = job("dco");
  assert.match(dco, /if: github\.event_name == 'pull_request'/);
  assert.match(dco, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n\s+path: base/);
  assert.match(dco, /path: pr\n/);
  assert.match(dco, /fetch-depth: 0/);
  assert.match(dco, /node base\/scripts\/check-dco\.ts --repo pr "\$BASE" "\$HEAD"/);
  assert.doesNotMatch(dco, /secrets\./);
  assert.match(CI, /^permissions:\n {2}contents: read\n/m);
});
