// No environment value in the code or its templates: a Region, an
// Availability Zone or an account id is the operator's input, or read from
// AWS, never a constant. The README's examples are the one place they appear.
// eks/terraform/ is left out, for its own test to cover.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCANNED = ["src", "sandbox", "eks"];
const SKIPPED = ["eks/terraform"];

/** What an environment value looks like: a Region (Local Zones start with one), a zone by name or id, an account id. */
const PATTERNS: Record<string, RegExp> = {
  region: /\b[a-z]{2}-(?:gov-)?[a-z]+-[0-9]\b/g,
  zone: /\b[a-z]{2}-(?:gov-)?[a-z]+-[0-9][a-z]\b|\b[a-z]{3,4}[0-9]-az[0-9]+\b/g,
  account: /\b[0-9]{12}\b/g,
};

/**
 * Text that matches a pattern and must stay anyway: `file`, the exact `text`,
 * and why. There should be no reason to add one, so it's empty.
 */
const EXEMPT: { file: string; text: string; why: string }[] = [];

function files(dir: string): string[] {
  const rel = path.relative(ROOT, dir);
  if (SKIPPED.includes(rel) || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []));
}

test("the patterns find each kind of environment value, and not the pins that look nearest", () => {
  const found = (text: string) => Object.entries(PATTERNS).filter(([, p]) => text.match(p)).map(([kind]) => kind);
  for (const [text, kind] of [["us-east-2", "region"], ["us-gov-west-1", "region"], ["eu-west-1", "region"], ["us-west-2a", "zone"], ["use2-az1", "zone"], ["arn:aws:iam::123456789012:root", "account"]] as const) {
    assert.ok(found(text).includes(kind), text);
  }
  for (const text of ["release-20261026.0/aarch64", "claude-sonnet-5-5", "gpt-6.1-sol", "sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413", "1234567890123"]) assert.deepEqual(found(text), [], text);
});

test("src/, sandbox/ and eks/ name no Region, Availability Zone or account id", () => {
  const scanned = SCANNED.flatMap((dir) => files(path.join(ROOT, dir)));
  assert.ok(scanned.some((f) => f.endsWith(path.join("eks", "cluster.yaml"))), "the cluster template is scanned");
  const found: string[] = [];
  for (const file of scanned) {
    const rel = path.relative(ROOT, file);
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      for (const [kind, pattern] of Object.entries(PATTERNS)) {
        for (const [text] of line.matchAll(pattern)) if (!EXEMPT.some((e) => e.file === rel && e.text === text)) found.push(`${rel}:${i + 1}: ${kind} ${text}`);
      }
    });
  }
  assert.deepEqual(found, [], "make each an input or read it from AWS; examples belong in the README");
});
