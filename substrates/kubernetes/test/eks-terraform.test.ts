// The AWS foundation's Terraform modules (eks/terraform/modules): no .tf file
// names a Region, an account id or an email, no module variable has a
// default, and, when terraform is on PATH, fmt, then init, validate and each
// module's own tests (`terraform test`, against a mock AWS provider: nothing
// reaches AWS). The provider comes from a cache once it's there, so after the
// first run nothing reaches the network either.

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const TERRAFORM = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "eks", "terraform");
const MODULES = fs.readdirSync(path.join(TERRAFORM, "modules")).sort();
// None of the caller's TF_ settings (a shared data dir, extra CLI arguments) reach these runs.
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TF_"))), CHECKPOINT_DISABLE: "1", TF_IN_AUTOMATION: "1", TF_INPUT: "0" };
const skip = spawnSync("terraform", ["version"], { env: ENV }).status !== 0 && "needs terraform";
const exec = promisify(execFile);

/** Every .tf file under `dir`, outside .terraform folders. */
function tfFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === ".terraform" ? [] : tfFiles(full);
    return e.name.endsWith(".tf") ? [full] : [];
  });
}

/** `file:line: what` for each line of the .tf files under `dir` that a pattern matches. */
function matches(dir: string, patterns: Record<string, RegExp>): string[] {
  return tfFiles(dir).flatMap((file) =>
    fs.readFileSync(file, "utf8").split("\n").flatMap((line, i) =>
      Object.entries(patterns).filter(([, re]) => re.test(line)).map(([what]) => `${path.relative(TERRAFORM, file)}:${i + 1}: ${what}`),
    ),
  );
}

async function terraform(cwd: string, args: string[], env: Record<string, string> = {}): Promise<void> {
  try {
    await exec("terraform", args, { cwd, env: { ...ENV, ...env }, maxBuffer: 1 << 24 });
  } catch (e) {
    const { stdout = "", stderr = "" } = e as { stdout?: string; stderr?: string };
    assert.fail(`terraform ${args.join(" ")} in ${path.relative(os.tmpdir(), cwd)} failed:\n${stdout}${stderr}`);
  }
}

/** A plugin cache that only this user can write to: a provider binary in it runs as you. */
function pluginCache(): string {
  const dir = path.join(os.tmpdir(), "blacksand-terraform-plugins");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0, `${dir} must be your own folder, not writable by anyone else`);
  return dir;
}

test("no .tf file names a Region, an account id or an email: each is a variable, or read from AWS", () => {
  const patterns = { Region: /[a-z]{2}-[a-z]+-[0-9]/, "account id": /(?<![0-9])[0-9]{12}(?![0-9])/, email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/ };
  for (const [what, example] of [["Region", 'region = "eu-west-1"'], ["account id", 'id = "123456789012"'], ["email", 'email = "someone+x@example.com"']] as const) {
    assert.ok(patterns[what].test(example), `the ${what} pattern finds ${example}`);
  }
  const found = tfFiles(TERRAFORM);
  for (const module of MODULES) assert.ok(found.includes(path.join(TERRAFORM, "modules", module, "main.tf")), `${module}'s main.tf is scanned`);
  assert.deepEqual(matches(TERRAFORM, patterns), []);
});

test("no module variable has a default: whoever calls a module gives every value", () => {
  const defaults = { default: /^\s*default\s*=/ };
  assert.ok(defaults.default.test('  default = "x"'));
  assert.deepEqual(matches(path.join(TERRAFORM, "modules"), defaults), []);
});

test("terraform fmt has nothing to change", { skip }, () => {
  const result = spawnSync("terraform", ["fmt", "-check", "-recursive", "-diff"], { cwd: TERRAFORM, env: ENV, encoding: "utf8" });
  assert.equal(result.status, 0, `terraform fmt would change:\n${result.stdout}${result.stderr}`);
});

test("each module passes terraform init, validate and its own tests", { skip, concurrency: true }, async (t) => {
  // A copy, so no .terraform folder or lock file lands in the repository.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-terraform-"));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(TERRAFORM, copy, { recursive: true, filter: (src) => !src.split(path.sep).includes(".terraform") });
  const cache = pluginCache();
  const dir = (module: string) => path.join(copy, "modules", module);
  const offline = ["init", "-backend=false", `-plugin-dir=${cache}`];

  // The first run fills the cache from the registry, which checks HashiCorp's
  // signature; one init at a time, since the cache isn't safe to fill in parallel.
  const first = dir(MODULES[0] ?? assert.fail("no modules"));
  if (spawnSync("terraform", offline, { cwd: first, env: ENV }).status !== 0) {
    for (const leftover of [".terraform", ".terraform.lock.hcl"]) fs.rmSync(path.join(first, leftover), { recursive: true, force: true });
    await terraform(first, ["init", "-backend=false"], { TF_PLUGIN_CACHE_DIR: cache });
  }

  await Promise.all(
    MODULES.map((module) =>
      t.test(module, async () => {
        await terraform(dir(module), offline);
        await Promise.all([terraform(dir(module), ["validate"]), terraform(dir(module), ["test"])]);
      }),
    ),
  );
});
