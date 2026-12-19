// Durable owner-local release ledger, SHA-keyed verified lockfiles, and
// pending-build activation receipts (ADR 0006):
//   - Ledger (`state/ledger.json`): per-channel monotonic record of accepted
//     releases and every observed canonical tag -> commit mapping. Preserved
//     across rollbacks so silent upstream tag rewrites or downgrades fail closed.
//   - Verified lockfiles (`state/locks/<sha>.yaml`): immutable SHA-keyed
//     baselines so interrupted activations and rollbacks always select the exact
//     installed commit's dependency baseline.
//   - Activation receipt (`state/receipt.json`): binds a staged build's upstream
//     SHA, version, policy content digest (not volatile git HEAD), blacksand
//     rules digest, lockfile digest, and full staged bundle integrity digest.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { writeFileAtomic, writeJsonAtomic } from "./atomic-file.mjs";
import { compareRefs, isReleaseTag } from "./pin.mjs";

const SHA = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CHANNELS = new Set(["nightly", "preview", "stable"]);

export const emptyLedger = () => ({ version: 1, channels: {} });

/** Reads and validates the durable release ledger, or returns an empty ledger when absent. */
export function readLedger(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return emptyLedger();
    throw error;
  }
  if (!stat.isFile()) throw new Error(`${file} isn't a regular file`);
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== 1 || !parsed.channels || typeof parsed.channels !== "object" || Array.isArray(parsed.channels)) {
    throw new Error(`${file} is invalid: expected version 1 ledger`);
  }
  return parsed;
}

/**
 * Checks whether `(channel, ref, sha)` is consistent with previously observed
 * tag mappings and monotonic advancement (against both the ledger's `latestRef`
 * and an optional `currentRef` when migrating from an unseeded ledger).
 * Returns `{ ok: true }` or `{ ok: false, needs, reasonClass, message }`.
 */
export function checkLedgerCandidate(ledger, { channel, ref, sha, currentRef = null, allowDowngrade = false }) {
  if (!CHANNELS.has(channel)) return { ok: false, needs: "owner", reasonClass: "invalid_channel", message: `unknown channel ${channel}` };
  if (!SHA.test(String(sha))) return { ok: false, needs: "maintainer", reasonClass: "invalid_sha", message: `invalid commit SHA for ${ref}` };
  const entry = ledger?.channels?.[channel];
  const seen = entry?.observed?.[ref];
  if (seen && seen.sha !== sha) {
    return {
      ok: false,
      needs: "maintainer",
      reasonClass: "tag_rewrite",
      message: `upstream tag ${ref} moved from ${seen.sha.slice(0, 10)} (first seen ${seen.firstSeenAt}) to ${sha.slice(0, 10)}; refusing moved tag`,
    };
  }
  const highWater =
    entry?.latestRef && currentRef && isReleaseTag(entry.latestRef, channel) && isReleaseTag(currentRef, channel)
      ? compareRefs(entry.latestRef, currentRef) >= 0
        ? entry.latestRef
        : currentRef
      : (entry?.latestRef ?? (currentRef && isReleaseTag(currentRef, channel) ? currentRef : null));
  if (!allowDowngrade && highWater && isReleaseTag(ref, channel) && isReleaseTag(highWater, channel) && compareRefs(ref, highWater) < 0) {
    return {
      ok: false,
      needs: "maintainer",
      reasonClass: "downgrade_refused",
      message: `refusing automatic downgrade on ${channel} from ${highWater} to ${ref}; pass --allow-downgrade to override explicitly`,
    };
  }
  return { ok: true };
}

/** Records an observed upstream tag -> SHA mapping (fails closed if the tag moved). */
export function recordObservedTag(file, { channel, ref, sha, now = new Date().toISOString() }) {
  if (!isReleaseTag(ref, channel)) return readLedger(file);
  const ledger = readLedger(file);
  const check = checkLedgerCandidate(ledger, { channel, ref, sha, allowDowngrade: true });
  if (!check.ok) {
    const err = new Error(check.message);
    err.needs = check.needs;
    err.reasonClass = check.reasonClass;
    throw err;
  }
  const ch = (ledger.channels[channel] ??= { latestRef: null, latestSha: null, observed: {} });
  ch.observed ??= {};
  if (!ch.observed[ref]) {
    ch.observed[ref] = { sha, firstSeenAt: now, acceptedAt: null };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeJsonAtomic(file, ledger, { mode: 0o600 });
  }
  return ledger;
}

/** Records an accepted (activated) release in the durable monotonic ledger. */
export function recordAcceptedRelease(file, { channel, ref, sha, currentRef = null, allowDowngrade = false, now = new Date().toISOString() }) {
  if (!isReleaseTag(ref, channel)) return readLedger(file);
  const ledger = readLedger(file);
  const check = checkLedgerCandidate(ledger, { channel, ref, sha, currentRef, allowDowngrade });
  if (!check.ok) {
    const err = new Error(check.message);
    err.needs = check.needs;
    err.reasonClass = check.reasonClass;
    throw err;
  }
  const ch = (ledger.channels[channel] ??= { latestRef: null, latestSha: null, observed: {} });
  ch.observed ??= {};
  const existing = ch.observed[ref];
  ch.observed[ref] = { sha, firstSeenAt: existing?.firstSeenAt ?? now, acceptedAt: now };
  if (!ch.latestRef || allowDowngrade || compareRefs(ref, ch.latestRef) >= 0) {
    ch.latestRef = ref;
    ch.latestSha = sha;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJsonAtomic(file, ledger, { mode: 0o600 });
  return ledger;
}

/** Stores a verified pnpm-lock.yaml keyed by upstream commit SHA (pruning beyond `maxStored`). */
export function writeVerifiedLock(locksDir, sha, text, { maxStored = 12 } = {}) {
  if (!SHA.test(String(sha ?? "")) || typeof text !== "string" || !text.trim()) return null;
  fs.mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const file = path.join(locksDir, `${sha}.yaml`);
  writeFileAtomic(file, text, { mode: 0o600 });
  try {
    const entries = fs
      .readdirSync(locksDir)
      .filter((name) => /^[0-9a-f]{40}\.yaml$/.test(name))
      .map((name) => ({ name, mtimeMs: fs.statSync(path.join(locksDir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(maxStored)) fs.rmSync(path.join(locksDir, stale.name), { force: true });
  } catch {}
  return file;
}

/** Reads the verified lockfile for exact upstream `sha`, or null when absent/unreadable. */
export function readVerifiedLock(locksDir, sha) {
  if (!SHA.test(String(sha ?? ""))) return null;
  const file = path.join(locksDir, `${sha}.yaml`);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    const text = fs.readFileSync(file, "utf8");
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

/** Streams a regular file into a SHA-256 hash in fixed chunks (never holds large asars in RAM). */
function updateFileHash(hash, label, file, buf) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${file} isn't a regular file`);
    hash.update(`F\0${label}\0${stat.size}\0`);
    for (let pos = 0; ; ) {
      const read = fs.readSync(fd, buf, 0, buf.length, pos);
      if (read === 0) break;
      hash.update(buf.subarray(0, read));
      pos += read;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Verifies a symlink inside a staged bundle stays strictly inside `bundleReal`
 * (refusing symlinks to external files such as builder-writable targets) and
 * hashes its target string into the digest.
 */
function checkAndHashSymlink(hash, bundleReal, full, rel) {
  const linkTarget = fs.readlinkSync(full);
  const resolved = path.resolve(path.dirname(full), linkTarget);
  // Check both lexical resolution and realpath (if target exists) stay inside bundleReal.
  const within = (candidate) => candidate === bundleReal || candidate.startsWith(`${bundleReal}${path.sep}`);
  if (!within(resolved)) {
    throw new Error(`staged bundle symlink ${rel} escapes the bundle (${linkTarget})`);
  }
  try {
    const real = fs.realpathSync(full);
    if (!within(real)) {
      throw new Error(`staged bundle symlink ${rel} resolves outside the bundle (${real})`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new Error(`staged bundle symlink ${rel} is broken (${linkTarget})`);
  }
  hash.update(`L\0${rel}\0${linkTarget}\0`);
}

/** Walks a directory inside a staged bundle, hashing every regular file and validating every symlink stays inside. */
function walkBundleTree(hash, bundleReal, dir, prefix, counts, buf) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      checkAndHashSymlink(hash, bundleReal, full, rel);
      counts.links++;
    } else if (entry.isDirectory()) {
      walkBundleTree(hash, bundleReal, full, rel, counts, buf);
    } else if (entry.isFile()) {
      updateFileHash(hash, rel, full, buf);
      counts.files++;
    } else {
      throw new Error(`staged bundle contains unsupported entry ${rel}`);
    }
  }
}

/** Asserts `rel` inside `stagedPath` exists and is a regular file (never a symlink or missing). */
function requireRegularFile(stagedPath, rel) {
  const full = path.join(stagedPath, rel);
  let stat;
  try {
    stat = fs.lstatSync(full);
  } catch {
    throw new Error(`staged bundle is missing required file ${rel}`);
  }
  if (!stat.isFile()) throw new Error(`staged bundle entry ${rel} must be a regular file`);
  return full;
}

/**
 * Deterministic SHA-256 digest over a staged app bundle.
 * Refuses missing/symlinked critical files and refuses ANY symlink escaping the
 * bundle. Covers Info.plist, MacOS executables, app.asar, app.asar.unpacked,
 * Frameworks, and CodeResources on macOS; the entire staged tree on Linux.
 */
export function hashArtifact(stagedPath) {
  const stat = fs.lstatSync(stagedPath);
  if (!stat.isDirectory()) throw new Error(`${stagedPath} isn't a staged app directory`);
  const bundleReal = fs.realpathSync(stagedPath);
  const hash = createHash("sha256");
  hash.update("blacksand.artifact/2\0");
  const counts = { files: 0, links: 0 };
  const buf = Buffer.allocUnsafe(1 << 20);

  if (fs.existsSync(path.join(stagedPath, "Contents"))) {
    // macOS .app bundle: require critical files as real regular files, then walk
    // MacOS/, Resources/, Frameworks/, and _CodeSignature/ thoroughly.
    updateFileHash(hash, "Contents/Info.plist", requireRegularFile(stagedPath, "Contents/Info.plist"), buf);
    counts.files++;
    requireRegularFile(stagedPath, "Contents/Resources/app.asar");
    const macosDir = path.join(stagedPath, "Contents/MacOS");
    if (fs.existsSync(macosDir)) {
      const before = counts.files;
      walkBundleTree(hash, bundleReal, macosDir, "Contents/MacOS", counts, buf);
      if (counts.files === before) throw new Error("staged macOS bundle has no regular executable in Contents/MacOS");
    }
    for (const sub of ["Contents/Resources", "Contents/Frameworks", "Contents/_CodeSignature"]) {
      const dir = path.join(stagedPath, sub);
      if (fs.existsSync(dir)) {
        if (!fs.lstatSync(dir).isDirectory()) throw new Error(`staged bundle ${sub} isn't a directory`);
        walkBundleTree(hash, bundleReal, dir, sub, counts, buf);
      }
    }
  } else if (fs.existsSync(path.join(stagedPath, "t3code")) || fs.existsSync(path.join(stagedPath, "resources"))) {
    // Linux unpacked app: require critical regular files and walk the whole tree.
    requireRegularFile(stagedPath, "t3code");
    requireRegularFile(stagedPath, "resources/app.asar");
    walkBundleTree(hash, bundleReal, stagedPath, "", counts, buf);
  } else {
    // Lightweight test fixture directory: walk entire tree, still rejecting escaping symlinks.
    walkBundleTree(hash, bundleReal, stagedPath, "", counts, buf);
  }

  if (counts.files === 0) throw new Error(`${stagedPath} contains no regular files to digest`);
  return hash.digest("hex");
}

/** SHA-256 hex digest of a lockfile string (or null when absent). */
export const hashLockfile = (text) => (typeof text === "string" ? createHash("sha256").update(text, "utf8").digest("hex") : null);

/**
 * Deterministic 64-hex content digest of every policy and build input:
 * `.allowed_signers`, `src/trust/*.ts`, Everblack policy, `pin.json`, `bin/`, and `lib/`.
 * Unrelated commits on `main` (docs, gateway, CI) leave this digest unchanged
 * so staged builds are never stranded by unrelated merges (Opus H2 / Astra M2).
 */
export function computePolicyDigest(roots) {
  return digestPolicyFiles(roots);
}

// Checks can reuse compatible intermediates. Downloads also require their original policy.
// Strip recipes and injected sources are accounted for by the actual post-strip
// bytes. Gate implementations, trust roots, pin and tool policy stay mandatory.
export function computeCompilerDigest(roots) {
  return digestPolicyFiles(roots, (label) =>
    label === "lib/rules.mjs" || /^lib\/files\/[^/]+\.(?:tsx?|css)$/.test(label));
}

function digestPolicyFiles({ componentRoot, repoRoot = path.resolve(componentRoot, "..", "..") }, omit = () => false) {
  const hash = createHash("sha256");
  hash.update("blacksand.policy/1\0");
  const addFile = (label, file) => {
    if (!fs.existsSync(file)) return;
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error(`policy input ${label} isn't a regular file`);
    hash.update(`${label}\0`);
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  };
  const walk = (base, relPrefix) => {
    if (!fs.existsSync(base)) return;
    for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(base, entry.name);
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && !omit(rel)) addFile(rel, full);
    }
  };
  addFile(".allowed_signers", path.join(repoRoot, ".allowed_signers"));
  const trustDir = path.join(repoRoot, "src", "trust");
  if (fs.existsSync(trustDir)) {
    for (const name of fs.readdirSync(trustDir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts")).sort()) {
      addFile(`src/trust/${name}`, path.join(trustDir, name));
    }
  }
  addFile("tooling/everblack/policy.mjs", path.join(repoRoot, "tooling/everblack/policy.mjs"));
  addFile("pin.json", path.join(componentRoot, "pin.json"));
  walk(path.join(componentRoot, "bin"), "bin");
  walk(path.join(componentRoot, "lib"), "lib");
  return hash.digest("hex");
}

/** Writes the owner-controlled local activation receipt atomically (mode 0600). */
export function writeActivationReceipt(
  file,
  { ref, sha, version, blacksand, policyDigest, policyHead = null, artifactDigest, lockDigest = null, inventory = null, checkedAt = null, repairOf = null, createdAt = new Date().toISOString() },
) {
  if (!SHA.test(String(sha))) throw new Error("receipt needs a 40-char upstream sha");
  if (!SHA.test(String(blacksand))) throw new Error("receipt needs a 40-char blacksand digest");
  if (!HEX64.test(String(policyDigest))) throw new Error("receipt needs a 64-char policyDigest");
  if (!HEX64.test(String(artifactDigest))) throw new Error("receipt needs a 64-char artifactDigest");
  const receipt = { version: 2, inventoryDigest: hashLockfile(JSON.stringify([inventory, checkedAt, repairOf])), ref, sha, buildVersion: version, blacksand, policyDigest, policyHead, artifactDigest, lockDigest, createdAt };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJsonAtomic(file, receipt, { mode: 0o600 });
  return receipt;
}

/** Reads the local activation receipt, or null when absent; throws if unreadable/non-file. */
export function readActivationReceipt(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile()) throw new Error(`${file} isn't a regular file`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Revalidates a staged build against its owner-local activation receipt before
 * swapping it into place (checks sha, blacksand digest, policy content digest,
 * and full staged artifact integrity). Returns `{ ok: true }` or `{ ok: false, message }`.
 */
export function verifyActivationReceipt(receipt, { pending, stagedPath, blacksand, policyDigest = null }) {
  if (!receipt || (receipt.version !== 1 && receipt.version !== 2)) {
    return { ok: false, message: "staged build has no valid activation receipt; rebuild with `blacksand t3 update`" };
  }
  if ((pending?.inventory || receipt.inventoryDigest) && receipt.inventoryDigest !== hashLockfile(JSON.stringify([pending?.inventory ?? null, pending?.checkedAt ?? null, pending?.repairOf ?? null]))) {
    return { ok: false, message: "staged dependency inventory differs from activation receipt" };
  }
  if (receipt.sha !== pending?.sha) {
    return { ok: false, message: `activation receipt sha (${receipt.sha?.slice(0, 10)}) does not match staged build (${pending?.sha?.slice(0, 10)})` };
  }
  if (receipt.blacksand !== blacksand || pending?.blacksand !== blacksand) {
    return { ok: false, message: "activation receipt rules digest does not match this checkout; rebuild with `blacksand t3 update`" };
  }
  if (policyDigest && receipt.policyDigest && receipt.policyDigest !== policyDigest) {
    return { ok: false, message: `staged build was authorized under different policy (${receipt.policyDigest.slice(0, 12)}), not current ${policyDigest.slice(0, 12)}; rebuild with \`blacksand t3 update\`` };
  }
  let actual;
  try {
    actual = hashArtifact(stagedPath);
  } catch (error) {
    return { ok: false, message: `couldn't verify staged artifact integrity: ${error.message}` };
  }
  if (actual !== receipt.artifactDigest) {
    return { ok: false, message: "staged artifact digest no longer matches its activation receipt; refusing to install" };
  }
  return { ok: true };
}
