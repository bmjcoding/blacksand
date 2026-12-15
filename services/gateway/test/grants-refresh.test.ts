// The refresh transaction (spec §4.3, §9 step 5, §10 bullets 4 and 6) against a loopback TLS token endpoint, over the same
// checked exchange the server uses: durable intent before the one POST, joined callers, exact outcome classes, stale replies
// discarded after owner actions, no retry from `refresh-ambiguous` even after a restart, and the User-Agent rule.
// Breaks if: a refresh is sent before its accept line and intent are durable, two callers cause two POSTs, an uncertain outcome
// returns to active or is retried, an owner action is overwritten by an older reply, or the token endpoint sees a User-Agent the
// owner did not sign.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { Refusal } from "../src/http.ts";
import { RecordsUnavailable } from "../src/records.ts";
import {
  ERASURE, GROK_CLIENT, GROK_ISSUER, QUALIFIED_UA, StubVendor, T0, codexAuthJson, codexClaims, codexJwt, grantHarness, stubRefresh, type Answer,
} from "./stub-vendor.ts";

const TOKEN = "/oauth/token";
const iso = (ms: number): string => new Date(ms).toISOString();
const OLD_REFRESH = "rt-codex-0000000000000001";
const NEW_REFRESH = "rt-codex-0000000000000002";
const opts = (o: { ua?: string | null; signal?: AbortSignal; force?: string } = {}) => ({
  recheck: () => {}, signal: o.signal ?? new AbortController().signal, userAgent: () => (o.ua === undefined ? QUALIFIED_UA : o.ua), ...(o.force ? { forceRefreshRoute: o.force } : {}),
});
const needsOwner = (e: unknown): boolean => e instanceof Refusal && e.status === 503 && e.code === "credential_needs_owner";
const successor = (expSeconds: number, over: Record<string, unknown> = {}) => ({
  access_token: codexJwt(codexClaims(expSeconds)), refresh_token: NEW_REFRESH, id_token: codexJwt({ email: "owner@example.com" }), token_type: "Bearer", expires_in: 3600, ...over,
});

/** An active Codex grant whose access expires in `expiresIn` seconds (inside the 300 s lead by default), and its token stub. */
async function codex(t: TestContext, o: { expiresIn?: number; force?: boolean } = {}) {
  const stub = await StubVendor.start();
  t.after(() => stub.close());
  const h = grantHarness(stubRefresh(stub), { force: o.force ?? false });
  const store = h.open();
  store.import("openai", "main", codexAuthJson(T0 / 1000 + (o.expiresIn ?? 120)));
  store.activate("openai", "main", ERASURE(iso(T0)));
  const file = path.join(h.dir, "grants", "openai--main.json");
  const onDisk = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const state = () => store.catalogue().find((c) => c.provider === "openai")!.state;
  const refreshLines = () => h.lines.filter((l) => l.action === "refresh").map((l) => `${l.event}:${String(l.result ?? "")}`);
  /** Round 2 F23: the owner notice for entering refresh-ambiguous, linked to the refresh attempt by its id. */
  const notices = () => {
    const accept = h.lines.find((l) => l.action === "refresh" && l.event === "accept");
    return h.lines.filter((l) => l.event === "notice").map((l) => ({ kind: l.kind, linked: l.id === accept?.id, state: l.state, provider: l.provider, label: l.label }));
  };
  return { stub, h, store, onDisk, state, refreshLines, notices };
}

test("concurrent callers join one refresh: one POST, durable intent before it, the successor persisted before use", async (t) => {
  const { stub, h, store, onDisk, refreshLines } = await codex(t);
  stub.script(TOKEN, { type: "json", status: 200, body: successor(T0 / 1000 + 3600) });
  let atVendor = null as { state: string; attempt: string | null; lines: string[] } | null;
  stub.onRequest = () => {
    const g = onDisk();
    atVendor = { state: g.state, attempt: g.attempt, lines: refreshLines() };
  };
  const leases = await Promise.all([1, 2, 3, 4, 5].map(() => store.acquire("openai", "main", opts())));
  assert.equal(stub.count(TOKEN), 1);
  assert.deepEqual(atVendor, { state: "refresh-ambiguous", attempt: atVendor!.attempt, lines: ["accept:"] });
  assert.match(atVendor!.attempt!, /^c[0-9a-f]{16}$/);
  const seen = stub.seen[0]!;
  assert.deepEqual(JSON.parse(seen.body.toString()), { grant_type: "refresh_token", refresh_token: OLD_REFRESH, client_id: "app_test-client" });
  assert.equal(seen.headers["user-agent"], QUALIFIED_UA);
  assert.equal(seen.headers.host, "auth.openai.com");
  assert.equal(seen.headers["content-type"], "application/json");
  const newAccess = successor(T0 / 1000 + 3600).access_token;
  for (const l of leases) assert.deepEqual({ bearer: l.bearer, accountId: l.accountId, secrets: l.secrets }, { bearer: newAccess, accountId: "acct-0001", secrets: [newAccess, NEW_REFRESH] });
  assert.equal(new Set(leases.map((l) => l.generation)).size, 1);
  const g = onDisk();
  assert.deepEqual({ state: g.state, refresh: g.secrets.refresh, lastRefresh: g.lastRefresh, attempt: g.attempt, generation: g.generation }, { state: "active", refresh: NEW_REFRESH, lastRefresh: iso(T0), attempt: null, generation: leases[0]!.generation });
  assert.doesNotMatch(JSON.stringify(g), /owner@example|id_token/);
  assert.deepEqual(refreshLines(), ["accept:", "end:ok"]);
  assert.doesNotMatch(JSON.stringify(h.lines), /rt-codex|eyJ/); // no token in any record line
});

for (const [name, answer] of [["a lost reply (reset before any byte)", { type: "reset" }], ["a reset after the reply headers are written", { type: "reset-after-headers" }], ["a 5xx", { type: "json", status: 502, body: {} }]] as [string, Answer][]) {
  test(`${name}: exactly one POST, refresh-ambiguous, and no retry, even after a restart`, async (t) => {
    const { stub, h, store, onDisk, state, refreshLines, notices } = await codex(t);
    stub.script(TOKEN, answer, { type: "json", status: 200, body: successor(T0 / 1000 + 3600) });
    await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
    assert.equal(stub.count(TOKEN), 1);
    assert.equal(state(), "refresh-ambiguous");
    assert.equal(onDisk().state, "refresh-ambiguous");
    assert.deepEqual(refreshLines(), ["accept:", "end:unknown"]);
    assert.deepEqual(notices(), [{ kind: "credential", linked: true, state: "refresh-ambiguous", provider: "openai", label: "main" }]);
    assert.equal(store.currentWithoutRefresh("openai", "main"), null); // no use of old material
    await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
    h.clock.t += 86_400_000;
    const restarted = h.open();
    await assert.rejects(restarted.acquire("openai", "main", opts()), needsOwner);
    assert.equal(stub.count(TOKEN), 1);
  });
}

test("a failed save after a successful reply stays refresh-ambiguous, and a restart does not retry", async (t) => {
  for (const fault of ["open", "rename"] as const) {
    const { stub, h, store, onDisk, state, refreshLines, notices } = await codex(t);
    stub.script(TOKEN, { type: "json", status: 200, body: successor(T0 / 1000 + 3600) });
    stub.onRequest = () => (h.faults[fault] = true); // the next file write is the successor's
    await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
    assert.equal(state(), "refresh-ambiguous");
    assert.equal(onDisk().state, "refresh-ambiguous");
    assert.equal(onDisk().secrets.refresh, OLD_REFRESH);
    assert.deepEqual(refreshLines(), ["accept:", "end:unknown"]);
    assert.deepEqual(notices(), [{ kind: "credential", linked: true, state: "refresh-ambiguous", provider: "openai", label: "main" }]);
    await assert.rejects(h.open().acquire("openai", "main", opts()), needsOwner);
    assert.equal(stub.count(TOKEN), 1);
  }
});

test("owner deletion during a refresh discards the stale reply; a re-import gets a new generation", async (t) => {
  const { stub, store, onDisk, refreshLines } = await codex(t);
  stub.script(TOKEN, { type: "json", status: 200, body: successor(T0 / 1000 + 3600) });
  stub.onRequest = () => store.remove("openai", "main");
  await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
  const g = onDisk();
  assert.deepEqual({ state: g.state, secrets: g.secrets }, { state: "deleted", secrets: null });
  assert.deepEqual(refreshLines(), ["accept:", "end:discarded"]);
  const tomb = g.generation;
  const again = store.import("openai", "main", codexAuthJson(T0 / 1000 + 3600));
  assert.ok(again.generation > tomb);
});

test("suspension during a refresh discards the reply, and resume restores refresh-ambiguous, never active", async (t) => {
  const { stub, store, state } = await codex(t);
  stub.script(TOKEN, { type: "json", status: 200, body: successor(T0 / 1000 + 3600) });
  stub.onRequest = () => store.suspend("openai", "main");
  await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
  assert.equal(state(), "suspended");
  store.resume("openai", "main");
  assert.equal(state(), "refresh-ambiguous");
  await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
  assert.equal(stub.count(TOKEN), 1);
});

test("a 429 returns to active with durable backoff: the old access serves until it expires, then the call refuses", async (t) => {
  const { stub, h, store, onDisk, state, refreshLines } = await codex(t, { expiresIn: 20 });
  stub.script(TOKEN, { type: "json", status: 429, body: { error: "rate_limited" } }, { type: "json", status: 200, body: successor(T0 / 1000 + 3600) });
  const first = await store.acquire("openai", "main", opts());
  assert.equal(first.secrets[1], OLD_REFRESH); // the old, unexpired access
  assert.equal(state(), "active");
  assert.deepEqual(onDisk().backoff, { until: iso(T0 + 30_000), failures: 1 });
  assert.deepEqual(refreshLines(), ["accept:", "end:error"]);
  await store.acquire("openai", "main", opts()); // inside the backoff: no POST
  h.clock.t = T0 + 25_000; // expired, still backing off; a restart keeps the backoff
  await assert.rejects(h.open().acquire("openai", "main", opts()), needsOwner);
  assert.equal(stub.count(TOKEN), 1);
  h.clock.t = T0 + 31_000;
  const later = await h.open().acquire("openai", "main", opts());
  assert.equal(later.secrets[1], NEW_REFRESH);
  assert.equal(stub.count(TOKEN), 2);
});

test("a refusal that names no OAuth error backs off; invalid_grant and invalid_client need a sign-in", async (t) => {
  for (const [answer, want] of [
    [{ type: "json", status: 400, body: { error: "invalid_request" } }, "active"],
    [{ type: "json", status: 400, body: { error: "invalid_grant" } }, "needs-sign-in"],
    [{ type: "json", status: 401, body: { error: "invalid_client" } }, "needs-sign-in"],
  ] as [Answer, string][]) {
    const { stub, store, onDisk, state } = await codex(t, { expiresIn: 1 });
    stub.script(TOKEN, answer);
    const got = await store.acquire("openai", "main", opts()).catch((e: unknown) => (needsOwner(e) ? null : Promise.reject(e)));
    assert.equal(got === null, want !== "active"); // backing off, the unexpired old access still serves
    assert.equal(state(), want);
    assert.equal(onDisk().state, want);
    assert.equal(stub.count(TOKEN), 1);
  }
});

test("an unsent refresh (connection refused) returns to active with backoff", async (t) => {
  const { stub, store, onDisk, refreshLines } = await codex(t);
  await stub.close();
  const got = await store.acquire("openai", "main", opts());
  assert.equal(got.secrets[1], OLD_REFRESH);
  assert.equal(onDisk().state, "active");
  assert.equal(onDisk().backoff.failures, 1);
  assert.deepEqual(refreshLines(), ["accept:", "end:error"]);
});

test("restart in refresh-ambiguous, then delete, import, activate and serve the fresh sign-in", async (t) => {
  const { stub, h, store } = await codex(t);
  stub.script(TOKEN, { type: "reset" });
  await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
  const restarted = h.open();
  assert.equal(restarted.catalogue().find((c) => c.provider === "openai")!.state, "refresh-ambiguous");
  restarted.remove("openai", "main");
  const fresh = codexAuthJson(T0 / 1000 + 3600, { refresh: "rt-codex-0000000000000009" });
  restarted.import("openai", "main", fresh);
  restarted.activate("openai", "main", ERASURE(iso(T0)));
  const served = await restarted.acquire("openai", "main", opts());
  assert.equal(served.bearer, fresh.tokens.access_token);
  assert.equal(stub.count(TOKEN), 1); // fresh access: no refresh needed
});

test("User-Agent: after the qualified string plus one character, a forced refresh sends exactly the qualified string", async (t) => {
  const { stub, h, store, onDisk } = await codex(t, { expiresIn: 3600, force: true });
  stub.script(TOKEN, { type: "json", status: 200, body: successor(T0 / 1000 + 7200) });
  store.observeUserAgent("openai", `${QUALIFIED_UA}x`); // a model call's header: not signed, ignored
  let consumed: string[] | null = null;
  stub.onRequest = () => (consumed = onDisk().forced);
  const ua = () => store.userAgent("openai");
  const got = await store.acquire("openai", "main", { ...opts(), userAgent: ua, forceRefreshRoute: "codex-responses" });
  assert.equal(stub.count(TOKEN), 1);
  assert.equal(stub.seen[0]!.headers["user-agent"], QUALIFIED_UA);
  assert.deepEqual(consumed, ["codex-responses"]); // consumed durably before the POST
  assert.equal(got.secrets[1], NEW_REFRESH);
  await store.acquire("openai", "main", { ...opts(), forceRefreshRoute: "codex-responses" });
  await h.open().acquire("openai", "main", { ...opts(), forceRefreshRoute: "codex-responses" });
  assert.equal(stub.count(TOKEN), 1); // once means once, across restarts
});

test("no proven User-Agent refuses before any line or byte; a failed accept line sends nothing", async (t) => {
  const { stub, h, store, state, refreshLines } = await codex(t);
  await assert.rejects(store.acquire("openai", "main", opts({ ua: null })), needsOwner);
  h.records.fail = true;
  await assert.rejects(store.acquire("openai", "main", opts()), RecordsUnavailable);
  assert.equal(stub.count(TOKEN), 0);
  assert.deepEqual(refreshLines(), []);
  assert.equal(state(), "active");
});

test("a caller that leaves does not stop a sent refresh; the next caller gets its successor", async (t) => {
  const { stub, store } = await codex(t);
  stub.script(TOKEN, { type: "json", status: 200, body: successor(T0 / 1000 + 3600) });
  const leaving = new AbortController();
  let joined: Promise<unknown> | null = null;
  stub.onRequest = () => {
    leaving.abort(new Refusal(499, "cancel", "gone"));
    joined = store.acquire("openai", "main", opts()); // joins the refresh in flight
  };
  await assert.rejects(store.acquire("openai", "main", opts({ signal: leaving.signal })), (e) => e instanceof Refusal && e.code === "cancel");
  const got = (await joined!) as { secrets: string[] };
  assert.equal(got.secrets[1], NEW_REFRESH);
  assert.equal(stub.count(TOKEN), 1);
});

test("successor checks: another client's token, or Codex omitting the refresh token, is unknown, not active", async (t) => {
  for (const body of [successor(T0 / 1000 + 3600, { access_token: codexJwt(codexClaims(T0 / 1000 + 3600, { client_id: "app_other" })) }), successor(T0 / 1000 + 3600, { refresh_token: undefined })]) {
    const { stub, store, state } = await codex(t);
    stub.script(TOKEN, { type: "json", status: 200, body });
    await assert.rejects(store.acquire("openai", "main", opts()), needsOwner);
    assert.equal(state(), "refresh-ambiguous");
  }
});

test("Grok refreshes with a form POST and keeps the refresh token its protocol may omit", async (t) => {
  const stub = await StubVendor.start();
  t.after(() => stub.close());
  const h = grantHarness(stubRefresh(stub));
  const store = h.open();
  store.import("grok", "main", { access_token: "grok-access-000000000001", refresh_token: "grok-refresh-00000000001", expires_at: iso(T0 + 60_000), issuer: GROK_ISSUER, client_id: GROK_CLIENT });
  store.activate("grok", "main", ERASURE(iso(T0)));
  stub.script("/oauth2/token", { type: "json", status: 200, body: { access_token: "grok-access-000000000002", token_type: "bearer", expires_in: 3600 } });
  const got = await store.acquire("grok", "main", opts());
  const seen = stub.seen[0]!;
  assert.equal(seen.body.toString(), `grant_type=refresh_token&refresh_token=grok-refresh-00000000001&client_id=${GROK_CLIENT}`);
  assert.equal(seen.headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(got.secrets, ["grok-access-000000000002", "grok-refresh-00000000001"]);
  assert.equal(store.catalogue().find((c) => c.provider === "grok")!.expiresAt, iso(T0 + 3600_000));
});
