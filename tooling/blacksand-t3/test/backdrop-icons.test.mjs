// node --test test/: scripts/backdrop-icons.mjs renders only from an unmodified checkout at the
// pin. Every case here fails before Chrome starts, so it writes nothing and needs no browser
// (backdrop-icons.deep.test.mjs renders).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { checkoutProblem } from "../scripts/backdrop-icons.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/backdrop-icons.mjs", import.meta.url));
const INPUTS = ["assets/prod/black-macos-1024.png", "assets/prod/black-universal-1024.png", "assets/prod/t3-black-web-apple-touch-180.png"];

/** A git checkout holding the script's three inputs, committed; returns its dir and commit. */
function fixtureCheckout() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-backdrop-checkout-"));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (...args) => {
    const result = spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q");
  for (const [i, file] of INPUTS.entries()) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    fs.copyFileSync(new URL(`../lib/files/${["backdrop-macos-1024.png", "backdrop-universal-1024.png", "backdrop-180.png"][i]}`, import.meta.url), path.join(dir, file));
  }
  git("add", "-A");
  git("commit", "-q", "--no-gpg-sign", "-m", "fixture");
  return { dir, commit: git("rev-parse", "HEAD"), git };
}

function render(checkout, commit) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-backdrop-out-"));
  // a browser that can't start: if the guard ever let a case through, it fails loudly here
  const result = spawnSync(process.execPath, [SCRIPT, checkout, out, ...(commit ? [commit] : [])], { encoding: "utf8", env: { ...process.env, CHROME: "/nonexistent/chrome" }, timeout: 30_000 });
  const written = fs.readdirSync(out);
  fs.rmSync(out, { recursive: true, force: true });
  return { status: result.status, stderr: result.stderr, written };
}

const refuses = ({ status, stderr, written }, reason) => {
  assert.notEqual(status, 0, "exits nonzero");
  assert.deepEqual(written, [], "writes nothing");
  assert.match(stderr, reason);
  assert.match(stderr, /nothing written/);
};

let fixture;
before(() => {
  fixture = fixtureCheckout();
});
after(() => {
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

test("a changed tracked input is refused, before anything is written", () => {
  const { dir, commit, git } = fixture;
  const target = path.join(dir, INPUTS[0]);
  const original = fs.readFileSync(target);
  try {
    fs.appendFileSync(target, "x");
    assert.match(checkoutProblem(dir, commit) ?? "", /isn't unmodified \(1 change, first: {2}M assets\/prod\/black-macos-1024\.png\)/);
  } finally {
    fs.writeFileSync(target, original);
    git("checkout", "--", INPUTS[0]);
  }
});

test("staged changes and untracked files are refused; untracked node_modules is not a change", () => {
  const { dir, commit, git } = fixture;
  try {
    fs.writeFileSync(path.join(dir, "extra.txt"), "x");
    assert.match(checkoutProblem(dir, commit) ?? "", /\?\? extra\.txt/);
    git("add", "extra.txt");
    assert.match(checkoutProblem(dir, commit) ?? "", /A {2}extra\.txt/);
    git("rm", "-q", "--cached", "extra.txt");
    fs.rmSync(path.join(dir, "extra.txt"));
    // an untracked folder holding node_modules could hold anything else too
    fs.mkdirSync(path.join(dir, "vendor/node_modules/pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "vendor/node_modules/pkg/index.js"), "");
    assert.match(checkoutProblem(dir, commit) ?? "", /\?\? vendor\//);
    fs.rmSync(path.join(dir, "vendor"), { recursive: true });
    // only untracked installed dependencies, as in a checkout pnpm installed: the guard passes,
    // and the run stops at the missing browser
    for (const where of ["node_modules/pkg", "assets/node_modules/pkg"]) {
      fs.mkdirSync(path.join(dir, where), { recursive: true });
      fs.writeFileSync(path.join(dir, where, "index.js"), "");
    }
    assert.equal(checkoutProblem(dir, commit), null);
    const passed = render(dir, commit);
    assert.doesNotMatch(passed.stderr, /nothing written/, "the guard let it through");
    assert.deepEqual(passed.written, []);
  } finally {
    git("rm", "-q", "--cached", "--ignore-unmatch", "extra.txt");
    fs.rmSync(path.join(dir, "extra.txt"), { force: true });
    fs.rmSync(path.join(dir, "vendor"), { recursive: true, force: true });
    fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
    fs.rmSync(path.join(dir, "assets/node_modules"), { recursive: true, force: true });
  }
});

test("another commit, no commit to check against, or no checkout at all is refused", () => {
  const { dir, commit } = fixture;
  assert.match(checkoutProblem(dir, "0".repeat(40)) ?? "", new RegExp(`is at ${commit}, not 0{40}`));
  assert.match(checkoutProblem(dir, "not-a-commit") ?? "", /no commit to check the checkout against/);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-backdrop-plain-"));
  try {
    assert.match(checkoutProblem(plain, commit) ?? "", /isn't a git checkout/);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("without a commit argument it checks against pin.json's nightly commit", () => {
  const nightly = JSON.parse(fs.readFileSync(new URL("../pin.json", import.meta.url), "utf8")).channels.nightly;
  const pin = nightly.sha ?? nightly.floor.sha;
  const { dir, commit } = fixture;
  refuses(render(dir), new RegExp(`is at ${commit}, not ${pin}`));
});
