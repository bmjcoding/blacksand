// A CI machine's boot script (ci/cloud/boot.sh), run for real with the
// machine around it faked on PATH: uname says Linux, curl is the metadata
// service, aws the bucket and Auto Scaling, chown and runuser stand in for
// root's (the test isn't root, so ownership itself isn't checked here, only
// modes). The program is a real tarball, checked by its digest. It proves the
// unprivileged user can reach its program and configuration (the folder above
// them is passable, they and the state aren't anyone else's), that a program
// past the launch template's deadline is stopped, and that the group is set to
// 0 however the program ends. Deep: real processes and a real timeout.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { cleanup, scratch } from "../test/fixtures.ts";

after(cleanup);

const BOOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "boot.sh");

const STUBS: Record<string, string> = {
  uname: `echo Linux`,
  curl: `case "$*" in *api/token*) echo synthetic-imds-token ;; *user-data*) cat "$FAKE/user-data.json" ;; *) exit 22 ;; esac`,
  aws: `echo "aws $*" >> "$FAKE/calls"
case "$1 $2" in
  "s3 cp") cp "$FAKE/program.tar.gz" "$5" ;;
  "autoscaling set-desired-capacity") echo "$4 $6" >> "$FAKE/groups" ;;
  *) exit 1 ;;
esac`,
  chown: `echo "chown $*" >> "$FAKE/calls"`,
  // root's runuser, as the test's own user: what follows "--" runs.
  runuser: `while [ "$1" != -- ]; do shift; done; shift; exec "$@"`,
  ...(spawnSync("bash", ["-c", "command -v sha256sum"]).status === 0 ? {} : { sha256sum: `exec shasum -a 256 "$@"` }),
};

/** Boots with role "launcher" and a program whose ci/launcher/main.ts is `program`; `deadline` seconds for the watchdog. */
function boot(program: string, deadline = 60) {
  const dir = scratch("boot");
  const fake = path.join(dir, "fake");
  const bin = path.join(fake, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  const tree = path.join(dir, "tree");
  fs.mkdirSync(path.join(tree, "ci", "launcher"), { recursive: true });
  fs.writeFileSync(path.join(tree, "ci", "launcher", "main.ts"), program);
  const tarball = path.join(fake, "program.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", tarball, "-C", tree, "ci"], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).status, 0);
  const sha256 = createHash("sha256").update(fs.readFileSync(tarball)).digest("hex");
  fs.writeFileSync(path.join(fake, "user-data.json"), JSON.stringify({ role: "launcher", bucket: "example-ci-bucket", region: "zz-test-1", deadlineSeconds: deadline, program: { key: "bootstrap/launcher.tar.gz", sha256 }, config: { ec2: { group: "launcher-group" } } }));
  const home = path.join(fake, "home");
  const started = Date.now();
  const ran = spawnSync("bash", [BOOT], { env: { PATH: process.env.PATH, HOME: dir, LANG: "C", FAKE: fake, BLACKSAND_CI_TEST: fake }, encoding: "utf8", timeout: 120_000 });
  const read = (name: string) => (fs.existsSync(path.join(fake, name)) ? fs.readFileSync(path.join(fake, name), "utf8") : "");
  return { ...ran, home, fake, seconds: (Date.now() - started) / 1000, groups: read("groups"), seen: read("seen") };
}

const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);

test("the program, its configuration and its state are reachable by the user it runs as, and nobody else's", () => {
  // The program reports what it could read, from the absolute paths it's given.
  const ran = boot(`import * as fs from "node:fs";
import * as path from "node:path";
const cfgPath = process.argv[process.argv.indexOf("--config") + 1];
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
if (!cfg.ec2?.group) process.exit(1);
fs.appendFileSync(path.join(process.env.FAKE!, "seen"), \`read \${cfgPath}\\n\`);
fs.accessSync(path.join(path.dirname(cfgPath), "program/ci/launcher/main.ts"), fs.constants.R_OK);
fs.appendFileSync(path.join(process.env.FAKE!, "seen"), "read the program\\n");
`);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.seen, /read .*config\.json\nread the program/);
  assert.equal(mode(ran.home), "711", "root's folder: passable, not listable");
  assert.equal(mode(path.join(ran.home, "config.json")), "600");
  assert.equal(mode(path.join(ran.home, "state")), "700");
  assert.equal(mode(path.join(ran.home, "program")), "755");
  assert.equal(mode(path.join(ran.home, "program", "ci", "launcher", "main.ts")), "644");
  assert.match(fs.readFileSync(path.join(ran.fake, "calls"), "utf8"), /chown -R ci .*state .*config\.json/);
  assert.equal(ran.groups, "launcher-group 0\n");
});

test("a program past its deadline is stopped by root's watchdog, and the group still goes to 0", () => {
  const ran = boot(`import * as fs from "node:fs";
import * as path from "node:path";
setTimeout(() => fs.appendFileSync(path.join(process.env.FAKE!, "seen"), "never\\n"), 60_000);
`, 2);
  assert.equal(ran.status, 124);
  assert.ok(ran.seconds < 30, `stopped after ${ran.seconds} s`);
  assert.equal(ran.seen, "");
  assert.match(ran.stderr, /ran past its deadline of 2s and was stopped/);
  assert.equal(ran.groups, "launcher-group 0\n");
});

test("a program that isn't the one the launch template names doesn't run, and the group goes to 0", () => {
  const dir = boot(`import * as fs from "node:fs";
import * as path from "node:path";
fs.appendFileSync(path.join(process.env.FAKE!, "seen"), "ran\\n");
`);
  assert.equal(dir.status, 0);
  // Replace the program in the bucket after its digest was taken.
  fs.writeFileSync(path.join(dir.fake, "program.tar.gz"), "tampered");
  fs.rmSync(path.join(dir.fake, "seen"));
  fs.rmSync(path.join(dir.fake, "groups"));
  const again = spawnSync("bash", [BOOT], { env: { PATH: process.env.PATH, HOME: dir.fake, LANG: "C", FAKE: dir.fake, BLACKSAND_CI_TEST: dir.fake }, encoding: "utf8", timeout: 60_000 });
  assert.notEqual(again.status, 0);
  assert.ok(!fs.existsSync(path.join(dir.fake, "seen")), "it didn't run");
  assert.equal(fs.readFileSync(path.join(dir.fake, "groups"), "utf8"), "launcher-group 0\n");
});
