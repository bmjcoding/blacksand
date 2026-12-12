// Cases the property tests found (fuzz-*.ts), kept as plain tests so they run
// on every change whatever the seed: each was a wrong answer before its fix.

import assert from "node:assert/strict";
import { test } from "node:test";

import { parseOverrides } from "../lib/overrides.mjs";

test("a security override whose selector has no package name is refused, not read as the package `1.2.`", () => {
  const entry = { selector: "1.2.3", version: "1.2.4", advisories: ["GHSA-2222-3333-4444"] };
  assert.throws(() => parseOverrides(JSON.stringify({ overrides: [entry] })), /invalid entry/);
  assert.equal(parseOverrides(JSON.stringify({ overrides: [{ ...entry, selector: "lodash@1.2.3" }] })).length, 1);
});
