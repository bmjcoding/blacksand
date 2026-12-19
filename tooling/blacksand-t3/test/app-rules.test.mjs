// node --test test/*.test.mjs: the app-facing rules stay where they belong (lib/rules.mjs, lib/features.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";

import { featureByName, featureIndex } from "../lib/features.mjs";
import { makeRules } from "../lib/rules.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const index = featureIndex(rules);
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const file = (name) => fs.readFileSync(new URL(`../lib/files/${name}`, import.meta.url), "utf8");

test("privacy, execution-barrier, and supply-chain rules are strict", () => {
  for (const id of [
    "shared/csp-policy-file",
    "shared/csp-policy-export",
    "server/static-assets-csp",
    "desktop/protocol-csp",
    "web/csp-plugin-file",
    "web/no-npm-release-poll",
    "server/wire-benchmark-tailnet-fixture",
    "shared/no-stock-releases",
    "desktop/updater-manual-checks-only",
    "server/no-npm-release-lookup",
    "server/device-tools-disabled",
    "server/device-tools-ssh-disabled",
    "server/no-tailscale-serve-config",
    "deps/security-overrides",
    "deps/desktop-build-scripts-only",
  ]) {
    assert.ok(byId.has(id), `${id} exists`);
    assert.equal(index.get(id), undefined, `${id} must not be a feature rule`);
  }
});

test("optional features fail open: functional features plus restored visual branding (styles, wordmark, night-sky, app-icon)", () => {
  const hosts = rules.filter((rule) => index.get(rule.id) === "host-update-requests").map((rule) => rule.id).sort();
  assert.deepEqual(hosts, [
    "client/self-update-blacksand-host-queued",
    "contracts/self-update-blacksand-host",
    "server/blacksand-host-update-file",
    "server/self-update-host-capability",
    "server/self-update-requests-host-build",
    "web/self-update-blacksand-host",
    "web/self-update-blacksand-host-toast",
  ]);
  assert.equal(index.get("web/preview-pdf-viewer"), "pdf-preview");
  assert.equal(index.get("desktop/stage-pin-patched"), "stage-pins");
  assert.equal(index.get("build/linux-glibc-local"), "linux-local-glibc");
  assert.equal(index.get("web/blacksand-css"), "styles");
  assert.equal(index.get("web/blacksand-sidebar-name"), "wordmark");
  assert.equal(index.get("web/blacksand-night-sky"), "night-sky");
  assert.equal(index.get("desktop/app-icon-liquid-glass"), "app-icon");
  assert.equal(featureByName("version-stamp"), undefined, "version-stamp stays dropped");
});

test("one CSP: the page, the server's static files and the desktop protocol share it", () => {
  assert.match(file("blacksand-csp.ts"), /import \{ blacksandContentSecurityPolicy \} from "@t3tools\/shared\/blacksandCsp";/);
  const policy = file("blacksandCsp.ts");
  assert.doesNotMatch(policy, /"(?:https?|wss?):"/, "no scheme-wide sources");
  assert.match(policy, /"object-src 'none'"/);
  const header = (id) => byId.get(id).edits.flatMap((edit) => edit.alternatives?.map((shape) => shape.replace) ?? [edit.replace]).join("\n");
  assert.match(header("server/static-assets-csp"), /: BLACKSAND_T3_ASSET_CSP,\n/);
  assert.equal(byId.get("server/static-assets-csp").edits.length, 5, "import, granted files (renamed and wrapped), streamed headers and the read-whole-file fallback");
  assert.equal((header("server/static-assets-csp").match(/\$\{BLACKSAND_T3_ASSET_CSP\}, \$\{SPA_FRAME_HEADERS\["Content-Security-Policy"\]\}/g) ?? []).length, 2);
  assert.match(header("server/static-assets-csp"), /blacksandGrantedFileCsp\(/);
  assert.match(header("desktop/protocol-csp"), /const contentSecurityPolicy = BLACKSAND_T3_ASSET_CSP;/);
});

test("host update markers are unguessable and created exclusively", () => {
  const host = file("blacksandHostUpdate.ts");
  assert.match(host, /NodeCrypto\.randomUUID\(\)/);
  assert.match(host, /flag: "wx"/);
  assert.doesNotMatch(host, /Date\.now\(\)/);
  const server = byId.get("server/self-update-requests-host-build").edits.map((edit) => edit.replace).join("\n");
  assert.match(server, /method: "blacksand-host" as const/, "a written marker is an accepted request, not a failure");
});

test("desktop identity stays isolated from official T3 Code", () => {
  const replaces = (id) => byId.get(id).edits.map((edit) => edit.replace).join("\n");
  assert.match(replaces("desktop/identity-app-id"), /if \(version\) return "T3 Code \(blacksand\)";/, "the .app, Dock and Finder name");
  assert.match(replaces("desktop/identity-app-id"), /"run\.blacksand\.t3"/, "the bundle ID stays");
  assert.match(replaces("desktop/identity-runtime-name"), /const APP_BASE_NAME = "T3 Code \(blacksand\)";/);
  assert.match(replaces("desktop/identity-runtime-name"), /displayName: APP_BASE_NAME,/);
  assert.match(replaces("desktop/identity-package-name"), /name: "blacksand-t3",/);
  assert.match(replaces("desktop/identity-user-data"), /"blacksand-t3"/);
});

test("only update checks the user starts reach the network, and install preparation stays local", () => {
  const routed = byId.get("desktop/updater-manual-checks-only").edits[1];
  assert.doesNotMatch(routed.replace, /downloadCheckRef/);
  assert.match(routed.replace, /reason !== undefined && BlacksandUpdater\.isManualCheck\(reason\)\n\s+\? BlacksandUpdater\.checkUpstream\n\s+: electronUpdater\.checkForUpdates\(manualInstall\)/);
  const updater = file("BlacksandUpdater.ts");
  assert.match(updater, /\n {2}prepareInstall: Effect\.void,\n/, "apply installs after quit; nothing to stage or fetch beforehand");
  assert.match(updater, /checkForUpdates: \(_manualInstall\?: boolean\) => check\(true\),/, "background checks read local state");
});

test("drift handoff worktrees start from freshly fetched origin/main and run that worktree's CLI", () => {
  const popover = file("BlacksandDriftPopover.tsx");
  // The dev checkout's local main can lag far behind; a fix on that base misses newer rules and tools.
  assert.match(popover, /envMode: "worktree",\n\s+branch: evaluation\.verifiedBranch,\n\s+worktreePath: null,\n\s+startFromOrigin: true,/);
  assert.doesNotMatch(popover, /startFromOrigin: false/);
  // `blacksand` on PATH runs the dev checkout, which can be older than the worktree.
  assert.match(popover, /`Read host metadata first with \\`\.\/tooling\/blacksand-t3\/bin\/t3 drift show \$\{driftId\} --level L1 --json\\`/);
  const prompt = popover.slice(popover.indexOf("function buildBlacksandDriftPrompt"), popover.indexOf("function releaseLabel"));
  const buildPrompt = runInNewContext(stripTypeScriptTypes(prompt) + "\nbuildBlacksandDriftPrompt");
  const review = buildPrompt("dr_" + "a".repeat(26));
  assert.match(review, /all broken rules together at host.toSha/);
  assert.match(review, /explicit maintainer approval/);
  assert.match(popover, /const canEvaluate =\s+evaluation.needs === "fix" &&/);
  const skill = fs.readFileSync(new URL("../../../.agents/skills/t3-rule-drift/SKILL.md", import.meta.url), "utf8");
  assert.doesNotMatch(skill, /^\s+blacksand t3 /m, "skill commands use the worktree's bin/t3");
  assert.match(skill, /git merge-base --is-ancestor <host\.policyHead> HEAD/, "a stale base is still caught when the fetch falls back offline");
});

test("only explicit acknowledgment reduces the current hold, across polls and restarts", () => {
  const source = file("BlacksandDriftPopover.tsx");
  const hook = source.slice(source.indexOf("function releaseLabel"), source.indexOf("export function BlacksandDriftPopover"));
  const code = stripTypeScriptTypes(hook.replace("export function", "function")) + "\nuseDriftAcknowledgment";
  const storage = new Map();
  const render = (evaluation) => runInNewContext(code, {
    Schema: { String },
    useLocalStorage: (key, initial) => [storage.get(key) ?? initial, (value) => storage.set(key, value)],
  })(evaluation);
  const held = { needs: "maintainer", reasonClass: "unfamiliar_host", driftId: "dr_" + "a".repeat(26), toVersion: "0.1.17-nightly.20261216.6316" };
  const first = render(held);
  assert.match(first.title, /Nightly 6316 held for security review/);
  assert.equal(first.acknowledged, false);
  assert.equal(storage.size, 0);
  first.toggle();
  const restarted = render({ ...held, updatedAt: "later" });
  assert.equal(restarted.acknowledged, true);
  assert.match(restarted.tooltip, /6316 still held/);
  assert.equal(render({ ...held, driftId: "dr_" + "b".repeat(26) }).acknowledged, false);
  for (const change of [{ needs: "owner" }, { reasonClass: "policy_held" }, { driftId: null }]) {
    const warning = render({ ...held, ...change });
    assert.equal(warning.toggle, null);
    assert.equal(warning.acknowledged, false);
  }
  restarted.toggle();
  assert.equal(render(held).acknowledged, false);
  assert.equal(render(null).toggle, null);
});
