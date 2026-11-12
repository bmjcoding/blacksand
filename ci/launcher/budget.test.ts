// Two rules the decision (docs/decisions/0002-ci-engine.md) sets for this code:
// the launcher stays within 1,500 lines of TypeScript before tests (outgrowing
// it reopens the decision), and it adds no library: it imports only Node's own
// modules, its own files and src/trust/. And nothing environment-specific (a
// Region, an account id, a host name, a bucket, a key) is written into the CI
// code or its docs: those live in each site's configuration, outside this
// repository. Test fixtures use synthetic values.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const LAUNCHER = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(LAUNCHER));
const BUDGET = 1500;

const code = fs.readdirSync(LAUNCHER).filter((name) => name.endsWith(".ts") && !/\.test\.ts$/.test(name));

test(`the launcher is at most ${BUDGET} lines of TypeScript before tests`, () => {
  const lines = code.reduce((sum, name) => sum + fs.readFileSync(path.join(LAUNCHER, name), "utf8").split("\n").length - 1, 0);
  assert.ok(code.length > 5 && lines > 500, "the count found the launcher");
  assert.ok(lines <= BUDGET, `the launcher is ${lines} lines; its budget is ${BUDGET}, and outgrowing it reopens docs/decisions/0002-ci-engine.md`);
});

test("the launcher imports Node's own modules, its own files and src/trust/ alone", () => {
  for (const name of code) {
    for (const [, from] of fs.readFileSync(path.join(LAUNCHER, name), "utf8").matchAll(/^import [^;]*? from "([^"]+)";$/gms)) {
      assert.ok(from!.startsWith("node:") || /^\.\/[a-z0-9]+\.ts$/.test(from!) || /^\.\.\/\.\.\/src\/trust\/[a-z]+\.ts$/.test(from!), `${name} imports ${from}`);
    }
  }
});

/** Every file in `dir`, recursively, but tests. */
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full) : /\.test\.ts$/.test(entry.name) ? [] : [full];
  });

const FORBIDDEN: [string, RegExp][] = [
  ["a Region", /\b(?:us|eu|ap|sa|ca|me|af|il|mx)-(?:north|south|east|west|central|(?:north|south)(?:east|west))-\d\b/],
  ["an account id", /(?<![\w.-])\d{12}(?![\w.-])/],
  ["an ARN with an account", /arn:aws[\w-]*:[\w-]*:[\w-]*:\d{12}:/],
  ["a bucket", /s3:\/\/(?![$`<{])[a-z0-9]/],
  ["a role id", /\bARO[A-Z0-9]{13,}\b/],
  ["an access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a public key", /\b(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) AAAA/],
  ["a token", /\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/],
  ["a tailnet host", /\.ts\.net\b/],
  ["a private address", /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\b/],
];

test("no Region, account id, host name, bucket or key is written into the CI code or its docs", () => {
  const found: string[] = [];
  for (const file of [...files(path.join(ROOT, "ci")), ...files(path.join(ROOT, "docs", "ci")), path.join(ROOT, "docs", "decisions", "0002-ci-engine.md")]) {
    const text = fs.readFileSync(file, "utf8");
    for (const [what, pattern] of FORBIDDEN) if (pattern.test(text)) found.push(`${path.relative(ROOT, file)}: ${what} (${pattern.exec(text)?.[0]})`);
  }
  assert.deepEqual(found, []);
  // The scan finds what it's for.
  for (const sample of ["us-east-1", "123456789012", "s3://my-ci-bucket/x", "AROAABCDEFGHIJKLMNOP", "host.tail1234.ts.net", "192.168.1.20"]) {
    assert.ok(FORBIDDEN.some(([, pattern]) => pattern.test(sample)), sample);
  }
});
