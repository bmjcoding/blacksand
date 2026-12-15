// Every refusal code the gateway, egress and signer write is in the one catalogue (`http.ts` REFUSAL_CODES): its first-denial
// lines are reserved at admission, and the docs list it. `cancel` (499, a caller that went away) is never sent and is not listed.
// Breaks if a new surface refuses with a code the catalogue does not hold.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { REFUSAL_CODES } from "../src/http.ts";

test("every code a source file refuses with is in REFUSAL_CODES", () => {
  const dir = fileURLToPath(new URL("../src/", import.meta.url));
  const used = new Set<string>();
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    for (const m of fs.readFileSync(dir + name, "utf8").matchAll(/new Refusal\(\d{3}, "([a-z_-]+)"/g)) used.add(m[1]!);
  }
  used.delete("cancel");
  assert.deepEqual([...used].filter((c) => !(REFUSAL_CODES as readonly string[]).includes(c)), []);
});
