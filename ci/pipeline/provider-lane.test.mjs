// The provider lane is built (docs/updates/provider-updates.md, docs/ci/update-pipeline.md): a pin can hold provider
// CLI versions, and the 3-day constants went in the same change that added the provider red-flag check
// (docs/decisions/0003-update-pipeline.md: no three-day wait). So: one rule for waiting, 24 hours,
// everywhere; the servers' version check is the pin and asks no registry; "Update to latest" stays exactly as it was.
// This test fails if either half drifts back.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

import { validatePin } from "../../tooling/blacksand-t3/lib/pin.mjs";
import { ROOT } from "./upstreams.mjs";

const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

/** Whether a pin may carry provider versions: the provider lane's pin section. */
function laneBuilt() {
  const pin = JSON.parse(read("tooling/blacksand-t3/pin.json"));
  try {
    validatePin({ ...pin, providers: {} });
    return true;
  } catch {
    return false;
  }
}

test("the provider lane is built, and no 3-day constant remains: the one rule for waiting is 24 hours", () => {
  assert.equal(laneBuilt(), true, "a pin can hold provider versions");
  const releaseAge = read("tooling/blacksand-t3/lib/files/blacksandReleaseAge.ts");
  assert.doesNotMatch(releaseAge, /MIN_RELEASE_AGE_DAYS|= 3;|3 \* 24|4320/);
  assert.match(releaseAge, /^export const MIN_RELEASE_AGE_HOURS = 24;$/m);
  // The registry agents (ACP Registry installs) take the same cutoff, and the pnpm and Rust pin guidance says 24 hours.
  assert.match(read("tooling/blacksand-t3/lib/rules.mjs"), /npm and uv take only releases 24 hours old/);
  for (const file of ["tooling/blacksand-t3/lib/pnpm.mjs", "tooling/blacksand-t3/install.sh", "tooling/blacksand-t3/docs/updates/pnpm-pin.md"]) {
    assert.doesNotMatch(read(file), /3 days old/, file);
    assert.match(read(file), /24 hours old/, file);
  }
  // The same age the gates use for every dependency.
  assert.match(read("tooling/blacksand-t3/lib/gates.mjs"), /BLACKSAND_T3_MIN_AGE_DAYS \?\? 1,/);
});

test("the servers poll no registry: their version check is the pin, and Update to latest is unchanged", () => {
  const rules = read("tooling/blacksand-t3/lib/rules.mjs");
  // The one version check returns the pin, and upstream's resolver (every lookup's only caller) is never called.
  assert.match(rules, /export const resolveLatestProviderVersion = \(maintenanceCapabilities: ProviderMaintenanceCapabilities\) =>\\n" \+\n\s+"  Effect\.succeed\(pinnedProviderVersion\(maintenanceCapabilities\)\);/);
  assert.doesNotMatch(rules, /upstreamResolveLatestProviderVersion\(/, "nothing calls upstream's resolver");
  // Update to latest: still the user's only ungated action, and still leaving the vendor's auto-updater as it was.
  assert.match(rules, /Update to latest installs the newest release on demand, skipping the pin and its 24-hour wait; nothing runs it but the user/);
  // It runs the vendor's own update (capabilities.latestUpdate: upstream's command, npm and pnpm without the age flags),
  // never a pinned version, and never Grok's `--version` (which writes cli.auto_update=false): test/provider-exact-updates.test.mjs.
  assert.match(rules, /const update = latest \? \(capabilities\.latestUpdate \?\? null\) : capabilities\.update;/);
  assert.match(read("tooling/blacksand-t3/lib/files/blacksandReleaseAge.ts"), /export function latestUpdate\(update: UpdateAction\): UpdateAction \{/);
  // The table says so too: no provider CLI is left to a server's own updater.
  const table = JSON.parse(read("ci/upstreams.json"));
  assert.deepEqual(table.upstreams.filter((row) => row.moves === "server").map((row) => row.name), []);
});
