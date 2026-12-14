// Every case of the shared v6 contract fixture is claimed by a test here (by `contractCase("<id>")`), or listed in `ELSEWHERE`
// with the repository that proves it. Breaks if a case is added, renamed or dropped without a test.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ELSEWHERE, FIXTURE } from "./contract.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TEST_DIRS = ["services/gateway/test", "substrates/kubernetes/test"];

test("every v6 contract case is claimed by exactly the tests that name it, or proved elsewhere", () => {
  const claimed = new Set<string>();
  for (const dir of TEST_DIRS) {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) {
      if (!/\.test\.ts$/.test(name)) continue;
      for (const m of fs.readFileSync(path.join(ROOT, dir, name), "utf8").matchAll(/contractCase\("([^"]+)"\)/g)) claimed.add(m[1]!);
    }
  }
  const ids = FIXTURE.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, "case ids are unique");
  const missing = ids.filter((id) => !claimed.has(id) && !Object.hasOwn(ELSEWHERE, id));
  assert.deepEqual(missing, [], "unclaimed contract cases");
  for (const id of Object.keys(ELSEWHERE)) assert.ok(ids.includes(id) && !claimed.has(id), `ELSEWHERE ${id} is a case and not also claimed`);
});
