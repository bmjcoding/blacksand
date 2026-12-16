// Git custody, the built choice (addendum §4 "[U] GitHub App custody"): on-demand App minting, the reply checks, the cache, the
// generation fence and the private store.
// Breaks if: a reply naming another repository, another permission, an extra permission or an out-of-range expiry is used; two
// concurrent requests mint twice; a result minted before a deletion is used after it; a 401 leaves the label active; key material
// appears in a view or event; the store file is wider than 0600.

import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AppMintCustody, TOKEN_MAX_S, checkMintReply, type CustodyEvent, type GitApp, type GitRepository, type MintPost } from "../src/git-custody.ts";
import { Refusal } from "../src/http.ts";

const T0 = Date.UTC(2026, 11, 13, 12);
const REPO: GitRepository = { key: "gh/team/demo", id: 17, fullName: "team/demo", label: "pilot" };
const APP: GitApp = { appId: 21, installationId: 42, apiOrigin: "https://api.forge.example", refreshLeadSeconds: 60 };
const RSA_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pem = () => RSA_PEM;
const reply = (o: Record<string, unknown> = {}) => ({ token: "ghs_minted0001", expires_at: new Date(T0 + 3600_000).toISOString(), permissions: { contents: "read", metadata: "read" }, repositories: [{ id: 17, full_name: "team/demo" }], ...o });
const needsOwner = (e: unknown) => e instanceof Refusal && e.status === 503 && e.code === "credential_needs_owner";

function setup(post: MintPost, now = () => T0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-custody-"));
  fs.chmodSync(dir, 0o700);
  const events: CustodyEvent[] = [];
  const make = () => new AppMintCustody({ dir, apps: new Map([["pilot", APP]]), post, now, audit: (e) => events.push(e) });
  return { dir, events, custody: make(), make };
}
const live = { signal: new AbortController().signal, live: () => {} };

test("a mint reply is used only for the one repository, the exact permission plus metadata:read, and an expiry within the hour", () => {
  const ok = checkMintReply(reply(), REPO, "read", T0, 60);
  assert.equal(typeof ok === "object" && ok.token, "ghs_minted0001");
  for (const [bad, why] of [
    [reply({ repositories: [{ id: 18, full_name: "team/demo" }] }), /exactly the one repository/],
    [reply({ repositories: [{ id: 17, full_name: "team/other" }] }), /reviewed repository/],
    [reply({ repositories: [{ id: 17, full_name: "team/demo" }, { id: 18, full_name: "x/y" }] }), /exactly the one repository/],
    [reply({ permissions: { contents: "write", metadata: "read" } }), /exactly the ones asked/],
    [reply({ permissions: { contents: "read", metadata: "read", pull_requests: "write" } }), /exactly the ones asked/],
    [reply({ permissions: { contents: "read" } }), /exactly the ones asked/],
    [reply({ expires_at: new Date(T0 + (TOKEN_MAX_S + 1) * 1000).toISOString() }), /within the next hour/],
    [reply({ expires_at: new Date(T0 + 59_000).toISOString() }), /within the next hour/],
    [reply({ token: "has space" }), /usable token/],
  ] as const) assert.match(String(checkMintReply(bad, REPO, "read", T0, 60)), why);
  // 60 s skew headroom: GitHub's hour by a clock ahead of ours still passes.
  assert.equal(typeof checkMintReply(reply({ expires_at: new Date(T0 + 3650_000).toISOString() }), REPO, "read", T0, 60), "object");
});

test("on-demand mint: one signed POST for exactly the repository and permission, shared by concurrent requests, cached until expiry minus lead", async () => {
  const key = pem();
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let now = T0;
  const { custody, events } = setup(async (url, headers, body) => {
    calls.push({ url: url.href, headers, body });
    await gate;
    return { status: 201, body: Buffer.from(JSON.stringify(reply())) };
  }, () => now);
  await assert.rejects(custody.token(REPO, "read", live), needsOwner);
  custody.import("pilot", { privateKeyPem: key });
  const a = custody.token(REPO, "read", live);
  const b = custody.token(REPO, "read", live);
  release();
  assert.deepEqual(await Promise.all([a, b]), ["ghs_minted0001", "ghs_minted0001"]);
  assert.equal(calls.length, 1, "one mint for two concurrent requests");
  assert.equal(calls[0]!.url, "https://api.forge.example/app/installations/42/access_tokens");
  assert.deepEqual(JSON.parse(calls[0]!.body), { repository_ids: [17], permissions: { contents: "read" } });
  const [h, c, s] = calls[0]!.headers.authorization!.slice(7).split(".");
  assert.ok(verify("sha256", Buffer.from(`${h}.${c}`), (await import("node:crypto")).createPublicKey(key), Buffer.from(s!, "base64url")), "RS256 by the imported key");
  assert.equal(JSON.parse(Buffer.from(c!, "base64url").toString()).iss, 21);
  assert.equal(await custody.token(REPO, "read", live), "ghs_minted0001");
  assert.equal(calls.length, 1, "cached");
  now = T0 + 3600_000 - 59_000; // inside the lead: a new mint
  await assert.rejects(custody.token(REPO, "read", live), needsOwner, "the stub's reply is now expired-out-of-range");
  assert.equal(calls.length, 2);
  assert.deepEqual(custody.list()[0]!.cached, []);
  assert.ok(events.every((e) => !JSON.stringify(e).includes("ghs_") && !JSON.stringify(e).includes("PRIVATE")));
  assert.deepEqual(events.map((e) => [e.event, e.result]), [["import", "ok"], ["mint", "ok"], ["mint", "refused"]]);
});

test("a deletion during a mint discards its result; a 401 marks the label needs-owner; the store is 0600 and survives restart", async () => {
  let release!: () => void;
  let status = 201;
  const { custody, dir, make } = setup(async () => {
    await new Promise<void>((r) => (release = r));
    return { status, body: Buffer.from(JSON.stringify(reply())) };
  });
  custody.import("pilot", { privateKeyPem: pem() });
  const pending = custody.token(REPO, "read", live);
  await new Promise((r) => setImmediate(r));
  custody.delete("pilot");
  release();
  await assert.rejects(pending, needsOwner);
  assert.equal(custody.list()[0]!.state, "missing");
  assert.equal(fs.statSync(path.join(dir, "pilot.json")).mode & 0o777, 0o600);
  custody.import("pilot", { privateKeyPem: pem() });
  status = 401;
  const p2 = custody.token(REPO, "read", live);
  await new Promise((r) => setImmediate(r));
  release();
  await assert.rejects(p2, needsOwner);
  assert.equal(custody.list()[0]!.state, "needs-owner");
  assert.equal(JSON.stringify(custody.list()).includes("PRIVATE"), false);
  // A restart reads the store: generation kept (import, delete, import = 3), key active again until the next 401.
  const again = make();
  assert.deepEqual(again.list()[0], { label: "pilot", generation: 3, state: "active", cached: [] });
  assert.throws(() => again.import("pilot", { privateKeyPem: "not a key" }), (e) => e instanceof Refusal && e.code === "invalid_request");
  assert.throws(() => again.import("pilot", { privateKeyPem: pem(), extra: 1 }), (e) => e instanceof Refusal && e.code === "invalid_request");
  assert.throws(() => again.import("other", { privateKeyPem: pem() }), (e) => e instanceof Refusal && e.code === "not_found");
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  assert.throws(() => again.import("pilot", { privateKeyPem: ec }), (e) => e instanceof Refusal && e.code === "invalid_request", "RSA only");
});

// R1-9 N13: an import that cannot be audited stores nothing and activates nothing; a label marked needs-owner serves no cached
// token; a re-import drops the old generation's cache.
test("R1-9 N13 import is audited before the key is stored; needs-owner is checked before the cache", async () => {
  let failAudit = false;
  let status = 201;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-custody-"));
  fs.chmodSync(dir, 0o700);
  const custody = new AppMintCustody({
    dir, apps: new Map([["pilot", APP]]), now: () => T0,
    post: async () => ({ status, body: Buffer.from(JSON.stringify(reply())) }),
    audit: () => {
      if (failAudit) throw new Error("records down");
    },
  });
  failAudit = true;
  assert.throws(() => custody.import("pilot", { privateKeyPem: pem() }), (e) => e instanceof Refusal && e.code === "records_unavailable");
  assert.equal(fs.existsSync(path.join(dir, "pilot.json")), false, "nothing stored");
  assert.equal(custody.list()[0]!.state, "missing");
  failAudit = false;
  custody.import("pilot", { privateKeyPem: pem() });
  assert.equal(await custody.token(REPO, "read", live), "ghs_minted0001");
  // A 401 on another permission marks the label needs-owner: the cached read token is no longer served.
  status = 401;
  await assert.rejects(custody.token(REPO, "write", live), needsOwner);
  await assert.rejects(custody.token(REPO, "read", live), needsOwner, "needs-owner wins over the cache");
  status = 201;
  custody.import("pilot", { privateKeyPem: pem() });
  assert.deepEqual(custody.list()[0]!.cached, [], "the old generation's cache is dropped on re-import");
});
