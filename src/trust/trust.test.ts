import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { gitEnv, type Git, type GitResult } from "./git.ts";
import { compareRefs, isReleaseTag, validatePin } from "./pin.ts";
import { fingerprint, listedKeys, signatureKind } from "./signers.ts";
import { compareWorktree } from "./worktree.ts";

test("pin validation accepts only version 1 + canonical channels (no legacy deviceTools or providers)", () => {
  const valid = {
    version: 1,
    channels: {
      nightly: {
        ref: "v0.1.16-nightly.20261211.6081",
        sha: "a".repeat(40),
        evaluatedAt: "2026-12-11T00:00:00.000Z",
        leftOut: [],
      },
    },
  };
  assert.deepEqual(validatePin(valid), valid);
  assert.throws(() => validatePin({ ...valid, deviceTools: [] }), /unexpected keys/);
  assert.throws(() => validatePin({ ...valid, providers: {} }), /unexpected keys/);
  assert.equal(isReleaseTag("v0.1.16-nightly.20261211.6081", "nightly"), true);
  assert.equal(isReleaseTag("v0.1.16-nightly.20260230.6081", "nightly"), false);
  assert.ok(compareRefs("v0.1.16-nightly.20261211.6081", "v0.1.14-nightly.20261128.5399") > 0);
});

test("signature headers are read as git reads them: LF-separated lines up to the first empty one, named by their literal start", () => {
  const SSH = "-----BEGIN SSH SIGNATURE-----";
  const commit = (headers: string, message = "message\n") => `tree x\n${headers}\n\n${message}`;
  assert.equal(signatureKind(commit(`gpgsig ${SSH}\n a\n -----END SSH SIGNATURE-----`)), "ssh");
  assert.equal(signatureKind(commit("gpgsig -----BEGIN PGP SIGNATURE-----")), "openpgp");
  assert.equal(signatureKind(commit("gpgsig -----BEGIN SIGNED MESSAGE-----")), "x509");
  assert.equal(signatureKind(commit(`gpgsig ${SSH}\ngpgsig-sha256 ${SSH}`)), "unknown");
  // A CR, U+2028 or U+2029 is a byte inside a line, not a line break: none starts a header.
  for (const separator of ["\r", "\u2028", "\u2029"]) assert.equal(signatureKind(commit(`author t <t@example.com> 1 +0000${separator}gpgsig ${SSH}`)), null, JSON.stringify(separator));
  // A header name in the middle of a line, in a continuation line, or in the message is nothing.
  assert.equal(signatureKind(commit(`author t <t@example.com> 1 +0000 gpgsig ${SSH}`)), null);
  assert.equal(signatureKind(commit(`gpgsig -----BEGIN PGP SIGNATURE-----\n gpgsig ${SSH}`)), "openpgp");
  assert.equal(signatureKind(commit("parent y", `gpgsig ${SSH}\n`)), null);
  // The armor is matched exactly, not trimmed.
  for (const armor of [` ${SSH}`, `${SSH} `, `${SSH}\r`, ""]) assert.equal(signatureKind(commit(`gpgsig ${armor}`)), "unknown", JSON.stringify(armor));
  for (const name of ["constructor", "__proto__", "toString"]) assert.equal(signatureKind(commit(`gpgsig ${name}`)), "unknown");
});

test("git for reading a history sees none of the environment's git settings, agents or prompts, and no replaced or grafted commits", () => {
  const env = gitEnv({ PATH: "/bin", HOME: "/home/x", GIT_DIR: "/elsewhere/.git", GIT_CONFIG_PARAMETERS: "'gpg.ssh.program'='evil'", GIT_CONFIG_COUNT: "1", SSH_AUTH_SOCK: "/agent" });
  assert.equal(env.PATH, "/bin");
  for (const name of ["GIT_DIR", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "SSH_AUTH_SOCK"]) assert.equal(env[name], undefined, name);
  assert.deepEqual(
    [env.GIT_CONFIG_GLOBAL, env.GIT_CONFIG_NOSYSTEM, env.GIT_TERMINAL_PROMPT, env.GIT_NO_LAZY_FETCH, env.GIT_OPTIONAL_LOCKS, env.GIT_NO_REPLACE_OBJECTS, env.GIT_GRAFT_FILE],
    ["/dev/null", "1", "0", "1", "0", "1", "/dev/null"],
  );
});

// ----------------------------------------------------------- working tree --

const sha1 = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");

function world({ files, tree, ignored = [], fail = null }: { files: Record<string, string>; tree: Record<string, string>; ignored?: string[]; fail?: string | null }) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-tree-")));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
  fs.mkdirSync(path.join(repo, ".git"));
  const ok = (stdout: string): GitResult<string> => ({ status: 0, stdout, stderr: "" });
  const answers: Record<string, (input: string) => GitResult<string>> = {
    "rev-parse --show-toplevel": () => ok(`${repo}\n`),
    "config --list --show-scope --includes -z": () => ok(""),
    "ls-files -v -z": () => ok(Object.keys(tree).map((name) => `H ${name}\0`).join("")),
    "rev-parse --show-object-format": () => ok("sha1\n"),
    "ls-tree -r -z --full-tree HEAD": () => ok(Object.entries(tree).map(([name, text]) => `100644 blob ${sha1(text)}\t${name}\0`).join("")),
    "check-ignore --no-index -z --stdin": (input) => {
      const hits = input.split("\0").filter((name) => ignored.includes(name));
      return { status: hits.length ? 0 : 1, stdout: hits.map((name) => `${name}\0`).join(""), stderr: "" };
    },
  };
  const git: Git = {
    repo,
    text(args, call = {}) {
      const key = args.join(" ");
      if (key === fail) return { status: 128, stdout: "", stderr: "fatal" };
      const answer = answers[key];
      if (!answer) throw new Error(`unexpected git ${key}`);
      return answer(call.input ?? "");
    },
    bytes: () => {
      throw new Error("not used");
    },
  };
  return { git, repo, done: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

test("the working tree is compared file by file with the commit's tree: changed, missing and unignored extra files differ, ignored ones are outside", () => {
  const tree = { "src/a.ts": "a\n", "README.md": "r\n", ".gitignore": "node_modules/\n" };
  const same = world({ files: tree, tree });
  assert.deepEqual(compareWorktree(same.git, "HEAD"), { refused: null, differs: [], outside: [] });
  same.done();
  const changed = world({ files: { ...tree, "src/a.ts": "b\n", "extra.ts": "x\n", "node_modules/x/index.js": "x\n" }, tree, ignored: ["node_modules/"] });
  fs.rmSync(path.join(changed.repo, "README.md"));
  assert.deepEqual(compareWorktree(changed.git, "HEAD"), { refused: null, differs: ["README.md", "extra.ts", "src/a.ts"], outside: ["node_modules/"] });
  fs.writeFileSync(path.join(changed.repo, "elsewhere"), "r\n");
  fs.symlinkSync(path.join(changed.repo, "elsewhere"), path.join(changed.repo, "README.md"));
  assert.ok(compareWorktree(changed.git, "HEAD").differs.includes("README.md"));
  changed.done();
});

test("a working tree that can't be compared is refused, never reported as the commit", () => {
  const tree = { "a.ts": "a\n" };
  for (const fail of ["rev-parse --show-toplevel", "config --list --show-scope --includes -z", "ls-files -v -z", "rev-parse --show-object-format", "ls-tree -r -z --full-tree HEAD", "check-ignore --no-index -z --stdin"]) {
    const w = world({ files: { ...tree, "extra.ts": "x\n" }, tree, fail });
    const result = compareWorktree(w.git, "HEAD");
    assert.notEqual(result.refused, null, fail);
    w.done();
  }
});

test("listed keys are fingerprinted as ssh-keygen -l prints them, and a placeholder or mistyped key has none", () => {
  const ed25519 = "AAAAC3NzaC1lZDI1NTE5AAAAIPPoNh8EhB1ZC7DHKZJNfF62bRv3Zx0zbWe2xR6txQKp";
  const sk = "AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHAAAABHNzaDo=";
  assert.equal(fingerprint("ssh-ed25519", ed25519), "SHA256:bhuFlUFnB8tiLTFqYDDTnrE1U1Dlm+CuQ0H8tP7P+EY");
  assert.equal(fingerprint("sk-ssh-ed25519@openssh.com", sk), "SHA256:BpyDHJ8Qm3F/3at6p0jNaRLMB2tszGHwTQIOkdqk9J4");
  assert.equal(fingerprint("sk-ssh-ed25519@openssh.com", ed25519), null, "the blob names another type");
  assert.equal(fingerprint("ssh-ed25519", "<blacksand-maintainer public key>"), null);
  assert.equal(fingerprint("ssh-ed25519", "AAAA"), null);
  const text = [
    "# the genesis list",
    `blacksand-maintainer namespaces="git" sk-ssh-ed25519@openssh.com ${sk} hardware key`,
    `"a b",c namespaces="git,file" ssh-ed25519 ${ed25519}`,
    'blacksand-recovery namespaces="git" ssh-ed25519 <PLACEHOLDER>',
    "just-a-name",
    "",
  ].join("\n");
  assert.deepEqual(listedKeys(text), [
    { principals: "blacksand-maintainer", type: "sk-ssh-ed25519@openssh.com", fingerprint: "SHA256:BpyDHJ8Qm3F/3at6p0jNaRLMB2tszGHwTQIOkdqk9J4" },
    { principals: '"a b",c', type: "ssh-ed25519", fingerprint: "SHA256:bhuFlUFnB8tiLTFqYDDTnrE1U1Dlm+CuQ0H8tP7P+EY" },
    { principals: "blacksand-recovery", type: "ssh-ed25519", fingerprint: null },
    { principals: "just-a-name", type: "", fingerprint: null },
  ]);
});
