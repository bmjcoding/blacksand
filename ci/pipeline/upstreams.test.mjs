// The upstream table (ci/upstreams.json): every row's pin resolves in this repository, and a pin that no longer
// does fails the table.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { PROVIDER_PACKAGES } from "../../tooling/blacksand-t3/lib/pin.mjs";
import { ROOT, readUpstreams, resolvePin } from "./upstreams.mjs";

test("every row's pin resolves to a version, but a provider pin before the owner's first, which names one the verifiers accept", () => {
  const rows = readUpstreams();
  assert.ok(rows.length >= 15);
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, "tooling/blacksand-t3/pin.json"), "utf8"));
  for (const row of rows) {
    if (row.pin.awaiting && !Object.hasOwn(pin.providers ?? {}, row.pin.json.slice("providers.".length))) {
      // The provider lane's rollout (docs/updates/provider-updates.md): the section's first pin is the owner's, once every machine reads it.
      assert.equal(resolvePin(row.pin), null, row.name);
      assert.ok(PROVIDER_PACKAGES.includes(row.pin.json.slice("providers.".length)), row.name);
      assert.equal(row.moves, "signer", row.name);
      continue;
    }
    assert.match(resolvePin(row.pin), /^v?[0-9{]|^rust-v[0-9]/, row.name);
  }
  // Every provider CLI a pin may name has its row, moved by the signer.
  assert.deepEqual(rows.filter((r) => r.pin.json?.startsWith("providers.")).map((r) => r.pin.json.slice("providers.".length)).sort(), [...PROVIDER_PACKAGES].sort());
  assert.equal(resolvePin(rows.find((r) => r.name === "t3-nightly").pin), JSON.parse(fs.readFileSync(path.join(ROOT, "tooling/blacksand-t3/pin.json"), "utf8")).channels.nightly.ref);
});

test("a row whose pin no longer resolves fails the table", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-upstreams-"));
  try {
    fs.mkdirSync(path.join(root, "ci"), { recursive: true });
    const rows = readUpstreams();
    // A copy of the repository's files, with one pin gone: the version line removed from pnpm.mjs.
    for (const row of rows) {
      fs.mkdirSync(path.dirname(path.join(root, row.pin.file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, row.pin.file), path.join(root, row.pin.file));
    }
    const pnpm = path.join(root, "tooling/blacksand-t3/lib/pnpm.mjs");
    fs.writeFileSync(pnpm, fs.readFileSync(pnpm, "utf8").replace(/^export const PNPM_VERSION = .*$/m, ""));
    const broken = rows.filter((r) => {
      try {
        resolvePin(r.pin, root);
        return false;
      } catch {
        return true;
      }
    });
    assert.deepEqual(broken.map((r) => r.name), ["pnpm"]);
    assert.throws(() => resolvePin({ file: "no/such/file", json: "a" }, root), /doesn't exist/);
    assert.throws(() => resolvePin({ file: "tooling/blacksand-t3/pin.json", json: "deviceTools", prefix: "gone@" }, root), /names nothing/);
    // The owner pins providers one at a time (docs/updates/provider-updates.md): with Codex's first pin, Codex
    // resolves, and every provider still awaiting its first pin is null, not a broken table.
    const pinFile = path.join(root, "tooling/blacksand-t3/pin.json");
    fs.writeFileSync(pinFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(pinFile, "utf8")), providers: { "@openai/codex": "0.50.0" } }));
    const providerRows = rows.filter((r) => r.pin.json?.startsWith("providers."));
    const resolved = Object.fromEntries(providerRows.map((r) => [r.name, resolvePin(r.pin, root)]));
    assert.equal(resolved.codex, "0.50.0");
    assert.deepEqual(Object.entries(resolved).filter(([name]) => name !== "codex").map(([, value]) => value), [null, null, null, null, null]);
    // A pinned entry still has to name something: an empty version isn't one.
    fs.writeFileSync(pinFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(pinFile, "utf8")), providers: { "@openai/codex": "" } }));
    assert.throws(() => resolvePin({ file: "tooling/blacksand-t3/pin.json", json: "providers.@openai/codex", awaiting: "the owner" }, root), /names nothing/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the table refuses a row it can't use", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-upstreams-"));
  try {
    fs.mkdirSync(path.join(root, "ci"));
    const write = (rows) => fs.writeFileSync(path.join(root, "ci", "upstreams.json"), JSON.stringify({ version: 1, upstreams: rows }));
    const row = { name: "x", releases: { kind: "npm", where: "x" }, pin: { file: "f", json: "a" }, moves: "owner", installs: "y" };
    write([row, row]);
    assert.throws(() => readUpstreams(root), /unique/);
    write([{ ...row, moves: "anyone" }]);
    assert.throws(() => readUpstreams(root), /moves is one of/);
    write([{ ...row, pin: null }]);
    assert.throws(() => readUpstreams(root), /a pin is/);
    // No server moves an upstream by itself any more (the provider lane).
    write([{ ...row, moves: "server" }]);
    assert.throws(() => readUpstreams(root), /moves is one of signer, owner/);
    write([{ ...row, pin: { file: "f", json: "a", awaiting: "the owner" } }]);
    assert.throws(() => readUpstreams(root), /only a provider pin may be awaiting/);
    write([{ ...row, pin: { file: "f", json: "a", regex: "b" } }]);
    assert.throws(() => readUpstreams(root), /a pin is/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
