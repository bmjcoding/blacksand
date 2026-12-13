// Grant custody without a refresh (spec §4.1, §4.2, §4.3 User-Agent rule, §7.2(c), §10 "zero idle vendor traffic"): one private
// file per grant, import validation per kind, quarantine until the erasure proof, generations that never repeat, suspension that
// keeps its prior state, and a User-Agent taken only from strings the owner signed.
// Breaks if: an upload is stored or answered beyond its needed fields, a foreign or ambiguous credential imports, a pending grant
// dispatches, a re-import reuses a generation, resume loosens past the kept state, or anything calls a vendor while idle.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";

import type { RefreshTransport } from "../src/grants.ts";
import { Refusal } from "../src/http.ts";
import { type ParsedRecord, RecordsUnavailable } from "../src/records.ts";
import { ERASURE, GROK_CLIENT, GROK_ISSUER, QUALIFIED_UA, StubVendor, T0, codexAuthJson, grantHarness, stubRefresh } from "./stub-vendor.ts";

const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
/** A transport for tests that must make no vendor call: any call fails the test. */
const noVendor: RefreshTransport = async () => assert.fail("no vendor call expected");
const refuses = (fn: () => unknown, status: number, code: string): void =>
  assert.throws(fn, (e: unknown) => e instanceof Refusal && e.status === status && e.code === code);
const SETUP = "sk-ant-oat01-" + "a".repeat(40);
const CREDIT = "sk-ant-api03-" + "b".repeat(40);
const lease = { recheck: () => {}, signal: new AbortController().signal, userAgent: () => QUALIFIED_UA };

test("an imported grant is one 0600 file under the 0700 grants directory, holding only the needed fields", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  const answer = store.import("openai", "main", codexAuthJson(T0 / 1000 + 3600));
  assert.deepEqual(answer, { generation: 1, state: "pending" }); // the answer never reflects the upload
  const file = path.join(h.dir, "grants", "openai--main.json");
  assert.deepEqual(fs.readdirSync(path.join(h.dir, "grants")), ["openai--main.json"]); // no temp file, no backup
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(h.dir, "grants")).mode & 0o777, 0o700);
  }
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /owner@example\.com|id_token|last_refresh|Owner/); // ID token and profile discarded
  const g = JSON.parse(text);
  assert.equal(g.kind, "chatgpt");
  assert.equal(g.state, "pending");
  assert.match(g.binding, /^[0-9a-f]{64}$/);
  assert.equal(g.secrets.accountId, "acct-0001");
  assert.equal(g.expiresAt, iso(T0 + 3600_000));
  // Records carry fixed facts only: no secret, no account ID.
  assert.doesNotMatch(JSON.stringify(h.lines), /acct-0001|rt-codex|eyJ/);
  assert.deepEqual(h.lines.map((l) => `${l.kind}/${l.event}/${l.action}`), ["credential/accept/import", "credential/end/import"]);
});

test("import refuses each kind's wrong, foreign or ambiguous material before any network use", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  const bad = (provider: Parameters<typeof store.import>[0], label: string, material: unknown): void => refuses(() => store.import(provider, label, material), 400, "invalid_request");
  const year = iso(T0 + 300 * DAY);
  // setup: only a Claude setup token, with a future expiry within the year.
  bad("anthropic", "ultra-a", { token: CREDIT, expiresAt: year });
  bad("anthropic", "ultra-a", { token: "sk-proj-" + "c".repeat(40), expiresAt: year });
  bad("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 - 1) });
  bad("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 500 * DAY) });
  bad("anthropic", "ultra-a", { token: SETUP, expiresAt: year, baseUrl: "https://elsewhere.example" }); // no destination from an upload
  bad("anthropic", "ultra-a", { token: "sk-ant-oat01-abc def ghi jkl", expiresAt: year }); // guard bound: printable, no spaces
  // credit: only a workspace API key.
  bad("anthropic", "credits", { apiKey: SETUP });
  bad("anthropic", "credits", { apiKey: "sk-svcacct-" + "d".repeat(40) });
  // chatgpt: issuer and client must be the policy's registration; an API key beside the login is ambiguous.
  bad("openai", "main", codexAuthJson(T0 / 1000 + 3600, { claims: { iss: "https://issuer.example" } }));
  bad("openai", "main", codexAuthJson(T0 / 1000 + 3600, { claims: { client_id: "app_other" } }));
  bad("openai", "main", { ...codexAuthJson(T0 / 1000 + 3600), OPENAI_API_KEY: "sk-proj-" + "e".repeat(40) });
  bad("openai", "main", { ...codexAuthJson(T0 / 1000 + 3600), extra: true });
  const mismatch = codexAuthJson(T0 / 1000 + 3600);
  mismatch.tokens.account_id = "acct-other";
  bad("openai", "main", mismatch);
  // grok-session: issuer/client binding.
  const grok = { access_token: "grok-access-000000000001", refresh_token: "grok-refresh-00000000001", expires_at: iso(T0 + 3600_000), issuer: GROK_ISSUER, client_id: GROK_CLIENT };
  bad("grok", "main", { ...grok, issuer: "https://issuer.example" });
  bad("grok", "main", { ...grok, client_id: "other" });
  bad("grok", "main", { ...grok, access_token: "xai-" + "f".repeat(40) });
  // muse: the owner states it is the onboarding subscription key.
  bad("meta", "main", { key: "muse-key-000000000000001", source: "dashboard" });
  bad("meta", "main", { key: "sk-ant-api03-" + "g".repeat(40), source: "onboarding" });
  // agy: the token file's exact shape.
  const agy = { token: { access_token: "ya29.access-0000000001", token_type: "Bearer", refresh_token: "1//refresh-000000000001", expiry: "2026-12-12T01:00:00.123456789-08:00" }, auth_method: "consumer" };
  bad("antigravity", "main", { ...agy, token: { ...agy.token, token_type: "MAC" } });
  bad("antigravity", "main", { ...agy, token: { ...agy.token, client_secret: "x" } });
  refuses(() => store.import("openai", "unlisted", codexAuthJson(T0 / 1000 + 3600)), 404, "not_found");
  assert.equal(fs.readdirSync(path.join(h.dir, "grants")).length, 0);
  assert.equal(h.lines.length, 0);
  // And each genuine shape imports.
  for (const [p, l, m] of [
    ["anthropic", "ultra-a", { token: SETUP, expiresAt: year }], ["anthropic", "credits", { apiKey: CREDIT }], ["openai", "main", codexAuthJson(T0 / 1000 + 3600)],
    ["grok", "main", grok], ["meta", "main", { key: "muse-key-000000000000001", source: "onboarding" }], ["antigravity", "main", agy],
  ] as const) assert.equal(store.import(p, l, m).state, "pending");
  const agyEntry = store.catalogue().find((c) => c.provider === "antigravity")!;
  assert.equal(agyEntry.expiresAt, "2026-12-12T09:00:00.123Z");
  refuses(() => store.import("anthropic", "credits", { apiKey: CREDIT }), 400, "invalid_request"); // held: delete first
});

test("a pending grant never dispatches; activation needs every erasure fact and a past check time", async () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  assert.equal(store.usable("anthropic", "ultra-a"), false);
  assert.equal(store.currentWithoutRefresh("anthropic", "ultra-a"), null);
  await assert.rejects(store.acquire("anthropic", "ultra-a", lease), (e: unknown) => e instanceof Refusal && e.status === 503 && e.code === "credential_needs_owner");
  const now = iso(T0);
  refuses(() => store.activate("anthropic", "ultra-a", { ...ERASURE(now), keyringEntriesAbsent: false }), 400, "invalid_request");
  const { keyringEntriesAbsent: _, ...missing } = ERASURE(now);
  refuses(() => store.activate("anthropic", "ultra-a", missing), 400, "invalid_request");
  refuses(() => store.activate("anthropic", "ultra-a", ERASURE(iso(T0 + 60_000))), 400, "invalid_request");
  assert.deepEqual(store.activate("anthropic", "ultra-a", ERASURE(now)), { generation: 2, state: "active" });
  const got = await store.acquire("anthropic", "ultra-a", lease);
  assert.deepEqual({ bearer: got.bearer, generation: got.generation, secrets: got.secrets }, { bearer: SETUP, generation: 2, secrets: [SETUP] });
  const accept = h.lines.find((l) => l.action === "activate" && l.event === "accept")!;
  assert.equal(accept.checkedAt, now); // the erasure check is recorded
});

test("delete keeps only a tombstone generation; a re-import gets a new one and a restart keeps them", () => {
  const h = grantHarness(noVendor);
  let store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  store.activate("anthropic", "ultra-a", ERASURE(iso(T0)));
  store.remove("anthropic", "ultra-a");
  const file = path.join(h.dir, "grants", "anthropic--ultra-a.json");
  const tomb = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual({ state: tomb.state, generation: tomb.generation, secrets: tomb.secrets }, { state: "deleted", generation: 3, secrets: null });
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /sk-ant/);
  refuses(() => store.remove("anthropic", "ultra-a"), 404, "not_found");
  store = h.open(); // restart
  assert.equal(store.catalogue().find((c) => c.label === "ultra-a")!.state, "deleted");
  assert.deepEqual(store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) }), { generation: 4, state: "pending" });
});

test("suspend keeps the prior state and resume restores exactly it; a vendor refusal applies only to the generation used", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  store.suspend("anthropic", "ultra-a");
  store.resume("anthropic", "ultra-a");
  assert.equal(store.catalogue().find((c) => c.label === "ultra-a")!.state, "pending"); // a suspended import resumes still quarantined
  store.activate("anthropic", "ultra-a", ERASURE(iso(T0)));
  store.suspend("anthropic", "ultra-a");
  assert.equal(store.usable("anthropic", "ultra-a"), false);
  const reopened = h.open();
  assert.equal(reopened.catalogue().find((c) => c.label === "ultra-a")!.state, "suspended");
  reopened.resume("anthropic", "ultra-a");
  assert.equal(reopened.usable("anthropic", "ultra-a"), true);
  refuses(() => reopened.resume("anthropic", "ultra-a"), 400, "invalid_request");
  const generation = reopened.catalogue().find((c) => c.label === "ultra-a")!.generation;
  reopened.vendorRefused("anthropic", "ultra-a", generation - 1); // stale: ignored
  assert.equal(reopened.usable("anthropic", "ultra-a"), true);
  reopened.vendorRefused("anthropic", "ultra-a", generation);
  assert.equal(reopened.catalogue().find((c) => c.label === "ultra-a")!.state, "vendor-refused");
  assert.equal(reopened.usable("anthropic", "ultra-a"), false);
});

test("an expired setup token is shown needing a sign-in and never goes out", async () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + DAY) });
  store.activate("anthropic", "ultra-a", ERASURE(iso(T0)));
  h.clock.t = T0 + DAY;
  assert.equal(store.catalogue().find((c) => c.label === "ultra-a")!.state, "needs-sign-in");
  assert.equal(store.usable("anthropic", "ultra-a"), false);
  assert.equal(store.currentWithoutRefresh("anthropic", "ultra-a"), null);
  await assert.rejects(store.acquire("anthropic", "ultra-a", lease), (e: unknown) => e instanceof Refusal && e.code === "credential_needs_owner");
});

test("a failed write leaves the stricter state: loosening is not published, tightening holds in memory", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  h.faults.open = true; // clean failure: the file is untouched
  refuses(() => store.activate("anthropic", "ultra-a", ERASURE(iso(T0))), 503, "state_unavailable");
  assert.equal(store.catalogue().find((c) => c.label === "ultra-a")!.state, "pending");
  const activated = store.activate("anthropic", "ultra-a", ERASURE(iso(T0)));
  assert.equal(activated.generation, 3); // the failed attempt's generation is never reused
  h.faults.open = true;
  refuses(() => store.suspend("anthropic", "ultra-a"), 503, "state_unavailable");
  assert.equal(store.usable("anthropic", "ultra-a"), false); // suspended in memory all the same
  h.records.fail = true; // a loosening whose accept line cannot commit changes nothing
  assert.throws(() => store.resume("anthropic", "ultra-a"), RecordsUnavailable);
  assert.equal(store.catalogue().find((c) => c.label === "ultra-a")!.state, "suspended");
});

// Protects: S §8.1 "On uncertain rename … block service until owner recovery". Breaks if: an uncertain loosening leaves the
// store serving, or a later loosening is allowed before the owner recovers.
test("an uncertain loosening blocks the store until owner recovery", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  h.faults.rename = true; // uncertain: the file may hold either
  refuses(() => store.activate("anthropic", "ultra-a", ERASURE(iso(T0))), 503, "state_unavailable");
  assert.equal(store.usable("anthropic", "ultra-a"), false);
  assert.equal(store.blocked, true);
  h.faults.rename = false;
  refuses(() => store.activate("anthropic", "ultra-a", ERASURE(iso(T0))), 503, "state_unavailable");
});

test("startup refuses a grant file that is not exactly the store's own", () => {
  const h = grantHarness(noVendor);
  h.open().import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  const file = path.join(h.dir, "grants", "anthropic--ultra-a.json");
  const good = fs.readFileSync(file, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o644);
    assert.throws(() => h.open(), /not 600/);
    fs.chmodSync(file, 0o600);
  }
  fs.writeFileSync(file, good.replace('"kind":"setup"', '"kind":"credit"'));
  assert.throws(() => h.open(), /delete and re-import/);
  fs.writeFileSync(file, good.replace('"state":"pending"', '"state":"pending","extra":1'));
  assert.throws(() => h.open(), /wrong fields/);
  fs.writeFileSync(file, good.replace('"state":"pending"', '"state":"deleted"'));
  assert.throws(() => h.open(), /tombstone/);
});

test("the User-Agent is kept only when byte-equal to a signed string, in arrival order, across restarts", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  assert.equal(store.userAgent("anthropic"), "claude-cli/2.1.346 (external, sdk-cli)"); // the example's signed qualification fixture
  assert.equal(store.userAgent("openai"), QUALIFIED_UA); // none seen yet: the qualification string
  store.observeUserAgent("openai", `${QUALIFIED_UA}x`);
  store.observeUserAgent("openai", "other-cli/9");
  store.observeUserAgent("anthropic", QUALIFIED_UA); // signed for other providers, not this one
  assert.equal(store.userAgent("anthropic"), "claude-cli/2.1.346 (external, sdk-cli)");
  assert.equal(fs.readdirSync(path.join(h.dir, "observed")).length, 0);
  store.observeUserAgent("openai", QUALIFIED_UA);
  const file = path.join(h.dir, "observed", "openai.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, userAgent: QUALIFIED_UA });
  assert.equal(h.open().userAgent("openai"), QUALIFIED_UA);
  // A stored string the policy no longer signs is not proof any more.
  fs.writeFileSync(file, JSON.stringify({ v: 1, userAgent: "retired-cli/1" }));
  assert.equal(h.open().userAgent("openai"), QUALIFIED_UA);
});

test("zero idle vendor traffic: open, catalogue, checks and time passing call nothing", async (t) => {
  const stub = await StubVendor.start();
  t.after(() => stub.close());
  const h = grantHarness(stubRefresh(stub));
  const store = h.open();
  store.import("openai", "main", codexAuthJson(T0 / 1000 + 600));
  store.activate("openai", "main", ERASURE(iso(T0)));
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "setImmediate"] });
  try {
    for (let i = 0; i < 48; i++) {
      h.clock.t += 3600_000; // well past the lead and the expiry
      mock.timers.tick(3600_000);
      store.catalogue();
      store.usable("openai", "main");
      store.currentWithoutRefresh("openai", "main");
    }
    h.open().catalogue(); // a restart too
  } finally {
    mock.timers.reset();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stub.total, 0);
});

// Protects (round 2 N2 c–d, item 2): a blocked store writes nothing for a new loosening; at startup, a loosening whose grant file
// holds the new generation but whose end line never came is refused. Breaks if: the accept line is written before the blocked
// check, or a restart serves a loosening the record stream never completed.
test("blocked store writes no accept; startup refuses a loosening that reached the file without its end", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  h.faults.rename = true;
  refuses(() => store.activate("anthropic", "ultra-a", ERASURE(iso(T0))), 503, "state_unavailable");
  h.faults.rename = false;
  const before = h.lines.length;
  refuses(() => store.activate("anthropic", "ultra-a", ERASURE(iso(T0))), 503, "state_unavailable");
  assert.equal(h.lines.length, before, "no accept line while blocked");

  // A loosening whose file write succeeded but whose end line failed.
  const k = grantHarness(noVendor);
  const s2 = k.open();
  s2.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  const write = k.lines.push.bind(k.lines);
  let failEnd = true;
  k.lines.push = (...items) => {
    if (failEnd && items.some((r) => r.event === "end" && r.action === "activate")) {
      failEnd = false;
      throw new RecordsUnavailable("injected");
    }
    return write(...items);
  };
  assert.throws(() => s2.activate("anthropic", "ultra-a", ERASURE(iso(T0))), RecordsUnavailable);
  assert.equal(s2.blocked, true);
  const reopened = k.open();
  assert.throws(() => reopened.assertNoUnfinishedLoosening(k.lines.map((record) => ({ record: record as ParsedRecord }))), /never recorded/);
});

// N3-1 (Neon round 3, #1): an uncertain persist during `activate` (directory fsync EIO after the rename placed the looser
// grant on disk) writes no `credential/end`, so the accept stays unpaired and a restart refuses.
test("N3-1 an uncertain activate (dir fsync EIO after rename) leaves the accept unpaired and restart refuses", () => {
  const h = grantHarness(noVendor);
  const store = h.open();
  store.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  h.faults.dirSync = true;
  refuses(() => store.activate("anthropic", "ultra-a", ERASURE(iso(T0))), 503, "state_unavailable");
  assert.equal(store.blocked, true);
  const activates = h.lines.filter((l) => l.action === "activate").map((l) => l.event);
  assert.deepEqual(activates, ["accept"], "no end after an uncertain save");
  const reopened = h.open();
  assert.equal(reopened.catalogue().find((c) => c.label === "ultra-a")!.state, "active", "the looser generation is on disk");
  assert.throws(() => reopened.assertNoUnfinishedLoosening(h.lines.map((record) => ({ record: record as ParsedRecord }))), /never recorded/);
});

// N3-2 (Neon round 3, #2): following the documented recovery — delete the grant file, restart, import and activate again —
// supersedes the old unpaired accept, so the next restart starts.
test("N3-2 delete + re-import + activate supersedes an old unpaired loosening; the next restart starts", () => {
  const k = grantHarness(noVendor);
  const s2 = k.open();
  s2.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  const write = k.lines.push.bind(k.lines);
  let failEnd = true;
  k.lines.push = (...items) => {
    if (failEnd && items.some((r) => r.event === "end" && r.action === "activate")) {
      failEnd = false;
      throw new RecordsUnavailable("injected");
    }
    return write(...items);
  };
  assert.throws(() => s2.activate("anthropic", "ultra-a", ERASURE(iso(T0))), RecordsUnavailable);
  const lines = () => k.lines.map((record) => ({ record: record as ParsedRecord }));
  assert.throws(() => k.open().assertNoUnfinishedLoosening(lines()), /never recorded/);
  fs.rmSync(path.join(k.dir, "grants", "anthropic--ultra-a.json"));
  const recovered = k.open();
  recovered.assertNoUnfinishedLoosening(lines());
  recovered.import("anthropic", "ultra-a", { token: SETUP, expiresAt: iso(T0 + 300 * DAY) });
  assert.equal(recovered.activate("anthropic", "ultra-a", ERASURE(iso(T0))).state, "active");
  assert.doesNotThrow(() => k.open().assertNoUnfinishedLoosening(lines()));
});
