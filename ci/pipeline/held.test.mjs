// The held list (ci/pipeline/held.mjs): every release newer than the pin, newest first, sorted by what settles each
// hold (an approval, a fix, or time), from the dependency gate's own answer. The gate itself is lib/gates.mjs's,
// tested there; here it's a stand-in that answers per lockfile.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

import { DEVICE_TOOL_PINS, approvalsAsked, deriveHeld, hostsAsked, newer, sourcesAsked, toolsAsked } from "./held.mjs";

const PINNED = "v0.1.9-nightly.20261110.4478";
const pin = { version: 1, channels: { nightly: { ref: PINNED, sha: "a".repeat(40), evaluatedAt: "2026-11-10T00:00:00.000Z", leftOut: [] } }, deviceTools: [] };
const clean = { ok: true, young: [], unknown: [], substituted: [], flagged: [], unjudged: [] };
const answers = {
  "lock-4490": { ...clean, flagged: [{ pkg: "seroval@1.7.11", flags: [{ flag: "new-publisher", before: "alice", now: "bob" }] }], young: [{ pkg: "left-pad@1.4.0", publishedAt: "2026-11-11T01:00:00Z" }] },
  "lock-4485": { ...clean, unknown: ["ghost@1.0.0"] },
  "lock-4480": clean,
};

test("releases newer than the pin, newest first, on its channel only", () => {
  const tags = ["v0.1.9-nightly.20261110.4470", PINNED, "v0.1.9-nightly.20261111.4480", "v0.1.9-nightly.20261111.4490", "v0.1.9-preview.20261111.4491", "v0.1.9", "nonsense"];
  assert.deepEqual(newer(tags, "nightly", PINNED), ["v0.1.9-nightly.20261111.4490", "v0.1.9-nightly.20261111.4480"]);
});

test("each hold is sorted by what settles it, with the exact approval entry it asks for", async () => {
  const tags = [PINNED, "v0.1.9-nightly.20261111.4480", "v0.1.9-nightly.20261111.4485", "v0.1.9-nightly.20261111.4490"];
  const held = await deriveHeld({
    channel: "nightly",
    pin,
    approvals: [],
    tags,
    revParse: (ref) => ref.slice(-4).padStart(40, "0"),
    show: (sha, file) => (file !== "pnpm-lock.yaml" ? "{}" : sha === pin.channels.nightly.sha ? "lock-base" : `lock-${sha.slice(-4)}`),
    gate: async (base, lock) => (assert.equal(base, "lock-base"), answers[lock]),
    now: Date.parse("2026-11-11T06:00:00Z"),
  });
  assert.equal(held.pinned, PINNED);
  assert.deepEqual(held.releases.map((r) => [r.ref.slice(-4), r.held]), [["4490", true], ["4485", true], ["4480", false]]);
  assert.deepEqual(held.releases[0].approval, [{ package: "seroval@1.7.11", flag: "new-publisher", before: "alice", now: "bob" }]);
  assert.deepEqual(held.releases[0].time, [{ pkg: "left-pad@1.4.0", publishedAt: "2026-11-11T01:00:00Z" }]);
  assert.deepEqual(held.releases[1].fix, ["ghost@1.0.0 has no publish time on npm"]);
  assert.deepEqual(approvalsAsked(held), [{ package: "seroval@1.7.11", flag: "new-publisher", before: "alice", now: "bob" }]);
});

test("a release without a lockfile is held for a fix; no pin to measure against is an error", async () => {
  const held = await deriveHeld({ channel: "nightly", pin, approvals: [], tags: ["v0.1.9-nightly.20261111.4490"], revParse: () => "b".repeat(40), show: (sha, file) => (file !== "pnpm-lock.yaml" ? "{}" : sha === "a".repeat(40) ? "lock-base" : null), gate: async () => clean });
  assert.deepEqual(held.releases[0].fix, ["no pnpm-lock.yaml at v0.1.9-nightly.20261111.4490"]);
  await assert.rejects(deriveHeld({ channel: "stable", pin, approvals: [], tags: [], revParse: () => "", show: () => "" }), /no stable pin/);
});

test("with dependencies unchanged, a new host, an unreviewed device tool, a non-registry source and a broken strict rule are each held, with evidence", async () => {
  const base = { channel: "nightly", pin, approvals: [], revParse: (ref) => ref.slice(-4).padStart(40, "0"), gate: async () => clean };
  const show = (tools) => (sha, file) => (file === DEVICE_TOOL_PINS ? JSON.stringify(tools) : sha === pin.channels.nightly.sha ? "lock-base" : "lock-new");
  // The build's own pre-build check, failing as it prints (lib/build.mjs stopMessage): a strict rule, a new host, an
  // unreviewed tool, and a reason that's none of these.
  const stop = [
    "1 strict rule(s) no longer match upstream and upstream names 1 new network host(s) and upstream pins 1 unreviewed device tool(s). Nothing was installed.",
    "  - source-control/origin-discovery-offline: the pattern isn't in apps/server/src/x.ts",
    "  - new host api.new.example (packages/x/src/a.ts:12)",
    "  - device tool agent-device@0.22.0",
    "Update lib/rules.mjs for the new upstream code, then rerun; `blacksand t3 drift` shows what upstream changed.",
  ].join("\n");
  const hosts = await deriveHeld({ ...base, tags: ["v0.1.9-nightly.20261111.4490"], show: show({ "expo-device-hub": "0.19.1" }), reviewedTools: new Set(["expo-device-hub@0.19.1"]), strip: async () => ({ ok: false, message: stop }) });
  assert.deepEqual(hosts.releases[0].hosts, [{ host: "api.new.example", where: "packages/x/src/a.ts:12" }]);
  assert.deepEqual(hosts.releases[0].tools, ["agent-device@0.22.0"]);
  assert.deepEqual(hosts.releases[0].rules, ["source-control/origin-discovery-offline: the pattern isn't in apps/server/src/x.ts"]);
  assert.deepEqual(hosts.releases[0].fix, []);
  assert.equal(hosts.releases[0].held, true);
  assert.deepEqual(hostsAsked(hosts), [{ host: "api.new.example", where: "packages/x/src/a.ts:12" }]);
  assert.deepEqual(toolsAsked(hosts), ["agent-device@0.22.0"]);
  // A new host alone: no rule repair, just the host.
  const onlyHost = await deriveHeld({ ...base, tags: ["v0.1.9-nightly.20261111.4490"], show: show({}), strip: async () => ({ ok: false, message: "upstream names 1 new network host(s). Nothing was installed.\n  - new host api.new.example (a.ts:1)\nCheck what talks to each new host; add a strip rule or list it in lib/known-hosts.txt, then rerun." }) });
  assert.deepEqual(onlyHost.releases[0].rules, []);
  assert.deepEqual(onlyHost.releases[0].hosts, [{ host: "api.new.example", where: "a.ts:1" }]);
  // A failure that isn't a stop message is a fix, not a rule.
  const rules = await deriveHeld({ ...base, tags: ["v0.1.9-nightly.20261111.4490"], show: show({}), strip: async () => ({ ok: false, message: "fatal: couldn't check out the release" }) });
  assert.deepEqual(rules.releases[0].rules, []);
  assert.deepEqual(rules.releases[0].fix, ["fatal: couldn't check out the release"]);
  // A package from outside the registry: the gate refuses it, and the entry is its key and integrity.
  const refusing = async () => { throw new Error("pnpm-lock.yaml: thing@1.0.0 is resolved from https://example.invalid/thing.tgz, not the npm registry; list it in lib/known-resolutions.txt if it's meant to be"); };
  const sources = await deriveHeld({ ...base, tags: ["v0.1.9-nightly.20261111.4490"], show: show({}), gate: refusing, integrityOf: (lock, key) => (lock === "lock-new" && key === "thing@1.0.0" ? "sha512-abc" : null) });
  assert.deepEqual(sourcesAsked(sources), [{ key: "thing@1.0.0", from: "https://example.invalid/thing.tgz", integrity: "sha512-abc" }]);
  const noIntegrity = await deriveHeld({ ...base, tags: ["v0.1.9-nightly.20261111.4490"], show: show({}), gate: refusing });
  assert.match(noIntegrity.releases[0].fix[0], /without an integrity that can be listed/);
  // Rules and hosts are read for the newest release only.
  let stripped = 0;
  await deriveHeld({ ...base, tags: ["v0.1.9-nightly.20261111.4490", "v0.1.9-nightly.20261111.4480"], show: show({}), strip: async () => (stripped++, { ok: true }) });
  assert.equal(stripped, 1);
});

test("the stop message's format is still the build's own: the parser reads what lib/build.mjs prints", () => {
  const build = fs.readFileSync(new URL("../../tooling/blacksand-t3/lib/build.mjs", import.meta.url), "utf8");
  for (const line of ["`${strict.length} strict rule(s) no longer match upstream`", "...strict.map((failure) => `  - ${failure.message}`),", "...hosts.map(([host, where]) => `  - new host ${host} (${where})`),", "...tools.map((pin) => `  - device tool ${pin}`),"]) assert.ok(build.includes(line), line);
});

test("a source or device tool whose evidence isn't one plain entry is a fix, never something to list", async () => {
  const base = { channel: "nightly", pin, approvals: [], revParse: () => "b".repeat(40), tags: ["v0.1.9-nightly.20261111.4490"] };
  const show = (tools) => (sha, file) => (file === DEVICE_TOOL_PINS ? JSON.stringify(tools) : sha === pin.channels.nightly.sha ? "lock-base" : "lock-new");
  const refusing = async () => { throw new Error("pnpm-lock.yaml: thing@1.0.0 is resolved from https://example.invalid/t.tgz, not the npm registry; list it"); };
  const injected = await deriveHeld({ ...base, show: show({}), gate: refusing, integrityOf: () => "sha512-YWJj\nother@9.9.9 sha512-ZGVm" });
  assert.deepEqual(sourcesAsked(injected), []);
  assert.match(injected.releases[0].fix[0], /without an integrity that can be listed/);
  const tool = await deriveHeld({ ...base, show: show({ "agent-device": "0.22.0\nother@1.0.0" }), gate: async () => clean });
  assert.deepEqual(toolsAsked(tool), []);
  assert.match(tool.releases[0].fix.join("\n"), /isn't a plain name@version/);
});

test("a pinned provider's version held on a red flag is asked about, with the exact entry; one held only by time waits", async () => {
  const { addApprovals, describe } = await import("./updates.mjs");
  const { digest } = await import("./report.mjs");
  const NOW = Date.parse("2026-11-11T12:00:00Z");
  const at = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
  const meta = {
    "dist-tags": { latest: "0.52.0" },
    versions: Object.fromEntries(
      [["0.50.0", "vendor"], ["0.51.0", "someone-else"], ["0.52.0", "vendor"]].map(([v, user]) => [v, { name: "@openai/codex", version: v, _npmUser: { name: user }, repository: "github:openai/codex", dist: { attestations: {} } }]),
    ),
    time: { "0.50.0": at(240), "0.51.0": at(48), "0.52.0": at(3) },
  };
  const pin = { version: 1, channels: { nightly: { ref: "v0.1.9-nightly.20261110.4478", sha: "a".repeat(40), evaluatedAt: "2026-11-10T00:00:00.000Z", leftOut: [] } }, deviceTools: [], providers: { "@openai/codex": "0.50.0" } };
  const held = await deriveHeld({ channel: "nightly", pin, approvals: [], tags: [], revParse: () => "", show: () => "lock", now: NOW, providerMeta: async () => meta, providerHooks: async () => [] });
  assert.deepEqual(held.providers, [
    {
      name: "@openai/codex",
      pinned: "0.50.0",
      eligible: null,
      approval: [{ package: "@openai/codex@0.51.0", flag: "new-publisher", before: "published by vendor", now: "published by someone-else" }],
      time: [{ pkg: "@openai/codex@0.52.0", publishedAt: at(3) }],
      fix: [],
    },
  ]);
  assert.deepEqual(approvalsAsked(held).map((a) => `${a.package} ${a.flag}`), ["@openai/codex@0.51.0 new-publisher"]);
  // blacksand updates shows it, and writes exactly that entry when asked.
  assert.match(describe(held).join("\n"), /provider @openai\/codex \(pinned 0\.50\.0\):\n {4}needs your approval: @openai\/codex@0\.51\.0 new-publisher[\s\S]*--approve @openai\/codex@0\.51\.0 --flag new-publisher/);
  const written = JSON.parse(addApprovals('{\n  "approvals": []\n}\n', [{ package: "@openai/codex@0.51.0", flag: "new-publisher", reason: "moved to trusted publishing (synthetic)" }], held));
  assert.deepEqual(written.approvals, [{ package: "@openai/codex@0.51.0", flag: "new-publisher", reason: "moved to trusted publishing (synthetic)" }]);
  // The morning message asks for it, and counts the young one as waiting.
  const lines = digest({ released: [], ready: null, held, cleanLine: false });
  assert.match(lines.join("\n"), /Needs you \(1\): approve @openai\/codex@0\.51\.0 new-publisher\./);
  assert.match(lines.join("\n"), /Waiting, no action: 1 version under 24 hours\./);
  // Approved, it's no longer asked about: 0.51.0 is what the evaluator proposes.
  const approved = await deriveHeld({ channel: "nightly", pin, approvals: written.approvals, tags: [], revParse: () => "", show: () => "lock", now: NOW, providerMeta: async () => meta, providerHooks: async () => [] });
  assert.deepEqual(approved.providers.map((p) => p.approval), [[]]);
});

test("a provider the evaluation couldn't move, though the check finds a version that passes, is said as a fix, never all current", async () => {
  const { proposeProviders } = await import("../../tooling/blacksand-t3/lib/evaluate.mjs");
  const { digest, unpinnedEligible } = await import("./report.mjs");
  const NOW = Date.parse("2026-11-11T12:00:00Z");
  const at = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
  const manifest = { _npmUser: { name: "vendor" }, repository: "github:openai/codex", dist: { attestations: {} } };
  const meta = { "dist-tags": { latest: "1.0.1" }, versions: { "1.0.0": manifest, "1.0.1": manifest }, time: { "1.0.0": at(240), "1.0.1": at(48) } };
  const main = { version: 1, channels: { nightly: { ref: "v0.1.9-nightly.20261110.4478", sha: "a".repeat(40), evaluatedAt: "2026-11-10T00:00:00.000Z", leftOut: [] } }, deviceTools: [], providers: { "@openai/codex": "1.0.0" } };
  // The evaluation: npm answers 503, so Codex stays at 1.0.0.
  const evaluation = await proposeProviders({ pin: main, now: () => new Date(NOW) }, { npmMeta: async () => Promise.reject(new Error("npm registry: 503")), dependencyApprovals: [], hooks: async () => [] });
  assert.equal(evaluation.providers, null);
  // The check reads npm fine: 1.0.1 passes every check here, and the held list keeps that.
  const held = await deriveHeld({ channel: "nightly", pin: main, approvals: [], tags: [], revParse: () => "", show: () => "lock", now: NOW, providerMeta: async () => meta, providerHooks: async () => [] });
  assert.deepEqual(held.providers, [{ name: "@openai/codex", pinned: "1.0.0", eligible: "1.0.1", approval: [], time: [], fix: [] }]);
  // Neither main nor a checked pin holds it: the message says so, whatever the clean-night line.
  const unpinned = unpinnedEligible(held.providers, main, null);
  assert.deepEqual(unpinned, ["@openai/codex"]);
  for (const cleanLine of [true, false]) {
    assert.deepEqual(digest({ released: [], ready: null, unpinnedProviders: unpinned, held, cleanLine }), [
      "Needs a fix: provider CLI @openai/codex has a version that passed every check here but wasn't pinned (the evaluation).",
      "On the laptop: blacksand updates",
    ]);
  }
  // Once a checked pin carries it, it's ready, not a fix; once main pins it, nothing is left to say about it here.
  const proposal = { ...main, providers: { "@openai/codex": "1.0.1" } };
  assert.deepEqual(unpinnedEligible(held.providers, main, proposal), []);
  assert.deepEqual(unpinnedEligible(held.providers, proposal, null), []);
  assert.deepEqual(digest({ released: [], ready: null, readyProviders: ["@openai/codex@1.0.1"], unpinnedProviders: unpinnedEligible(held.providers, main, proposal), held, cleanLine: true }), ["Ready for your signature: provider CLI @openai/codex@1.0.1."]);
});
