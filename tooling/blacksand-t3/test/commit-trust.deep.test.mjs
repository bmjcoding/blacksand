// node --test test/: the shared --first-parent history check (lib/selfupdate.mjs
// verifyHead / selfUpdate -> src/trust/check.ts). Every first-parent commit from
// genesis root (or the recorded verified tip) must have a valid SSH signature from
// a key listed in its first parent's .allowed_signers, with a single genesis root
// across the entire DAG. Side-branch PR commits merged via a maintainer-signed
// --no-ff merge commit may be signed with a day-to-day key not in .allowed_signers.
import * as fs from "node:fs";
import * as path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { snapshotArchive, SNAPSHOT_COMPONENT } from "../lib/builder.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

import { NIGHTLY, fixture, forgeSigned, mockFetch, pin, recorded, run } from "./trust-fixtures.mjs";

const { channelEntry, readPin } = await import("../lib/pin.mjs");
const { unpinnedProblem } = await import("../lib/channels.mjs");
const { registryTime } = await import("../lib/gates.mjs");
const { verifyBuildCheckout } = await import("../lib/selfupdate.mjs");

const T = Date.now();
const verify = (f, repo, opts = {}) => f.verify(repo, { now: T, ...opts });
const hourly = (f, opts = {}) => f.update({ now: T, ...opts });
const head = (repo) => run(repo, ["rev-parse", "HEAD"]);
const list = (entries) => entries.map(([principal, key]) => `${principal} namespaces="git" ${key.pub}\n`).join("");
const treeOf = (f, rev = "HEAD") => run(f.origin, ["rev-parse", `${rev}^{tree}`]);

/** bin/t3's update(), run with build/install stubbed, a staged build of the pinned release waiting. */
async function updateBody({ verdict, scheduled, buildFailure, repair = false, role = "host", unisolatedBuild = false, opts = {}, receiptOk = true, pinDoc = { version: 1, channels: { nightly: { ref: NIGHTLY(3917), sha: "a".repeat(40), evaluatedAt: "2026-10-30T00:00:00.000Z", leftOut: [] } } } }) {
  const src = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
  const authFn = src.slice(src.indexOf("function authorizePolicy("), src.indexOf("// --------------------------------------------------------------- commands"));
  const body = src.slice(src.indexOf("async function update(opts)"), src.indexOf("/**\n * Single owner command"));
  const chosen = { ref: NIGHTLY(3917), sha: "a".repeat(40) };
  const seen = { build: 0, install: 0, verdicts: [], failures: [], events: [], process: { exitCode: 0 } };
  const quiet = () => {};
  const context = vm.createContext({
    fetchUpstream: async () => {}, progress: quiet, CURRENT: "", LAST_FAILURE: "", RECEIPT: "", readJson: () => repair ? { ...chosen, installedAt: "yesterday", blacksand: "b".repeat(40) } : {},
    monitorInstalled: () => repair && new Set(["demo@1.0.0"]), installedRepair: () => repair, stagedProblem: quiet, chooseTarget: async () => ({ ...chosen, held: [], lockText: null, isFloorFallback: false }), versionOf: () => "v", blacksandDigest: () => "b".repeat(40),
    policyDigest: () => "d".repeat(64),
    expectedBuild: () => null, isExpectedBuild: () => true, readPending: () => ({ ...chosen, blacksand: "b".repeat(40), policyDigest: "d".repeat(64) }),
    readActivationReceipt: () => ({ version: 2, sha: chosen.sha, blacksand: "b".repeat(40), policyDigest: "d".repeat(64), artifactDigest: "e".repeat(64) }),
    verifyActivationReceipt: () => (receiptOk ? { ok: true } : { ok: false, message: "tampered artifact" }),
    platform: { isRunning: () => false, notify: quiet, pendingPath: "/scratch/pending", isScheduled: () => scheduled },
    installConfig: role ? { role, unisolatedBuild } : null, readPin: () => pinDoc, channelEntry, cliChannel: (c) => c, appChannel: () => "nightly",
    repoHeadCommit: () => "c".repeat(40), verifyBuildCheckout: () => ({ ...verdict, head: "c".repeat(40) }), verifyHead: () => verdict,
    recordCapsuleAndNeeds: () => ({ driftId: null, shouldNotify: false }), clearNeedsState: quiet, publishHostStatus: quiet, emitOsc7501: quiet,
    refreshProviders: async () => {}, classifyError: () => buildFailure ?? { needs: "owner", reasonClass: "build_error" }, recordVerdict: (_, __, v) => seen.verdicts.push(v.reasonClass),
    log: quiet, emit: (event) => seen.events.push(event), process: seen.process, recordFailure: (_, __, failure) => seen.failures.push(failure.reasonClass), clearFailure: quiet,
    buildStageVerifyAndActivate: async () => { seen.build++; throw new Error("scratch build boundary"); },
    install: () => seen.install++, fs: { rmSync: quiet },
  });
  await vm.runInContext(`${authFn}\n${body}\nupdate(${JSON.stringify(opts)})`, context);
  return { ...seen, message: seen.events.at(-1)?.message };
}

test("an eligible same-commit repair bypasses the up-to-date shortcut and an older staged build", async () => {
  const seen = await updateBody({ verdict: { result: "verified" }, repair: true, buildFailure: { needs: "maintainer", reasonClass: "dependency_risk" } });
  assert.equal(seen.build, 1);
  assert.equal(seen.install, 0);
  assert.deepEqual(seen.verdicts, []);
  assert.deepEqual(seen.failures, []);
});

test("update builds and installs nothing until HEAD & working tree are verified here, and says how to recover", async () => {
  const refused = { result: "refused", message: "commit abc isn't signed" };
  for (const [scheduled, role, ending] of [
    [false, "host", "; rerun ./install.sh --role host to try again"],
    [false, null, "; rerun ./install.sh --role ui to try again"],
    ["LaunchDaemon", "host", ""],
  ]) {
    const seen = await updateBody({ verdict: refused, scheduled, role });
    assert.deepEqual([seen.build, seen.install, seen.process.exitCode], [0, 0, 1], `scheduled ${scheduled}`);
    assert.equal(seen.message, `not building on nightly: policy here can't be verified (${refused.message})${ending}`);
  }
  // Explicit --ref still enforces verifyBuildCheckout (Opus H1).
  const refBlocked = await updateBody({ verdict: refused, scheduled: false, opts: { ref: NIGHTLY(3917) } });
  assert.deepEqual([refBlocked.build, refBlocked.install, refBlocked.process.exitCode], [0, 0, 1]);
  // Tampered pending receipt refuses pending reuse and forces a rebuild instead of installing (Opus M1).
  const tamperedPending = await updateBody({ verdict: { result: "verified", message: "ok" }, scheduled: false, receiptOk: false });
  assert.deepEqual([tamperedPending.install, tamperedPending.build], [0, 1]);

  assert.equal((await updateBody({ verdict: { result: "verified", message: "ok" }, scheduled: false })).install, 1);
  // Floating channels also refuse unattended builds when --unisolated-build is active.
  const floatingPin = { version: 2, channels: { nightly: { mode: "floating", floor: { ref: NIGHTLY(3917), sha: "a".repeat(40), evaluatedAt: "2026-10-30T00:00:00.000Z", leftOut: [] } } } };
  const unisolated = await updateBody({ verdict: { result: "verified", message: "ok" }, scheduled: "LaunchAgent", role: "ui", unisolatedBuild: true, pinDoc: floatingPin });
  assert.deepEqual([unisolated.build, unisolated.install, unisolated.process.exitCode], [0, 0, 1]);
  assert.match(unisolated.message, /unisolated-build/);
  const install = fs.readFileSync(new URL("../install.sh", import.meta.url), "utf8");
  assert.match(install, /^set -euo pipefail$/m);
  assert.ok(install.indexOf("\n  bin/t3 update\n") < install.indexOf("bin/t3 schedule --hour"));
});

test("local packaging failures block automatic retries without marking the release itself bad", async () => {
  for (const reasonClass of ["packaging_failure", "forbidden_package"]) {
    const seen = await updateBody({
      verdict: { result: "verified" }, opts: { force: true }, buildFailure: { needs: "maintainer", reasonClass },
    });
    assert.deepEqual(seen.failures, [reasonClass]);
    assert.deepEqual(seen.verdicts, reasonClass === "packaging_failure" ? [] : [reasonClass]);
    assert.equal(seen.install, 0);
  }
});

test("the builder gets committed Everblack policy and never falls back to a mutable checkout", () => {
  const f = fixture();
  const policy = "tooling/everblack/policy.mjs";
  const root = path.join(f.origin, SNAPSHOT_COMPONENT);
  const before = head(f.origin);
  const verifiedHead = f.commit(f.owner, {
    [policy]: "// verified", "src/trust/check.ts": "// fixture",
    [SNAPSHOT_COMPONENT + "/bin/t3"]: "// fixture", [SNAPSHOT_COMPONENT + "/lib/build.mjs"]: "// fixture",
  }, "verified runtime");
  fs.writeFileSync(path.join(f.origin, policy), "// changed");
  const input = snapshotArchive({ root, verifiedHead });
  const file = spawnSync("tar", ["-xOf", "-", "./" + policy], { input, encoding: "utf8" });
  assert.equal(file.status, 0, file.stderr);
  assert.equal(file.stdout, "// verified");
  assert.throws(() => snapshotArchive({ root, verifiedHead: before }), /verified builder snapshot/);
});

test("verifyBuildCheckout refuses modified, untracked, or gitignored edits in build/policy paths (B3)", () => {
  const f = fixture();
  f.commit(f.owner, { "lib/rules.mjs": "// signed\n" }, "add signed rules");
  const clone = f.fresh("clean");
  const ok = verifyBuildCheckout({ repo: clone, componentRoot: clone, now: T });
  assert.equal(ok.result, "verified");
  const policy = path.join(clone, "tooling/everblack/policy.mjs");
  fs.mkdirSync(path.dirname(policy), { recursive: true });
  fs.writeFileSync(policy, "// unsigned policy");
  assert.equal(verifyBuildCheckout({ repo: clone, componentRoot: clone, now: T }).result, "refused");
  fs.unlinkSync(policy);
  // Edit a tracked rule file without committing: must be refused!
  fs.writeFileSync(path.join(clone, "lib/rules.mjs"), "// tampered\n");
  const dirty = verifyBuildCheckout({ repo: clone, componentRoot: clone, now: T });
  assert.equal(dirty.result, "refused");
  assert.match(dirty.message, /lib\/rules\.mjs/);
  // Restore tracked file and drop an untracked file in lib/: must still be refused!
  fs.writeFileSync(path.join(clone, "lib/rules.mjs"), "// signed\n");
  fs.writeFileSync(path.join(clone, "lib/sneaky.mjs"), "// untracked\n");
  const untracked = verifyBuildCheckout({ repo: clone, componentRoot: clone, now: T });
  assert.equal(untracked.result, "refused");
  assert.match(untracked.message, /lib\/sneaky\.mjs/);
});

test("a fresh clone verifies and records HEAD, and later owner commits advance the record", async () => {
  const f = fixture();
  const tip = f.commit(f.owner, { "README.md": "notes\n" }, "notes");
  const fresh = f.fresh();
  const first = verify(f, fresh);
  assert.equal(first.result, "verified");
  assert.equal(recorded(fresh), tip);
  assert.match(verify(f, fresh).message, /^\w+ was verified here$/);
  const next = f.commit(f.owner, { "lib/rules.mjs": "// fix\n" }, "fix");
  assert.equal(await hourly(f, { repo: fresh }), "updated");
  assert.equal(recorded(fresh), next);
});

test("git settings in the environment can't point the check at another repository", () => {
  const f = fixture();
  const good = f.fresh("good");
  f.commit(null, { "lib/x.mjs": "evil\n" }, "unsigned");
  const bad = f.fresh("bad");
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(good, ".git");
  try {
    const verdict = verify(f, bad);
    assert.equal(verdict.result, "refused");
    assert.match(verdict.message, /isn't signed/);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
  assert.equal(recorded(good), null, "nothing recorded in the other clone");
  assert.equal(recorded(bad), null);
});

async function updateWithPin(file) {
  const src = fs.readFileSync(new URL("../bin/t3", import.meta.url), "utf8");
  const between = (from, to) => {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start + from.length);
    assert.ok(start !== -1 && end !== -1, `bin/t3 slice missing: ${from} .. ${to}`);
    return src.slice(start, end);
  };
  const body = [
    between("async function chooseTarget(", "const heldLine"),
    between("function target(", "/** Downloads the pricing"),
    between("function authorizePolicy(", "// --------------------------------------------------------------- commands"),
    between("async function update(opts) {", "/**\n * Single owner command"),
  ].join("\n");
  const NEWEST = NIGHTLY(3940);
  const seen = { verified: 0, built: [] };
  const quiet = () => {};
  const context = vm.createContext({
    monitorInstalled: quiet, checkRelease: quiet, readPin: () => readPin(file), channelEntry, unpinnedProblem, soakHoursFor: () => 3, cliChannel: (channel) => channel, appChannel: () => "nightly",
    revParse: (ref) => (ref === NEWEST ? "b".repeat(40) : ref), channelOfRef: () => "nightly", commitTime: () => 0,
    soakedTags: () => [NEWEST], MAX_FALLBACK: 5, verdictFor: async () => ({ ok: true }), heldLine: () => "",
    readLedger: () => ({ version: 1, channels: {} }), checkLedgerCandidate: () => ({ ok: true }), recordObservedTag: quiet, LEDGER: "", RECEIPT: "",
    baselineLockfileFor: async () => null, checkFloatingDependencies: async () => ({ ok: true, lockText: null, clockChecked: true }),
    isReleaseTag: () => true, compareRefs: () => 0, repoHeadCommit: () => "c".repeat(40), installConfig: null,
    fetchUpstream: async () => {}, progress: quiet, CURRENT: "", LAST_FAILURE: "", readJson: () => ({}), versionOf: () => "v", blacksandDigest: () => "signed",
    policyDigest: () => "d".repeat(64), saveSelection: quiet, readSelection: () => null, safeStem: (s) => s,
    readActivationReceipt: () => null, verifyActivationReceipt: () => ({ ok: false, message: "no receipt" }),
    expectedBuild: () => null, isExpectedBuild: () => true, readPending: () => null, platform: { isRunning: () => false, notify: quiet },
    verifyBuildCheckout: () => (seen.verified++, { result: "verified", head: "c".repeat(40), message: "ok" }),
    verifyHead: () => (seen.verified++, { result: "verified", message: "ok" }),
    recordCapsuleAndNeeds: () => ({ driftId: null, shouldNotify: false }), clearNeedsState: quiet, publishHostStatus: quiet, emitOsc7501: quiet,
    refreshProviders: async () => {}, classifyError: () => ({ needs: "owner", reasonClass: "build_error" }), recordVerdict: quiet,
    log: quiet, emit: quiet, process: { exitCode: 0 },
    recordFailure: quiet, clearFailure: quiet,
    buildStageVerifyAndActivate: async (build) => {
      seen.built.push(build.sha);
      throw new Error("scratch build boundary");
    },
    install: quiet, fs: { rmSync: quiet, existsSync: () => false }, DRIFT_DIR: "",
  });
  const stopped = await vm.runInContext(`${body}\nupdate({})`, context).then(() => null, (error) => error.message);
  return { ...seen, stopped };
}

test("an update given a pin.json that isn't a regular file stops before it picks a release or builds; missing pin still verifies checkout (Opus H1)", async () => {
  const f = fixture();
  const dir = path.join(f.dir, "pins");
  fs.mkdirSync(dir);
  const text = pin(NIGHTLY(3917), "a".repeat(40));
  const regular = path.join(dir, "regular.json");
  fs.writeFileSync(regular, text);
  assert.deepEqual(await updateWithPin(regular), { verified: 1, built: ["a".repeat(40)], stopped: null });
  const named = path.join(dir, "named.json");
  fs.symlinkSync(text, named);
  const linked = path.join(dir, "linked.json");
  fs.symlinkSync(regular, linked);
  const folder = path.join(dir, "folder.json");
  fs.mkdirSync(folder);
  for (const file of [named, linked, folder]) {
    const seen = await updateWithPin(file);
    assert.deepEqual([seen.verified, seen.built], [0, []], file);
    assert.match(seen.stopped, /pin\.json is invalid: .* isn't a regular file$/, file);
  }
  assert.throws(() => readPin(named), /isn't a regular file/);
  assert.deepEqual(await updateWithPin(path.join(dir, "missing.json")), { verified: 1, built: ["b".repeat(40)], stopped: null });
});

test("replace refs and a grafts file don't change which history is checked", () => {
  const f = fixture();
  const root = run(f.origin, ["rev-parse", "HEAD"]);
  const unsigned = f.commit(null, { "lib/x.mjs": "evil\n" }, "unsigned");
  const replaced = f.fresh("replaced");
  run(replaced, ["replace", unsigned, root]);
  const swapped = verify(f, replaced);
  assert.equal(swapped.result, "refused");
  assert.match(swapped.message, new RegExp(`^commit ${unsigned.slice(0, 10)} isn't signed$`));
  f.commit(f.owner, { "README.md": "after\n" }, "after");
  const grafted = f.fresh("grafted");
  fs.writeFileSync(path.join(grafted, ".git", "info", "grafts"), `${run(grafted, ["rev-parse", "HEAD"])}\n`);
  assert.equal(run(grafted, ["rev-parse", "--is-shallow-repository"]), "false");
  const hidden = verify(f, grafted);
  assert.equal(hidden.result, "refused");
  assert.match(hidden.message, new RegExp(`^commit ${unsigned.slice(0, 10)} isn't signed$`));
});

test("an OpenPGP or X.509 commit is refused without running a signature program the clone configures", () => {
  const f = fixture();
  const marker = path.join(f.dir, "ran");
  const program = path.join(f.dir, "marker.sh");
  fs.writeFileSync(program, `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  for (const armor of ["PGP SIGNATURE", "SIGNED MESSAGE"]) {
    const sha = forgeSigned(f, armor);
    const repo = f.fresh(`forged-${armor.length}`);
    for (const key of ["gpg.program", "gpg.openpgp.program", "gpg.x509.program"]) run(repo, ["config", key, program]);
    const verdict = verify(f, repo);
    assert.equal(verdict.result, "refused");
    assert.match(verdict.message, new RegExp(`^commit ${sha.slice(0, 10)} is signed with (openpgp|x509), not an SSH key in \\.allowed_signers$`));
    assert.equal(fs.existsSync(marker), false, `${armor}: no signature program ran`);
    run(f.origin, ["reset", "-q", "--hard", "HEAD^"]);
  }
});

test("a stranger cannot promote themselves via .allowed_signers; the first commit must be signed", () => {
  {
    const f = fixture();
    const self = `owner@example.com namespaces="git" ${f.owner.pub}\nstranger@example.com namespaces="git" ${f.stranger.pub}\n`;
    f.commit(f.stranger, { ".allowed_signers": self, "README.md": "hijack\n" }, "promote self");
    const verdict = verify(f, f.fresh());
    assert.equal(verdict.result, "refused");
    assert.match(verdict.message, /isn't signed by a key in \.allowed_signers/);
  }
  {
    const f = fixture();
    const rooted = path.join(f.dir, "rooted");
    run(f.dir, ["init", "-q", "-b", "main", rooted]);
    fs.copyFileSync(path.join(f.origin, ".allowed_signers"), path.join(rooted, ".allowed_signers"));
    run(rooted, ["add", "-A"]);
    run(rooted, ["commit", "-q", "--no-gpg-sign", "-m", "unsigned root"]);
    const verdict = verify(f, rooted);
    assert.equal(verdict.result, "refused");
    assert.match(verdict.message, /^the first commit, \w+, isn't signed$/);
  }
});

test("an owner key rotation and a commit after it, in one batch: the new key is accepted, the old key is refused", async () => {
  for (const signer of ["stranger", "owner"]) {
    const f = fixture();
    assert.equal(verify(f, f.clone).result, "verified");
    const base = f.head();
    f.commit(f.owner, { ".allowed_signers": list([["owner@example.com", f.stranger]]) }, "rotate owner key");
    const tip = f.commit(f[signer], { "lib/rules.mjs": `// fix signed by ${signer}\n` }, "code after rotation");
    const fresh = verify(f, f.fresh());
    const result = await hourly(f);
    if (signer === "stranger") {
      assert.deepEqual([fresh.result, result, f.head(), recorded(f.clone)], ["verified", "updated", tip, tip]);
    } else {
      assert.deepEqual([fresh.result, result, f.head(), recorded(f.clone)], ["refused", "refused", base, base]);
      assert.match(f.logs.at(-1), new RegExp(`commit ${tip.slice(0, 10)} isn't signed by a key in \\.allowed_signers`));
    }
  }
});

test("Option A merges: day-key PR commits merged by owner verify; unsigned merges and foreign roots are refused", async () => {
  // Day-key PR branch merged via owner-signed --no-ff merge commit passes both fresh and hourly.
  {
    const f = fixture();
    const root = f.head();
    assert.equal(verify(f, f.clone).result, "verified");
    const side = f.commit(f.dayKey, { "side.txt": "from PR\n" }, "PR commit signed with day key");
    const sideTree = treeOf(f);
    run(f.origin, ["reset", "-q", "--hard", root]);
    const tip = f.merge([root, side], sideTree, f.owner);
    assert.equal(verify(f, f.fresh()).result, "verified");
    assert.equal(await hourly(f), "updated");
    assert.equal(f.head(), tip);
    assert.equal(recorded(f.clone), tip);
  }
  // A merge commit signed by the day key (not in .allowed_signers) is refused.
  {
    const f = fixture();
    const root = f.head();
    assert.equal(verify(f, f.clone).result, "verified");
    const side = f.commit(f.dayKey, { "side.txt": "from PR\n" }, "PR commit");
    const sideTree = treeOf(f);
    run(f.origin, ["reset", "-q", "--hard", root]);
    f.merge([root, side], sideTree, f.dayKey);
    assert.equal(verify(f, f.fresh()).result, "refused");
    assert.equal(await hourly(f), "refused");
    assert.equal(f.head(), root);
  }
  // Merging in a foreign root commit is refused even when both commits are owner-signed.
  {
    const f = fixture();
    const root = f.head();
    assert.equal(verify(f, f.clone).result, "verified");
    const foreign = run(f.origin, ["-c", "gpg.format=ssh", "-c", "gpg.ssh.program=ssh-keygen", "-c", `user.signingkey=${f.owner.file}`, "commit-tree", treeOf(f), "-S", "-m", "another first commit"]);
    f.merge([root, foreign], treeOf(f), f.owner);
    assert.equal(await hourly(f), "refused");
    assert.match(f.logs.at(-1), /has 2 root commit\(s\)/);
    assert.equal(verify(f, f.fresh()).result, "refused");
  }
});

test("a shallow clone or missing object is refused with how to make a full clone", async () => {
  const f = fixture();
  f.commit(f.owner, { "README.md": "notes\n" }, "notes");
  for (const depth of ["--depth=1", "--depth=2"]) {
    const shallow = f.fresh(`shallow${depth.slice(-1)}`, [depth]);
    const verdict = verify(f, shallow);
    assert.equal(verdict.result, "refused", depth);
    assert.match(verdict.message, /^this clone is shallow: .*; make a full clone \(git fetch --unshallow\)$/);
    assert.equal(recorded(shallow), null);
    f.commit(f.owner, { "README.md": `more notes ${depth}\n` }, "more notes");
    assert.equal(await hourly(f, { repo: shallow }), "refused", depth);
    run(shallow, ["fetch", "-q", "--unshallow"]);
    assert.equal(verify(f, shallow).result, "verified", depth);
  }
  const repo = f.fresh("missing", ["--no-local"]);
  const packs = path.join(repo, ".git", "objects", "pack");
  for (const pack of fs.readdirSync(packs).filter((file) => file.endsWith(".pack"))) {
    const bytes = fs.readFileSync(path.join(packs, pack));
    for (const file of fs.readdirSync(packs)) fs.rmSync(path.join(packs, file));
    run(repo, ["unpack-objects", "-q"], { input: bytes });
  }
  const parent = run(repo, ["rev-parse", "HEAD^"]);
  fs.rmSync(path.join(repo, ".git", "objects", parent.slice(0, 2), parent.slice(2)));
  assert.equal(verify(f, repo).result, "refused");
});

test("the registry's clock is its HTTPS Date header, whatever the status; missing Date rejects", async (t) => {
  const at = Date.UTC(2026, 9, 31, 16, 58, 22);
  for (const status of [200, 404]) {
    mockFetch(t, { "https://registry.npmjs.org/": () => new Response(null, { status, headers: { date: new Date(at).toUTCString() } }) });
    assert.equal(await registryTime(), at, `status ${status}`);
  }
  mockFetch(t, { "https://registry.npmjs.org/": () => new Response(null, { status: 200 }) });
  await assert.rejects(registryTime(), /no Date header/);
});
