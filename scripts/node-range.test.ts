// Node 26 only (cleanup round 1 A4/A8): every Blacksand process runs on Node 26. The release manifest's range is the rule; both
// packages' engines and the root lockfile say the same, so npm warns on Node 27 as the manifest refuses it.
// Breaks if: either package.json or the lockfile allows another major, or drifts from the manifest's range.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { NODE_RANGE } from "../services/gateway/src/manifest.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

test("A4/A8 both packages' engines and the root lockfile allow Node 26 only, the release manifest's range", () => {
  assert.equal(NODE_RANGE, ">=26.0.0 <27.0.0");
  const range = NODE_RANGE.replaceAll(".0.0", "");
  assert.equal(read("package.json").engines.node, range);
  assert.equal(read("services/gateway/package.json").engines.node, range);
  assert.equal(read("package-lock.json").packages[""].engines.node, range);
});

// Protects (N5): the supply-chain page says which Node the Linux installer fetches and how it is checked. Breaks if: the page
// names another release than install.sh pins, or still describes a moving "latest" download.
test("N5 the supply-chain page names the Node release the Linux installer pins", () => {
  const pinned = /^NODE_LINUX_VERSION=(v26\.\d+\.\d+)$/m.exec(fs.readFileSync(path.join(ROOT, "tooling/blacksand-t3/install.sh"), "utf8"))?.[1];
  assert.ok(pinned, "install.sh pins a Node 26 release");
  const row = fs.readFileSync(path.join(ROOT, "tooling/blacksand-t3/docs/security/supply-chain.md"), "utf8").split("\n").find((l) => l.startsWith("| Node on Linux |"));
  assert.ok(row?.includes(`| Node on Linux | ${pinned} from nodejs.org`), row);
  assert.doesNotMatch(row!, /latest|24\.x/);
});

// Protects (CI thread, round 2): the update inventory finds each Node pin on exactly one line, and the installer's Linux
// fallback Node is a top-level constant, so another function's `local version=` line can't make its pattern ambiguous.
// Breaks if: a ci/upstreams.json pattern matches no line or several, or the fallback pin is read from inside a function.
test("CI-6 each Node pin pattern in ci/upstreams.json matches exactly one line; the Linux fallback Node is the top-level NODE_LINUX_VERSION", () => {
  const { upstreams } = read("ci/upstreams.json") as { upstreams: { name: string; pin: { file: string; regex?: string } }[] };
  for (const { name, pin } of upstreams) {
    if (!name.startsWith("node-") || !pin.regex) continue;
    const text = fs.readFileSync(path.join(ROOT, pin.file), "utf8");
    assert.equal([...text.matchAll(new RegExp(pin.regex, "gm"))].length, 1, `${name}: ${pin.regex} in ${pin.file}`);
  }
  const fallback = upstreams.find((u) => u.name === "node-linux-fallback");
  assert.equal(fallback?.pin.regex, "^NODE_LINUX_VERSION=(\\S+)$");
});
