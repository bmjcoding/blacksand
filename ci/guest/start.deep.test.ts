// The guest start-up script's unpacking of the outputs a job needs (ci/guest/start.sh), run as written: the loop is
// read out of the script and run with its job user stood in for by a function that, like ci-job, can't open anything
// under the root-only input folder. Root opens each archive and the job's user unpacks the stream, so the outputs
// arrive; an archive that can't be unpacked is said in the job's log. Deep: real tar. (The rest of the script needs
// root and a VM: the owner qualifies it on each image, docs/ci/README.md.)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { cleanup, scratch, ustar } from "../test/fixtures.ts";

after(cleanup);

const SCRIPT = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "start.sh"), "utf8");
const LOOP = /^# The outputs of the jobs it needs\..*?^done$/ms.exec(SCRIPT)?.[0] ?? "";

test("a needed job's outputs reach the job's user, though only root can open the input; a broken archive is said", () => {
  assert.match(LOOP, /for tar in/);
  const dir = scratch("guest");
  const work = path.join(dir, "work");
  const out = path.join(dir, "out");
  for (const sub of [path.join(work, "in", "needs"), path.join(work, "needs"), out]) fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(work, "in", "needs", "evaluate.tar"), ustar({ "result.json": '{"exit":0}', log: "", "outputs/": "", "outputs/exit": "0\n", "outputs/pin.json": "{}\n" }));
  fs.writeFileSync(path.join(work, "in", "needs", "broken.tar"), "not an archive");
  const harness = `set -euo pipefail
work=${JSON.stringify(work)} out=${JSON.stringify(out)}
# ci-job: it can't open anything under in/, which is root's.
as_job() { local a; for a in "$@"; do case "$a" in "$work/in"*) echo "ci-job can't read $a" >&2; return 1 ;; esac; done; "$@"; }
${LOOP}
`;
  const ran = spawnSync("bash", ["-c", harness], { encoding: "utf8", timeout: 30_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(fs.readFileSync(path.join(work, "needs", "evaluate", "exit"), "utf8"), "0\n");
  assert.equal(fs.readFileSync(path.join(work, "needs", "evaluate", "pin.json"), "utf8"), "{}\n");
  assert.match(fs.readFileSync(path.join(out, "log"), "utf8"), /ci\/guest: the outputs of broken couldn't be unpacked/);
  assert.doesNotMatch(fs.readFileSync(path.join(out, "log"), "utf8"), /evaluate couldn't/);
});

test("a link in a needed job's outputs never reaches the job: the guest removes links, special files and hard links", () => {
  const dir = scratch("guest-links");
  const work = path.join(dir, "work");
  const out = path.join(dir, "out");
  for (const sub of [path.join(work, "in", "needs"), path.join(work, "needs"), out]) fs.mkdirSync(sub, { recursive: true });
  // An archive with a symlink to the secret, and a regular file beside it, made by tar itself.
  const stage = path.join(dir, "stage", "outputs");
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, "pin.json"), "{}\n");
  fs.symlinkSync("/var/ci/secret", path.join(stage, "report.md"));
  assert.equal(spawnSync("tar", ["--format", "ustar", "-cf", path.join(work, "in", "needs", "evaluate@last.tar"), "-C", path.dirname(stage), "outputs"], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).status, 0);
  const harness = `set -euo pipefail
work=${JSON.stringify(work)} out=${JSON.stringify(out)}
as_job() { local a; for a in "$@"; do case "$a" in "$work/in"*) echo "ci-job can't read $a" >&2; return 1 ;; esac; done; "$@"; }
${LOOP}
`;
  const ran = spawnSync("bash", ["-c", harness], { encoding: "utf8", timeout: 30_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(fs.existsSync(path.join(work, "needs", "evaluate@last", "pin.json")));
  assert.equal(fs.readdirSync(path.join(work, "needs", "evaluate@last")).includes("report.md"), false, "the link is gone");
  assert.match(fs.readFileSync(path.join(out, "log"), "utf8"), /removed 1 link\(s\) or special file\(s\) from the outputs of evaluate@last/);
});
