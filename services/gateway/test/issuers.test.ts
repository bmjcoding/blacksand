// Durable issuer suspension, gateway side (addendum §3 steps 1–3, 5–7), on real sockets (paths.ts) and on the tools harness
// for storage faults. The channel itself (suspend.ts) is suspend.test.ts's. Protects: a suspension blocks in memory first, cuts
// streams and tunnels, ends admissions, syncs one journal row and answers only after the snapshot's ACK; refusals are 403
// issuer_suspended on both carriers, also after a restart (denial hashes from admit lines); a resume needs the suspended row's
// generation, fences fresh admissions by clock and `iat`, and a retry after a lost ACK and a restart republishes without a
// change; a stale generation is 409; a failed sync keeps the restriction; loosening is gated, tightening never.
// Breaks if any step runs out of order, a permissive snapshot is published while blocked, or a refusal changes code.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { realFs, type FsOps } from "../src/atomic.ts";
import { newRunId, newRunKey, runKeySha256 } from "../src/ed25519-jwt.ts";
import { Refusal } from "../src/http.ts";
import { Journal } from "../src/journal.ts";
import { RecordsUnavailable } from "../src/records.ts";
import { resolveResume } from "../src/runs.ts";
import { initState, openState } from "../src/state.ts";
import { contractCase, type ContractCase } from "./contract.ts";
import { EXAMPLE_POLICY, IMAGE, POLICY_SHA, stateDir, unflushedFs } from "./fixture.ts";
import { FakePublisher, GRANTS, startPaths, withLogin, type Answer } from "./paths.ts";
import { messagesStream } from "./stack.ts";
import { SHARED_LEAF, testRoot } from "./test-root.ts";
import { ISS, harness, type Harness } from "./stub-tools.ts";

let open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(open.map((x) => x.close().catch(() => undefined)));
  open = [];
});
const keep = <T extends { close(): Promise<void> }>(x: T): T => (open.push(x), x);
const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
function is(answer: Answer, c: ContractCase): void {
  assert.equal(answer.status, c.status, `${c.id}: ${answer.body}`);
  if (c.code !== undefined) {
    assert.equal(answer.headers["x-blacksand-refusal"], c.code, c.id);
    assert.equal(answer.json?.error?.code, c.code, c.id);
  }
}
const refusedWith = (code: string) => (e: { answer?: Answer }) => e.answer?.headers["x-blacksand-refusal"] === code;
/** A clock tests move: real time plus an offset in whole seconds. */
const clock = () => {
  const c = { offset: 0, now: () => Date.now() + c.offset * 1000 };
  return c;
};
const fast = (raw: Record<string, any>): void => {
  if (raw.standing) Object.assign(raw.standing, { heartbeatMs: 50, ackMs: 150, leaseMs: 400 });
  raw.capacity.runs = 64;
};

test("contract suspend: owner suspension blocks the issuer, closes its streams and admissions, and answers after the ACK", async () => {
  const c = contractCase("suspend");
  let release: (() => void) | null = null;
  const publisher = new FakePublisher();
  const p = keep(await startPaths({
    standing: publisher, mutate: fast,
    handler: (_q, res) => {
      // Only the first stream is held open; later requests (the sibling's) complete at once.
      if (release !== null) return messagesStream(res);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: {"type":"message_start","message":{"model":"demo-model","usage":{"input_tokens":1}}}\n\n`);
      release = () => res.end();
    },
  }));
  await withLogin(p);
  const cli = await p.admit("cli");
  const sandbox = await p.admit("sandbox");
  const stream = p.messages("cli-gw", cli.runKey);
  await until(() => release !== null);
  const r = await p.admin("POST", `/admin/v1/issuers/${c.subject}/suspend`, { reason: "compromise" });
  is(r, c);
  assert.deepEqual(r.json, { iss: "cli", generation: 1, suspended: true });
  // streams-and-tunnels-closed: the open stream is cut, never finished.
  const cut = await stream;
  assert.doesNotMatch(cut.body, /message_stop/);
  (release as unknown as () => void)();
  // One durable row, the evidence line, the admission ended, the committed snapshot published.
  const row = p.gateway.gw.journal.issuer("cli")!;
  assert.deepEqual([row.op, row.generation, row.suspended, row.reason, row.actor], ["issuer-state", 1, true, "compromise", "owner"]);
  assert.deepEqual(Journal.open(path.join(p.stateDir, "journal.jsonl")).issuer("cli"), row, "synced to disk");
  const lines = [...p.gateway.gw.records.replay()].map((x) => x.record);
  assert.ok(lines.some((l) => l.event === "issuer-suspend" && l.iss === "cli" && l.generation === 1));
  assert.ok(lines.some((l) => l.event === "end" && l.run === cli.runId && l.reason === "suspended"));
  assert.deepEqual(publisher.published.at(-1), { generation: 1, suspended: ["cli"] });
  // Both carriers are refused 403 issuer_suspended; the sibling on the same path is untouched.
  for (const carrier of [cli.runKey, cli.token]) assert.equal((await p.messages("cli-gw", carrier)).headers["x-blacksand-refusal"], "issuer_suspended");
  assert.notEqual((await p.messages("cli-gw", sandbox.runKey)).headers["x-blacksand-refusal"], "issuer_suspended");
  assert.equal(p.gateway.gw.runs.find("sandbox", sandbox.runId)!.state, "live");
  // An identical retry reconciles without a new generation; reads, kill and DELETE stay available to the issuer.
  assert.deepEqual((await p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "compromise" })).json, { iss: "cli", generation: 1, suspended: true });
  assert.equal((await p.control("cli", "GET", `/control/v1/sessions/${cli.sessionId}/status`)).status, 200);
  assert.equal((await p.control("cli", "POST", `/control/v1/runs/${cli.runId}/kill`, {})).status, 200);
  assert.equal((await p.control("cli", "DELETE", `/control/v1/runs/${cli.runId}`)).status, 200);
  // Unknown issuer, bad bodies.
  assert.equal((await p.admin("POST", "/admin/v1/issuers/nobody/suspend", { reason: "operator" })).headers["x-blacksand-refusal"], "not_found");
  for (const body of [{}, { reason: "because" }, { reason: "operator", extra: 1 }]) assert.equal((await p.admin("POST", "/admin/v1/issuers/apps/suspend", body)).headers["x-blacksand-refusal"], "invalid_request");
});

test("a suspension cuts the issuer's open tunnels (no publisher in the cluster: the cut is local)", async () => {
  const h: Harness = keep(await harness());
  const { key, runId } = await h.admit();
  const socket = net.connect(h.connectPort, "127.0.0.1");
  const closed = new Promise<void>((r) => socket.once("close", () => r()));
  let head = "";
  socket.on("error", () => {});
  socket.on("data", (d) => (head += d.toString("latin1")));
  socket.write(`CONNECT egress.example:${h.egress.port} HTTP/1.1\r\nHost: egress.example:${h.egress.port}\r\nProxy-Authorization: Basic ${Buffer.from(`run:${key}`).toString("base64")}\r\n\r\n`);
  await until(() => head.startsWith("HTTP/1.1 200"));
  assert.deepEqual(await h.gw.issuers.suspend(ISS, { reason: "operator" }), { iss: ISS, generation: 1, suspended: true });
  await closed;
  await until(() => h.lines("call").some((l) => l.event === "end" && l.run === runId));
  assert.equal(h.gw.runs.find(ISS, runId)!.state, "ended");
  assert.throws(() => h.gw.runs.byRunKey(key, "cluster-gw"), (e: unknown) => e instanceof Refusal && e.code === "issuer_suspended");
});

test("contract lost-ack: no ACK in ackMs disconnects and answers 503 suspend_unavailable; the suspension stays in force", async () => {
  const c = contractCase("lost-ack");
  const publisher = new FakePublisher();
  const p = keep(await startPaths({ standing: publisher, mutate: fast }));
  const cli = await p.admit("cli");
  // The first snapshot was acknowledged (admission waits for it); egress stops answering now.
  publisher.ack = false;
  is(await p.admin("POST", `/admin/v1/issuers/${c.subject}/suspend`, { reason: "operator" }), c);
  assert.deepEqual([publisher.disconnected, publisher.closed], [1, 0], "disconnected, not closed: the channel reconnects");
  assert.equal(p.gateway.gw.journal.issuer("cli")!.suspended, true, "durable even so");
  assert.equal((await p.messages("cli-gw", cli.runKey)).headers["x-blacksand-refusal"], "issuer_suspended");
  // A retry once egress answers reconciles to the same generation.
  publisher.ack = true;
  assert.deepEqual((await p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "operator" })).json, { iss: "cli", generation: 1, suspended: true });
});

test("contract no-renewal: a suspended issuer's renewal and fresh admission are 403 issuer_suspended", async () => {
  const c = contractCase("no-renewal");
  const p = keep(await startPaths({ standing: new FakePublisher(), mutate: fast }));
  const cli = await p.admit("cli");
  await p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "operator" });
  is(await p.control(c.issuer as "cli", "PUT", `/control/v1/runs/${cli.runId}`, cli.renewal(Math.floor(Date.now() / 1000) + 1).body), c);
  await assert.rejects(p.admit("cli"), refusedWith("issuer_suspended"));
  // The sibling issuer on the same path still admits.
  assert.ok((await p.admit("sandbox")).runId);
});

test("contract resume, skew, post-cooldown: resume needs the suspended generation; fresh tokens past the fence only", async () => {
  const t = clock();
  const p = keep(await startPaths({ standing: new FakePublisher(), mutate: fast, now: t.now }));
  const cli = await p.admit("cli");
  const sus = await p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "compromise" });
  const suspendedAt = Math.floor(Date.parse(p.gateway.gw.journal.issuer("cli")!.at) / 1000);
  t.offset += 2;
  const resume = contractCase("resume");
  const r = await p.admin("POST", `/admin/v1/issuers/${resume.subject}/resume`, { generation: sus.json.generation });
  is(r, resume);
  assert.deepEqual(r.json, { iss: "cli", generation: 2, suspended: false });
  const row = p.gateway.gw.journal.issuer("cli")!;
  assert.deepEqual([row.suspended, row.priorGeneration, row.notBeforeIat], [false, 1, suspendedAt + 30]);
  assert.deepEqual(p.publisher!.published.at(-1), { generation: 2, suspended: [] });
  assert.ok([...p.gateway.gw.records.replay()].some((x) => x.record.event === "issuer-resume" && x.record.priorGeneration === 1), "the completion is recorded");
  // fresh-admission-required: the old run and its key stay gone.
  assert.equal((await p.control("cli", "PUT", `/control/v1/runs/${cli.runId}`, cli.renewal(Math.floor(t.now() / 1000)).body)).headers["x-blacksand-refusal"], "issuer_suspended", "inside the cooldown");
  assert.equal((await p.messages("cli-gw", cli.runKey)).headers["x-blacksand-refusal"], "run_unknown");
  // Inside the cooldown a fresh token is refused (clock), at the boundary an `iat` equal to the fence is refused (skew) ...
  await assert.rejects(p.admit("cli"), refusedWith("issuer_suspended"));
  t.offset = suspendedAt + 30 - Math.floor(Date.now() / 1000);
  const skew = contractCase("skew");
  await assert.rejects(p.admit("cli", { nowSeconds: row.notBeforeIat! }), (e: { answer?: Answer }) => (is(e.answer!, skew), true));
  // ... and the next integer second within the allowed skew is admitted at the boundary.
  const post = contractCase("post-cooldown");
  const next = await p.admit("cli", { nowSeconds: row.notBeforeIat! + 1 });
  assert.equal(post.status, 200, "admit throws unless the PUT answered 200");
  assert.ok(next.runId);
  // Renewing the run closed by the suspension still needs a fresh ID: the old one is closed for good.
  assert.equal((await p.control("cli", "PUT", `/control/v1/runs/${cli.runId}`, cli.renewal(row.notBeforeIat! + 2).body)).headers["x-blacksand-refusal"], "run_conflict");
  // A key reserved by the suspended admission is never reused through its deadline.
  const nowS = Math.floor(t.now() / 1000);
  const reuse = newRunId("cli-", nowS + 600);
  const token = p.signers.cli.sign({ runId: reuse, sessionId: "cli-reuse", deadline: nowS + 600, subject: "agent", grants: GRANTS.cli, nowSeconds: row.notBeforeIat! + 2 });
  assert.equal((await p.control("cli", "PUT", `/control/v1/runs/${reuse}`, { token, runKeySha256: runKeySha256(cli.runKey), deadline: nowS + 600, delegations: {} })).headers["x-blacksand-refusal"], "run_conflict");
});

test("contract restart-jwt, restart-key: a suspended issuer's carriers are 403 issuer_suspended after a restart", async () => {
  const publisher = new FakePublisher();
  const first = await startPaths({ standing: publisher, mutate: fast });
  const cli = await first.admit("cli");
  const sandbox = await first.admit("sandbox");
  await first.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "compromise" });
  await first.close();
  const p = keep(await startPaths({ standing: publisher, mutate: fast, dir: first.dir, stateDir: first.stateDir, signers: first.signers }));
  is(await p.messages("cli-gw", cli.token), contractCase("restart-jwt"));
  is(await p.messages("cli-gw", cli.runKey), contractCase("restart-key"));
  // Denial hashes answer only on their own path; a stranger's key and the sibling's dormant key are still unknown.
  assert.equal((await p.messages("apps-gw", cli.runKey)).headers["x-blacksand-refusal"], "run_unknown");
  assert.equal((await p.messages("cli-gw", newRunKey())).headers["x-blacksand-refusal"], "run_unknown");
  assert.equal((await p.messages("cli-gw", sandbox.runKey)).headers["x-blacksand-refusal"], "run_unknown");
  // The sibling reattaches with its full PUT; the suspended issuer cannot.
  assert.equal((await p.control("sandbox", "PUT", `/control/v1/runs/${sandbox.runId}`, { token: sandbox.token, runKeySha256: runKeySha256(sandbox.runKey), deadline: sandbox.deadline, delegations: {} })).status, 200);
  assert.equal((await p.control("cli", "PUT", `/control/v1/runs/${cli.runId}`, { token: cli.token, runKeySha256: runKeySha256(cli.runKey), deadline: cli.deadline, delegations: {} })).headers["x-blacksand-refusal"], "issuer_suspended");
});

test("contract retry-resume, old-resume: a committed resume whose ACK was lost republishes after a restart; stale generations are 409", async () => {
  const publisher = new FakePublisher();
  const first = await startPaths({ standing: publisher, mutate: fast });
  await first.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "operator" });
  publisher.ack = false;
  assert.equal((await first.admin("POST", "/admin/v1/issuers/cli/resume", { generation: 1 })).headers["x-blacksand-refusal"], "suspend_unavailable");
  assert.equal(first.gateway.gw.journal.issuer("cli")!.generation, 2, "the resume is committed");
  // Admission stays closed until the ACK.
  await assert.rejects(first.admit("cli"), refusedWith("issuer_suspended"));
  await first.close();
  const again = new FakePublisher();
  const p = keep(await startPaths({ standing: again, mutate: fast, dir: first.dir, stateDir: first.stateDir, signers: first.signers }));
  const retry = contractCase("retry-resume");
  const r = await p.admin("POST", `/admin/v1/issuers/${retry.subject}/resume`, { generation: 1 });
  is(r, retry);
  assert.deepEqual(r.json, { iss: "cli", generation: 2, suspended: false }, "same-generation");
  assert.equal(p.gateway.gw.journal.generation, 2, "nothing new was written");
  assert.deepEqual(again.published.at(-1), { generation: 2, suspended: [] });
  // Suspend again (generation 3): resuming 1 or 2 is stale; 3 resumes.
  await p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "operator" });
  const old = contractCase("old-resume");
  is(await p.admin("POST", `/admin/v1/issuers/${old.subject}/resume`, { generation: 1 }), old);
  is(await p.admin("POST", "/admin/v1/issuers/cli/resume", { generation: 2 }), old);
  is(await p.admin("POST", "/admin/v1/issuers/apps/resume", { generation: 3 }), old);
  assert.equal((await p.admin("POST", "/admin/v1/issuers/cli/resume", { generation: 3 })).json.generation, 4);
  assert.equal((await p.admin("POST", "/admin/v1/issuers/nobody/resume", { generation: 3 })).headers["x-blacksand-refusal"], "not_found");
  for (const body of [{}, { generation: 0 }, { generation: "3" }, { generation: 3, extra: 1 }]) assert.equal((await p.admin("POST", "/admin/v1/issuers/cli/resume", body)).headers["x-blacksand-refusal"], "invalid_request");
});

test("policy change at generation zero and under suspension: the rows, not the policy, decide", async () => {
  const publisher = new FakePublisher();
  const first = await startPaths({ standing: publisher, mutate: fast });
  await first.close();
  // Generation zero: a new policy publishes an empty snapshot at generation 0.
  const second = await startPaths({ standing: publisher, mutate: (raw) => (fast(raw), (raw.standing.egressPolicySha256 = "c".repeat(64))), dir: first.dir, stateDir: first.stateDir, signers: first.signers });
  await second.gateway.gw.issuers.sync();
  assert.deepEqual(publisher.published.at(-1), { generation: 0, suspended: [] });
  await second.admin("POST", "/admin/v1/issuers/apps/suspend", { reason: "operator" });
  await second.close();
  // Under suspension: another policy keeps the issuer suspended at the same generation.
  const third = keep(await startPaths({ standing: publisher, mutate: (raw) => (fast(raw), (raw.capacity.idleMs = 20_000)), dir: first.dir, stateDir: first.stateDir, signers: first.signers }));
  await third.gateway.gw.issuers.sync();
  assert.deepEqual(publisher.published.at(-1), { generation: 1, suspended: ["apps"] });
  await assert.rejects(third.admit("apps"), refusedWith("issuer_suspended"));
});

test("a policy whose standing volume is not this state's volume refuses to start with state_unavailable", async () => {
  await assert.rejects(startPaths({ standing: new FakePublisher(), mutate: (raw) => (raw.standing.volume = "0".repeat(64)) }), (e: unknown) => (e as { code?: string }).code === "state_unavailable");
});

// Addendum §3 step 1: loosening is gated explicitly (import, activate, restore, resume, the owner's check); a suspension, a kill
// and a DELETE are never held back as loosening. Breaks if blocked state stops a tightening or lets a loosening through.
test("R2-9 F8 the loosening gate: blocked state stops resume and imports, never suspension, kill or DELETE; a fenced suspension answers 503 state_unavailable", async () => {
  const p = keep(await startPaths({ standing: new FakePublisher(), mutate: fast }));
  await withLogin(p);
  const cli = await p.admit("cli");
  p.gateway.gw.runs.fence();
  const code = (a: Answer) => a.headers["x-blacksand-refusal"];
  // Never held back as a loosening: the suspension takes effect (memory and journal); a fenced gateway publishes nothing (R1-1),
  // so it answers 503 for the channel, not for the gate.
  const suspended = await p.admin("POST", "/admin/v1/issuers/apps/suspend", { reason: "operator" });
  assert.equal(p.gateway.gw.journal.issuer("apps")?.suspended, true, "suspension");
  // R2-9 F8: the answer itself, not its prose: 503 state_unavailable, because a fenced gateway publishes nothing.
  assert.equal(suspended.status, 503);
  assert.equal(code(suspended), "state_unavailable");
  assert.equal((await p.admin("POST", `/admin/v1/issuers/cli/runs/${cli.runId}/kill`, {})).status, 200, "kill");
  assert.equal((await p.admin("DELETE", "/admin/v1/providers/anthropic/credentials/ultra-a")).status, 200, "DELETE");
  assert.equal(code(await p.admin("POST", "/admin/v1/issuers/apps/resume", { generation: 1 })), "state_unavailable", "resume");
  assert.equal(code(await p.admin("POST", "/admin/v1/providers/anthropic/credentials", { label: "ultra-a", material: { token: "x" } })), "state_unavailable", "import");
  assert.equal(code(await p.admin("POST", "/admin/v1/providers/anthropic/credentials/ultra-a/activate", {})), "state_unavailable", "activate");
  assert.equal(code(await p.admin("POST", `/admin/v1/issuers/cli/sessions/${cli.sessionId}/restore`, {})), "state_unavailable", "restore");
  assert.equal((await p.admin("GET", "/admin/v1/providers")).status, 200, "reads");
});

// Addendum §3 step 3 "Check inside locked admission, after each wait and just before dispatch or release": admissions racing a
// suspension either finish first and are ended by it, or are refused; none is live afterwards. Breaks if one slips through.
test("race: PUTs and streams racing a suspension leave no live run of the issuer", async () => {
  const p = keep(await startPaths({ standing: new FakePublisher(), mutate: fast }));
  await withLogin(p);
  const before = await Promise.all([p.admit("cli"), p.admit("cli")]);
  const streams = before.map((r) => p.messages("cli-gw", r.runKey));
  const racing = Array.from({ length: 8 }, () => p.admit("cli").then((r) => r, (e: { answer?: Answer }) => e.answer));
  const suspended = p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "compromise" });
  const late = Array.from({ length: 4 }, () => p.admit("cli").then((r) => r, (e: { answer?: Answer }) => e.answer));
  assert.equal((await suspended).status, 200);
  for (const r of [...(await Promise.all(racing)), ...(await Promise.all(late))]) {
    if (r && "status" in r) assert.equal(r.headers["x-blacksand-refusal"], "issuer_suspended");
  }
  await Promise.all(streams);
  for (const run of p.gateway.gw.runs.runs()) if (run.iss === "cli") assert.notEqual(run.state, "live", run.runId);
  for (const r of before) assert.equal((await p.messages("cli-gw", r.runKey)).headers["x-blacksand-refusal"], "issuer_suspended");
});

// ---- Storage faults (tools harness: no publisher, injected file system) ----

/** A file system whose journal writes fail before the rename (`certain`) or after it, at the directory sync (`uncertain`). */
function faults(): { fs: FsOps; mode: "none" | "certain" | "uncertain" } {
  const control = { mode: "none" as "none" | "certain" | "uncertain", fs: unflushedFs };
  let renamed = false;
  control.fs = {
    ...unflushedFs,
    open: (file, flags, mode) => {
      if (control.mode === "certain" && path.basename(file).startsWith("journal.jsonl.")) throw Object.assign(new Error("injected"), { code: "EIO" });
      return realFs.open(file, flags, mode);
    },
    rename: (from, to) => {
      realFs.rename(from, to);
      renamed = control.mode === "uncertain" && path.basename(to) === "journal.jsonl";
    },
    fsync: (fd) => {
      if (renamed) {
        renamed = false;
        throw Object.assign(new Error("injected dir sync"), { code: "EIO" });
      }
      unflushedFs.fsync(fd);
    },
  };
  return control;
}

test("fault every sync: a failed suspension write keeps the block and fences; failed resume steps keep the issuer suspended", async () => {
  const f = faults();
  const h: Harness = keep(await harness({ fs: f.fs }));
  const { key } = await h.admit();
  f.mode = "certain";
  await assert.rejects(h.gw.issuers.suspend(ISS, { reason: "operator" }), (e: unknown) => e instanceof Refusal && e.code === "state_unavailable");
  assert.equal(h.gw.runs.issuerBlocked(ISS), true, "blocked in memory");
  assert.equal(h.gw.runs.stateBlocked(), true, "recovery fenced");
  assert.throws(() => h.gw.runs.byRunKey(key, "cluster-gw"), (e: unknown) => e instanceof Refusal && e.code === "issuer_suspended");
  f.mode = "none";
  await h.restart();
  assert.equal(h.gw.runs.issuerBlocked(ISS), false, "the row never reached disk: a restart starts unsuspended, the owner suspends again");
  assert.equal((await h.gw.issuers.suspend(ISS, { reason: "operator" })).generation, 1);

  // Records failing do not stop the journal row: the suspension is durable and answered.
  const g: Harness = keep(await harness());
  await g.admit();
  g.gw.records.append = () => {
    throw new RecordsUnavailable("injected");
  };
  assert.deepEqual(await g.gw.issuers.suspend(ISS, { reason: "operator" }), { iss: ISS, generation: 1, suspended: true });
  assert.equal(g.gw.journal.issuer(ISS)!.suspended, true);

  // Resume: an intent that cannot be recorded, a journal that cannot be written (certain), and an uncertain one.
  const r = faults();
  const k: Harness = keep(await harness({ fs: r.fs }));
  await k.gw.issuers.suspend(ISS, { reason: "operator" });
  const appendReal = k.gw.records.append.bind(k.gw.records);
  k.gw.records.append = () => {
    throw new RecordsUnavailable("injected");
  };
  await assert.rejects(k.gw.issuers.resume(ISS, { generation: 1 }), (e: unknown) => e instanceof Refusal && e.code === "records_unavailable");
  k.gw.records.append = appendReal;
  r.mode = "certain";
  await assert.rejects(k.gw.issuers.resume(ISS, { generation: 1 }), (e: unknown) => e instanceof Refusal && e.code === "state_unavailable");
  assert.equal(k.gw.journal.issuer(ISS)!.suspended, true);
  assert.ok(k.lines("control").some((l) => l.event === "issuer-resume-failed"), "a certain failure pairs its intent");
  r.mode = "uncertain";
  await assert.rejects(k.gw.issuers.resume(ISS, { generation: 1 }), (e: unknown) => e instanceof Refusal && e.code === "state_unavailable");
  assert.equal(k.gw.runs.stateBlocked(), true, "an uncertain resume fences");
  r.mode = "none";
  // The resumed row is on disk with its intent unpaired: a restart refuses until resolve-resume pairs it.
  await assert.rejects(k.restart(), /resume of issuer lab .* is unfinished/);
});

test("resolve-resume pairs only the outstanding intent: completion when the journal resumed, failure when it did not", () => {
  const dir = stateDir();
  const now = Date.now();
  const opened = openState(dir, { segmentBytes: 1 << 20, reserveBytes: 1 << 16, lineBytes: 16384, now: () => now });
  const start = { kind: "start" as const, event: "offline", volume: opened.volumeId, image: IMAGE, policy: POLICY_SHA, torn: null };
  opened.journal.suspendIssuer("cli", "operator");
  assert.throws(() => resolveResume(opened.records, opened.journal, "cli", start), /no unfinished resume/);
  opened.records.append({ kind: "control", event: "issuer-resume-intent", iss: "cli", generation: 1, actor: "owner" });
  assert.equal(resolveResume(opened.records, opened.journal, "cli", start), "issuer-resume-failed");
  assert.throws(() => resolveResume(opened.records, opened.journal, "cli", start), /no unfinished resume/, "once");
  opened.records.append({ kind: "control", event: "issuer-resume-intent", iss: "cli", generation: 1, actor: "owner" });
  opened.journal.resumeIssuer("cli", 1, 30);
  assert.equal(resolveResume(opened.records, opened.journal, "cli", start), "issuer-resume");
  opened.records.close();
});

test("journal issuer rows: one per issuer, generations allocated from the highest, strict shape on read", () => {
  const dir = stateDir();
  const file = path.join(dir, "journal.jsonl");
  const j = Journal.open(file);
  assert.equal(j.generation, 0);
  assert.equal(j.suspendIssuer("a", "operator").row.generation, 1);
  assert.equal(j.suspendIssuer("b", "compromise").row.generation, 2);
  assert.deepEqual(j.suspendIssuer("a", "compromise"), { row: j.issuer("a"), changed: false, durable: true }, "an identical retry keeps its row");
  const resumed = j.resumeIssuer("a", 1, 30);
  assert.deepEqual([resumed.generation, resumed.priorGeneration], [3, 1]);
  assert.throws(() => j.resumeIssuer("a", 1, 30), /suspended row's generation/);
  const back = Journal.open(file);
  assert.deepEqual(back.issuers(), j.issuers());
  for (const line of [
    { op: "issuer-state", iss: "a", generation: 1, suspended: true, actor: "owner", at: new Date().toISOString() },
    { op: "issuer-state", iss: "a", generation: 2, suspended: false, actor: "owner", at: new Date().toISOString(), priorGeneration: 2, notBeforeIat: 1 },
    { op: "issuer-state", iss: "a", generation: 1, suspended: true, actor: "issuer", at: new Date().toISOString(), reason: "operator" },
  ]) {
    fs.writeFileSync(file, `${JSON.stringify(line)}\n`);
    assert.throws(() => Journal.open(file), /damaged/, JSON.stringify(line));
  }
});

// The gateway's own process: a missing journal is exit 1 with the one code `state_unavailable` on stderr, nothing served.
test("contract lost-journal: a gateway started on a state directory without its journal exits 1 state_unavailable", () => {
  const c = contractCase("lost-journal");
  // Outside any temporary folder: the service refuses state there (Linux's /tmp included), which would be another failure.
  const dir = path.join(testRoot("gwj-"), "state");
  initState(dir);
  fs.rmSync(path.join(dir, "journal.jsonl"));
  const policy = fs.readFileSync(EXAMPLE_POLICY);
  const tlsDir = fileURLToPath(new URL("./tls/", import.meta.url));
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const out = spawnSync(process.execPath, [main, "serve"], {
    encoding: "utf8", timeout: 20_000,
    env: {
      // The state directory is a test's temporary one; the child's own temporary root is elsewhere so it is accepted as is.
      TMPDIR: path.join(os.homedir(), ".nonexistent-tmp-for-gateway-tests"), PATH: process.env.PATH ?? "",
      BLACKSAND_POLICY_FILE: EXAMPLE_POLICY, BLACKSAND_POLICY_SHA256: createHash("sha256").update(policy).digest("hex"), BLACKSAND_STATE_DIR: dir, BLACKSAND_IMAGE_DIGEST: IMAGE,
      BLACKSAND_TLS_CERT_FILE: path.join(tlsDir, "server.pem"), BLACKSAND_TLS_KEY_FILE: path.join(tlsDir, "server.key"),
      BLACKSAND_UPSTREAM_MCP_TOKEN: "mcp-upstream-token-for-tests-0001", BLACKSAND_HOOK_CONTENT_SCAN_TOKEN: "hook-token-for-tests-00000000001",
    },
  });
  assert.equal(out.status, c.exit, out.stderr);
  assert.equal(out.stderr, `${c.code}\n`);
  assert.equal(out.stdout, "", "no ready line, nothing served");
});

// The service's own channel (server.ts → suspend.ts): with no stand-in publisher the gateway connects to egress's suspend
// socket, replays its committed snapshot on the hello, and a suspension answers 200 only after egress ACKs its frame. A raw
// egress stand-in speaks the wire; the channel's timers are mocked, so the ACK window moves only when the test ticks it.
// Breaks if the gateway answers before the ACK, waits past ackMs for a lost one, or publishes without the egress pin.
// The clock is frozen while sockets keep the loop alive: a frame that never comes would otherwise wait forever.
test("the suspend channel: replay on hello, the suspension's frame carries the egress pin, 200 only after its ACK", { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const ACK_MS = 2000; // paths.ts's standing ackMs
  const dir = testRoot("gws-");
  const socket = path.join(dir, "s");
  // The hello carries the volume, which this stand-in learns from the state directory before the gateway connects.
  const state = stateDir();
  const volume = (JSON.parse(fs.readFileSync(path.join(state, "volume.json"), "utf8")) as { volumeId: string }).volumeId;
  const nonce = "0".repeat(32);
  const frames: Record<string, any>[] = [];
  const waiting: { count: number; generation: number; resolve: () => void }[] = [];
  /** Resolves when the stand-in has received `count` frames of `generation` (heartbeats repeat the current one). */
  const received = (generation: number, count = 1) => new Promise<void>((resolve) => {
    if (frames.filter((f) => f.generation === generation).length >= count) return resolve();
    waiting.push({ count, generation, resolve });
  });
  // "ack" answers each frame at once; "hold" keeps the ACKs until `release()`; "drop" never answers.
  let mode: "ack" | "hold" | "drop" = "ack";
  const held: (() => void)[] = [];
  const release = () => ((mode = "ack"), held.splice(0).forEach((ack) => ack()));
  const sockets = new Set<net.Socket>();
  const server = net.createServer((c) => {
    sockets.add(c);
    c.once("close", () => sockets.delete(c));
    c.on("error", () => {});
    c.write(`${JSON.stringify({ v: 1, nonce, volume, generation: 0, digest: null })}\n`);
    let buf = "";
    c.on("data", (d) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
        const frame = JSON.parse(buf.slice(0, i)) as Record<string, any>;
        buf = buf.slice(i + 1);
        frames.push(frame);
        const digest = createHash("sha256").update(JSON.stringify({ v: 1, volume: frame.volume, generation: frame.generation, suspended: frame.suspended })).digest("hex");
        const ack = () => c.write(`${JSON.stringify({ v: 1, nonce, generation: frame.generation, digest, applied: true })}\n`);
        if (mode === "ack") ack();
        else if (mode === "hold") held.push(ack);
        for (const w of [...waiting]) {
          if (frames.filter((f) => f.generation === w.generation).length >= w.count) (waiting.splice(waiting.indexOf(w), 1), w.resolve());
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(socket, () => r()));
  t.after(async () => {
    for (const c of sockets) c.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  /** Whether `answer` has settled once every I/O event already queued has run. */
  const settledYet = async (answer: Promise<unknown>) => {
    let settled = false;
    void answer.then(() => (settled = true), () => (settled = true));
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    return settled;
  };
  const p = keep(await startPaths({ standing: "channel", suspendSocket: socket, stateDir: state, mutate: (raw) => (raw.capacity.runs = 64) }));
  await received(0);
  assert.deepEqual([frames[0]!.generation, frames[0]!.suspended, frames[0]!.policySha256, frames[0]!.volume, frames[0]!.nonce], [0, [], "e".repeat(64), volume, nonce], "replay on hello");

  // A suspension waits for its ACK: through a heartbeat of the same frame, up to a millisecond short of ackMs.
  mode = "hold";
  const suspended = p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "operator" });
  await received(1);
  assert.deepEqual([frames.at(-1)!.suspended, frames.at(-1)!.policySha256], [["cli"], "e".repeat(64)], "the suspension's frame carries the egress pin");
  t.mock.timers.tick(ACK_MS - 1);
  await received(1, 2);
  assert.equal(await settledYet(suspended), false, "no answer before the ACK");
  release();
  assert.deepEqual((await suspended).json, { iss: "cli", generation: 1, suspended: true });

  // A lost ACK: still waiting at ackMs - 1, then 503 suspend_unavailable one millisecond later.
  mode = "drop";
  const lost = p.admin("POST", "/admin/v1/issuers/apps/suspend", { reason: "operator" });
  await received(2);
  t.mock.timers.tick(ACK_MS - 1);
  assert.equal(await settledYet(lost), false, "still waiting at ackMs - 1");
  t.mock.timers.tick(1);
  const answer = await lost;
  assert.deepEqual([answer.status, answer.headers["x-blacksand-refusal"]], [503, "suspend_unavailable"]);
});

// R1-1 N1: an unfinished resume (its completion record failed) fences the gateway. A later tightening must not publish: the
// journal says the resumed issuer is free while the records do not, and the snapshot would lift it at egress.
test("R1-1 N1 a fenced gateway closes its suspend publisher and never publishes, even for a later suspension", async () => {
  const publisher = new FakePublisher();
  const p = keep(await startPaths({ standing: publisher }));
  assert.equal((await p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "compromise" })).status, 200);
  const records = p.gateway.gw.records;
  const append = records.append.bind(records);
  records.append = (input) => {
    if (input.event === "issuer-resume") throw new RecordsUnavailable("injected");
    return append(input);
  };
  const resumed = await p.admin("POST", "/admin/v1/issuers/cli/resume", { generation: 1 });
  assert.equal(resumed.status, 503);
  assert.equal(p.gateway.gw.runs.stateBlocked(), true, "fenced");
  assert.ok(publisher.closed >= 1, "the channel is closed at the fence");
  records.append = append;
  const published = publisher.published.length;
  const later = await p.admin("POST", "/admin/v1/issuers/sandbox/suspend", { reason: "operator" });
  assert.equal(later.status, 503);
  assert.equal(publisher.published.length, published, "no snapshot while fenced");
  assert.equal(p.gateway.gw.runs.issuerBlocked("sandbox"), true, "the tightening still holds in memory");
});

// R1 ruling on A6: no admission before standing egress has acknowledged the first snapshot; the supervisor sees unavailable
// (suspend_unavailable) until then, and ready once it has.
test("R1-A6 admission and readiness wait for standing egress's first acknowledged snapshot", async () => {
  const publisher = new FakePublisher();
  publisher.ack = false;
  const p = keep(await startPaths({ standing: publisher, mutate: fast }));
  assert.deepEqual(p.gateway.health(), { ready: false, code: "suspend_unavailable" });
  const refused = (await p.admit("cli").then(() => assert.fail("admitted before the first snapshot"), (e: { answer: Answer }) => e.answer)) as Answer;
  assert.equal(refused.status, 503);
  assert.equal(refused.headers["x-blacksand-refusal"], "suspend_unavailable");
  assert.equal((await p.call("cli-gw", "GET", "/healthz")).status, 503);
  publisher.ack = true;
  await p.gateway.gw.issuers.sync();
  assert.deepEqual(p.gateway.health(), { ready: true, code: null });
  await p.admit("cli");
  // A fenced state is reported as such.
  p.gateway.gw.runs.fence();
  assert.deepEqual(p.gateway.health(), { ready: false, code: "state_unavailable" });
});

// R2-9 N3 (Neon round 2 PROBE HEALTHZ-DRIFT, real gateway and real egress): after standing egress goes away, /healthz must say
// what the supervisor's health says, not 200 from the first acknowledgement.
test("R2-9 N3 /healthz agrees with the supervisor's health after standing egress disconnects", async () => {
  const publisher = new FakePublisher();
  let up = true;
  (publisher as FakePublisher & { ready(): boolean }).ready = () => up;
  const p = keep(await startPaths({ standing: publisher, mutate: fast }));
  await p.gateway.gw.issuers.sync();
  assert.equal((await p.call("cli-gw", "GET", "/healthz")).status, 200);
  up = false;
  assert.deepEqual(p.gateway.health(), { ready: false, code: "suspend_unavailable" });
  assert.equal((await p.call("cli-gw", "GET", "/healthz")).status, 503);
});

// R2-9 N4: a start that fails at the bind leaves no suspend channel running. Since run fix F1 the bind comes first, so the
// channel is never opened at all (nothing published, nothing to close).
test("R2-9 N4 a gateway whose bind fails leaves no suspend publisher running", async () => {
  const publisher = new FakePublisher();
  const dir = testRoot("gwb-");
  // An unsafe leaf (world-writable) makes bindAll refuse.
  const leaf = path.join(dir, "cli-gw");
  fs.mkdirSync(leaf);
  fs.chmodSync(leaf, 0o777);
  for (const name of ["cli-control", "apps-control", "serve-control"]) (fs.mkdirSync(path.join(dir, name)), fs.chmodSync(path.join(dir, name), SHARED_LEAF));
  for (const name of ["serve-data", "admin"]) (fs.mkdirSync(path.join(dir, name)), fs.chmodSync(path.join(dir, name), 0o700));
  await assert.rejects(startPaths({ standing: publisher, mutate: fast, dir }), (e: unknown) => (e as { code?: string }).code === "bind_unsafe");
  assert.deepEqual([publisher.published.length, publisher.closed], [0, 0], "the channel was never opened");
});

// VM Node 26 rerun (control under load): one run's admission and its ten renewals were 403 and left no record line. The only
// 403 a valid, correctly bound admission can get is `issuer_suspended` (a suspended issuer, or the resume fence: iat at or
// before notBeforeIat, inside the ≤ 30 s cooldown after a resume), so this reproduces that case: the refusals are now readable,
// one `deny` line per (iss, run, reason), as data-plane refusals are; a held run's refused renewal coalesces through its own.
test("VM-1 a refused control PUT leaves its first deny line per (iss, run, reason), repeats counted, readable from the records", async () => {
  const p = keep(await startPaths({ standing: new FakePublisher(), mutate: fast }));
  assert.equal((await p.admin("POST", "/admin/v1/issuers/cli/suspend", { reason: "operator" })).status, 200);
  assert.equal((await p.admin("POST", "/admin/v1/issuers/cli/resume", { generation: 1 })).status, 200);
  // Inside the cooldown: the first admission and ten renewals of one run, all refused.
  const refused = (await p.admit("cli").then(() => assert.fail("admitted inside the resume cooldown"), (e: { answer: Answer }) => e.answer)) as Answer;
  assert.equal(refused.headers["x-blacksand-refusal"], "issuer_suspended");
  const denies = () => [...p.gateway.gw.records.replay()].map((x) => x.record).filter((r) => r.kind === "deny" && r.operation === "control.put");
  assert.equal(denies().length, 1, "the refused admission is in the records");
  const line = denies()[0]!;
  assert.deepEqual([line.iss, line.reason, line.status], ["cli", "issuer_suspended", 403]);
  assert.match(String(line.run), /^cli-/);
  // The same run's renewals: same (iss, run, reason), no new line.
  const signer = p.signers.cli;
  const deadline = Number(String(line.run).slice(4).split(".")[0]);
  for (let i = 1; i <= 10; i++) {
    const token = signer.sign({ runId: String(line.run), sessionId: "cli-sretry", deadline, subject: "agent", grants: { allowedTools: [], allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [], intranet: [], creditFallback: false, repos: {} }, nowSeconds: Math.floor(Date.now() / 1000) + i });
    const r = await p.control("cli", "PUT", `/control/v1/runs/${line.run}`, { token, runKeySha256: "a".repeat(64), deadline, delegations: {} });
    assert.equal(r.headers["x-blacksand-refusal"], "issuer_suspended");
  }
  assert.equal(denies().length, 1, "repeats are counted, not written");
  // A held run's refused renewal (one that changes its key binding, 409) coalesces through the run's own denials: one line.
  const run = await p.admit("sandbox");
  for (let i = 0; i < 3; i++) {
    const rebound = { ...run.renewal(Math.floor(Date.now() / 1000) + 5 + i).body, runKeySha256: "b".repeat(64) };
    assert.equal((await p.control("sandbox", "PUT", `/control/v1/runs/${run.runId}`, rebound)).headers["x-blacksand-refusal"], "run_conflict");
  }
  assert.equal(denies().filter((r) => r.run === run.runId).length, 1);
});

// Protects (R4): every refused control PUT is counted once in controlRefusals, the route's own refusals (ID parsing, body
// decoding) included, and none of them writes a line. Breaks if: an empty or malformed body, or an invalid ID, goes uncounted,
// or a refusal that reaches the registry is counted twice.
test("R4 a control PUT refused at the route (invalid ID, empty or malformed body) is counted once in controlRefusals, writing nothing", async () => {
  const p = keep(await startPaths({ mutate: fast }));
  const runs = p.gateway.gw.runs;
  const runId = `cli-${Math.floor(Date.now() / 1000) + 600}.${"ab".repeat(8)}`;
  const head = p.gateway.gw.records.head.seq;
  const put = async (target: string, body?: unknown) => (await p.control("cli", "PUT", target, body)).headers["x-blacksand-refusal"];
  assert.equal(await put(`/control/v1/runs/${runId}`), "invalid_request", "empty body");
  assert.equal(await put(`/control/v1/runs/${runId}`, "{not json"), "invalid_request", "malformed body");
  assert.equal(await put("/control/v1/runs/not%20an%20id", {}), "invalid_id", "invalid ID");
  assert.equal(await put(`/control/v1/runs/${runId}`, {}), "invalid_request", "a body the registry refuses");
  assert.deepEqual(Object.fromEntries(runs.controlRefusals), { invalid_request: 3, invalid_id: 1 });
  assert.equal(p.gateway.gw.records.head.seq, head, "no line for any of them");
});
