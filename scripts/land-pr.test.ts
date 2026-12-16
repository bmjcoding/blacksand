// Fast checks of land-pr.ts's signing inputs: the PIN file's lstat checks, the
// one-use deletion, the askpass helper's answer per prompt, key path resolution,
// and the early refusal when a security key has no terminal and no PIN file.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { ASKPASS, landPr, localPath, main, pinFileProblem, programPath, securityKey, signingKeyPath, signingProblem } from "./land-pr.ts";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-pin-test-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
function pinFile(text = "123456\n", mode = 0o600): string {
  const file = path.join(dir, `pin-${n++}`);
  fs.writeFileSync(file, text, { mode });
  fs.chmodSync(file, mode);
  return file;
}

const SK = "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIExample";
const PLAIN = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample";

test("pinFileProblem takes only a private regular file you own, of 1 to 256 bytes", () => {
  const good = pinFile();
  assert.equal(pinFileProblem(good), null);

  const link = path.join(dir, "link");
  fs.symlinkSync(good, link);
  assert.match(pinFileProblem(link) ?? "", /isn't a regular file/);

  assert.match(pinFileProblem(pinFile("1234\n", 0o640)) ?? "", /mode 640/);
  assert.match(pinFileProblem(pinFile("1234\n", 0o604)) ?? "", /mode 604/);
  assert.match(pinFileProblem(pinFile("x".repeat(257))) ?? "", /257 bytes/);
  assert.match(pinFileProblem(pinFile("")) ?? "", /0 bytes/);
  assert.match(pinFileProblem(path.join(dir, "missing")) ?? "", /doesn't exist/);
  assert.match(pinFileProblem(dir) ?? "", /isn't a regular file/);

  const owner = fs.lstatSync(good).uid;
  assert.match(pinFileProblem(good, owner + 1) ?? "", new RegExp(`owned by uid ${owner}, not you`));
});

test("securityKey is true for sk keys and keys whose public half can't be read, false for a plain key", () => {
  assert.equal(securityKey(SK), true);
  assert.equal(securityKey(`key::${SK}`), true);
  assert.equal(securityKey(PLAIN), false);
  assert.equal(securityKey(null), true);
  assert.equal(securityKey(path.join(dir, "no-such-key")), true);

  const plain = path.join(dir, "plain");
  fs.writeFileSync(`${plain}.pub`, `${PLAIN} fixture\n`);
  assert.equal(securityKey(plain), false);
  assert.equal(securityKey(`${plain}.pub`), false);
  const sk = path.join(dir, "sk");
  fs.writeFileSync(`${sk}.pub`, `${SK} fixture\n`);
  assert.equal(securityKey(sk), true);
});

test("signing with a security key and no terminal is refused early, naming --pin-file", async () => {
  assert.match(signingProblem({ signingKey: SK, pinFile: null, interactive: false }) ?? "", /--pin-file/);
  assert.equal(signingProblem({ signingKey: SK, pinFile: null, interactive: true }), null);
  assert.equal(signingProblem({ signingKey: PLAIN, pinFile: null, interactive: false }), null);
  assert.equal(signingProblem({ signingKey: SK, pinFile: pinFile(), interactive: false }), null);

  // landPr refuses before it runs git: the repository doesn't even exist.
  const res = await landPr({ repo: path.join(dir, "no-repo"), branch: "feat/x", noPush: true, signingKey: SK, interactive: false, pinCheck: null });
  assert.equal(res.landed, false);
  assert.match(res.problem ?? "", /no terminal .*--pin-file/);
});

test("landPr refuses a PIN file that fails its checks without reading or deleting it, and deletes a good one however landing ends", async () => {
  const shared = pinFile("123456\n", 0o644);
  const refused = await landPr({ repo: path.join(dir, "no-repo"), branch: "feat/x", noPush: true, signingKey: SK, pinFile: shared, pinCheck: null });
  assert.match(refused.problem ?? "", /mode 644/);
  assert.equal(fs.readFileSync(shared, "utf8"), "123456\n", "a refused file is left alone");

  // This landing fails before signing (no repository), and the file is gone anyway: it's one-use.
  const good = pinFile();
  const failed = await landPr({ repo: path.join(dir, "no-repo"), branch: "feat/x", noPush: true, signingKey: SK, pinFile: good, pinCheck: null });
  assert.equal(failed.landed, false);
  assert.equal(fs.existsSync(good), false, "the PIN file was deleted");
  assert.doesNotMatch(JSON.stringify(failed), /123456/);
});

test("the askpass helper answers only a PIN prompt, from a file it unlinks as it reads it, and prints nothing for a notice", () => {
  const PIN_PROMPT = "Enter PIN for ED25519-SK key SHA256:example: ";
  const ask = (prompt: string | undefined, text: string, pin: string | null) => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    if (prompt !== undefined) env.SSH_ASKPASS_PROMPT = prompt;
    if (pin !== null) env.BLACKSAND_PIN_FILE = pin;
    const ran = spawnSync(ASKPASS, [text], { encoding: "utf8", env });
    return { status: ran.status, out: ran.stdout };
  };

  // A PIN prompt: the PIN, once. The file is gone after the first read, so a second prompt gets nothing.
  const once = pinFile("424242\n");
  assert.deepEqual(ask(undefined, PIN_PROMPT, once), { status: 0, out: "424242\n" });
  assert.equal(fs.existsSync(once), false, "unlinked as it was read");
  assert.deepEqual(ask(undefined, PIN_PROMPT, once), { status: 1, out: "" });
  const empty = pinFile("424242\n");
  assert.deepEqual(ask("", PIN_PROMPT, empty), { status: 0, out: "424242\n" });

  // Anything but a PIN prompt is refused, and the file is left for the PIN prompt.
  for (const [prompt, text, status] of [
    ["none", "Confirm user presence for key ED25519-SK SHA256:example", 0],
    ["confirm", "Allow use of key?", 1],
    ["anything-else", PIN_PROMPT, 1],
    [undefined, "Enter passphrase: ", 1],
    [undefined, "Enter passphrase for key '/tmp/key': ", 1],
    [undefined, "", 1],
  ] as const) {
    const file = pinFile("424242\n");
    assert.deepEqual(ask(prompt, text, file), { status, out: "" }, `${prompt} ${text}`);
    assert.equal(fs.existsSync(file), true, `${prompt} ${text}: the file wasn't read`);
  }

  assert.deepEqual(ask(undefined, PIN_PROMPT, null), { status: 1, out: "" });
  const target = pinFile("424242\n");
  const link = path.join(dir, "pin-link");
  fs.symlinkSync(target, link);
  assert.deepEqual(ask(undefined, PIN_PROMPT, link), { status: 1, out: "" });
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.statSync(ASKPASS).mode & 0o111, 0o111, "the helper is executable, as ssh runs it directly");
});

test("signingKeyPath resolves a relative key path against the invoking directory and leaves literals and absolute paths alone", () => {
  assert.equal(signingKeyPath("keys/maintainer.pub", "/work/clone"), "/work/clone/keys/maintainer.pub");
  assert.equal(signingKeyPath("/abs/key", "/work/clone"), "/abs/key");
  assert.equal(signingKeyPath(SK, "/work/clone"), SK);
  assert.equal(signingKeyPath(`key::${PLAIN}`, "/work/clone"), `key::${PLAIN}`);
  assert.equal(signingKeyPath(null, "/work/clone"), null);
  // ~/ is the home folder, not a folder named ~ (BLACKSAND_MAINTAINER_KEY=~/... given to land-pr.ts or landPr directly).
  assert.equal(signingKeyPath("~/.ssh/blacksand-maintainer.pub", "/work/clone", "/home/owner"), "/home/owner/.ssh/blacksand-maintainer.pub");
  assert.equal(signingKeyPath("~/.ssh/k", "/work/clone"), path.join(os.homedir(), ".ssh/k"));
});

test("a relative --push-key or --ssh-program path is resolved against the invoking directory; a bare program name stays bare for PATH", () => {
  assert.equal(localPath("./keys/deploy.pub", "/work/clone"), "/work/clone/keys/deploy.pub");
  assert.equal(localPath("~/.ssh/deploy.pub", "/work/clone", "/home/owner"), "/home/owner/.ssh/deploy.pub");
  assert.equal(localPath("/abs/deploy.pub", "/work/clone"), "/abs/deploy.pub");
  assert.equal(programPath("./bin/ssh-keygen", "/work/clone"), "/work/clone/bin/ssh-keygen");
  assert.equal(programPath("bin/ssh-keygen", "/work/clone"), "/work/clone/bin/ssh-keygen");
  assert.equal(programPath("ssh-keygen", "/work/clone"), "ssh-keygen");
  assert.equal(programPath("/opt/homebrew/bin/ssh-keygen", "/work/clone"), "/opt/homebrew/bin/ssh-keygen");
  assert.equal(programPath("~/bin/ssh-keygen", "/work/clone", "/home/owner"), "/home/owner/bin/ssh-keygen");
});

test("land-pr's command line deletes a PIN file that passed its checks even on a usage error, and never one that failed them", async () => {
  const io = { out: () => undefined, err: () => undefined };
  const good = pinFile();
  assert.equal(await main(["--pin-file", good], io, dir, async () => null), 2);
  assert.equal(fs.existsSync(good), false);
  const loose = pinFile("123456\n", 0o644);
  assert.equal(await main(["--pin-file", loose], io, dir, async () => null), 2);
  assert.equal(fs.existsSync(loose), true);

  // A command line that doesn't parse at all (a typo'd flag) still deletes a good file, and only a good one.
  const typoGood = pinFile();
  assert.equal(await main(["--pin-file", typoGood, "--brnach", "feat/x"], io, dir, async () => null), 2);
  assert.equal(fs.existsSync(typoGood), false);
  const typoLoose = pinFile("123456\n", 0o644);
  assert.equal(await main(["--brnach", "feat/x", "--pin-file", typoLoose], io, dir, async () => null), 2);
  assert.equal(fs.existsSync(typoLoose), true);
});
