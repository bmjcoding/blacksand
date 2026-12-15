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

test("each image pins the same Node 26 release with SHA-256 digests and verifies ci-job's node", () => {
  const upstreams = JSON.parse(fs.readFileSync(path.join(HERE, "..", "upstreams.json"), "utf8")) as {
    upstreams: { name: string; pin?: { file?: string; regex?: string } }[];
  };
  const entry = upstreams.upstreams.find((u) => u.name === "node-ci-images");
  assert.ok(entry?.pin?.regex, "node-ci-images entry in ci/upstreams.json");
  const upstreamRe = new RegExp(entry.pin.regex, "m");
  const linuxUpstream = upstreamRe.exec(fs.readFileSync(path.join(HERE, "linux.sh"), "utf8"))?.[1];
  const macosUpstream = upstreamRe.exec(fs.readFileSync(path.join(HERE, "macos.sh"), "utf8"))?.[1];
  assert.ok(linuxUpstream, "linux.sh matches ci/upstreams.json node-ci-images regex");
  assert.equal(macosUpstream, linuxUpstream, "macos.sh matches ci/upstreams.json node-ci-images regex");

  const linuxRoot = print("linux.sh");
  const macosRoot = print("macos.sh");
  const linuxNode = /^NODE=(v26\.\d+\.\d+)$/m.exec(linuxRoot)?.[1];
  const macosNode = /^NODE=(v26\.\d+\.\d+)$/m.exec(macosRoot)?.[1];
  assert.ok(linuxNode, "linux.sh prints NODE=v26.x.y");
  assert.equal(macosNode, linuxNode, "macos.sh prints the same NODE=v26.x.y as linux.sh");
  assert.equal(linuxNode, linuxUpstream, "printed NODE matches ci/upstreams.json node-ci-images regex");

  assert.match(linuxRoot, /^NODE_SHA256_X64=[0-9a-f]{64}$/m, "linux.sh pins 64-hex NODE_SHA256_X64");
  assert.match(linuxRoot, /^NODE_SHA256_ARM64=[0-9a-f]{64}$/m, "linux.sh pins 64-hex NODE_SHA256_ARM64");
  assert.match(macosRoot, /^NODE_SHA256_ARM64=[0-9a-f]{64}$/m, "macos.sh pins 64-hex NODE_SHA256_ARM64");

  assert.match(
    linuxRoot,
    /^\[ "\$\(runuser -u ci-job -- env -i PATH=\/usr\/local\/bin:\/usr\/bin:\/bin node --version\)" = "\$NODE" \] \|\| \{ echo "ci-job's node isn't \$NODE" >&2; exit 1; \}$/m,
    "linux.sh verifies ci-job's node --version equals $NODE",
  );
  assert.match(
    macosRoot,
    /^\[ "\$\(sudo -u ci-job env -i PATH=\/usr\/local\/bin:\/usr\/bin:\/bin node --version\)" = "\$NODE" \] \|\| \{ echo "ci-job's node isn't \$NODE" >&2; exit 1; \}$/m,
    "macos.sh verifies ci-job's node --version equals $NODE",
  );
});
