// node --test test/: hourly self-update (lib/selfupdate.mjs), end to end, in
// throwaway repositories signed with throwaway SSH keys. Self-update walks the
// --first-parent chain on origin/main and requires every first-parent commit to
// carry a valid SSH signature from .allowed_signers. Nothing touches this clone
// or ~/.ssh. (test/commit-trust.deep.test.mjs: shared history verification;
// test/git-isolation.deep.test.mjs: where main is fetched from.)
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { fixture, forgeSigned, run } from "./trust-fixtures.mjs";

const { principalsOf, signatureKind } = await import("../lib/selfupdate.mjs");

test("signature kinds and allowed-signers principals are read exactly", () => {
  assert.equal(signatureKind("tree x\ngpgsig -----BEGIN SSH SIGNATURE-----\n a\n -----END SSH SIGNATURE-----\n\nmsg"), "ssh");
  assert.equal(signatureKind("tree x\ngpgsig -----BEGIN PGP SIGNATURE-----\n a\n\nmsg"), "openpgp");
  assert.equal(signatureKind("tree x\ngpgsig -----BEGIN SIGNED MESSAGE-----\n a\n\nmsg"), "x509");
  assert.equal(signatureKind("tree x\n\ngpgsig -----BEGIN SSH SIGNATURE----- in the message"), null);
  assert.equal(signatureKind("tree x\ngpgsig -----BEGIN SSH SIGNATURE-----\ngpgsig-sha256 -----BEGIN SSH SIGNATURE-----\n\n"), "unknown");
  assert.deepEqual([...principalsOf('# c\na@x,b@y namespaces="git" ssh-ed25519 AAAA\n"c d" ssh-ed25519 BBBB\n')], ["a@x", "b@y", "c d"]);
});

test("an owner-signed commit fast-forwards to exactly the verified commit", async () => {
  const f = fixture();
  const tip = f.commit(f.owner, { "lib/rules.mjs": "// a rule fix\n" }, "rule fix");
  assert.equal(await f.update(), "updated");
  assert.equal(f.head(), tip);
  assert.match(f.logs.at(-1), /self-updated blacksand-t3 to/);
  assert.equal(await f.update(), "skipped", "nothing new");
});

test("Option A: a PR branch signed by a day-to-day key fast-forwards when merged with an owner-signed --no-ff commit", async () => {
  const f = fixture();
  const base = f.head();
  const prTip = f.commit(f.dayKey, { "lib/rules.mjs": "// PR change\n" }, "PR commit signed by 1Password key");
  const prTree = run(f.origin, ["rev-parse", "HEAD^{tree}"]);
  run(f.origin, ["reset", "-q", "--hard", base]);
  const mergeTip = f.merge([base, prTip], prTree, f.owner);
  assert.equal(await f.update(), "updated");
  assert.equal(f.head(), mergeTip);
  assert.match(f.logs.at(-1), /1 signed commit\(s\)/);
});

test("unsigned, unknown-key, OpenPGP and X.509 commits on main are refused", async () => {
  for (const make of [
    (f) => f.commit(null, { "lib/x.mjs": "evil\n" }, "unsigned"),
    (f) => f.commit(f.stranger, { "lib/x.mjs": "evil\n" }, "stranger"),
    (f) => f.commit(f.dayKey, { "lib/x.mjs": "daykey directly on main\n" }, "daykey on main"),
    (f) => forgeSigned(f, "PGP SIGNATURE"),
    (f) => forgeSigned(f, "SIGNED MESSAGE"),
  ]) {
    const f = fixture();
    const before = f.head();
    make(f);
    assert.equal(await f.update(), "refused");
    assert.equal(f.head(), before);
    assert.match(f.logs.at(-1), /isn't signed|not an SSH key|isn't signed by a key/);
  }
});

test("a rewritten origin (or off-first-parent merge) and a dirty clone are left alone", async () => {
  const f = fixture();
  const before = f.head();
  run(f.origin, ["commit", "-q", "--amend", "--no-gpg-sign", "-m", "rewritten"]);
  assert.equal(await f.update(), "refused");
  assert.match(f.logs.at(-1), /doesn't advance main's first-parent history/);
  fs.writeFileSync(path.join(f.clone, "README.md"), "local edit\n");
  assert.equal(await f.update(), "skipped");
  assert.equal(f.head(), before);
});
