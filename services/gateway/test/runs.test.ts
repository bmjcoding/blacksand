// One run lifecycle (spec §2.2, §10 second bullet): admission, renewal, carriers, kills, restore, DELETE and restart replay, on
// real record and journal files with an injected clock.
// Breaks if: a duplicate PUT recharges or resets, a stale or widening renewal is accepted, a carrier resolves a run that is not
// live, a restart gives fresh authority or allowance, or a closed ID can be admitted again.

import assert from "node:assert/strict";
import { test } from "node:test";

import { usagePage } from "../src/control.ts";
import { REFUSAL_CODES, Refusal } from "../src/http.ts";
import { sha256 } from "../src/policy.ts";
import { RecordsUnavailable } from "../src/records.ts";
import { AtomicError } from "../src/atomic.ts";
import { resolveRestore } from "../src/runs.ts";
import { openState } from "../src/state.ts";
import { GRANTS, IMAGE, POLICY_SHA, openRegistry, runFor, signer, stateDir, testPolicy, unflushedFs } from "./fixture.ts";

const T0 = 1_800_000_000;
const refusal = (code: string) => (e: unknown) => e instanceof Refusal && e.code === code;
const bearer = (value: string) => ({ authorization: [`Bearer ${value}`] });
/** The example policy's one data path, which every test issuer here names. */
const PATH = "cluster-gw";

test("two issuers with equal local IDs are two runs; carriers resolve only their own", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const ops = signer("ops");
  const policy = testPolicy({ lab, ops });
  const g = await openRegistry(stateDir(), policy, () => now);
  const a = runFor(lab, T0, { random: "0123456789abcdef" });
  const b = runFor(ops, T0, { random: "0123456789abcdef" });
  const aToken = a.token();
  await g.runs.admit("lab", a.runId, a.body(aToken));
  await g.runs.admit("ops", b.runId, b.body());
  assert.equal((await g.runs.authenticate(bearer(a.runKey), false, PATH)).iss, "lab");
  assert.equal((await g.runs.authenticate(bearer(b.runKey), false, PATH)).iss, "ops");
  // An issuer cannot admit under another's prefix (addendum §2: the prefix is checked before the deadline grammar).
  await assert.rejects(g.runs.admit("lab", b.runId, b.body()), refusal("policy_denied"));
  // The JWT carrier must be the latest admitted token exactly.
  assert.equal((await g.runs.authenticate(bearer(aToken), false, PATH)).runId, a.runId);
  now += 1000;
  await assert.rejects(g.runs.authenticate(bearer(a.token({ nowSeconds: T0 + 1 })), false, PATH), refusal("run_unknown"));
  // Exactly one carrier: mixed, duplicate or x-api-key where not allowed.
  // R2-F4 (k3s run 2): Grok Build repeats its key in `x-api-key` beside the Bearer. Byte-equal, it is the same carrier, on any
  // route; any other value beside a Bearer (another run's key, a case or whitespace change, two values) stays mixed.
  for (const allow of [false, true]) {
    assert.equal((await g.runs.authenticate({ authorization: [`Bearer ${a.runKey}`], "x-api-key": [a.runKey] }, allow, PATH)).runId, a.runId, "R2-F4 repeated carrier");
    for (const other of [[b.runKey], [a.runKey.toUpperCase()], [` ${a.runKey}`], [a.runKey, a.runKey]]) {
      await assert.rejects(g.runs.authenticate({ authorization: [`Bearer ${a.runKey}`], "x-api-key": other }, allow, PATH), refusal("unauthorized"), `R2-F4 mixed ${allow}`);
    }
  }
  await assert.rejects(g.runs.authenticate({ authorization: [`Bearer ${a.runKey}`, `Bearer ${a.runKey}`] }, false, PATH), refusal("unauthorized"));
  await assert.rejects(g.runs.authenticate({ "x-api-key": [a.runKey] }, false, PATH), refusal("unauthorized"));
  assert.equal((await g.runs.authenticate({ "x-api-key": [a.runKey] }, true, PATH)).runId, a.runId);
  g.close();
});

test("duplicate PUT returns the prior success; stale, conflicting and widening renewals fail; narrowing works", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const r = runFor(lab, T0);
  const first = r.token();
  const answer = await g.runs.admit("lab", r.runId, r.body(first));
  const head = g.records.head.seq;
  assert.deepEqual(await g.runs.admit("lab", r.runId, r.body(first)), answer);
  assert.equal(g.records.head.seq, head, "a repeated PUT writes nothing");
  const run = g.runs.find("lab", r.runId)!;
  assert.ok(g.runs.charge(run, "modelCalls"));
  now += 10_000;
  const newer = r.token({ nowSeconds: T0 + 10 });
  await g.runs.admit("lab", r.runId, r.body(newer));
  assert.equal(run.spent.calls, 1, "renewal does not reset spend");
  await assert.rejects(g.runs.admit("lab", r.runId, r.body(first)), refusal("run_conflict")); // older issuance
  await assert.rejects(g.runs.admit("lab", r.runId, { ...r.body(newer), runKeySha256: sha256("other") }), refusal("run_conflict")); // changed key
  now += 1000;
  const narrower = r.token({ nowSeconds: T0 + 11, grants: { ...GRANTS, allowedTools: [] } });
  await g.runs.admit("lab", r.runId, r.body(narrower));
  assert.deepEqual(run.effective!.grants.allowedTools, []);
  now += 1000;
  await assert.rejects(g.runs.admit("lab", r.runId, r.body(r.token({ nowSeconds: T0 + 12 }))), refusal("run_conflict")); // widening back
  g.close();
});

test("kill cuts work and refuses both carriers; a session kill needs an admin restore and a new admission", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const r = runFor(lab, T0);
  const token = r.token();
  await g.runs.admit("lab", r.runId, r.body(token));
  const run = g.runs.find("lab", r.runId)!;
  let cut: Refusal | null = null;
  run.track({ abort: (reason) => (cut = reason), allowed: () => true });
  assert.ok(g.runs.killSession("lab", r.sessionId, "issuer", "operator"));
  assert.equal(cut!.code, "run_killed");
  await assert.rejects(g.runs.authenticate(bearer(r.runKey), false, PATH), refusal("run_unknown"));
  await assert.rejects(g.runs.admit("lab", r.runId, r.body(token)), refusal("run_killed"));
  g.runs.restoreSession("lab", r.sessionId);
  await g.runs.admit("lab", r.runId, r.body(token));
  assert.equal((await g.runs.authenticate(bearer(r.runKey), false, PATH)).runId, r.runId);
  // A run kill is permanent.
  assert.ok(g.runs.killRun("lab", r.runId, "issuer", "operator"));
  await assert.rejects(g.runs.authenticate(bearer(r.runKey), false, PATH), refusal("run_killed"));
  await assert.rejects(g.runs.admit("lab", r.runId, r.body(token)), refusal("run_killed"));
  g.close();
});

test("DELETE freezes one receipt; a repeat returns it; the ID never comes back", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const r = runFor(lab, T0);
  await g.runs.admit("lab", r.runId, r.body());
  const run = g.runs.find("lab", r.runId)!;
  g.runs.charge(run, "modelCalls");
  const attempt = g.runs.accept(run, "call", { operation: "messages" }, { inputBytes: 10, outputTokens: 100, model: true });
  const closing = g.runs.close("lab", r.runId, "delete");
  attempt.end("ok", { output_tokens: 7, usage: { basis: "messages", native: {} } });
  const receipt = await closing;
  assert.deepEqual(await g.runs.close("lab", r.runId, "delete"), receipt);
  const page = g.runs.receiptPage("lab", r.runId, 0, 500);
  assert.equal(page.lines.length, receipt.rows);
  assert.equal(sha256(page.lines.map((l) => `${l}\n`).join("")), receipt.digest);
  assert.ok(page.lines.every((l) => JSON.parse(l).run === r.runId));
  assert.deepEqual(page.lines.map((l) => `${JSON.parse(l).kind}/${JSON.parse(l).event}`), ["control/admit", "control/budget", "control/budget", "call/accept", "call/end", "control/closing", "control/end"]);
  await assert.rejects(g.runs.admit("lab", r.runId, r.body()), refusal("run_conflict"));
  await assert.rejects(g.runs.authenticate(bearer(r.runKey), false, PATH), refusal("run_unknown"));
  // DELETE overtaking the first PUT closes the ID for good.
  const early = runFor(lab, T0);
  const empty = await g.runs.close("lab", early.runId, "delete");
  assert.equal(empty.rows, 2);
  await assert.rejects(g.runs.admit("lab", early.runId, early.body()), refusal("run_conflict"));
  // An expired ID is rejected before any lookup.
  assert.throws(() => g.runs.checkId("lab", `lab-${T0 - 1}.0123456789abcdef`), refusal("expired"));
  g.close();
});

test("a restart rebuilds bindings and spend, gives no authority until a full PUT, and charges what a crash left", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  const token = r.token();
  await g.runs.admit("lab", r.runId, r.body(token));
  const run = g.runs.find("lab", r.runId)!;
  g.runs.charge(run, "modelCalls");
  g.runs.accept(run, "call", { operation: "messages" }, { inputBytes: 10, outputTokens: 100, model: true }); // a call left open by a crash
  g.close();

  now += 5_000;
  const h = await openRegistry(dir, policy, () => now);
  await assert.rejects(h.runs.authenticate(bearer(r.runKey), false, PATH), refusal("run_unknown"));
  await h.runs.admit("lab", r.runId, r.body(token)); // the same full PUT reattaches
  const back = h.runs.find("lab", r.runId)!;
  assert.equal(back.spent.calls, 8, "unused block tails count as spent");
  assert.equal(back.outputTokens, 100, "an orphaned attempt keeps its whole reservation");
  assert.equal((await h.runs.authenticate(bearer(r.runKey), false, PATH)).runId, r.runId);
  await assert.rejects(h.runs.admit("lab", r.runId, { ...r.body(token), runKeySha256: sha256("x") }), refusal("run_conflict"));
  h.close();

  // A clock behind the last record refuses to start.
  await assert.rejects(openRegistry(dir, policy, () => T0 * 1000), /behind the last record/);
});

test("a duplicate live run key is refused; budgets saturate and never allocate past the limit", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }, (p) => (p.principals.lab.limits.usageCalls = 3)), () => now);
  const a = runFor(lab, T0);
  const b = runFor(lab, T0);
  await g.runs.admit("lab", a.runId, a.body());
  await assert.rejects(g.runs.admit("lab", b.runId, { ...b.body(), runKeySha256: a.body().runKeySha256 }), refusal("run_conflict"));
  const run = g.runs.find("lab", a.runId)!;
  for (let i = 0; i < 3; i++) assert.ok(g.runs.charge(run, "usageCalls"));
  assert.equal(g.runs.charge(run, "usageCalls"), false);
  assert.equal(run.allocated.usageCalls, 3);
  assert.throws(() => g.runs.accept(run, "call", { operation: "messages" }, { inputBytes: run.effective!.limits.inputBytes + 1, outputTokens: 1, model: true }), refusal("budget_exhausted"));
  g.close();
});

// Addendum §4 Git grant shape: repositories intersect catalogue ∩ ceiling ∩ claim at the lowest access (absent < read < write),
// a renewal may only narrow them, and gitCalls is charged in durable blocks that a restart counts as spent.
test("grant shape: repos intersect at the lowest access, renewals only narrow, gitCalls charged durably", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab }, (p) => (p.principals.lab.limits.gitCalls = 3));
  // The loader refuses repositories until Git is configured; here the catalogue and ceiling are set directly.
  Object.assign(policy, { repositories: new Set(["gh/team/demo", "gh/team/docs", "gh/team/site"]) });
  policy.principals.get("lab")!.grants.repos = { "gh/team/demo": "write", "gh/team/docs": "read", "gh/team/other": "write" };
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0, { grants: { ...GRANTS, repos: { "gh/team/demo": "write", "gh/team/docs": "write", "gh/team/site": "read", "gh/team/other": "read" } } });
  await g.runs.admit("lab", r.runId, r.body());
  const run = g.runs.find("lab", r.runId)!;
  // docs: claim write, ceiling read → read. site: no ceiling → absent. other: not catalogued → absent.
  assert.deepEqual(run.effective!.grants.repos, { "gh/team/demo": "write", "gh/team/docs": "read" });
  assert.equal(run.effective!.limits.gitCalls, 3);
  // Widening read → write, or adding a repository, is refused; narrowing write → read is accepted.
  now += 1000;
  const narrowed = { ...GRANTS, repos: { "gh/team/demo": "read" as const } };
  await g.runs.admit("lab", r.runId, r.body(r.token({ nowSeconds: T0 + 1, grants: narrowed })));
  assert.deepEqual(run.effective!.grants.repos, { "gh/team/demo": "read" });
  now += 1000;
  await assert.rejects(g.runs.admit("lab", r.runId, r.body(r.token({ nowSeconds: T0 + 2, grants: { ...GRANTS, repos: { "gh/team/demo": "write" } } }))), refusal("run_conflict"));
  await assert.rejects(g.runs.admit("lab", r.runId, r.body(r.token({ nowSeconds: T0 + 2, grants: { ...GRANTS, repos: { "gh/team/demo": "read", "gh/team/docs": "read" } } }))), refusal("run_conflict"));
  // gitCalls charges calls with it and saturates at the limit.
  for (let i = 0; i < 3; i++) assert.ok(g.runs.charge(run, "gitCalls"));
  assert.equal(g.runs.charge(run, "gitCalls"), false);
  assert.deepEqual([run.spent.gitCalls, run.spent.calls, run.allocated.gitCalls], [3, 3, 3]);
  g.close();
  // A restart replays the gitCalls allocation as spent.
  const h = await openRegistry(dir, policy, () => now);
  assert.equal(h.runs.find("lab", r.runId)!.spent.gitCalls, 3);
  h.close();
});

// A lower JWT gitCalls limit applies; a higher one is capped at the ceiling.
test("grant shape: a token's gitCalls limit lowers the ceiling, never raises it", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }, (p) => (p.principals.lab.limits.gitCalls = 5)), () => now);
  for (const [asked, effective] of [[2, 2], [9, 5]] as const) {
    const r = runFor(lab, T0);
    const token = lab.sign({ runId: r.runId, sessionId: r.sessionId, deadline: r.deadline, subject: "agent", grants: GRANTS, limits: { gitCalls: asked }, nowSeconds: T0 });
    await g.runs.admit("lab", r.runId, r.body(token));
    assert.equal(g.runs.find("lab", r.runId)!.effective!.limits.gitCalls, effective);
  }
  g.close();
});

// ---- Round 1 review fixes ----

// Protects (review N3, item 2): a restore whose completion line cannot commit keeps the kill and blocks service; a restart with
// the journal loosened but no completion line refuses to start. Breaks if: the kill lifts before `control/restore` is durable.
test("a restore keeps the kill until its completion line commits, and a restart refuses an unfinished one", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  const token = r.token();
  await g.runs.admit("lab", r.runId, r.body(token));
  g.runs.killSession("lab", r.sessionId, "owner", "operator");
  // The completion line fails: the intent and the journal change go through, the restore line does not.
  const append = g.records.append.bind(g.records);
  g.records.append = (input) => {
    if (input.event === "restore") throw new RecordsUnavailable("injected");
    return append(input);
  };
  assert.throws(() => g.runs.restoreSession("lab", r.sessionId), RecordsUnavailable);
  assert.equal(g.runs.sessionKilled("lab", r.sessionId), true, "still killed here");
  assert.equal(g.runs.blocked, true);
  await assert.rejects(g.runs.admit("lab", r.runId, r.body(token)), refusal("state_unavailable"), "blocked: nothing is admitted");
  g.close();
  await assert.rejects(openRegistry(dir, policy, () => now), /resolve-restore/);
});

// Protects (review N7, item 4): a clock behind the last record stops service at runtime. Breaks if: admission or a carrier
// still works after the clock steps back.
test("a clock stepped back behind the last record stops admission and carriers", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const r = runFor(lab, T0);
  await g.runs.admit("lab", r.runId, r.body());
  now -= 60_000;
  assert.equal(g.runs.clockBehind(), true);
  await assert.rejects(g.runs.authenticate(bearer(r.runKey), false, PATH), refusal("state_unavailable"));
  const other = runFor(lab, T0 - 60);
  await assert.rejects(g.runs.admit("lab", other.runId, other.body()), (e: unknown) => e instanceof Refusal || e instanceof RecordsUnavailable);
  g.close();
});

// Protects (review N2, item 5): a run's deadline must fit the issuer's runSeconds. Breaks if: a year-long run is admitted.
test("a first PUT whose deadline is past runSeconds is refused", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }, (p) => (p.principals.lab.limits.runSeconds = 60)), () => now);
  const r = runFor(lab, T0, { deadline: T0 + 365 * 86_400 });
  await assert.rejects(g.runs.admit("lab", r.runId, r.body()), refusal("policy_denied"));
  const ok = runFor(lab, T0, { deadline: T0 + 60 });
  await g.runs.admit("lab", ok.runId, ok.body());
  g.close();
});

// Protects (review N11, A1, items 6 and 14): receipts export the query projection, survive a restart unchanged, a repeated DELETE
// writes nothing, and a run past its deadline still reads its frozen receipt within the grace. Breaks if: an export carries
// keyHash/subject/payload, or a repeat close after restart appends lines.
test("receipts: exported projection, unchanged after restart, idempotent DELETE, readable past the deadline", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0, { deadline: T0 + 120 });
  await g.runs.admit("lab", r.runId, r.body());
  const first = await g.runs.close("lab", r.runId, "delete");
  const page = g.runs.receiptPage("lab", r.runId, 0, 500);
  assert.ok(page.lines.every((l) => !/"(keyHash|subject|payload)"/.test(l)), "no private digests in an export");
  assert.equal(sha256(page.lines.map((l) => `${l}\n`).join("")), first.digest);
  g.close();
  now += 1000;
  const h = await openRegistry(dir, policy, () => now);
  const head = h.records.head.seq;
  assert.deepEqual(await h.runs.close("lab", r.runId, "delete"), first);
  assert.equal(h.records.head.seq, head, "a repeat DELETE after restart writes nothing");
  now = (T0 + 130) * 1000; // past the deadline, inside the grace
  assert.deepEqual(h.runs.receiptPage("lab", r.runId, 0, 500).receipt, first);
  h.close();
});

// Protects (review A9, N17, item 20): concurrent identical first PUTs both succeed; a dormant run's key cannot be claimed by
// another run after a restart. Breaks if: the second PUT conflicts, or two runs share one key hash.
test("concurrent identical first PUTs agree; a dormant run's key stays bound", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  const body = r.body();
  const both = await Promise.allSettled([g.runs.admit("lab", r.runId, body), g.runs.admit("lab", r.runId, body)]);
  assert.deepEqual(both.map((x) => x.status), ["fulfilled", "fulfilled"]);
  g.close();
  const h = await openRegistry(dir, policy, () => now);
  const thief = runFor(lab, T0);
  await assert.rejects(h.runs.admit("lab", thief.runId, { ...thief.body(), runKeySha256: body.runKeySha256 }), refusal("run_conflict"));
  h.close();
});

// Protects (review A10, N6, item 19): tunnels are a concurrency cap held in memory; a restart has none open, and a non-model
// orphan is not treated as an uncapped model attempt. Breaks if: sequential tunnels exhaust the cap, or a restart wedges it.
test("tunnel slots are concurrent and in memory; a non-model orphan does not block model calls", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  const token = r.token();
  await g.runs.admit("lab", r.runId, r.body(token));
  const run = g.runs.find("lab", r.runId)!;
  const cap = run.effective!.limits.tunnels;
  for (let i = 0; i < cap + 3; i++) {
    assert.ok(g.runs.charge(run, "tunnels"));
    g.runs.releaseTunnel(run);
  }
  for (let i = 0; i < cap; i++) assert.ok(g.runs.charge(run, "tunnels"));
  assert.equal(g.runs.charge(run, "tunnels"), false, "the cap is on tunnels open at once");
  g.runs.accept(run, "call", { operation: "connect", opKind: "tunnel" }, { inputBytes: 0, outputTokens: null, model: false });
  g.close();
  const h = await openRegistry(dir, policy, () => now);
  await h.runs.admit("lab", r.runId, r.body(token));
  const back = h.runs.find("lab", r.runId)!;
  assert.equal(back.openTunnels, 0);
  assert.ok(h.runs.charge(back, "tunnels"));
  assert.equal(back.uncappedUnknown, false, "a tunnel orphan is not an uncapped model attempt");
  assert.equal(h.runs.orphans.size, 1);
  h.close();
});

// Protects (review A15, item 23): the usage view shows a crash orphan as unknown, normalizes usage at query time, and keeps the
// requested model when none came back. Breaks if: an orphan disappears from the view or a limit reply shows model null.
test("usage view: orphans as unknown, normalized usage, requested model kept", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  const token = r.token();
  await g.runs.admit("lab", r.runId, r.body(token));
  const run = g.runs.find("lab", r.runId)!;
  g.runs.accept(run, "call", { operation: "messages", model: "demo-model" }, { inputBytes: 1, outputTokens: 10, model: true })
    .end("limit", { usage: null, model: "demo-model", returned_model: null });
  const ended = g.runs.accept(run, "call", { operation: "messages", model: "demo-model" }, { inputBytes: 1, outputTokens: 10, model: true });
  ended.end("ok", { usage: { basis: "messages", native: { input_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, output_tokens: 4 } }, output_tokens: 4, model: "demo-model", returned_model: "demo-model" });
  g.runs.accept(run, "call", { operation: "messages", model: "demo-model" }, { inputBytes: 1, outputTokens: 10, model: true }); // left by a crash
  g.close();
  const h = await openRegistry(dir, policy, () => now);
  const view = usagePage(h.records, { after: 0, through: undefined, limit: 100 }, (x) => x.run === r.runId, h.runs.orphans).usage;
  assert.deepEqual(view.map((u) => [u.result, u.model]), [["limit", "demo-model"], ["ok", "demo-model"], ["unknown", "demo-model"]]);
  assert.equal(view[1]!.normalized!.inputTotal, 6);
  h.close();
});

// Protects (review A8, A19, items 18 and 29): an attempt's linked observation lines and its end are reserved at accept, so they
// commit after ordinary space has run out; a run's first denials use lines reserved at admission. Breaks if: an accepted attempt
// can be stranded without its end, or a first denial needs fresh ordinary space.
test("reserved lines: linked observations, the end and first denials commit when ordinary claims fail", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const r = runFor(lab, T0);
  await g.runs.admit("lab", r.runId, r.body());
  const run = g.runs.find("lab", r.runId)!;
  const attempt = g.runs.accept(run, "call", { operation: "messages", opKind: "usage" }, { inputBytes: 0, outputTokens: null, model: false, linkedLines: 2 });
  g.records.claim = () => null; // the volume is now at its reserve
  attempt.linked({ kind: "quota", event: "observation", quota: { window: "primary" } });
  attempt.linked({ kind: "quota", event: "observation", quota: { window: "secondary" } });
  assert.throws(() => attempt.linked({ kind: "quota", event: "observation" }), /no reserved line/);
  attempt.end("ok", { usage: null });
  g.runs.deny(run, "policy_denied", 403, "messages");
  assert.equal(run.denials.get("policy_denied"), 1);
  assert.throws(() => g.runs.charge(run, "modelCalls") && g.runs.charge(run, "modelCalls"), RecordsUnavailable, "ordinary lines stop at the reserve");
  const kinds = [...g.records.replay()].map((x) => `${x.record.kind}/${x.record.event}`).slice(-4);
  assert.deepEqual(kinds, ["quota/observation", "quota/observation", "call/end", "deny/deny"]);
  g.close();
});

// ---- Round 2 review fixes ----

// Protects (round 2 N1, item 1; F14, item 3): an uncertain journal restore leaves the intent unpaired, blocks now and refuses
// restart; the offline recovery pairs only the exact outstanding intent, by what the journal holds, once.
// Breaks if: `restore-failed` is written after an uncertain journal write, or recovery writes for a typo or a second call.
test("uncertain restore stays unpaired; resolve-restore pairs only the outstanding intent, once", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  await g.runs.admit("lab", r.runId, r.body());
  g.runs.killSession("lab", r.sessionId, "owner", "operator");
  const real = g.journal.restoreSession.bind(g.journal);
  g.journal.restoreSession = (iss, session) => {
    real(iss, session); // the kill leaves the file…
    Object.defineProperty(g.journal, "blocked", { get: () => true, configurable: true }); // …but the directory sync was uncertain
    throw new AtomicError(true, "injected");
  };
  assert.throws(() => g.runs.restoreSession("lab", r.sessionId), AtomicError);
  assert.equal(g.runs.stateBlocked(), true);
  const events = [...g.records.replay()].map((x) => x.record.event);
  assert.ok(events.includes("restore-intent") && !events.includes("restore-failed"), "the intent stays unpaired");
  g.close();
  await assert.rejects(openRegistry(dir, policy, () => now), /resolve-restore/);

  const state = openState(dir, { ...policy.records, now: () => now, fs: unflushedFs });
  const start = { kind: "start" as const, event: "offline", volume: state.volumeId, image: IMAGE, policy: POLICY_SHA, torn: state.records.torn ?? null };
  assert.throws(() => resolveRestore(state.records, state.journal, "lab", "lab-typo", start), /no unfinished restore/);
  assert.equal(resolveRestore(state.records, state.journal, "lab", r.sessionId, start), "restore", "the journal no longer holds the kill");
  assert.throws(() => resolveRestore(state.records, state.journal, "lab", r.sessionId, start), /no unfinished restore/, "a second call writes nothing");
  // An intent whose kill is still journaled is paired as failed.
  state.journal.killSession("lab", "lab-s2", "owner", "operator");
  state.records.append({ kind: "control", event: "restore-intent", iss: "lab", session: "lab-s2", actor: "owner" });
  assert.equal(resolveRestore(state.records, state.journal, "lab", "lab-s2", start), "restore-failed");
  state.records.close();
  (await openRegistry(dir, policy, () => now)).close();
});

// Protects (round 2 F10, item 13; F12, item 12): every catalogue reason's first denial commits from the admission reserve; a
// credential attempt a crash left without an end shows as unknown in the usage view.
test("first denials for the whole catalogue commit from the reserve; a crashed credential attempt shows as unknown", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  await g.runs.admit("lab", r.runId, r.body());
  const run = g.runs.find("lab", r.runId)!;
  g.records.claim = () => null; // no ordinary space left
  for (const code of REFUSAL_CODES) g.runs.deny(run, code, 400, null);
  assert.equal([...g.records.replay()].filter((x) => x.record.kind === "deny").length, REFUSAL_CODES.length);
  g.close();
  const h = await openRegistry(dir, policy, () => now);
  h.runs.write({ kind: "credential", event: "accept", id: "c0000000000000001", provider: "openai", label: "main", generation: 1, action: "quota-check", actor: "owner" });
  h.close();
  const k = await openRegistry(dir, policy, () => now);
  const view = usagePage(k.records, { after: 0, through: undefined, limit: 500 }, () => true, k.runs.orphans).usage;
  assert.ok(view.some((u) => u.id === "c0000000000000001" && u.result === "unknown"));
  k.close();
});

// Protects (round 2 F3, item 15): an early close re-arms one expiry at deadline plus grace, so the frozen receipt stays readable
// through the grace without a restart. Breaks if: the original deadline timer discards the receipt at the deadline.
test("an early close keeps the receipt readable until deadline plus grace (real timers, mocked)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 * 1000 });
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => Date.now());
  const r = runFor(lab, T0, { deadline: T0 + 2 });
  await g.runs.admit("lab", r.runId, r.body());
  const receipt = await g.runs.close("lab", r.runId, "delete");
  t.mock.timers.tick(2_100);
  await Promise.resolve();
  assert.deepEqual(g.runs.receiptPage("lab", r.runId, 0, 500).receipt, receipt, "readable past the deadline, inside the grace");
  t.mock.timers.tick(600_000);
  await Promise.resolve();
  assert.equal(g.runs.find("lab", r.runId), undefined, "discarded once, at deadline plus grace");
  g.close();
});

// Protects (round 2 F4, item 16): a DELETE that overtook admission replays with the same release pins.
test("a close before admission keeps its pins after a restart", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  const g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  const first = await g.runs.close("lab", r.runId, "delete");
  assert.equal(first.imageDigest, IMAGE);
  g.close();
  const h = await openRegistry(dir, policy, () => now);
  assert.deepEqual(await h.runs.close("lab", r.runId, "delete"), first);
  h.close();
});

// Protects (round 1 item 5, noted untested in round 2): a deadline past the 2^31−1 ms timer cap is not closed early: the timer
// re-arms until the deadline really passes.
test("a deadline beyond the timer cap closes at the deadline, not at the cap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 * 1000 });
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }, (p) => (p.principals.lab.limits.runSeconds = 40 * 86_400)), () => Date.now());
  const r = runFor(lab, T0, { deadline: T0 + 30 * 86_400 });
  await g.runs.admit("lab", r.runId, r.body());
  t.mock.timers.tick(2 ** 31 - 1 + 1_000);
  await Promise.resolve();
  assert.notEqual(g.runs.find("lab", r.runId)!.state, "ended", "still open at the timer cap (~24.9 days)");
  t.mock.timers.tick(30 * 86_400_000 - (2 ** 31 - 1 + 1_000) + 1_000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(g.runs.find("lab", r.runId)!.state, "ended", "closed once the deadline passed");
  g.close();
});

// Control-PUT refusals in the records (cleanup round 1). A refused PUT leaves its first deny line per (iss, run, reason) only
// once the issuer's token has verified and names that run and deadline; everything else is counted in memory.
const controlDenies = (g: { records: { replay(): Iterable<{ record: Record<string, unknown> }> } }) =>
  [...g.records.replay()].map((x) => x.record).filter((r) => r.kind === "deny" && r.operation === "control.put");
const deniedDelegation = (r: ReturnType<typeof runFor>, token?: string) => ({ ...r.body(token), delegations: { "not-granted": "a.b.c" } });

// Protects (N1, high): no caller-supplied ID reaches a record before the issuer's JWT verifies it. Breaks if: a PUT with no token,
// a forged token, or a valid token for another run writes the URL's run ID, or the refusal is counted as unauthenticated traffic.
test("N1 a control PUT refused before its token verifies and names the run writes no line; it is counted in memory only", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const target = runFor(lab, T0, { random: "deadbeef00000000" });
  const other = runFor(lab, T0, { deadline: target.deadline });
  const head = g.records.head.seq;
  await assert.rejects(g.runs.admit("lab", target.runId, {}), refusal("invalid_request"));
  await assert.rejects(g.runs.admit("lab", target.runId, { ...target.body(), token: `${target.token().slice(0, -4)}AAAA` }));
  await assert.rejects(g.runs.admit("lab", target.runId, target.body(other.token())), refusal("invalid_id"));
  const held = runFor(lab, T0);
  await g.runs.admit("lab", held.runId, held.body());
  const admitted = g.records.head.seq;
  await assert.rejects(g.runs.admit("lab", held.runId, {}), refusal("invalid_request"));
  assert.equal(g.records.head.seq, admitted, "nothing written for an unverified PUT, held run or not");
  assert.equal(admitted, head + 1, "only the admission was written");
  assert.ok(!JSON.stringify([...g.records.replay()]).includes("deadbeef00000000"), "the caller's ID is in no record");
  assert.equal(g.runs.controlRefusals.get("invalid_request"), 2);
  assert.equal(g.runs.controlRefusals.get("invalid_id"), 1);
  assert.equal([...g.runs.controlRefusals.values()].reduce((a, b) => a + b, 0), 4);
  assert.equal(g.runs.unauthenticated.size, 0, "a control PUT's refusal is not data-plane unauthenticated traffic");
  g.close();
});

// Protects (N2): a closed run's receipt is frozen. Breaks if: a refused PUT to a closing or ended run writes a deny line after
// its end, or changes the denials its end line and receipt carry.
test("N2 a refused PUT to an ended run writes nothing onto the frozen run; it is counted outside it", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const r = runFor(lab, T0);
  await g.runs.admit("lab", r.runId, r.body());
  await g.runs.close("lab", r.runId, "delete");
  const ended = g.records.head.seq;
  now += 1000;
  for (let i = 0; i < 3; i++) await assert.rejects(g.runs.admit("lab", r.runId, r.body(r.token({ nowSeconds: T0 + 1 + i }))), refusal("run_conflict"));
  assert.equal(g.records.head.seq, ended, "nothing after the end line");
  assert.deepEqual([...g.runs.find("lab", r.runId)!.denials], [], "the frozen run's denials are unchanged");
  assert.equal(g.runs.controlRefusals.get("run_conflict"), 3);
  g.close();
});

// Protects (N4): a first denial is marked written only once its line is. Breaks if: a line refused at the records' reserve is
// never retried, so that reason is never in the records, or the refusal goes uncounted.
test("N4 a first control denial that could not be written is written by the next refusal; the failed one is counted", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }), () => now);
  const r = runFor(lab, T0);
  const claim = g.records.claim.bind(g.records);
  g.records.claim = () => null;
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  assert.equal(controlDenies(g).length, 0, "at the reserve: no line");
  assert.equal(g.runs.controlRefusals.get("policy_denied"), 1);
  g.records.claim = claim;
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  assert.deepEqual(controlDenies(g).map((d) => [d.iss, d.run, d.reason, d.status]), [["lab", r.runId, "policy_denied", 403]]);
  assert.equal(g.runs.controlRefusals.get("policy_denied"), 1);
  g.close();
});

// Protects (A2, spec §8.2 "Rebuild first-seen reasons on restart"): a reason's first line is written once per (iss, run), across
// a restart and across the run's admission and close, and its repeats are carried into the run's counts. Breaks if: a restart
// or an admission forgets a reason already in the records, so the same reason gets a second first line.
test("A2 a first control denial survives a restart and the run's admission: one line per reason, counts carried", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  let g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  g.close();
  now += 1000;
  g = await openRegistry(dir, policy, () => now);
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  assert.equal(controlDenies(g).length, 1, "rebuilt on restart: no second line");
  await g.runs.admit("lab", r.runId, r.body());
  assert.equal(g.runs.find("lab", r.runId)!.denials.get("policy_denied"), 2, "the counts before admission are the run's");
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r, r.token({ nowSeconds: T0 + 1 }))), refusal("policy_denied"));
  assert.equal(controlDenies(g).length, 1, "adopted on admission: no second line");
  g.close();
  now += 1000;
  g = await openRegistry(dir, policy, () => now);
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r, r.token({ nowSeconds: T0 + 2 }))), refusal("policy_denied"));
  assert.equal(controlDenies(g).length, 1, "a line before the admission still counts after a restart");
  // A run a DELETE closes before any admission takes its earlier refusals into its end line.
  const early = runFor(lab, T0);
  await assert.rejects(g.runs.admit("lab", early.runId, deniedDelegation(early)), refusal("policy_denied"));
  await assert.rejects(g.runs.admit("lab", early.runId, deniedDelegation(early)), refusal("policy_denied"));
  await g.runs.close("lab", early.runId, "delete");
  const end = [...g.records.replay()].map((x) => x.record).find((x) => x.kind === "control" && x.event === "end" && x.run === early.runId);
  assert.deepEqual(end?.denials, { policy_denied: 2 });
  g.close();
});

// Protects (N4, the bound): past `controlDenialsMax` runs not held, a new run's first control denial is counted in
// controlRefusals, never written and never counted as unauthenticated; runs whose deadline has passed free their room. Breaks
// if: the overflow writes a line or lands in `unauthenticated`, or expired runs hold the bound until restart.
test("N4 past the bound on runs with first control denials, a new one is counted in controlRefusals only, until deadlines free room", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const g = await openRegistry(stateDir(), testPolicy({ lab }, (p) => (p.principals.lab.limits.runSeconds = 60)), () => now, { controlDenialsMax: 4 });
  // A deadline past runSeconds: verified and bound, so recorded, and refused before any admission.
  const refuse = (deadline: number) => {
    const r = runFor(lab, T0, { deadline });
    return assert.rejects(g.runs.admit("lab", r.runId, r.body()), refusal("policy_denied"));
  };
  for (const deadline of [T0 + 120, T0 + 120, T0 + 3600, T0 + 3600]) await refuse(deadline);
  const full = g.records.head.seq;
  await refuse(T0 + 7200);
  assert.equal(g.records.head.seq, full, "past the bound: no line");
  assert.equal(g.runs.controlRefusals.get("policy_denied"), 1);
  assert.equal(g.runs.unauthenticated.size, 0);
  // Two of the four deadlines pass: their room is freed, and new runs' first denials are written again.
  now = (T0 + 121) * 1000;
  await refuse(T0 + 7200);
  await refuse(T0 + 7200);
  assert.equal(g.records.head.seq, full + 2, "expired runs no longer hold the bound");
  await refuse(T0 + 7200);
  assert.equal(g.records.head.seq, full + 2, "full again");
  assert.equal(g.runs.controlRefusals.get("policy_denied"), 2);
  g.close();
});

const lineOf = (g: { records: { replay(): Iterable<{ record: Record<string, unknown> }> } }, runId: string, event: string) =>
  [...g.records.replay()].map((x) => x.record).find((x) => x.kind === "control" && x.event === event && x.run === runId);

// Protects (R1, spec §8.2 "Rebuild first-seen reasons on restart"): a run still awaiting its end keeps the first refusals the
// records hold, whatever its deadline at restart. Breaks if: replay drops a deny line because the deadline passed while the
// gateway was down, so the end line closing the run at restart carries no denials.
test("R1 a first control denial survives a restart past the run's deadline: the end line written at restart carries it", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  let g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0, { deadline: T0 + 60 });
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  await g.runs.admit("lab", r.runId, r.body());
  g.close();
  now = (T0 + 61) * 1000;
  g = await openRegistry(dir, policy, () => now);
  const end = lineOf(g, r.runId, "end");
  assert.equal(lineOf(g, r.runId, "closing")?.reason, "deadline");
  assert.deepEqual(end?.denials, { policy_denied: 1 });
  g.close();
});

// Protects (R2, spec §8.2 "include totals at kill/end"): a kill carries the run's totals even when the run is not held yet, and
// the end never has fewer than the kill flushed, across a restart. Breaks if: a kill before admission records `{}`, or replay
// ignores a kill's totals so the end line's totals go backwards.
test("R2 kill totals include refusals before admission, and the end never has fewer than the kill, across a restart", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  let g = await openRegistry(dir, policy, () => now);
  // Two refusals before admission, then a kill and (after a restart) a DELETE.
  const early = runFor(lab, T0);
  await assert.rejects(g.runs.admit("lab", early.runId, deniedDelegation(early)), refusal("policy_denied"));
  await assert.rejects(g.runs.admit("lab", early.runId, deniedDelegation(early)), refusal("policy_denied"));
  g.runs.killRun("lab", early.runId, "issuer", "operator");
  assert.deepEqual(lineOf(g, early.runId, "kill")?.denials, { policy_denied: 2 }, "the kill reads the run's refusals before admission");
  // A refusal before admission, the admission, a refused renewal for the same reason, then a kill: 2 at the kill.
  const held = runFor(lab, T0);
  await assert.rejects(g.runs.admit("lab", held.runId, deniedDelegation(held)), refusal("policy_denied"));
  await g.runs.admit("lab", held.runId, held.body());
  await assert.rejects(g.runs.admit("lab", held.runId, deniedDelegation(held, held.token({ nowSeconds: T0 + 1 }))), refusal("policy_denied"));
  g.runs.killRun("lab", held.runId, "issuer", "operator");
  assert.deepEqual(lineOf(g, held.runId, "kill")?.denials, { policy_denied: 2 });
  g.close();
  now += 1000;
  g = await openRegistry(dir, policy, () => now);
  await g.runs.close("lab", early.runId, "delete");
  await g.runs.close("lab", held.runId, "delete");
  assert.deepEqual(lineOf(g, early.runId, "end")?.denials, { policy_denied: 2 }, "not fewer than the kill");
  assert.deepEqual(lineOf(g, held.runId, "end")?.denials, { policy_denied: 2 }, "not fewer than the kill");
  g.close();
});

// Protects (round 3 F1): replay neither bypasses nor exhausts `controlDenialsMax`. Breaks if: a replayed run kill with empty
// totals takes a slot, so after a restart an unrelated run's first refusal goes unwritten; or replayed entries are taken past
// the bound, so two killed IDs both write a first line where one slot allows one.
test("F1 replay keeps the control-denial bound: an empty kill takes no slot, and recovered unheld IDs stay within it", async () => {
  const now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const one = { controlDenialsMax: 1 };
  // Kill unadmitted A with no prior refusal, reopen, then refuse a verified PUT for unrelated B: B writes its first line.
  {
    const dir = stateDir();
    let g = await openRegistry(dir, policy, () => now, one);
    const a = runFor(lab, T0);
    g.runs.killRun("lab", a.runId, "issuer", "operator");
    g.close();
    g = await openRegistry(dir, policy, () => now, one);
    const b = runFor(lab, T0);
    await assert.rejects(g.runs.admit("lab", b.runId, deniedDelegation(b)), refusal("policy_denied"));
    assert.deepEqual(controlDenies(g).map((d) => [d.run, d.reason]), [[b.runId, "policy_denied"]], "B's first line is written");
    assert.equal(g.runs.controlRefusals.size, 0);
    g.close();
  }
  // Kill two unadmitted IDs with empty totals, reopen, then PUT each with its valid body: one first line, one overflow count.
  {
    const dir = stateDir();
    let g = await openRegistry(dir, policy, () => now, one);
    const k1 = runFor(lab, T0);
    const k2 = runFor(lab, T0);
    g.runs.killRun("lab", k1.runId, "issuer", "operator");
    g.runs.killRun("lab", k2.runId, "issuer", "operator");
    g.close();
    g = await openRegistry(dir, policy, () => now, one);
    await assert.rejects(g.runs.admit("lab", k1.runId, k1.body()), refusal("run_killed"));
    await assert.rejects(g.runs.admit("lab", k2.runId, k2.body()), refusal("run_killed"));
    assert.deepEqual(controlDenies(g).map((d) => [d.run, d.reason]), [[k1.runId, "run_killed"]], "one first line");
    assert.deepEqual(Object.fromEntries(g.runs.controlRefusals), { run_killed: 1 }, "one overflow count");
    g.close();
  }
  // Two unadmitted IDs refused before a restart, reopened with one slot: the second recovered ID is past the bound, so a new
  // reason for it is counted, not written.
  {
    const dir = stateDir();
    let g = await openRegistry(dir, policy, () => now);
    const k1 = runFor(lab, T0);
    const k2 = runFor(lab, T0);
    await assert.rejects(g.runs.admit("lab", k1.runId, deniedDelegation(k1)), refusal("policy_denied"));
    await assert.rejects(g.runs.admit("lab", k2.runId, deniedDelegation(k2)), refusal("policy_denied"));
    g.close();
    g = await openRegistry(dir, policy, () => now, one);
    const before = controlDenies(g).length;
    g.runs.killRun("lab", k2.runId, "issuer", "operator");
    await assert.rejects(g.runs.admit("lab", k2.runId, k2.body()), refusal("run_killed"));
    assert.equal(controlDenies(g).length, before, "no first line past the bound");
    assert.deepEqual(Object.fromEntries(g.runs.controlRefusals), { run_killed: 1 });
    g.close();
  }
});

// Protects (round 3 F1): a held ID's first refusals recovered on replay (R1) are kept apart from the bound: they neither take
// another ID's slot nor are dropped because the bound is full. Breaks if: recovery for a run the records admit counts against
// `controlDenialsMax` or is lost to it.
test("F1 first refusals of runs the records admit are recovered apart from the bound and displace no other ID", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const one = { controlDenialsMax: 1 };
  const dir = stateDir();
  let g = await openRegistry(dir, policy, () => now, one);
  const held = runFor(lab, T0, { deadline: T0 + 60 });
  const other = runFor(lab, T0);
  await assert.rejects(g.runs.admit("lab", other.runId, deniedDelegation(other)), refusal("policy_denied"));
  await assert.rejects(g.runs.admit("lab", held.runId, deniedDelegation(held)), refusal("policy_denied"));
  assert.deepEqual(Object.fromEntries(g.runs.controlRefusals), { policy_denied: 1 }, "the bound was full for held's refusal");
  g.close();
  // Write held's refusal directly (as a gateway with room would have), then admit it.
  g = await openRegistry(dir, policy, () => now);
  await assert.rejects(g.runs.admit("lab", held.runId, deniedDelegation(held)), refusal("policy_denied"));
  await g.runs.admit("lab", held.runId, held.body());
  g.close();
  now = (T0 + 61) * 1000;
  g = await openRegistry(dir, policy, () => now, one);
  assert.deepEqual(lineOf(g, held.runId, "end")?.denials, { policy_denied: 1 }, "R1: recovered whatever the bound");
  await assert.rejects(g.runs.admit("lab", other.runId, deniedDelegation(other)), refusal("policy_denied"));
  assert.equal(controlDenies(g).filter((d) => d.run === other.runId).length, 1, "other kept its slot: no second first line");
  assert.deepEqual(Object.fromEntries(g.runs.controlRefusals), {}, "nothing overflowed");
  g.close();
});

// Protects (round 3 F2): a kill after a restart never reports less than the durable end total. Breaks if: replay restores a
// closed run's state from its end line but not the denials it recorded, so a later kill carries fewer.
test("F2 a kill after restart carries the end line's totals; the frozen receipt is unchanged", async () => {
  let now = T0 * 1000;
  const lab = signer("lab");
  const policy = testPolicy({ lab });
  const dir = stateDir();
  let g = await openRegistry(dir, policy, () => now);
  const r = runFor(lab, T0);
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  await assert.rejects(g.runs.admit("lab", r.runId, deniedDelegation(r)), refusal("policy_denied"));
  const receipt = await g.runs.close("lab", r.runId, "delete");
  g.close();
  now += 1000;
  g = await openRegistry(dir, policy, () => now);
  g.runs.checkId("lab", r.runId);
  g.runs.killRun("lab", r.runId, "issuer", "operator");
  assert.equal(controlDenies(g).length, 1);
  assert.equal((lineOf(g, r.runId, "end")?.denials as Record<string, number>).policy_denied, 2);
  assert.equal((lineOf(g, r.runId, "kill")?.denials as Record<string, number>).policy_denied, 2);
  assert.deepEqual(await g.runs.close("lab", r.runId, "delete"), receipt, "the frozen receipt is unchanged");
  g.close();
});
