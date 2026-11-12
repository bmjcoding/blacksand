// The image scripts' root scripts (ci/images/*.sh print): they parse, they take away the upstream images' ways from
// ci-job to root (the published administrator's password and its passwordless sudo, and the build fails if any
// passwordless rule remains), and the digest they print for a Tart image is the one the launcher checks. Building an
// image needs Tart or a cloud account: the owner qualifies each image (docs/ci/README.md). Deep: spawns the scripts.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { cleanup, scratch } from "../test/fixtures.ts";
import { imageDigest } from "../launcher/tart.ts";

after(cleanup);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const print = (script: string) => spawnSync("bash", [path.join(HERE, script), "print"], { encoding: "utf8", timeout: 30_000 }).stdout;

test("each root script parses, and leaves no way from ci-job to root through the upstream image's administrator", () => {
  for (const script of ["linux.sh", "macos.sh"]) {
    const root = print(script);
    assert.equal(spawnSync("bash", ["-n"], { input: root, encoding: "utf8" }).status, 0, script);
    assert.match(root, /rm -f \/etc\/sudoers\.d\/admin/, script);
    assert.match(root, /grep -rqs NOPASSWD \/etc\/sudoers \/etc\/sudoers\.d; then echo "a passwordless sudo rule remains" >&2; exit 1; fi/, script);
  }
  assert.match(print("macos.sh"), /dscl \. -passwd \/Users\/admin "\$\(openssl rand -hex 32\)"/);
  assert.match(print("linux.sh"), /passwd -l "\$user"/);
  assert.ok(Buffer.byteLength(print("linux.sh")) < 16_384, "it fits in an instance's user data");
});

test("the digest the image scripts print is the one the launcher checks", async () => {
  for (const script of ["linux.sh", "macos.sh"]) {
    const line = /^ {4}digest=\$\(.*\)$/m.exec(fs.readFileSync(path.join(HERE, script), "utf8"))?.[0]?.trim();
    assert.ok(line, script);
    const vm = scratch("vm");
    fs.writeFileSync(path.join(vm, "config.json"), "{}\n");
    fs.writeFileSync(path.join(vm, "disk.img"), Buffer.alloc(70_000, 7));
    for (const nvram of [false, true]) {
      if (nvram) fs.writeFileSync(path.join(vm, "nvram.bin"), "nvram");
      const ran: { stdout: string } = spawnSync("bash", ["-c", `set -euo pipefail\nvm=${JSON.stringify(vm)}\n${line}\necho "sha256:$digest"`], { encoding: "utf8", timeout: 30_000 });
      assert.equal(ran.stdout.trim(), await imageDigest(vm), `${script}, nvram ${nvram}`);
    }
  }
});

test("each image refuses a git under the jobs' floor, exactly where the jobs' own git adapter does", async () => {
  const adapter = pathToFileURL(path.join(HERE, "..", "..", "tooling", "blacksand-t3", "lib", "git.mjs")).href;
  const { gitVersionProblem } = (await import(adapter)) as { gitVersionProblem: (output: string) => string | null };
  const outputs = ["git version 2.43.0", "git version 2.54.0 (Apple Git-157)", "git version 2.54.9", "git version 2.55.0", "git version 2.56.0", "git version 3.0", "git version 2.100.1", "not git"];
  for (const script of ["linux.sh", "macos.sh"]) {
    const root = print(script);
    const floor = /^git_floor\(\) \{$.*?^\}$/ms.exec(root)?.[0];
    assert.ok(floor, script);
    // It's run on ci-job's git, by the jobs' own PATH, with /usr/local (where the pinned release goes) first.
    assert.match(root, /git_floor "\$\((?:runuser -u ci-job --|sudo -u ci-job) env -i PATH=\/usr\/local\/bin:\/usr\/bin:\/bin git --version\)"/, script);
    assert.match(root, /^GIT=2\.56\.0$/m, script);
    for (const output of outputs) {
      const ran: { status: number | null } = spawnSync("bash", ["-c", `${floor}\ngit_floor "$1"`, "floor", output], { encoding: "utf8" });
      assert.equal(ran.status === 0, gitVersionProblem(output) === null, `${script}: ${output}`);
    }
  }
});
