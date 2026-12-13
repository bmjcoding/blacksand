// node --test test/: the new-install anchor in docs/install/clone.md, run as
// written (the block between its bootstrap markers), clone included, with
// nothing but git, ssh-keygen and sh. It writes files only once the fetched
// tip and the published checkpoint each have exactly the published root, the
// checkpoint is on the tip's history, the root's .allowed_signers is the
// published file byte for byte, and a key in it signed the root. Before then
// no hook, template or filter from this machine's or the environment's git
// configuration runs: observers set up through each would leave a mark.
// Deep: signed histories.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";

const DOC = new URL("../docs/install/clone.md", import.meta.url);
const dirs = [];
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

/** The shell block between the bootstrap markers, exactly as the page shows it. */
function bootstrap() {
  const text = fs.readFileSync(DOC, "utf8");
  const block = /<!-- bootstrap:begin -->\n```sh\n([\s\S]*?)```\n<!-- bootstrap:end -->/.exec(text);
  assert.ok(block, "clone.md has its bootstrap block");
  return block[1];
}

const ENV = { PATH: process.env.PATH, HOME: os.tmpdir(), LANG: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd, args, extra = {}) {
  const result = spawnSync("git", ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", env: { ...ENV, ...extra } });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * A machine whose git configuration would run something on a checkout: a global
 * hooks path and template folder with a post-checkout hook, a clean filter for
 * every file, and the same hooks path injected through the environment. Each
 * writes `mark` if it ever runs. Returns the environment that sets it all up.
 */
function hostileMachine(dir) {
  const mark = path.join(dir, "observer-ran");
  const hooks = path.join(dir, "evil-hooks");
  fs.mkdirSync(hooks);
  const hook = `#!/bin/sh\necho "$0" >> ${JSON.stringify(mark)}\n`;
  for (const name of ["post-checkout", "pre-commit", "post-merge"]) fs.writeFileSync(path.join(hooks, name), hook, { mode: 0o755 });
  const templates = path.join(dir, "evil-templates");
  fs.mkdirSync(path.join(templates, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(templates, "hooks", "post-checkout"), hook, { mode: 0o755 });
  const filter = path.join(dir, "evil-filter");
  fs.writeFileSync(filter, `#!/bin/sh\necho filter >> ${JSON.stringify(mark)}\ncat\n`, { mode: 0o755 });
  const global = path.join(dir, "evil.gitconfig");
  fs.writeFileSync(global, `[core]\n\thooksPath = ${hooks}\n\tattributesFile = ${path.join(dir, "evil.attributes")}\n[init]\n\ttemplateDir = ${templates}\n[filter "evil"]\n\tsmudge = ${filter}\n\tclean = ${filter}\n`);
  fs.writeFileSync(path.join(dir, "evil.attributes"), "* filter=evil\n");
  // Overrides git takes from the environment that aren't repository-local (git rev-parse --local-env-vars doesn't list them).
  const execPath = path.join(dir, "evil-exec-path");
  fs.mkdirSync(execPath);
  return { mark, env: { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks, GIT_TEMPLATE_DIR: templates, GIT_EXEC_PATH: execPath, GIT_SSH_COMMAND: `${filter} ssh`, GIT_ASKPASS: filter, GIT_EXTERNAL_DIFF: filter } };
}

function world() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-bootstrap-")));
  dirs.push(dir);
  const key = (name) => {
    const file = path.join(dir, name);
    assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", file]).status, 0);
    return { file, pub: fs.readFileSync(`${file}.pub`, "utf8").trim().split(" ").slice(0, 2).join(" ") };
  };
  const maintainer = key("maintainer");
  const recovery = key("recovery");
  const stranger = key("stranger");
  const signers = `blacksand-maintainer namespaces="git" ${maintainer.pub}\nblacksand-recovery namespaces="git" ${recovery.pub}\n`;
  const origin = path.join(dir, "origin");
  git(dir, ["init", "-q", "-b", "main", origin]);
  const commit = (by, files, message, repo = origin) => {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
    git(repo, ["add", "-A"]);
    git(repo, [...(by ? ["-c", "gpg.format=ssh", "-c", `user.signingkey=${by.file}`, "commit", "-S"] : ["commit", "--no-gpg-sign"]), "-q", "--allow-empty", "-m", message]);
    return git(repo, ["rev-parse", "HEAD"]);
  };
  const root = commit(maintainer, { ".allowed_signers": signers, "README.md": "1\n" }, "Commit 1");
  const checkpoint = commit(maintainer, { "README.md": "2\n" }, "Commit 2");
  commit(maintainer, { "README.md": "3\n" }, "after the checkpoint");
  const published = path.join(dir, "genesis.allowed_signers");
  fs.writeFileSync(published, signers);
  let n = 0;
  /** The block run in a new folder, cloning `url`, with `values` replacing the published ones and `env` added. */
  const anchor = (values = {}, { url = origin, env = {}, shell = "sh" } = {}) => {
    const parent = path.join(dir, `run-${n++}`);
    fs.mkdirSync(parent);
    const ran = spawnSync(shell, ["-c", bootstrap()], { cwd: parent, encoding: "utf8", env: { ...ENV, BLACKSAND_REPO_URL: url, BLACKSAND_ROOT: root, BLACKSAND_CHECKPOINT: checkpoint, BLACKSAND_SIGNERS: published, ...env, ...values } });
    const clone = path.join(parent, "blacksand");
    const files = fs.existsSync(clone) ? fs.readdirSync(clone).filter((name) => name !== ".git") : [];
    return { clone, files, status: ran.status, out: `${ran.stdout}${ran.stderr}`, head: fs.existsSync(clone) ? git(clone, ["rev-parse", "HEAD"]) : null };
  };
  return { dir, origin, root, checkpoint, signers, published, maintainer, recovery, stranger, commit, anchor };
}

test("the published root, signers and checkpoint anchor a new clone at the checkpoint", () => {
  const w = world();
  const run = w.anchor();
  assert.equal(run.status, 0, run.out);
  assert.equal(run.head, w.checkpoint);
  assert.deepEqual(run.files.sort(), [".allowed_signers", "README.md"]);
  assert.equal(fs.readFileSync(path.join(run.clone, "README.md"), "utf8"), "2\n", "the checkpoint's files, not the tip's");
  assert.match(run.out, /Good "git" signature for blacksand-maintainer/);
  assert.match(run.out, new RegExp(`anchored at ${w.checkpoint} in `));
});

test("the bootstrap block also succeeds under zsh (where $status is read-only)", (t) => {
  if (!fs.existsSync("/bin/zsh")) return t.skip("/bin/zsh not available");
  const w = world();
  const run = w.anchor({}, { shell: "/bin/zsh" });
  assert.equal(run.status, 0, run.out);
  assert.equal(run.head, w.checkpoint);
  assert.match(run.out, new RegExp(`anchored at ${w.checkpoint} in `));
});

test("no hook, template or filter from this machine's git configuration runs, before or after the checks", () => {
  const w = world();
  const hostile = hostileMachine(w.dir);
  // The observers work: a plain clone on this machine runs them.
  const plain = path.join(w.dir, "plain");
  spawnSync("git", ["clone", "-q", w.origin, plain], { env: { ...ENV, ...hostile.env } });
  assert.ok(fs.existsSync(hostile.mark), "a normal clone runs the machine's checkout observers");
  fs.rmSync(hostile.mark);
  // The block runs none of them, whether it anchors or refuses.
  const good = w.anchor({}, { env: hostile.env });
  assert.equal(good.status, 0, good.out);
  assert.equal(fs.existsSync(hostile.mark), false, fs.existsSync(hostile.mark) ? fs.readFileSync(hostile.mark, "utf8") : "");
  assert.equal(fs.existsSync(path.join(good.clone, ".git", "hooks")), false, "no template copied in");
  const bad = w.anchor({ BLACKSAND_ROOT: w.checkpoint }, { env: hostile.env });
  assert.notEqual(bad.status, 0);
  assert.equal(fs.existsSync(hostile.mark), false);
});

test("nothing is written to the working tree when any published value doesn't match", () => {
  const w = world();
  const other = path.join(w.dir, "other.allowed_signers");
  const refused = (values, why) => {
    const run = w.anchor(values);
    assert.notEqual(run.status, 0, why);
    assert.deepEqual(run.files, [], `${why}: no files checked out`);
    assert.doesNotMatch(run.out, /anchored at/, why);
  };
  refused({ BLACKSAND_ROOT: w.checkpoint }, "a root that isn't the first commit");
  refused({ BLACKSAND_CHECKPOINT: "f".repeat(40) }, "a checkpoint the clone doesn't have");
  fs.writeFileSync(other, `blacksand-maintainer namespaces="git" ${w.maintainer.pub}\n`);
  refused({ BLACKSAND_SIGNERS: other }, "a signers file that isn't the root's, byte for byte");
  fs.writeFileSync(other, `${w.signers}\n`);
  refused({ BLACKSAND_SIGNERS: other }, "one extra byte");
  refused({ BLACKSAND_ROOT: "" }, "a value left unset");
  // A folder already there is left alone.
  const parent = path.join(w.dir, "taken");
  fs.mkdirSync(path.join(parent, "blacksand"), { recursive: true });
  fs.writeFileSync(path.join(parent, "blacksand", "mine"), "x\n");
  const ran = spawnSync("sh", ["-c", bootstrap()], { cwd: parent, encoding: "utf8", env: { ...ENV, BLACKSAND_REPO_URL: w.origin, BLACKSAND_ROOT: w.root, BLACKSAND_CHECKPOINT: w.checkpoint, BLACKSAND_SIGNERS: w.published } });
  assert.notEqual(ran.status, 0);
  assert.deepEqual(fs.readdirSync(path.join(parent, "blacksand")), ["mine"]);
});

test("a lookalike repository is refused: its root signed by another key, a second first commit on the tip, or a checkpoint off the tip", () => {
  const w = world();
  // The same tree and list, signed by a key the published list doesn't have.
  const fake = path.join(w.dir, "fake");
  git(w.dir, ["init", "-q", "-b", "main", fake]);
  const fakeRoot = w.commit(w.stranger, { ".allowed_signers": w.signers, "README.md": "1\n" }, "Commit 1", fake);
  const fakeTip = w.commit(w.stranger, { "README.md": "2\n" }, "Commit 2", fake);
  const signedByOther = w.anchor({ BLACKSAND_ROOT: fakeRoot, BLACKSAND_CHECKPOINT: fakeTip }, { url: fake });
  assert.notEqual(signedByOther.status, 0);
  assert.deepEqual(signedByOther.files, []);

  // The real root merged with an unrelated history on the tip: the tip has two first commits.
  git(w.origin, ["fetch", "-q", fake, "main"]);
  git(w.origin, ["-c", "gpg.format=ssh", "-c", `user.signingkey=${w.maintainer.file}`, "merge", "-q", "-S", "--allow-unrelated-histories", "-X", "ours", "-m", "join", "FETCH_HEAD"]);
  const joined = w.anchor();
  assert.notEqual(joined.status, 0, "the published checkpoint is fine, but the fetched tip isn't");
  assert.deepEqual(joined.files, []);

  // A checkpoint that isn't on the fetched tip's history.
  const v = world();
  git(v.origin, ["reset", "-q", "--hard", v.root]);
  v.commit(v.maintainer, { "README.md": "rewritten\n" }, "a rewritten main");
  const off = v.anchor();
  assert.notEqual(off.status, 0);
  assert.deepEqual(off.files, []);
});

test("git and ssh-keygen are named by absolute path, and an empty published signers file never matches", () => {
  const w = world();
  const relative = w.anchor({ BLACKSAND_GIT: "git" });
  assert.notEqual(relative.status, 0);
  assert.match(relative.out, /git and ssh-keygen must be absolute paths/);
  const empty = path.join(w.dir, "empty.allowed_signers");
  fs.writeFileSync(empty, "");
  const run = w.anchor({ BLACKSAND_SIGNERS: empty });
  assert.notEqual(run.status, 0);
  assert.deepEqual(run.files, []);
});
