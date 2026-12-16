// node --test test/: what a drift capsule says about the typecheck, and reading
// upstream's source at the capsule's commit (lib/capsule.mjs, lib/drift.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DRIFT_SCHEMA, GUEST_BYTE_CAPS, buildDriftCapsule, projectCapsule, readDriftCapsule } from "../lib/capsule.mjs";
import { MAX_SOURCE_BYTES, upstreamSource } from "../lib/drift.mjs";
import { isMirrorMetadata, sourcePathProblem } from "../lib/util.mjs";

const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const OID = "d".repeat(40);

const capsuleFor = (reasonClass, extra = {}) =>
  buildDriftCapsule({
    needs: reasonClass === "forbidden_endpoint" ? "maintainer" : "fix",
    reasonClass,
    toSha: SHA_B,
    blacksandDigest: SHA_C,
    summary: "held",
    ...extra,
  });

test("a strip-rule failure says the typecheck never ran; a typecheck failure lists its errors", () => {
  const strict = projectCapsule(capsuleFor("strict_rule_drift"), { level: "L1" });
  assert.equal(strict.host.typecheck, "not_run");
  assert.equal(strict.guest.typeErrors, null, "no list: an empty one would read as clean");
  assert.equal(projectCapsule(capsuleFor("pnpm_pin_drift"), { level: "L1" }).host.typecheck, "not_run");
  assert.equal(projectCapsule(capsuleFor("strict_rule_drift"), { level: "L0" }).host.typecheck, "not_run", "host-only views carry it too");

  const typeErrors = [{ file: "apps/server/src/x.ts", line: 3, message: "TS2741: Property 'y' is missing" }];
  const failed = projectCapsule(capsuleFor("typecheck_drift", { typeErrors }), { level: "L1" });
  assert.equal(failed.host.typecheck, "failed");
  assert.deepEqual(failed.guest.typeErrors, typeErrors);
  assert.equal(failed.guest.tainted, true);

  const other = projectCapsule(capsuleFor("forbidden_endpoint"), { level: "L1" });
  assert.equal(other.host.typecheck, "unknown");
  assert.equal(other.guest.typeErrors, null);
});

test("a capsule written before the typecheck state reads with it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-old-capsule-"));
  try {
    const id = "dr_" + "a".repeat(26);
    // As an older bin/t3 wrote it: no typecheck field anywhere, an empty list.
    const old = {
      schema: DRIFT_SCHEMA,
      host: { schema: DRIFT_SCHEMA, driftId: id, needs: "fix", reasonClass: "strict_rule_drift", toSha: SHA_B, blacksandDigest: SHA_C, brokenRuleIds: [] },
      guest: { tainted: true, summary: "", rules: [], files: [], typeErrors: [], unfamiliarHosts: [] },
    };
    fs.mkdirSync(path.join(dir, "drift"), { recursive: true });
    fs.writeFileSync(path.join(dir, "drift", `${id}.json`), JSON.stringify(old));
    const view = projectCapsule(readDriftCapsule(id, { sharedState: dir }), { level: "L1" });
    assert.equal(view.host.typecheck, "not_run");
    assert.equal(view.guest.typeErrors, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("source paths must be plain relative paths without control characters", () => {
  for (const bad of ["", "/etc/passwd", "../x", "apps/../x", "apps/./x", "./x", "apps//x", "apps/", "a\0b", "a\nb", "a\x1bb", "a\x9bb", 7, null, "a".repeat(1025)]) {
    assert.ok(sourcePathProblem(bad), JSON.stringify(bad));
  }
  for (const good of ["package.json", "apps/server/src/provider/Services/ProviderService.ts", "a..b/c.ts", ".github/x.yml"]) {
    assert.equal(sourcePathProblem(good), null, good);
  }
});

/** A fake mirror: `tree` maps a `git ls-tree -z` target to its entries, `blobs` maps oids to text. */
function fakeMirror(tree, blobs = {}) {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    assert.ok(isMirrorMetadata(args), `the owner's read-only transport allows ${args.join(" ")}`);
    if (args[0] === "ls-tree") {
      const entries = tree[args[2]];
      if (!entries) return { status: 128, stdout: "", stderr: "fatal: not a tree object" };
      return { status: 0, stdout: entries.map(([mode, type, oid, name]) => `${mode} ${type} ${oid}\t${name}\0`).join("") };
    }
    const blob = blobs[args[2]];
    if (blob === undefined) return { status: 128, stdout: "", stderr: "fatal: missing blob" };
    if (args[1] === "-s") return { status: 0, stdout: `${typeof blob === "number" ? blob : Buffer.byteLength(blob)}\n` };
    return { status: 0, stdout: blob };
  };
  return { run, calls };
}

test("upstreamSource reads only a regular blob at the commit, through the parent tree", () => {
  const big = "3".repeat(40);
  const mirror = fakeMirror(
    {
      [`${SHA_B}:apps/server`]: [
        ["100644", "blob", OID, "Service.ts"],
        ["100755", "blob", "e".repeat(40), "run.sh"],
        ["040000", "tree", "f".repeat(40), "src"],
        ["160000", "commit", "1".repeat(40), "vendored"],
        ["120000", "blob", "2".repeat(40), "link.ts"],
        ["100644", "blob", big, "huge.json"],
        ["100644", "blob", "4".repeat(40), "unfetched.ts"],
      ],
      [SHA_B]: [["100644", "blob", OID, "package.json"]],
    },
    { [OID]: "export {};\n", ["e".repeat(40)]: "echo\n", [big]: MAX_SOURCE_BYTES + 1 },
  );
  const read = (file) => upstreamSource(SHA_B, file, { run: mirror.run });
  assert.equal(read("apps/server/Service.ts"), "export {};\n");
  assert.deepEqual(mirror.calls.slice(0, 3), [["ls-tree", "-z", `${SHA_B}:apps/server`], ["cat-file", "-s", OID], ["cat-file", "blob", OID]]);
  assert.equal(read("apps/server/run.sh"), "echo\n");
  assert.equal(read("package.json"), "export {};\n");
  assert.deepEqual(mirror.calls.at(-3), ["ls-tree", "-z", SHA_B], "a top-level file lists the commit's own tree");

  assert.throws(() => read("apps/server/src"), /is a folder/);
  assert.throws(() => read("apps/server/vendored"), /is a submodule/);
  assert.throws(() => read("apps/server/link.ts"), /is a symlink/);
  assert.throws(() => read("apps/server/huge.json"), /reads files up to/);
  assert.throws(() => read("apps/server/unfetched.ts"), /may not be fetched here/);
  assert.throws(() => read("apps/server/Missing.ts"), /isn't a file in upstream/);
  assert.throws(() => read("apps/nowhere/x.ts"), /isn't a file in upstream/);

  const before = mirror.calls.length;
  assert.throws(() => read("../outside"), /invalid upstream path/);
  assert.throws(() => read("/abs/path"), /invalid upstream path/);
  assert.throws(() => read("a\0b"), /invalid upstream path/);
  assert.throws(() => upstreamSource("HEAD", "package.json", { run: mirror.run }), /invalid upstream commit/);
  assert.equal(mirror.calls.length, before, "nothing reaches git for a bad request");
});

test("upstreamSource fails closed on a killed, unspawned or odd git", () => {
  const listing = { status: 0, stdout: `100644 blob ${OID}\tpackage.json\0` };
  const reader = (size, blob) => (args) => (args[0] === "ls-tree" ? listing : args[1] === "-s" ? size : blob);
  const good = { status: 0, stdout: "5\n" };
  const read = (run) => upstreamSource(SHA_B, "package.json", { run });
  assert.equal(read(reader(good, { status: 0, stdout: "hello" })), "hello");
  for (const size of [{ status: null, signal: "SIGTERM", stdout: "5\n" }, { status: 0, error: new Error("ENOENT"), stdout: "5\n" }, { status: 0, stdout: "-\n" }, { status: 0, stdout: "1e3\n" }, { status: 0, stdout: "" }]) {
    assert.throws(() => read(reader(size, { status: 0, stdout: "hello" })), /may not be fetched here/, JSON.stringify(size));
  }
  assert.throws(() => read(reader(good, { status: null, signal: "SIGTERM", stdout: "hel" })), /may not be fetched here/);
  assert.throws(() => read(() => ({ status: 0, signal: "SIGTERM", stdout: listing.stdout })), /isn't a file in upstream/);
});

test("the owner's mirror transport allows only the source reads' exact forms", () => {
  for (const args of [
    ["ls-tree", "-z", SHA_B],
    ["ls-tree", "-z", `${SHA_B}:apps/server/src`],
    ["cat-file", "-s", OID],
    ["cat-file", "blob", OID],
  ]) {
    assert.equal(isMirrorMetadata(args), true, args.join(" "));
  }
  for (const args of [
    ["ls-tree", "-z", "-l", SHA_B],
    ["ls-tree", SHA_B],
    ["ls-tree", "-z", "HEAD"],
    ["ls-tree", "-z", `${SHA_B}:../x`],
    ["ls-tree", "-z", `${SHA_B}:/etc`],
    ["ls-tree", "-z", `${SHA_B}:`],
    ["ls-tree", "-z", "-r", SHA_B],
    ["cat-file", "blob", "HEAD:package.json"],
    ["cat-file", "-p", OID],
    ["cat-file", "--batch", OID],
    ["cat-file", "blob", OID, "--textconv"],
    ["show", `${SHA_B}:package.json`],
  ]) {
    assert.equal(isMirrorMetadata(args), false, args.join(" "));
  }
});

test("an L3 source read is capped, sliced, sanitized and labeled tainted", () => {
  const capsule = capsuleFor("typecheck_drift");
  const source = "line\u202e one\n" + "x".repeat(100_000);
  const full = projectCapsule(capsule, { level: "L3", filePath: "apps/server/Service.ts", source });
  assert.equal(full.guest.tainted, true);
  assert.equal(full.guest.kind, "source");
  assert.equal(full.guest.file, "apps/server/Service.ts");
  assert.equal(full.guest.bytes, GUEST_BYTE_CAPS.L3);
  assert.equal(full.guest.truncated, true);
  assert.ok(full.guest.content.startsWith("line one\n"), "bidi controls stripped");

  const slice = projectCapsule(capsule, { level: "L3", filePath: "apps/server/Service.ts", source, offset: 5, length: 3 });
  assert.equal(slice.guest.content, "one", "offsets count the sanitized text");
  assert.equal(slice.guest.offset, 5);
  assert.ok(slice.guest.bytes <= 3);
  assert.equal(projectCapsule(capsule, { level: "L3", filePath: "a.ts", source: "abcdef", offset: 2, length: 3 }).guest.content, "cde");

  // CRLF and controls are normalized before counting, so a whole read isn't
  // "truncated", and consecutive slices rebuild the text.
  const crlf = "one\r\ntwo\u202e\r\nthree\n";
  const whole = projectCapsule(capsule, { level: "L3", filePath: "a.ts", source: crlf });
  assert.equal(whole.guest.content, "one\ntwo\nthree\n");
  assert.equal(whole.guest.totalChars, whole.guest.content.length);
  assert.equal(whole.guest.truncated, false);
  let rebuilt = "";
  for (let offset = 0, page; offset < whole.guest.totalChars; offset += page.guest.content.length) {
    page = projectCapsule(capsule, { level: "L3", filePath: "a.ts", source: crlf, offset, length: 4 });
    rebuilt += page.guest.content;
  }
  assert.equal(rebuilt, whole.guest.content);
  const none = projectCapsule(capsule, { level: "L3", filePath: "a.ts", source: crlf, length: 0 });
  assert.equal(none.guest.content, "", "an explicit --length 0 returns nothing");
  assert.equal(none.guest.truncated, true);

  // Without --source, L3 still only serves the capsule's own diffs.
  assert.throws(() => projectCapsule(capsule, { level: "L3", filePath: "apps/server/Service.ts" }), /--source reads any upstream file/);
});

test("an L3 --length too small for the next character is an error, not an empty page", () => {
  const capsule = capsuleFor("typecheck_drift");
  const page = (source, length, offset = 0) => projectCapsule(capsule, { level: "L3", filePath: "a.ts", source, offset, length });
  assert.throws(() => page("étoile", 1), /--length 1 is too small for the character at offset 0, which takes 2 bytes/);
  assert.throws(() => page("🚀 go", 3), /which takes 4 bytes/);
  assert.equal(page("🚀 go", 4).guest.content, "🚀");
  assert.equal(page("🚀 go", 4, 2).guest.content, " go");
  assert.equal(page("étoile", 0).guest.content, "", "an explicit 0 still returns nothing");
  assert.equal(page("étoile", 1, 6).guest.content, "", "past the end is empty, not an error");
});
