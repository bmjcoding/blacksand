// The release manifest (addendum v2 §6): built only from a clean revision, signed over its exact bytes with a throwaway key made
// here (never a real one), and verified the way the installer does before unpacking: signature for the pinned principal and
// namespace, strict schema, artifact digest, archive paths, platform, Node and state readers.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";

import { ENTRY_POINTS, ReleaseError, buildManifest, checkArchive, manifestBytes, nodeSatisfies, parseManifest, tarEntries, verifyRelease, type ReleaseManifest } from "../src/manifest.ts";
import { FIXTURE, FIXTURE_SHA256 } from "./contract.ts";

/** ssh-keygen by absolute path, as the installer runs it; the signature tests skip without it. */
const SSH_KEYGEN = ["/usr/bin/ssh-keygen", "/bin/ssh-keygen", "/usr/local/bin/ssh-keygen", "/opt/homebrew/bin/ssh-keygen"].find((p) => fs.existsSync(p)) ?? null;
const skip = SSH_KEYGEN ? false : "needs ssh-keygen at an absolute path";
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bs-rel-")));
  dirs.push(d);
  return d;
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A minimal ustar archive: each entry a file (string body) or a directory (null), or a raw header type. */
function tgz(entries: [string, string | null, string?][]): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return h;
  };
  for (const [name, body, type] of entries) {
    const data = Buffer.from(body ?? "");
    blocks.push(header(name, data.length, type ?? (body === null ? "5" : "0")));
    if (data.length) blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
const PACKAGE: [string, string | null][] = [
  ["package/package.json", "{}"], ["package/README.md", "#"], ["package/LICENSE", "MIT"], ["package/policy.example.json", "{}"],
  ...Object.values(ENTRY_POINTS).map((e): [string, string] => [`package/${e}`, "export {};"]), ["package/dist/main.d.ts", "export {};"],
];

/** A release directory signed with a throwaway key, plus the allowed-signers file that trusts it. */
function release(o: { principal?: string; namespace?: string; entries?: [string, string | null, string?][]; change?: (m: Record<string, any>) => void; extra?: string } = {}) {
  const dir = temp();
  const keys = temp();
  const key = path.join(keys, "maintainer");
  execFileSync(SSH_KEYGEN!, ["-q", "-t", "ed25519", "-N", "", "-C", "throwaway", "-f", key], { env: {} });
  const allowed = path.join(keys, "allowed_signers");
  fs.writeFileSync(allowed, `${o.principal ?? "blacksand-maintainer"} namespaces="git" ${fs.readFileSync(`${key}.pub`, "utf8").trim()}\n`);
  const artifact = tgz(o.entries ?? PACKAGE);
  fs.writeFileSync(path.join(dir, "blacksand-gateway-0.1.0.tgz"), artifact);
  const manifest = buildManifest({ revision: REVISION, dirty: false, artifact: "blacksand-gateway-0.1.0.tgz", sha256: sha(artifact), platforms: ["darwin-arm64", "linux-arm64"], fixtureSha256: FIXTURE_SHA256 }) as unknown as Record<string, any>;
  o.change?.(manifest);
  const file = path.join(dir, "manifest.json");
  fs.writeFileSync(file, manifestBytes(manifest as unknown as ReleaseManifest));
  execFileSync(SSH_KEYGEN!, ["-Y", "sign", "-f", key, "-n", o.namespace ?? "git", file], { env: {}, stdio: "ignore" });
  if (o.extra) fs.writeFileSync(path.join(dir, o.extra), "x");
  const verify = (v: Partial<Parameters<typeof verifyRelease>[0]> = {}) => verifyRelease({ dir, allowedSigners: allowed, sshKeygen: SSH_KEYGEN!, platform: "darwin-arm64", nodeVersion: "26.3.0", ...v });
  return { dir, file, allowed, manifest, verify };
}
const code = (c: string) => (e: unknown) => e instanceof ReleaseError && e.code === c;

test("manifest: built only from a clean revision, with the fixture's pinned digest, entry points and versions", () => {
  assert.throws(() => buildManifest({ revision: REVISION, dirty: true, artifact: "a.tgz", sha256: "a".repeat(64), platforms: ["linux-x64"], fixtureSha256: FIXTURE_SHA256 }), code("dirty_build"));
  const m = buildManifest({ revision: REVISION, dirty: false, artifact: "a.tgz", sha256: "a".repeat(64), platforms: ["linux-x64"], fixtureSha256: FIXTURE_SHA256 });
  // The fixture's release block, entry points and Node range are the manifest's.
  assert.deepEqual(m.entryPoints, FIXTURE.entryPoints);
  assert.equal(m.node, FIXTURE.node);
  assert.equal(m.schema, FIXTURE.release.schema);
  assert.deepEqual(m.signature, FIXTURE.release.signature);
  assert.deepEqual(m.state, FIXTURE.release.state);
  assert.deepEqual(m.config, { gateway: FIXTURE.versions.gatewayPolicy, egress: FIXTURE.versions.egressPolicy, signer: FIXTURE.versions.signerPolicy });
  assert.equal(m.fixtureSha256, FIXTURE_SHA256);
  assert.deepEqual(parseManifest(manifestBytes(m)), m);
  for (const bad of [{ revision: "abc" }, { artifact: "../x.tgz" }, { platforms: ["windows-x64"] }, { platforms: ["linux-x64", "linux-x64"] }, { sha256: "A".repeat(64) }]) {
    assert.throws(() => buildManifest({ revision: REVISION, dirty: false, artifact: "a.tgz", sha256: "a".repeat(64), platforms: ["linux-x64"], fixtureSha256: FIXTURE_SHA256, ...bad }), ReleaseError, JSON.stringify(bad));
  }
  // Duplicate keys, unknown versions and unknown fields are refused by the strict parse and schema.
  const text = manifestBytes(m).toString();
  assert.throws(() => parseManifest(Buffer.from(text.replace('"version":1', '"version":1,"version":1'))), code("invalid_manifest"));
  assert.throws(() => parseManifest(Buffer.from(text.replace('"version":1', '"version":2'))), code("incompatible_version"));
  assert.throws(() => parseManifest(Buffer.from(text.replace('"gateway":3', '"gateway":4'))), code("incompatible_version"));
  assert.throws(() => parseManifest(Buffer.from(text.replace('"ready":"stdio-v1"', '"ready":"stdio-v1","extra":1'))), code("invalid_manifest"));
});

test("manifest: the installer verifies the signed bytes for the pinned principal and namespace, then the artifact", { skip }, () => {
  const r = release();
  assert.equal(r.verify().revision, REVISION);
  // One byte changed after signing: the signature no longer verifies.
  const bytes = fs.readFileSync(r.file);
  fs.writeFileSync(r.file, Buffer.from(bytes.toString().replace("darwin-arm64", "linux-x64")));
  assert.throws(() => r.verify(), code("signature_invalid"));
  fs.writeFileSync(r.file, bytes);
  // Another principal or namespace in the trusted file, or signed for another namespace: refused.
  assert.throws(() => release({ principal: "blacksand-recovery" }).verify(), code("signature_invalid"));
  assert.throws(() => release({ namespace: "file" }).verify(), code("signature_invalid"));
  // A manifest naming another signer or signature file is refused even though its signature verifies.
  assert.throws(() => release({ change: (m) => (m.signature = { ...m.signature, principal: "someone" }) }).verify(), code("invalid_manifest"));
  // ssh-keygen only by absolute path.
  assert.throws(() => r.verify({ sshKeygen: "ssh-keygen" }), code("signature_invalid"));
});

test("manifest: a tampered artifact, extra files, unsafe archive paths, platform or Node mismatch and a downgrade are refused", { skip }, () => {
  const r = release();
  const artifact = path.join(r.dir, "blacksand-gateway-0.1.0.tgz");
  const original = fs.readFileSync(artifact);
  fs.writeFileSync(artifact, tgz([...PACKAGE, ["package/dist/extra.js", "evil()"]]));
  assert.throws(() => r.verify(), code("digest_mismatch"));
  fs.writeFileSync(artifact, original);
  assert.throws(() => release({ extra: "secrets.env" }).verify(), code("unexpected_file"));
  for (const entries of [
    [...PACKAGE, ["package/../escape.js", "x"]],
    [...PACKAGE, ["/abs/x.js", "x"]],
    [...PACKAGE, ["package/dist/link.js", "", "2"]],
    [...PACKAGE, ["package/dist/dev", "", "3"]],
    [...PACKAGE, ["package/.npmrc", "token"]],
    [...PACKAGE, ["other/x.js", "x"]],
    PACKAGE.filter(([n]) => n !== "package/dist/signer.js"),
  ] as [string, string | null, string?][][]) assert.throws(() => release({ entries }).verify(), code("unsafe_archive"), JSON.stringify(entries.at(-1)));
  assert.throws(() => r.verify({ platform: "linux-x64" }), code("platform_mismatch"));
  assert.throws(() => r.verify({ nodeVersion: "25.0.0" }), code("node_mismatch"));
  assert.throws(() => r.verify({ nodeVersion: "23.11.1" }), code("node_mismatch"));
  // The installed state must be read by the same version: no migration, rollback only to the same reader.
  assert.equal(r.verify({ installed: r.manifest as unknown as ReleaseManifest }).revision, REVISION);
  assert.throws(() => r.verify({ installed: { ...(r.manifest as unknown as ReleaseManifest), state: { ...r.manifest.state, gateway: 2 } } }), code("downgrade_refused"));
});

test("R1-8 N12 the archive listing refuses a directory header with a nonzero size and a pax size record", () => {
  const record = (key: string, value: string) => {
    const body = ` ${key}=${value}\n`;
    let n = body.length + 2;
    if (String(n).length + body.length !== n) n = String(n + 1).length + body.length;
    return `${n}${body}`;
  };
  // `tar` reads the bytes after a directory header as the next header; skipping them hid an entry from this listing.
  const hidden = Buffer.alloc(512);
  hidden.write("package/dist/hidden.sh", 0);
  assert.throws(() => tarEntries(tgz([["package/dist", hidden.toString("latin1"), "5"], ...PACKAGE])), code("unsafe_archive"));
  // A pax size overrides the header's size for extraction; the listing used the header's, so the two would disagree.
  assert.throws(() => tarEntries(tgz([["PaxHeader", record("size", "0"), "x"], ["package/dist/a.js", "x"]])), code("unsafe_archive"));
  assert.deepEqual(tarEntries(tgz([["package/dist", null]])).map((e) => [e.name, e.type, e.size]), [["package/dist", "directory", 0]]);
});

test("manifest: archive listing reads ustar and pax paths; Node ranges compare numerically", () => {
  const record = (key: string, value: string) => {
    const body = ` ${key}=${value}\n`;
    let n = body.length + 2;
    if (String(n).length + body.length !== n) n = String(n + 1).length + body.length;
    return `${n}${body}`;
  };
  const long = `package/dist/${"d".repeat(120)}.js`;
  assert.deepEqual(tarEntries(tgz([["package/dist", null], ["package/dist/a.js", "x"], ["PaxHeader", record("path", long), "x"], ["package/dist/truncated", "y"]])).map((e) => [e.name, e.type]), [["package/dist", "directory"], ["package/dist/a.js", "file"], [long, "file"]]);
  assert.throws(() => tarEntries(tgz([["PaxHeader", record("linkpath", "/etc/passwd"), "x"], ["package/x", "y"]])), code("unsafe_archive"));
  assert.throws(() => checkArchive(Buffer.from("not gzip")), code("unsafe_archive"));
  assert.throws(() => checkArchive(tgz([...PACKAGE, ["package/dist/main.js", "again"]])), code("unsafe_archive"));
  assert.equal(nodeSatisfies(">=26.0.0 <27.0.0", "v26.10.0"), true);
  assert.equal(nodeSatisfies(">=26.0.0 <27.0.0", "26.0.0"), true);
  assert.equal(nodeSatisfies(">=26.0.0 <27.0.0", "27.0.0"), false);
  assert.equal(nodeSatisfies(">=26.0.0 <27.0.0", "26.0.0-pre"), false);
});
