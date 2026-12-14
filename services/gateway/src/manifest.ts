// The signed release manifest (addendum v2 §6; fixture `release`, `entryPoints`, `node`): one package, one manifest, one signature.
//
//   buildManifest({ revision, dirty, artifact, sha256, platforms, fixtureSha256 })   pack.ts: refuses a dirty build
//   manifestBytes(manifest)                                                         the exact UTF-8 bytes the owner signs
//   verifyRelease({ dir, allowedSigners, sshKeygen, platform, nodeVersion, installed })  the installer's check, before unpacking
//
// The owner signs the exact bytes on a trusted machine with the existing hardware maintainer key:
//   ssh-keygen -Y sign -f "$MAINTAINER_KEY" -n git manifest.json
// and the installer verifies them against its already trusted `.allowed_signers`:
//   ssh-keygen -Y verify -f "$PINNED_ALLOWED_SIGNERS" -I blacksand-maintainer -n git -s manifest.json.sig < manifest.json
// The principal, namespace, manifest type and signature file name are pinned here, outside the input: a manifest naming another
// principal, namespace or file is refused even when its signature verifies. `ssh-keygen` is run by the absolute path given, with an
// empty environment (no PATH lookup, no agent).
//
// verifyRelease refuses, in this order: a release directory holding anything but the manifest, its signature and the one artifact
// it names; a signature that does not verify; a manifest that is not strict JSON (duplicate keys included) or not exactly this
// schema, its versions and its fixed values; an artifact whose SHA-256 differs; an archive entry that is not a plain file or
// directory under `package/` in the packaged set (no absolute path, `..`, link or device); a platform or Node version outside the
// manifest's; and a state version different from the installed one (no migration: rollback only to the same reader).
//
// Where protection ends: this proves the owner's key signed these bytes and that the artifact is the one they name. It cannot tell
// whether the owner should have signed them; the signing key's custody, and pinning the policy bytes in the signed deployment,
// are outside it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { parseStrictJson } from "./json.ts";

export const RELEASE_SCHEMA = "blacksand.package-release/1";
export const SIGNATURE = { principal: "blacksand-maintainer", namespace: "git", file: "manifest.json.sig" } as const;
export const MANIFEST_FILE = "manifest.json";
export const PLATFORMS = ["darwin-arm64", "linux-arm64", "linux-x64"] as const;
export type Platform = (typeof PLATFORMS)[number];
export const NODE_RANGE = ">=24.0.0 <25.0.0";
export const ENTRY_POINTS = {
  gateway: "dist/main.js", egress: "dist/egress.js", signer: "dist/signer.js", "blacksand-run": "dist/blacksand-run.js",
  "blacksand-run-token": "dist/blacksand-run-token.js", validate: "dist/validate.js",
} as const;
export const CONFIG_VERSIONS = { gateway: 3, egress: 1, signer: 1 } as const;
export const STATE_VERSIONS = { gateway: 1, egress: 1, signer: 1, migrate: null, rollback: "same-reader-only" } as const;
export const VALIDATE_ARGV = ["validate", "--kind", "<kind>", "--config", "<absolute>", "--sha256", "<digest>"] as const;
export const SHUTDOWN = { signal: "SIGTERM", timeoutMs: 10_000 } as const;
const MAX_MANIFEST_BYTES = 65_536;

export interface ReleaseManifest {
  schema: typeof RELEASE_SCHEMA;
  version: 1;
  revision: string;
  platforms: Platform[];
  artifact: string;
  sha256: string;
  signature: typeof SIGNATURE;
  node: typeof NODE_RANGE;
  entryPoints: typeof ENTRY_POINTS;
  config: typeof CONFIG_VERSIONS;
  fixtureSha256: string;
  validate: typeof VALIDATE_ARGV;
  ready: "stdio-v1";
  failure: "closed-v1";
  shutdown: typeof SHUTDOWN;
  state: typeof STATE_VERSIONS;
}

export type ReleaseCode =
  | "dirty_build" | "unexpected_file" | "signature_invalid" | "invalid_manifest" | "incompatible_version" | "digest_mismatch"
  | "unsafe_archive" | "platform_mismatch" | "node_mismatch" | "downgrade_refused";

export class ReleaseError extends Error {
  readonly code: ReleaseCode;
  constructor(code: ReleaseCode, message: string) {
    super(message);
    this.name = "ReleaseError";
    this.code = code;
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const ARTIFACT = /^[a-z0-9][a-z0-9._-]{0,99}\.tgz$/;

/** The unsigned manifest for a packed artifact. A dirty working tree is refused: a release names one exact revision. */
export function buildManifest(o: { revision: string; dirty: boolean; artifact: string; sha256: string; platforms: readonly string[]; fixtureSha256: string }): ReleaseManifest {
  if (o.dirty) throw new ReleaseError("dirty_build", "a release is built from a clean revision: commit or remove the changes first");
  const manifest = {
    schema: RELEASE_SCHEMA, version: 1, revision: o.revision, platforms: [...o.platforms], artifact: o.artifact, sha256: o.sha256, signature: SIGNATURE,
    node: NODE_RANGE, entryPoints: ENTRY_POINTS, config: CONFIG_VERSIONS, fixtureSha256: o.fixtureSha256, validate: VALIDATE_ARGV,
    ready: "stdio-v1", failure: "closed-v1", shutdown: SHUTDOWN, state: STATE_VERSIONS,
  };
  return checkManifest(JSON.parse(JSON.stringify(manifest)));
}

/** The bytes the owner signs: compact JSON plus LF, keys in the order above. */
export const manifestBytes = (manifest: ReleaseManifest): Buffer => Buffer.from(`${JSON.stringify(manifest)}\n`, "utf8");

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Check a parsed manifest is exactly this schema: every key, every fixed value, and well-formed inputs. */
export function checkManifest(value: unknown): ReleaseManifest {
  const bad = (code: ReleaseCode, why: string): never => {
    throw new ReleaseError(code, `manifest ${why}`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bad("invalid_manifest", "is not an object");
  const m = value as Record<string, unknown>;
  const keys = ["schema", "version", "revision", "platforms", "artifact", "sha256", "signature", "node", "entryPoints", "config", "fixtureSha256", "validate", "ready", "failure", "shutdown", "state"];
  if (!same(Object.keys(m).sort(), [...keys].sort())) bad("invalid_manifest", "has other fields than the release schema");
  if (m.schema !== RELEASE_SCHEMA || m.version !== 1) bad("incompatible_version", "is another schema or version");
  if (!same(m.config, CONFIG_VERSIONS) || !same(m.state, STATE_VERSIONS)) bad("incompatible_version", "names config or state versions this release does not read");
  if (!same(m.signature, SIGNATURE)) bad("invalid_manifest", "names another signer, namespace or signature file");
  if (m.node !== NODE_RANGE || !same(m.entryPoints, ENTRY_POINTS) || !same(m.validate, VALIDATE_ARGV) || m.ready !== "stdio-v1" || m.failure !== "closed-v1" || !same(m.shutdown, SHUTDOWN)) {
    bad("incompatible_version", "differs from this release's fixed runtime contract");
  }
  if (typeof m.revision !== "string" || !/^[0-9a-f]{40}$/.test(m.revision)) bad("invalid_manifest", "revision is not a full git SHA");
  if (typeof m.artifact !== "string" || !ARTIFACT.test(m.artifact)) bad("invalid_manifest", "artifact is not a plain .tgz file name");
  if (typeof m.sha256 !== "string" || !HEX64.test(m.sha256) || typeof m.fixtureSha256 !== "string" || !HEX64.test(m.fixtureSha256)) bad("invalid_manifest", "digests must be 64 lowercase hex");
  const platforms = m.platforms;
  if (!Array.isArray(platforms) || platforms.length === 0 || !platforms.every((p) => (PLATFORMS as readonly unknown[]).includes(p)) || new Set(platforms).size !== platforms.length) bad("invalid_manifest", "platforms must be distinct known platforms");
  return m as unknown as ReleaseManifest;
}

/** Strict parse (duplicate keys refused) and the schema check. */
export function parseManifest(bytes: Buffer): ReleaseManifest {
  let value: unknown;
  try {
    value = parseStrictJson(bytes, { maxBytes: MAX_MANIFEST_BYTES, maxDepth: 4 });
  } catch (error) {
    throw new ReleaseError("invalid_manifest", `manifest is not strict JSON: ${(error as Error).message}`);
  }
  return checkManifest(value);
}

/** `ssh-keygen -Y verify` of the exact bytes, by absolute path, with nothing from the environment. */
export function verifySignature(o: { bytes: Buffer; signatureFile: string; allowedSigners: string; sshKeygen: string }): void {
  if (!path.isAbsolute(o.sshKeygen) || !path.isAbsolute(o.allowedSigners) || !path.isAbsolute(o.signatureFile)) throw new ReleaseError("signature_invalid", "ssh-keygen, the allowed signers and the signature are absolute paths");
  const r = spawnSync(o.sshKeygen, ["-Y", "verify", "-f", o.allowedSigners, "-I", SIGNATURE.principal, "-n", SIGNATURE.namespace, "-s", o.signatureFile], { input: o.bytes, env: {}, timeout: 30_000, stdio: ["pipe", "ignore", "ignore"] });
  if (r.status !== 0) throw new ReleaseError("signature_invalid", "the manifest's signature does not verify for the pinned maintainer and namespace");
}

/** The entries of a gzipped tar archive, ustar with pax path records (what `npm pack` writes). Throws on anything else. */
export function tarEntries(tgz: Buffer): { name: string; type: "file" | "directory"; size: number }[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(tgz);
  } catch {
    throw new ReleaseError("unsafe_archive", "the artifact is not gzip");
  }
  const entries: { name: string; type: "file" | "directory"; size: number }[] = [];
  const text = (b: Buffer) => b.toString("utf8").replace(/\0[\s\S]*$/, "");
  let paxPath: string | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(text(header.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(header[156]!);
    if (!Number.isSafeInteger(size) || size < 0 || at + 512 + size > tar.length) throw new ReleaseError("unsafe_archive", "a tar header is malformed");
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      // A pax extended header: only `path` is honored; it names the next entry.
      for (const record of body.toString("utf8").split("\n").filter(Boolean)) {
        const m = /^\d+ ([^=]+)=(.*)$/.exec(record);
        if (!m) throw new ReleaseError("unsafe_archive", "a pax record is malformed");
        if (m[1] === "path") paxPath = m[2]!;
        // No `size`: it would override the header's size for `tar` but not for this listing.
        else if (!["mtime", "atime", "ctime", "uid", "gid", "uname", "gname"].includes(m[1]!)) throw new ReleaseError("unsafe_archive", `the pax record ${m[1]} is not accepted`);
      }
      continue;
    }
    const prefix = text(header.subarray(345, 500));
    const name = paxPath ?? (prefix ? `${prefix}/${text(header.subarray(0, 100))}` : text(header.subarray(0, 100)));
    paxPath = null;
    if (type !== "0" && type !== "\0" && type !== "5") throw new ReleaseError("unsafe_archive", `${JSON.stringify(name)} is a link, device or other special entry`);
    // `tar` reads what follows a directory header as the next header; skipping `size` bytes here would hide entries.
    if (type === "5" && size !== 0) throw new ReleaseError("unsafe_archive", `${JSON.stringify(name)} is a directory with a size`);
    entries.push({ name, type: type === "5" ? "directory" : "file", size });
  }
  return entries;
}

/** The packaged set: package.json, README, LICENSE, the example policy, and compiled JavaScript and declarations under dist/. */
const PACKAGED = /^package\/(?:package\.json|README\.md|LICENSE|policy\.example\.json|dist\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|d\.ts))$/;

/** Every entry a safe relative path in the packaged set, and every entry point present. */
export function checkArchive(tgz: Buffer): void {
  const entries = tarEntries(tgz);
  const files = new Set<string>();
  for (const e of entries) {
    const n = e.name.replace(/\/$/, "");
    if (n.startsWith("/") || n.includes("\\") || n.includes("\0") || n.split("/").some((part) => part === "" || part === "." || part === "..")) throw new ReleaseError("unsafe_archive", `${JSON.stringify(e.name)} is not a safe relative path`);
    if (e.type === "directory" ? !/^package(?:\/dist(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*)?$/.test(n) : !PACKAGED.test(n)) throw new ReleaseError("unsafe_archive", `${JSON.stringify(e.name)} is not part of the package`);
    if (e.type === "file") {
      if (files.has(n)) throw new ReleaseError("unsafe_archive", `${JSON.stringify(e.name)} appears twice`);
      files.add(n);
    }
  }
  for (const entry of Object.values(ENTRY_POINTS)) if (!files.has(`package/${entry}`)) throw new ReleaseError("unsafe_archive", `the entry point ${entry} is missing`);
}

/** Whether `version` (e.g. process.versions.node) is inside `>=A.B.C <D.E.F`. */
export function nodeSatisfies(range: string, version: string): boolean {
  const r = /^>=(\d+)\.(\d+)\.(\d+) <(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const v = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!r || !v) return false;
  const n = (a: string[]) => a.map(Number).reduce((acc, x) => acc * 100_000 + x, 0);
  const value = n(v.slice(1, 4));
  return value >= n(r.slice(1, 4)) && value < n(r.slice(4, 7));
}

export interface VerifyReleaseOptions {
  /** The release directory: exactly the manifest, its signature and the artifact. */
  dir: string;
  /** The installer's already trusted allowed-signers file. */
  allowedSigners: string;
  /** Absolute path of ssh-keygen. */
  sshKeygen: string;
  platform: string;
  nodeVersion: string;
  /** The manifest of the installed release, if any: its state readers must be the same (no migration). */
  installed?: ReleaseManifest | null;
}

/** The installer's check, before anything is unpacked. Returns the verified manifest; throws ReleaseError. */
export function verifyRelease(o: VerifyReleaseOptions): ReleaseManifest {
  const names = fs.readdirSync(o.dir).sort();
  const bytes = fs.readFileSync(path.join(o.dir, MANIFEST_FILE));
  verifySignature({ bytes, signatureFile: path.join(o.dir, SIGNATURE.file), allowedSigners: o.allowedSigners, sshKeygen: o.sshKeygen });
  const manifest = parseManifest(bytes);
  if (!same(names, [MANIFEST_FILE, SIGNATURE.file, manifest.artifact].sort())) throw new ReleaseError("unexpected_file", "the release directory holds other files than the manifest, its signature and its artifact");
  const artifactFile = path.join(o.dir, manifest.artifact);
  const st = fs.lstatSync(artifactFile);
  if (!st.isFile()) throw new ReleaseError("unexpected_file", "the artifact is not a regular file");
  const artifact = fs.readFileSync(artifactFile);
  if (createHash("sha256").update(artifact).digest("hex") !== manifest.sha256) throw new ReleaseError("digest_mismatch", "the artifact is not the one the manifest names");
  checkArchive(artifact);
  if (!(manifest.platforms as readonly string[]).includes(o.platform)) throw new ReleaseError("platform_mismatch", `${o.platform} is not a platform this release was tested on`);
  if (!nodeSatisfies(manifest.node, o.nodeVersion)) throw new ReleaseError("node_mismatch", `Node ${o.nodeVersion} is outside ${manifest.node}`);
  if (o.installed && !same(o.installed.state, manifest.state)) throw new ReleaseError("downgrade_refused", "the installed state is read by another version: no migration, rollback only to the same reader");
  return manifest;
}
