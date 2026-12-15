// Git's routes, the receive-pack advertisement rewrite and the push prefix reader (addendum §4 Git, G:283–342).
// Breaks if: a route outside the exact grammar is accepted, an LFS path is not named, an unapproved capability survives the
// advertisement, or a push with a second command, another ref, a deletion, push options, a certificate or no PACK is forwarded.

import assert from "node:assert/strict";
import { test } from "node:test";

import { gitRoute, readPushPrefix, refSafe, stripReceiveAdvertisement } from "../src/git-protocol.ts";

const pkt = (s: string): Buffer => Buffer.concat([Buffer.from((Buffer.byteLength(s, "latin1") + 4).toString(16).padStart(4, "0")), Buffer.from(s, "latin1")]);
const FLUSH = Buffer.from("0000");
const A = "a".repeat(40);
const B = "b".repeat(40);
const RUN = "cli-1800000000.0123456789abcdef";

test("Git routes: the exact grammar with an optional .git, exact queries, LFS named, methods per endpoint", () => {
  assert.deepEqual(gitRoute("GET", "/git/gh/team/demo.git/info/refs?service=git-upload-pack"), { repo: "gh/team/demo", service: "git-upload-pack", kind: "refs", permission: "read" });
  assert.deepEqual(gitRoute("GET", "/git/gh/team/demo/info/refs?service=git-receive-pack"), { repo: "gh/team/demo", service: "git-receive-pack", kind: "refs", permission: "write" });
  assert.deepEqual(gitRoute("POST", "/git/gh/team/demo/git-receive-pack"), { repo: "gh/team/demo", service: "git-receive-pack", kind: "rpc", permission: "write" });
  assert.deepEqual(gitRoute("POST", "/git/gh/team/demo.git/git-upload-pack"), { repo: "gh/team/demo", service: "git-upload-pack", kind: "rpc", permission: "read" });
  assert.equal(gitRoute("GET", "/git/gh/team/demo.git/info/lfs/objects/batch"), "lfs_unsupported");
  assert.equal(gitRoute("GET", "/git/gh/team/demo/git-upload-pack"), "method_not_allowed");
  assert.equal(gitRoute("POST", "/git/gh/team/demo/info/refs?service=git-upload-pack"), "method_not_allowed");
  for (const bad of [
    "/git/gh/team/demo/info/refs", "/git/gh/team/demo/info/refs?service=git-upload-pack&x=1", "/git/gh/team/demo/info/refs?service=git-upload-archive",
    "/git/gh/team/../demo/info/refs?service=git-upload-pack", "/git/gh/team/demo%2Fx/info/refs?service=git-upload-pack", "/git/gh/team/demo.git.git/git-upload-pack",
    "/git/gh/team/demo/extra/git-upload-pack", "/git/gh/team/git-upload-pack", "/git//team/demo/git-upload-pack", "/git/gh/team/demo/git-upload-pack?x",
    "/git/gh/team/demo/objects/info/packs",
  ]) assert.equal(gitRoute(bad.includes("info/refs") ? "GET" : "POST", bad), "not_found", bad);
});

test("receive-pack advertisement: unapproved capabilities removed, refs kept", () => {
  const adv = Buffer.concat([pkt("# service=git-receive-pack\n"), FLUSH, pkt(`${A} refs/heads/main\0report-status report-status-v2 delete-refs side-band-64k quiet atomic ofs-delta push-options push-cert=123 object-format=sha1 agent=git/2.56\n`), pkt(`${B} refs/heads/dev\n`), FLUSH]);
  const out = stripReceiveAdvertisement(adv)!.toString("latin1");
  assert.match(out, /\0report-status report-status-v2 side-band-64k quiet ofs-delta object-format=sha1 agent=git\/2\.56\n/);
  assert.doesNotMatch(out, /atomic|push-options|push-cert|delete-refs/);
  assert.match(out, new RegExp(`${B} refs/heads/dev`));
  assert.equal(stripReceiveAdvertisement(Buffer.from("zzzz")), null);
});

test("push prefix: one non-delete command for the run's own branch, approved capabilities, then PACK; the exact probe", () => {
  const cmd = (ref: string, caps = "report-status side-band-64k", oldId = A, newId = B) => pkt(`${oldId} ${newId} ${ref}\0${caps}\n`);
  const own = `refs/heads/agent/${RUN}`;
  const pack = Buffer.from("PACK\0\0\0\x02");
  const ok = readPushPrefix(Buffer.concat([pkt(`shallow ${A}\n`), cmd(own), FLUSH, pack]), false, RUN);
  assert.equal(ok.kind, "push");
  assert.deepEqual(readPushPrefix(Buffer.from("0000"), true, RUN), { kind: "probe" });
  assert.deepEqual(readPushPrefix(cmd(own).subarray(0, 10), false, RUN), { kind: "more" });
  const code = (b: Buffer) => { const d = readPushPrefix(b, true, RUN); return d.kind === "refused" ? d.code : d.kind; };
  assert.equal(code(Buffer.concat([cmd("refs/heads/main"), FLUSH, pack])), "git_ref_denied");
  assert.equal(code(Buffer.concat([cmd(`refs/heads/agent/${RUN}x`), FLUSH, pack])), "git_ref_denied");
  assert.equal(code(Buffer.concat([cmd(own, "report-status", A, "0".repeat(40)), FLUSH, pack])), "git_ref_denied");
  assert.equal(code(Buffer.concat([cmd(own, "report-status push-options"), FLUSH, pack])), "git_ref_denied");
  assert.equal(code(Buffer.concat([cmd(own, "report-status atomic"), FLUSH, pack])), "git_ref_denied");
  assert.equal(code(Buffer.concat([cmd(own, "push-cert=1"), FLUSH, pack])), "git_ref_denied");
  assert.equal(code(Buffer.concat([cmd(own), pkt(`${A} ${B} refs/heads/other\n`), FLUSH, pack])), "git_ref_denied");
  assert.equal(code(Buffer.concat([cmd(own), FLUSH, pkt("an option\n"), FLUSH, pack])), "invalid_request");
  assert.equal(code(Buffer.concat([cmd(own), FLUSH])), "invalid_request");
  assert.equal(code(Buffer.concat([FLUSH, pack])), "invalid_request");
  assert.equal(code(Buffer.concat([pkt("shallow nope\n"), cmd(own), FLUSH, pack])), "invalid_request");
  assert.equal(code(Buffer.from("0000x")), "invalid_request");
  assert.equal(code(Buffer.alloc(70_000, 0x30)), "invalid_request", "a prefix over 64 KiB");
  assert.equal(readPushPrefix(Buffer.concat([cmd("refs/heads/agent/a:b"), FLUSH, pack]), true, "a:b").kind, "refused", "a run ID that is not ref-safe never pushes");
});

test("ref-safe run IDs", () => {
  assert.ok(refSafe(RUN));
  for (const bad of ["a:b", "a..b", "a.", "a.lock", ".a", ""]) assert.equal(refSafe(bad), false, bad);
});

// R2-7 F6 (Astra round 2 probe: pushReport on complete `unpack ok` and `ok` lines with a flush removed): a report is finished only
// with its terminating flush, in the plain report and in both side-band layers; otherwise the outcome is unknown.
test("R2-7 F6 pushReport requires the terminating flush of the plain report and of both side-band layers", async () => {
  const { pushReport } = await import("../src/git-protocol.ts");
  const ref = `refs/heads/agent/${RUN}`;
  const report = (flush: boolean) => Buffer.concat([pkt("unpack ok\n"), pkt(`ok ${ref}\n`), ...(flush ? [FLUSH] : [])]);
  const band = (inner: Buffer, outerFlush: boolean) => Buffer.concat([pkt(`\x01${inner.toString("latin1")}`), ...(outerFlush ? [FLUSH] : [])]);
  assert.equal(pushReport(report(true), ref, false), "ok");
  assert.equal(pushReport(report(false), ref, false), "unknown", "plain report without its flush");
  assert.equal(pushReport(band(report(true), true), ref, true), "ok");
  assert.equal(pushReport(band(report(false), true), ref, true), "unknown", "inner report without its flush");
  assert.equal(pushReport(band(report(true), false), ref, true), "unknown", "side band without its flush");
});

// A3-3 (Astra round 3 probe): A = `unpack ok`, B = `ok <ref>`, F = flush, band(X) = a band-1 packet holding X. `A F B F`,
// `band(A F B F) F` and `band(A) F band(B F) F` are not one complete report: unknown. A complete report split across band-1
// packets with band-2 progress between them is ok.
test("A3-3 pushReport never joins status lines across a flush; a report split across band-1 packets with progress is ok", async () => {
  const { pushReport } = await import("../src/git-protocol.ts");
  const ref = `refs/heads/agent/${RUN}`;
  const A = pkt("unpack ok\n");
  const B = pkt(`ok ${ref}\n`);
  const band = (n: number, x: Buffer) => pkt(`${String.fromCharCode(n)}${x.toString("latin1")}`);
  assert.equal(pushReport(Buffer.concat([A, FLUSH, B, FLUSH]), ref, false), "unknown");
  assert.equal(pushReport(Buffer.concat([band(1, Buffer.concat([A, FLUSH, B, FLUSH])), FLUSH]), ref, true), "unknown");
  assert.equal(pushReport(Buffer.concat([band(1, A), FLUSH, band(1, Buffer.concat([B, FLUSH])), FLUSH]), ref, true), "unknown");
  const split = Buffer.concat([band(1, A.subarray(0, 6)), band(2, Buffer.from("Resolving deltas: 100%\n")), band(1, Buffer.concat([A.subarray(6), B, FLUSH])), FLUSH]);
  assert.equal(pushReport(split, ref, true), "ok");
});
