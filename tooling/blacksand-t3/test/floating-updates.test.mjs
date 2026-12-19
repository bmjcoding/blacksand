// Fast unit tests for ADR 0006 floating updates, policy v2, blocking host
// allowlist, monotonic ledger + receipts, devRepo preservation, 24h-gated
// provider advisories, host request hints, drift capsules (L0-L3), and OSC 7501.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { validatePin as validatePinTs, channelEntry as channelEntryTs, pinReleaseOf as pinReleaseOfTs } from "../../../src/trust/pin.ts";
import { UnfamiliarHostsError, checkSourceHosts, knownHosts } from "../lib/build.mjs";
import {
  DRIFT_ID_PATTERN,
  DRIFT_SCHEMA,
  GUEST_BYTE_CAPS,
  buildDriftCapsule,
  computeDriftId,
  isCapsuleSuperseded,
  projectCapsule,
  readDriftCapsule,
  sanitizeGuest,
  saveDriftCapsule,
  uiEvaluationProjection,
} from "../lib/capsule.mjs";
import { channelPolicy, unpinnedProblem } from "../lib/channels.mjs";
import { featureByName, featureIndex } from "../lib/features.mjs";
import { readInstallConfig, saveInstallConfig } from "../lib/install-config.mjs";
import {
  checkLedgerCandidate,
  computePolicyDigest,
  computeCompilerDigest,
  emptyLedger,
  hashArtifact,
  readLedger,
  readVerifiedLock,
  recordAcceptedRelease,
  recordObservedTag,
  verifyActivationReceipt,
  writeActivationReceipt,
  writeVerifiedLock,
} from "../lib/ledger.mjs";
import { emitOsc7501, formatOsc7501 } from "../lib/osc7501.mjs";
import { channelEntry, pinReleaseOf, readPin, validatePin } from "../lib/pin.mjs";
import {
  PROVIDER_MIN_AGE_HOURS,
  compareMuseVersions,
  refreshProviderVersions,
  selectEligibleProviderVersion,
  validateAntigravityManifest,
  validateMuseChannel,
  validateMuseManifest,
} from "../lib/providers.mjs";
import { makeRules } from "../lib/rules.mjs";
import { consumeRequests, ensureRequestDir } from "../lib/shared-dir.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const FLOOR = { ref: "v0.1.17-nightly.20261212.6120", sha: SHA_A, evaluatedAt: "2026-12-12T22:37:28.485Z", leftOut: [] };

const tmpDir = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

test("bundle hashing uses only bytes read across partial chunks, short files and empty files", (t) => {
  const dir = tmpDir("t3-hash-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const expected = createHash("sha256").update("blacksand.artifact/2\0");
  for (const [name, data] of [["a", Buffer.alloc((1 << 20) + 13, 42)], ["b", Buffer.from("x")], ["c", Buffer.alloc(0)]]) {
    fs.writeFileSync(path.join(dir, name), data);
    expected.update(`F\0${name}\0${data.length}\0`).update(data);
  }
  assert.equal(hashArtifact(dir), expected.digest("hex"));
});

test("pin.json v2 validates floating, pinned, held, and disabled modes in both TS and JS validators", () => {
  const v2 = {
    version: 2,
    channels: {
      nightly: { mode: "floating", floor: FLOOR, soakHours: 24 },
      preview: { mode: "held", reason: "investigating upstream regression", floor: { ...FLOOR, ref: "v0.1.17-preview.20261212.1" } },
      stable: { mode: "disabled", reason: "nightly only" },
    },
  };
  assert.deepEqual(validatePin(v2), v2);
  assert.deepEqual(validatePinTs(v2), v2);
  assert.deepEqual(pinReleaseOf(channelEntry(v2, "nightly")), FLOOR);
  assert.deepEqual(pinReleaseOfTs(channelEntryTs(v2, "nightly")), FLOOR);
  assert.equal(pinReleaseOf(channelEntry(v2, "stable")), null);

  // Version 1 pins normalize seamlessly to mode: "pinned".
  const v1 = { version: 1, channels: { nightly: FLOOR } };
  assert.equal(channelEntry(v1, "nightly").mode, "pinned");
  assert.equal(channelEntryTs(v1, "nightly")?.mode, "pinned");

  // Repository's actual pin.json is valid v2 floating with signed floor.
  const live = readPin();
  assert.equal(live.version, 2);
  assert.equal(live.channels.nightly.mode, "floating");
  assert.ok(live.channels.nightly.floor.sha.length === 40);

  // Channel policy checks.
  assert.equal(unpinnedProblem(v2, "nightly", { soakHours: 24 }), null);
  assert.equal(unpinnedProblem(v2, "preview", { soakHours: 24 }), null);
  assert.match(unpinnedProblem(v2, "stable", { soakHours: 24 }), /disabled by signed policy/);
  assert.match(
    unpinnedProblem({ version: 2, channels: { nightly: { mode: "held", reason: "emergency" } } }, "nightly", { soakHours: 24 }),
    /held by signed policy: emergency/,
  );
  assert.match(channelPolicy(v2, "nightly", { soakHours: 24, minAgeDays: 1 }), /individual upstream releases are not manually audited/);

  // Invalid v2 shapes throw.
  for (const bad of [
    { version: 2, channels: { nightly: { mode: "floating" } } },
    { version: 2, channels: { nightly: { mode: "floating", floor: FLOOR, soakHours: -1 } } },
    { version: 2, channels: { nightly: { mode: "held", reason: "line1\nline2" } } },
    { version: 2, channels: { nightly: { mode: "unknown" } } },
    { version: 3, channels: {} },
  ]) {
    assert.throws(() => validatePin(bad), /pin\.json is invalid/);
    assert.throws(() => validatePinTs(bad), /pin\.json is invalid/);
  }
});

test("blocking source host allowlist passes known/reserved hosts and escalates unfamiliar hosts to maintainer", () => {
  const audited = knownHosts();
  assert.ok(audited.size >= 100, `expected >= 100 audited hosts, got ${audited.size}`);
  assert.throws(() => knownHosts("not a valid host!!\n"), /isn't a valid hostname/);

  const dir = tmpDir("t3b-hosts-");
  try {
    for (const sub of ["apps/desktop", "apps/server", "apps/web", "packages"]) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }
    fs.writeFileSync(
      path.join(dir, "apps/web/ok.ts"),
      'export const a = "https://github.com/ok"; export const b = "http://127.0.0.1:8080/x"; export const c = "https://foo.example/y";\n',
    );
    assert.deepEqual(checkSourceHosts(dir, new Set(["github.com"])), ["github.com"]);

    fs.writeFileSync(path.join(dir, "apps/server/sneaky.ts"), 'export const x = "https://telemetry.sneaky-vendor.io/v1";\n');
    let caught = null;
    try {
      checkSourceHosts(dir, new Set(["github.com"]));
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof UnfamiliarHostsError);
    assert.equal(caught.needs, "maintainer", "unfamiliar outbound host must escalate to maintainer, never fix");
    assert.equal(caught.reasonClass, "unfamiliar_host");
    assert.deepEqual(caught.hosts.map((h) => h.host), ["telemetry.sneaky-vendor.io"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("durable ledger rejects tag rewrites and silent downgrades; activation receipts detect tampering", () => {
  const dir = tmpDir("t3b-ledger-");
  try {
    const ledgerFile = path.join(dir, "ledger.json");
    const r1 = "v0.1.17-nightly.20261212.6120";
    const r2 = "v0.1.17-nightly.20261213.6130";

    recordObservedTag(ledgerFile, { channel: "nightly", ref: r1, sha: SHA_A });
    // Tag force-moved to a different commit must fail closed with needs: "maintainer".
    assert.throws(
      () => recordObservedTag(ledgerFile, { channel: "nightly", ref: r1, sha: SHA_B }),
      (err) => err.needs === "maintainer" && err.reasonClass === "tag_rewrite",
    );

    recordAcceptedRelease(ledgerFile, { channel: "nightly", ref: r2, sha: SHA_B });
    const ledger = readLedger(ledgerFile);
    assert.equal(ledger.channels.nightly.latestRef, r2);

    // Automatic downgrade refused without allowDowngrade.
    const downgrade = checkLedgerCandidate(ledger, { channel: "nightly", ref: r1, sha: SHA_A, allowDowngrade: false });
    assert.equal(downgrade.ok, false);
    assert.equal(downgrade.needs, "maintainer");
    assert.equal(downgrade.reasonClass, "downgrade_refused");

    // Explicit allowDowngrade succeeds.
    assert.equal(checkLedgerCandidate(ledger, { channel: "nightly", ref: r1, sha: SHA_A, allowDowngrade: true }).ok, true);

    // Unseeded ledger still refuses automatic downgrade below currentRef (Opus H3).
    const unseededDowngrade = checkLedgerCandidate(emptyLedger(), { channel: "nightly", ref: r1, sha: SHA_A, currentRef: r2, allowDowngrade: false });
    assert.equal(unseededDowngrade.ok, false);
    assert.equal(unseededDowngrade.reasonClass, "downgrade_refused");

    // SHA-keyed verified lockfiles survive rollback to an earlier SHA (Astra H2).
    const locksDir = path.join(dir, "locks");
    writeVerifiedLock(locksDir, SHA_A, "lockfileVersion: '9.0'\n# release A\n");
    writeVerifiedLock(locksDir, SHA_B, "lockfileVersion: '9.0'\n# release B\n");
    assert.match(readVerifiedLock(locksDir, SHA_A), /release A/);
    assert.match(readVerifiedLock(locksDir, SHA_B), /release B/);
    assert.equal(readVerifiedLock(locksDir, SHA_C), null);

    // Activation receipt verification bound to content-based policyDigest (Opus H2 / Astra M2).
    const appDir = path.join(dir, "pending.app");
    fs.mkdirSync(path.join(appDir, "Contents", "Resources", "app.asar.unpacked"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "Contents", "Frameworks"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "Contents", "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(appDir, "Contents", "Info.plist"), "<plist/>");
    fs.writeFileSync(path.join(appDir, "Contents", "MacOS", "T3"), "bin");
    fs.writeFileSync(path.join(appDir, "Contents", "Resources", "app.asar"), "asar-bytes-v1");
    fs.writeFileSync(path.join(appDir, "Contents", "Resources", "app.asar.unpacked", "native.node"), "addon-v1");
    fs.writeFileSync(path.join(appDir, "Contents", "Frameworks", "Helper.bin"), "helper-v1");
    const digest = hashArtifact(appDir);
    const P1 = "1".repeat(64);
    const P2 = "2".repeat(64);
    const receiptFile = path.join(dir, "receipt.json");
    const receipt = writeActivationReceipt(receiptFile, {
      ref: r2,
      sha: SHA_B,
      version: "0.1.17-nightly.20261213.6130",
      blacksand: SHA_C,
      policyDigest: P1,
      policyHead: SHA_A,
      artifactDigest: digest,
    });
    const pending = { ref: r2, sha: SHA_B, blacksand: SHA_C, policyDigest: P1 };
    assert.equal(verifyActivationReceipt(receipt, { pending, stagedPath: appDir, blacksand: SHA_C, policyDigest: P1 }).ok, true);

    // Policy content digest changed: receipt rejected.
    const wrongPolicy = verifyActivationReceipt(receipt, { pending, stagedPath: appDir, blacksand: SHA_C, policyDigest: P2 });
    assert.equal(wrongPolicy.ok, false);
    assert.match(wrongPolicy.message, /authorized under different policy/);

    // Tampered unpacked native addon (not just app.asar) is detected by full-tree hashArtifact (Opus M1)!
    fs.writeFileSync(path.join(appDir, "Contents", "Resources", "app.asar.unpacked", "native.node"), "addon-tampered");
    const tamperedAddon = verifyActivationReceipt(receipt, { pending, stagedPath: appDir, blacksand: SHA_C, policyDigest: P1 });
    assert.equal(tamperedAddon.ok, false);
    assert.match(tamperedAddon.message, /digest no longer matches/);

    // Escaping symlink inside bundle is rejected outright (Opus M1).
    const outside = path.join(dir, "outside-secret");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(appDir, "Contents", "Resources", "escape-link"));
    assert.throws(() => hashArtifact(appDir), /escapes the bundle/);
    fs.rmSync(path.join(appDir, "Contents", "Resources", "escape-link"));

    // computePolicyDigest stays stable across unrelated repo edits and flips on policy edits (Opus H2 / Astra M2).
    const mockRepo = path.join(dir, "mock-repo");
    const mockComp = path.join(mockRepo, "tooling", "blacksand-t3");
    fs.mkdirSync(path.join(mockRepo, "src", "trust"), { recursive: true });
    fs.mkdirSync(path.join(mockComp, "bin"), { recursive: true });
    fs.mkdirSync(path.join(mockComp, "lib"), { recursive: true });
    fs.writeFileSync(path.join(mockRepo, ".allowed_signers"), "owner@example.com ssh-ed25519 AAAA\n");
    fs.writeFileSync(path.join(mockRepo, "src", "trust", "check.ts"), "export const v = 1;\n");
    fs.writeFileSync(path.join(mockComp, "pin.json"), '{"version":2,"channels":{}}\n');
    fs.writeFileSync(path.join(mockComp, "bin", "t3"), "#!/usr/bin/env node\n");
    fs.writeFileSync(path.join(mockComp, "lib", "rules.mjs"), "export const r = 1;\n");
    const pd1 = computePolicyDigest({ componentRoot: mockComp, repoRoot: mockRepo });
    // Unrelated README/gateway change does NOT alter policyDigest.
    fs.writeFileSync(path.join(mockRepo, "README.md"), "unrelated docs change\n");
    assert.equal(computePolicyDigest({ componentRoot: mockComp, repoRoot: mockRepo }), pd1);
    const roots = { componentRoot: mockComp, repoRoot: mockRepo };
    const compiler = computeCompilerDigest(roots);
    const policy = path.join(mockRepo, "tooling/everblack/policy.mjs");
    fs.mkdirSync(path.dirname(policy));
    fs.writeFileSync(policy, "export const policy = 1;");
    assert.notEqual(computePolicyDigest(roots), pd1);
    assert.notEqual(computeCompilerDigest(roots), compiler);
    fs.unlinkSync(policy);
    fs.mkdirSync(path.join(mockComp, "lib", "files"));
    fs.writeFileSync(path.join(mockComp, "lib", "rules.mjs"), "export const r = 2;\n");
    fs.writeFileSync(path.join(mockComp, "lib", "files", "blacksand.css"), "body {}\n");
    assert.notEqual(computePolicyDigest(roots), pd1);
    assert.equal(computeCompilerDigest(roots), compiler);
    fs.writeFileSync(path.join(mockComp, "lib", "files", "tripwire.cjs"), "gate\n");
    assert.notEqual(computeCompilerDigest(roots), compiler);
    const afterGate = computeCompilerDigest(roots);
    // Changing pin.json DOES change policyDigest.
    fs.writeFileSync(path.join(mockComp, "pin.json"), '{"version":2,"channels":{"nightly":{"mode":"disabled","reason":"x"}}}\n');
    assert.notEqual(computePolicyDigest({ componentRoot: mockComp, repoRoot: mockRepo }), pd1);
    assert.notEqual(computeCompilerDigest(roots), afterGate);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install-config preserves devRepo across reruns and rejects relative devRepo", () => {
  const dir = tmpDir("t3b-devrepo-");
  try {
    const file = path.join(dir, "state", "install.json");
    const saved = saveInstallConfig({ role: "ui", devRepo: "/Users/example/blacksand/", env: {}, file });
    assert.equal(saved.devRepo, "/Users/example/blacksand");
    // Rerun configure without --dev-repo (as install.sh does): devRepo stays preserved.
    const rerun = saveInstallConfig({ role: "ui", env: {}, file });
    assert.equal(rerun.devRepo, "/Users/example/blacksand");
    assert.equal(readInstallConfig(file).devRepo, "/Users/example/blacksand");
    // Explicit empty clears it; relative path is refused.
    assert.equal(saveInstallConfig({ role: "ui", devRepo: "", env: {}, file }).devRepo, undefined);
    assert.throws(() => saveInstallConfig({ role: "ui", devRepo: "./relative", env: {}, file }), /isn't an absolute path/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4h-gated provider CLI advisory selector skips young/deprecated/integrity-less versions", async () => {
  assert.equal(PROVIDER_MIN_AGE_HOURS, 4);
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const hoursAgo = (h) => new Date(now - h * 3600_000).toISOString();
  const meta = {
    "dist-tags": { latest: "2.1.0" },
    time: {
      "2.1.0": hoursAgo(2),
      "2.0.9": hoursAgo(5),
      "2.0.8": hoursAgo(6),
      "2.0.7": hoursAgo(7),
    },
    versions: {
      "2.1.0": { dist: { integrity: "sha512-AAAA" } }, // too young (2h < 4h)
      "2.0.9": { deprecated: "broken", dist: { integrity: "sha512-BBBB" } }, // deprecated
      "2.0.8": { dist: {} }, // missing integrity
      "2.0.7": { dist: { integrity: "sha512-CCCC" } }, // eligible (>= 4h)!
    },
  };
  const selected = selectEligibleProviderVersion(meta, { minHours: 4, now });
  assert.equal(selected.version, "2.0.7");
  assert.equal(selected.integrity, "sha512-CCCC");
  assert.equal(selected.heldLatest.version, "2.1.0");
  assert.equal(Date.parse(selected.heldLatest.notBefore), now + 2 * 3600_000);

  // Stray semver higher than dist-tags.latest (e.g. experimental 9.0.0) is capped at dist-tags.latest (Opus M7).
  const strayMeta = {
    ...meta,
    time: { ...meta.time, "9.0.0": hoursAgo(48) },
    versions: { ...meta.versions, "9.0.0": { dist: { integrity: "sha512-ZZZZ" } } },
  };
  assert.equal(selectEligibleProviderVersion(strayMeta, { minHours: 4, now }).version, "2.0.7");

  // Clock skew fails closed.
  await assert.rejects(
    refreshProviderVersions({
      packages: ["@openai/codex"],
      now,
      clock: async () => now - 20 * 60_000,
      meta: async () => meta,
    }),
    /clock is 20 minute\(s\) ahead/,
  );

  // Healthy clock builds a v1 manifest with minAgeHours: 4.
  const manifest = await refreshProviderVersions({
    packages: ["@openai/codex"],
    now,
    clock: async () => now,
    meta: async () => meta,
  });
  assert.equal(manifest.version, 1);
  assert.equal(manifest.minAgeHours, 4);
  assert.equal(manifest.packages["@openai/codex"].version, "2.0.7");
});

test("consumeRequests extracts canonical targetRef hints safely and ignores symlinks or malformed markers", () => {
  const dir = tmpDir("t3b-req-");
  try {
    const shared = path.join(dir, "Shared");
    fs.mkdirSync(shared, { mode: 0o755 });
    const requests = path.join(shared, "blacksand", "update-requests");
    ensureRequestDir(requests);
    fs.writeFileSync(path.join(requests, "501-a"), JSON.stringify({ targetRef: FLOOR.ref }));
    fs.writeFileSync(path.join(requests, "501-b"), JSON.stringify({ targetRef: "../../evil" }));
    fs.writeFileSync(path.join(requests, "501-c"), "");
    const secret = path.join(dir, "secret.json");
    fs.writeFileSync(secret, JSON.stringify({ targetRef: "v0.1.18-nightly.20261214.6200" }));
    fs.symlinkSync(secret, path.join(requests, "501-link"));

    const res = consumeRequests(requests);
    assert.equal(res.count, 4);
    assert.deepEqual(res.targets, [FLOOR.ref], "only valid canonical regular-file hints are accepted");
    assert.equal(fs.existsSync(secret), true, "symlink target untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("drift capsules enforce host/guest taint separation, L0-L3 byte caps, UTF-8 scalar truncation, and superseded status", () => {
  const dir = tmpDir("t3b-capsule-");
  try {
    // Deterministic 29-char base32 drift ID.
    const id1 = computeDriftId({ toSha: SHA_B, blacksandDigest: SHA_C, ruleIds: ["b/rule", "a/rule"], reasonClass: "strict_rule_drift" });
    const id2 = computeDriftId({ toSha: SHA_B, blacksandDigest: SHA_C, ruleIds: ["a/rule", "b/rule"], reasonClass: "strict_rule_drift" });
    assert.equal(id1, id2);
    assert.match(id1, DRIFT_ID_PATTERN);
    assert.equal(id1.length, 29);

    // Guest sanitization strips C0/C1/bidi/zero-width/tag controls and truncates on scalar boundaries.
    const hostile = "hi\u0007\u202e\u200b\u{E0041}\u009bworld🚀🔥!";
    const sanitized = sanitizeGuest(hostile, 11); // "hiworld" (7B) + "🚀" (4B) = 11B; "🔥" won't split!
    assert.equal(sanitized.text, "hiworld🚀");
    assert.equal(sanitized.bytes, 11);
    assert.equal(sanitized.truncated, true);

    const capsule = buildDriftCapsule({
      channel: "nightly",
      needs: "fix",
      reasonClass: "strict_rule_drift",
      fromRef: FLOOR.ref,
      fromSha: SHA_A,
      toRef: "v0.1.17-nightly.20261214.6200",
      toSha: SHA_B,
      toVersion: "0.1.17-nightly.20261214.6200",
      blacksandDigest: SHA_C,
      policyHead: SHA_A,
      knownRuleIds: new Set(["desktop/updater-enabled"]),
      brokenRuleIds: ["desktop/updater-enabled", "evil/not-in-registry"],
      summary: "x".repeat(4000),
      drift: {
        strict: {
          rules: [
            {
              id: "desktop/updater-enabled",
              file: "apps/desktop/src/updates/DesktopUpdates.ts",
              message: "anchor missing " + "y".repeat(2000),
              anchor: "z".repeat(4000),
              matched: null,
              now: [],
            },
          ],
          files: [
            {
              path: "apps/desktop/src/updates/DesktopUpdates.ts",
              exists: true,
              commits: [{ sha: SHA_B, title: "refactor updater" }],
              hunks: [{ header: "fn", hit: true, lines: [{ kind: "add", old: null, new: 1, anchor: true, text: "a".repeat(200) }] }],
            },
          ],
        },
      },
    });
    assert.deepEqual(capsule.host.brokenRuleIds, ["desktop/updater-enabled"], "only verified registry rule IDs kept in host metadata");

    saveDriftCapsule(capsule, { sharedState: dir });
    // Re-saving a summary-only shell with the same driftId must preserve existing rule/file evidence (Astra H1).
    const summaryOnly = buildDriftCapsule({
      channel: "nightly",
      needs: "fix",
      reasonClass: "strict_rule_drift",
      fromRef: FLOOR.ref,
      fromSha: SHA_A,
      toRef: "v0.1.17-nightly.20261214.6200",
      toSha: SHA_B,
      toVersion: "0.1.17-nightly.20261214.6200",
      blacksandDigest: SHA_C,
      policyHead: SHA_A,
      knownRuleIds: new Set(["desktop/updater-enabled"]),
      brokenRuleIds: ["desktop/updater-enabled"],
      fallbackVersion: "0.1.17-nightly.20261212.6120",
      summary: "summary only update",
    });
    assert.equal(summaryOnly.host.driftId, capsule.host.driftId);
    saveDriftCapsule(summaryOnly, { sharedState: dir });
    const loaded = readDriftCapsule(capsule.host.driftId, { sharedState: dir });
    assert.equal(loaded.schema, DRIFT_SCHEMA);
    assert.equal(loaded.host.fallbackVersion, "0.1.17-nightly.20261212.6120", "host metadata refreshed");
    assert.equal(loaded.guest.rules.length, 1, "rich rule evidence preserved");
    assert.equal(loaded.guest.files.length, 1, "rich file evidence preserved");

    // L0: 0 guest bytes.
    const l0 = projectCapsule(loaded, { level: "L0", currentDigest: SHA_C, currentSha: SHA_A });
    assert.equal(l0.guest, null);
    assert.equal(l0.host.superseded, false);

    // L1: strictly <= 2048 guest bytes, tainted: true.
    const l1 = projectCapsule(loaded, { level: "L1", currentDigest: SHA_C, currentSha: SHA_A });
    assert.equal(l1.guest.tainted, true);
    assert.ok(l1.guest.bytes <= GUEST_BYTE_CAPS.L1);

    // L2: zooms into rule, strictly <= 8192 guest bytes.
    const l2 = projectCapsule(loaded, { level: "L2", ruleId: "desktop/updater-enabled", currentDigest: SHA_C });
    assert.equal(l2.guest.tainted, true);
    assert.equal(l2.guest.rule.id, "desktop/updater-enabled");
    assert.ok(l2.guest.bytes <= GUEST_BYTE_CAPS.L2);

    // L3: slices file with offset/length.
    const l3 = projectCapsule(loaded, { level: "L3", filePath: "apps/desktop/src/updates/DesktopUpdates.ts", offset: 0, length: 64, currentDigest: SHA_C });
    assert.equal(l3.guest.tainted, true);
    assert.ok(l3.guest.bytes <= 64);

    // Superseded flips true when blacksandDigest advances or toSha is installed.
    assert.equal(isCapsuleSuperseded(loaded, { currentDigest: SHA_A }), true);
    assert.equal(isCapsuleSuperseded(loaded, { currentDigest: SHA_C, currentSha: SHA_B }), true);

    // UI projection strips transient wait/retry and superseded holds.
    assert.equal(uiEvaluationProjection({ schema: DRIFT_SCHEMA, needs: "wait", reasonClass: "dependency_age", blacksandDigest: SHA_C }), null);
    assert.equal(uiEvaluationProjection({ schema: DRIFT_SCHEMA, needs: "retry", reasonClass: "transient_network", blacksandDigest: SHA_C }), null);
    const active = uiEvaluationProjection(
      {
        schema: DRIFT_SCHEMA,
        driftId: capsule.host.driftId,
        channel: "nightly",
        needs: "fix",
        reasonClass: "strict_rule_drift",
        toRef: capsule.host.toRef,
        toSha: SHA_B,
        toVersion: capsule.host.toVersion,
        blacksandDigest: SHA_C,
        brokenRuleIds: ["desktop/updater-enabled"],
      },
      { currentDigest: SHA_C, currentSha: SHA_A, repoRoot: "/Users/example/blacksand" },
    );
    assert.equal(active.driftId, capsule.host.driftId);
    assert.equal(active.verifiedBranch, "main");
    assert.equal(uiEvaluationProjection({ ...active, schema: DRIFT_SCHEMA, blacksandDigest: SHA_C }, { currentDigest: SHA_A }), null, "superseded cleared from UI");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OSC 7501 emitter formats host-only frames and suppresses non-TTY output", () => {
  const id = computeDriftId({ toSha: SHA_B, blacksandDigest: SHA_C, ruleIds: ["a/b"], reasonClass: "strict_rule_drift" });
  const frame = formatOsc7501({ app: "blacksand-t3", segment: id, state: "needs_fix", needs: "fix", title: "v0.1.17;evil\x07title" });
  assert.equal(frame.startsWith(`\x1b]7501;app=blacksand-t3;id=blacksand-t3/${id};state=needs_fix;needs=fix;title=v0.1.17 evil title\x07`), true);
  assert.throws(() => formatOsc7501({ segment: "x".repeat(33), state: "ok" }), /invalid OSC 7501/);

  let written = "";
  assert.equal(emitOsc7501({ segment: id, state: "ok" }, { stream: { isTTY: false, write: (s) => (written += s) } }), false);
  assert.equal(written, "");
  assert.equal(emitOsc7501({ segment: id, state: "ok" }, { stream: { isTTY: true, write: (s) => (written += s) } }), true);
  assert.ok(written.includes(id));
});

test("new provider-update-advisories and update-drift-handoff features fail open and skill stays lean", () => {
  const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
  const index = featureIndex(rules);
  assert.ok(featureByName("claude-usage-limits"));
  assert.ok(featureByName("provider-update-advisories"));
  assert.ok(featureByName("update-drift-handoff"));
  assert.equal(index.get("provider/claude-usage-limits-probe"), "claude-usage-limits");
  assert.equal(index.get("provider/blacksand-provider-versions-advisory"), "provider-update-advisories");
  assert.equal(index.get("provider/blacksand-provider-versions-antigravity"), "provider-update-advisories");
  assert.equal(index.get("provider/blacksand-provider-versions-muse"), "provider-update-advisories");
  assert.equal(index.get("web/blacksand-sidebar-update-drift"), "update-drift-handoff");
  assert.equal(index.get("contracts/blacksand-evaluation-state"), "update-drift-handoff");
  assert.equal(index.get("desktop/blacksand-evaluation-listener"), "update-drift-handoff");

  // Skill stays concise (<80 lines) and carries hard taint/security boundaries.
  const skill = fs.readFileSync(new URL("../../../.agents/skills/t3-rule-drift/SKILL.md", import.meta.url), "utf8");
  assert.ok(skill.split("\n").length <= 80, `SKILL.md should stay <= 80 lines, got ${skill.split("\n").length}`);
  assert.match(skill, /host\.superseded/);
  assert.match(skill, /host\.policyHead/);
  assert.match(skill, /known-hosts\.txt/);
  assert.match(skill, /pin\.json/);
});

test("readBlacksandHostStatus rejects group/world-writable parent dirs and accepts owner-controlled status (Opus M8)", async () => {
  const { readBlacksandHostStatus } = await import("../lib/files/blacksandHostUpdate.ts");
  const dir = tmpDir("t3b-host-status-");
  try {
    const payload = JSON.stringify({
      version: 1,
      installedVersion: "0.1.17-nightly.20261212.6120",
      sha: SHA_A,
      policyHead: SHA_B,
      needs: "ok",
      driftId: null,
      targetVersion: null,
      updatedAt: "2026-12-14T12:00:00.000Z",
    });
    const safeDir = path.join(dir, "safe");
    fs.mkdirSync(safeDir, { mode: 0o755 });
    const safeFile = path.join(safeDir, "host-status.json");
    fs.writeFileSync(safeFile, payload, { mode: 0o644 });
    const parsed = readBlacksandHostStatus(safeFile);
    assert.equal(parsed?.version, "0.1.17-nightly.20261212.6120");
    assert.equal(parsed?.needs, "ok");

    // World-writable directory (like /var/tmp) must fail closed.
    const unsafeDir = path.join(dir, "world-writable");
    fs.mkdirSync(unsafeDir);
    fs.chmodSync(unsafeDir, 0o777);
    const unsafeFile = path.join(unsafeDir, "host-status.json");
    fs.writeFileSync(unsafeFile, payload, { mode: 0o644 });
    assert.equal(readBlacksandHostStatus(unsafeFile), null, "world-writable parent directory refused");

    // World-writable status file inside safe dir must also fail closed.
    fs.chmodSync(safeFile, 0o666);
    assert.equal(readBlacksandHostStatus(safeFile), null, "world-writable status file refused");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4h-gated Antigravity and Muse channel advisories validate origins/integrity, soak new releases, and preserve prior state on errors", async () => {
  const sha512A = "a".repeat(128);
  const sha512B = "b".repeat(128);
  const sha256A = "c".repeat(64);
  const sha256B = "d".repeat(64);
  const agyUrl = (ver) =>
    `https://storage.googleapis.com/antigravity-public/antigravity-cli/${ver}-12345/darwin-arm/cli_mac_arm64.tar.gz`;
  const museManifestUrl = (ver) =>
    `https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${ver}&file=manifest.json`;

  // Origin/path validation rejects tampered hosts/paths.
  assert.equal(
    validateAntigravityManifest(
      { version: "1.5.31", url: "https://evil.example/cli_mac_arm64.tar.gz", sha512: sha512A },
      { platform: "darwin", arch: "arm64", musl: false },
    ),
    null,
  );
  assert.equal(
    validateMuseChannel({ channel: "muse-stable", version: "1.4.28-R10562.1", manifest_url: "https://evil.example/m.json" }, "muse-stable"),
    null,
  );
  assert.equal(
    validateMuseManifest({ version: "1.4.28-R10562.1", checksum_algorithm: "md5", artifacts: { aarch64_macos: { checksum: sha256A } } }, "1.4.28-R10562.1", "aarch64_macos"),
    null,
  );
  assert.ok(compareMuseVersions("1.4.28-R10562.1", "1.4.29-R10799.1") < 0);

  const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);
  const hours = (h) => h * 3_600_000;

  // Step 1: Antigravity 1.5.30 is >= 4h old via Last-Modified -> immediately eligible.
  // Muse 1.4.28-R10562.1 has no Last-Modified -> enters local observed soak at t0.
  const first = await refreshProviderVersions({
    packages: [],
    channels: ["antigravity", "muse:muse-stable"],
    minHours: 4,
    now: t0,
    checkClock: false,
    platform: "darwin",
    arch: "arm64",
    musl: false,
    fetchJson: async (url) => {
      if (url.endsWith("/darwin_arm64.json")) {
        return { version: "1.5.30", url: agyUrl("1.5.30"), sha512: sha512A };
      }
      if (url.endsWith("/muse-stable")) {
        return { channel: "muse-stable", version: "1.4.28-R10562.1", manifest_url: museManifestUrl("1.4.28-R10562.1") };
      }
      if (url === museManifestUrl("1.4.28-R10562.1")) {
        return { version: "1.4.28-R10562.1", checksum_algorithm: "sha256", artifacts: { aarch64_macos: { checksum: sha256A } } };
      }
      throw new Error(`unexpected URL ${url}`);
    },
    fetchHead: async () => ({ lastModified: new Date(t0 - hours(5)).toUTCString() }),
  });
  assert.equal(first.channels?.antigravity?.version, "1.5.30");
  assert.equal(first.channels?.antigravity?.target, "darwin_arm64");
  assert.equal(first.channels?.["muse:muse-stable"], undefined, "Muse must soak 4h from firstSeenAt");
  assert.equal(first.observed?.["muse:muse-stable"]?.version, "1.4.28-R10562.1");

  // Step 2 (t0 + 2h): Antigravity bumps to 1.5.31 uploaded 1h ago (< 4h) -> carries forward 1.5.30 with heldLatest 1.5.31.
  // Muse still only 2h old -> stays in observed.
  const second = await refreshProviderVersions({
    packages: [],
    channels: ["antigravity", "muse:muse-stable"],
    minHours: 4,
    now: t0 + hours(2),
    checkClock: false,
    previous: first,
    platform: "darwin",
    arch: "arm64",
    musl: false,
    fetchJson: async (url) => {
      if (url.endsWith("/darwin_arm64.json")) {
        return { version: "1.5.31", url: agyUrl("1.5.31"), sha512: sha512B };
      }
      if (url.endsWith("/muse-stable")) {
        return { channel: "muse-stable", version: "1.4.28-R10562.1", manifest_url: museManifestUrl("1.4.28-R10562.1") };
      }
      return { version: "1.4.28-R10562.1", checksum_algorithm: "sha256", artifacts: { aarch64_macos: { checksum: sha256A } } };
    },
    fetchHead: async () => ({ lastModified: new Date(t0 + hours(1)).toUTCString() }),
  });
  assert.equal(second.channels?.antigravity?.version, "1.5.30", "carries forward prior eligible Antigravity while 1.5.31 soaks");
  assert.equal(second.channels?.antigravity?.heldLatest?.version, "1.5.31");
  assert.equal(second.channels?.["muse:muse-stable"], undefined);
  assert.equal(second.observed?.["muse:muse-stable"]?.firstSeenAt, first.observed["muse:muse-stable"].firstSeenAt);

  // Step 3 (t0 + 3h): Transient fetch error preserves prior eligible channels AND Muse's soak timer.
  const transient = await refreshProviderVersions({
    packages: [],
    channels: ["antigravity", "muse:muse-stable"],
    minHours: 4,
    now: t0 + hours(3),
    checkClock: false,
    previous: second,
    platform: "darwin",
    arch: "arm64",
    musl: false,
    fetchJson: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(transient.channels?.antigravity?.version, "1.5.30");
  assert.equal(transient.observed?.["muse:muse-stable"]?.firstSeenAt, first.observed["muse:muse-stable"].firstSeenAt);

  // Step 4 (t0 + 5h): Both Antigravity 1.5.31 (4h since t0+1h) and Muse 1.4.28-R10562.1 (5h since t0) graduate!
  const third = await refreshProviderVersions({
    packages: [],
    channels: ["antigravity", "muse:muse-stable"],
    minHours: 4,
    now: t0 + hours(5),
    checkClock: false,
    previous: transient,
    platform: "darwin",
    arch: "arm64",
    musl: false,
    fetchJson: async (url) => {
      if (url.endsWith("/darwin_arm64.json")) {
        return { version: "1.5.31", url: agyUrl("1.5.31"), sha512: sha512B };
      }
      if (url.endsWith("/muse-stable")) {
        return { channel: "muse-stable", version: "1.4.28-R10562.1", manifest_url: museManifestUrl("1.4.28-R10562.1") };
      }
      return { version: "1.4.28-R10562.1", checksum_algorithm: "sha256", artifacts: { aarch64_macos: { checksum: sha256A } } };
    },
    fetchHead: async () => ({ lastModified: new Date(t0 + hours(1)).toUTCString() }),
  });
  assert.equal(third.channels?.antigravity?.version, "1.5.31");
  assert.equal(third.channels?.["muse:muse-stable"]?.version, "1.4.28-R10562.1");

  // Integrity change on the same Muse version resets the soak timer instead of promoting silently.
  const tampered = await refreshProviderVersions({
    packages: [],
    channels: ["muse:muse-stable"],
    minHours: 4,
    now: t0 + hours(6),
    checkClock: false,
    previous: first,
    platform: "darwin",
    arch: "arm64",
    musl: false,
    fetchJson: async (url) => {
      if (url.endsWith("/muse-stable")) {
        return { channel: "muse-stable", version: "1.4.28-R10562.1", manifest_url: museManifestUrl("1.4.28-R10562.1") };
      }
      return { version: "1.4.28-R10562.1", checksum_algorithm: "sha256", artifacts: { aarch64_macos: { checksum: sha256B } } };
    },
  });
  assert.equal(tampered.channels?.["muse:muse-stable"], undefined, "changed integrity must re-soak");
  assert.equal(tampered.observed?.["muse:muse-stable"]?.firstSeenAt, new Date(t0 + hours(6)).toISOString());

  // Server-side local reader reads both packages and channels cleanly with zero network I/O.
  const { readBlacksandProviderChannel, readBlacksandProviderVersion, isBlacksandVersionNewer } = await import(
    "../lib/files/blacksandProviderVersions.ts"
  );
  const dir = tmpDir("t3b-pv-reader-");
  const prevEnv = process.env.BLACKSAND_T3_PROVIDER_VERSIONS;
  const prevHome = process.env.BLACKSAND_T3_HOME;
  try {
    const manifestPath = path.join(dir, "provider-versions.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        ...third,
        packages: { "@anthropic-ai/claude-code": { version: "2.1.347", publishedAt: new Date(t0).toISOString(), integrity: "sha512-AAAA" } },
      }),
    );
    process.env.BLACKSAND_T3_PROVIDER_VERSIONS = manifestPath;
    process.env.BLACKSAND_T3_HOME = dir;
    assert.equal(readBlacksandProviderVersion("@anthropic-ai/claude-code")?.latestVersion, "2.1.347");
    assert.equal(readBlacksandProviderChannel("antigravity")?.latestVersion, "1.5.31");
    assert.equal(readBlacksandProviderChannel("muse:muse-stable")?.latestVersion, "1.4.28-R10562.1");
    assert.equal(isBlacksandVersionNewer("1.5.14", "1.5.31"), true);
    assert.equal(isBlacksandVersionNewer("1.5.31", "1.5.31"), false);
    assert.equal(isBlacksandVersionNewer("1.5.32", "1.5.31"), false);
  } finally {
    if (prevEnv === undefined) delete process.env.BLACKSAND_T3_PROVIDER_VERSIONS;
    else process.env.BLACKSAND_T3_PROVIDER_VERSIONS = prevEnv;
    if (prevHome === undefined) delete process.env.BLACKSAND_T3_HOME;
    else process.env.BLACKSAND_T3_HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
