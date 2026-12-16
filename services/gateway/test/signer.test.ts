// The local signer (addendum v2 §5) on real Unix sockets: its startup checks, the three RPCs and their refusals, the token file,
// renewal every 240 s, stop, launcher loss and reconciling a close that got no answer. The gateway is a TLS control stand-in.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { realFs, type FsOps } from "../src/atomic.ts";
import { parseJwks, verifyRunJwt, createEd25519Authority } from "../src/ed25519-jwt.ts";
import { Fatal, createLifecycle, fatalCode } from "../src/lifecycle.ts";
import { realSystem, type BindSystem } from "../src/listen.ts";
import { loadSignerPolicy } from "../src/signer-policy.ts";
import { startSigner, type Signer } from "../src/signer.ts";
import { contractCase } from "./contract.ts";
import { PINS } from "./control-stand-in.ts";
import { IMAGE, POLICY_SHA, noAclSystem, signer as testAuthority, unflushedFs } from "./fixture.ts";
import { BEARER, GRANTS as PATH_GRANTS, ISSUERS, startPaths, type Issuer } from "./paths.ts";
import { GRANTS, rpc, signerLayout, start, until, type SignerLayout } from "./signer-fixture.ts";

const SIGNER = fileURLToPath(new URL("../src/signer.ts", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function quietLife() {
  const out: any[] = [];
  const life = createLifecycle({ role: "signer", mode: "production", stdout: { write: (l: string) => out.push(JSON.parse(l)) }, stderr: { write: () => undefined }, exit: () => undefined });
  return { life, out };
}

async function boot(o: Parameters<typeof signerLayout>[0] = {}, s: { now?: () => number; closeRetryMs?: number; admitRetryMs?: number; controlTimeoutMs?: number; fs?: FsOps; system?: BindSystem } = {}): Promise<{ layout: SignerLayout; signer: Signer; out: any[] }> {
  const layout = await signerLayout(o);
  cleanups.push(() => layout.cleanup());
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const { life, out } = quietLife();
  const signer = await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life, ...s });
  cleanups.push(() => signer.close());
  return { layout, signer, out };
}

const refusal = (a: { status: number; headers: Record<string, unknown>; body?: any; line?: any }, status: number, code: string) => {
  assert.equal(a.status, status);
  assert.equal(a.headers["x-blacksand-refusal"], code);
  assert.equal((a.body ?? a.line).error.code, code);
};
const journal = (layout: SignerLayout) => fs.readFileSync(path.join(layout.stateDir, "journal.jsonl"), "utf8");

test("signer: a start signs exactly the profile, admits it, and returns the run with a 0640 token file in the connector group", async () => {
  // node:fs itself, so a successful start and stop still syncs its journal and token file to the disk in the fast tier.
  const { layout, out } = await boot({}, { fs: realFs, system: realSystem });
  assert.deepEqual(out.map((l) => [l.event, l.listeners]), [["ready", ["cli-signer"]]]);
  const started = await start(layout.socket, { profile: "docs" });
  assert.equal(started.status, 200);
  const { runId, tokenFile, runKey, leaseExpiresAt, gateway } = started.line;
  assert.deepEqual(Object.keys(started.line).sort(), ["gateway", "leaseExpiresAt", "runId", "runKey", "tokenFile"]);
  assert.match(runId, /^cli-[0-9]+\.[0-9a-f]+$/);
  assert.match(runKey, /^[0-9a-f]{64}$/);
  assert.equal(gateway, "https://127.0.0.1:9443");
  assert.equal(tokenFile, path.join(layout.tokenRoot, runId));
  const st = fs.lstatSync(tokenFile);
  assert.ok(st.isFile());
  assert.equal(st.mode & 0o7777, 0o640);
  assert.equal(st.gid, layout.gid);
  // The file holds the token of the verified ACK; it signs the profile's grants and limits and nothing else.
  const put = layout.gateway.puts[0]!;
  assert.equal(fs.readFileSync(tokenFile, "utf8"), JSON.parse(put.raw).token);
  assert.deepEqual(put.claims.grants, GRANTS);
  assert.deepEqual(put.claims.limits, { runSeconds: 1800, calls: 20, gitCalls: 2 });
  assert.equal(put.claims.deadline - Math.floor(Date.parse(leaseExpiresAt) / 1000) <= 1800, true);
  assert.equal(put.claims.sub, "cli/docs");
  assert.ok(put.claims.sessionId.startsWith("cli-"));
  // The journal holds IDs and the run key's digest, never the key or a token.
  const j = journal(layout);
  assert.ok(j.includes(runId) && !j.includes(runKey) && !j.includes(JSON.parse(put.raw).token));
  assert.equal(fs.statSync(path.join(layout.stateDir, "journal.jsonl")).mode & 0o777, 0o600);

  // Stop: renewal ends, the file goes, the run is DELETEd, the held start connection ends.
  const stopped = await rpc(layout.socket, "/v1/stop", { runId });
  assert.deepEqual([stopped.status, stopped.body], [200, { runId, stopped: true }]);
  await started.ended;
  assert.equal(fs.existsSync(tokenFile), false);
  assert.deepEqual(layout.gateway.deletes, [`/control/v1/runs/${runId}`]);
  refusal(await rpc(layout.socket, "/v1/stop", { runId }), 401, "run_unknown");
  assert.match(journal(layout), new RegExp(`"op":"end"[^\\n]*"runId":"${runId.replace(".", "\\.")}"`));
});

test("signer: a journal line that cannot be synced is 503 state_unavailable, before any PUT or token file", async () => {
  let broken = false;
  const { layout } = await boot({}, { fs: { ...unflushedFs, fsync: (fd) => (broken ? (() => { throw Object.assign(new Error("injected EIO"), { code: "EIO" }); })() : unflushedFs.fsync(fd)) } });
  broken = true;
  refusal(await start(layout.socket), 503, "state_unavailable");
  assert.equal(layout.gateway.puts.length, 0, "nothing reached the gateway");
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), [], "no token file");
});

test("contract profile: an unknown profile is 403 policy_denied, before anything is signed or recorded", async () => {
  const c = contractCase("profile");
  const { layout } = await boot();
  const answer = await start(layout.socket, { profile: "nope" });
  refusal(answer, c.status!, c.code!);
  assert.equal(layout.gateway.puts.length, 0);
  assert.equal(fs.existsSync(path.join(layout.stateDir, "journal.jsonl")) ? journal(layout) : "", "");
  // No profile named: the default one.
  const started = await start(layout.socket, {});
  assert.equal(started.status, 200);
  assert.deepEqual(layout.gateway.puts[0]!.claims.grants, GRANTS);
  started.drop();
});

test("signer: refusals on its socket: 405, 404, 403 origin_forbidden, 400 invalid_request, 401 run_unknown, 429 capacity_exceeded", async () => {
  const { layout } = await boot({ policy: (p) => (p.startsPerMinute = 2) });
  refusal(await rpc(layout.socket, "/v1/start", undefined, { method: "GET" }), 405, "method_not_allowed");
  refusal(await rpc(layout.socket, "/v1/other", {}), 404, "not_found");
  refusal(await rpc(layout.socket, "/v1/start?x=1", {}), 404, "not_found");
  refusal(await rpc(layout.socket, "/v1/start", {}, { headers: { origin: "https://page.example" } }), 403, "origin_forbidden");
  for (const bad of ['{"profile":"docs","profile":"docs"}', '{"profile":"docs","grants":{}}', "[]", "{", '{"profile":7}']) {
    const a = await rpc(layout.socket, "/v1/start", bad);
    assert.ok(a.status === 400 || a.status === 403, bad);
  }
  refusal(await rpc(layout.socket, "/v1/start", '{"profile":"docs","limits":{"runSeconds":99999}}'), 400, "invalid_request");
  refusal(await rpc(layout.socket, "/v1/renew", { runId: "../etc" }), 400, "invalid_request");
  refusal(await rpc(layout.socket, "/v1/renew", { runId: "cli-1.00000000" }), 401, "run_unknown");
  refusal(await rpc(layout.socket, "/v1/stop", {}), 400, "invalid_request");
  refusal(await rpc(layout.socket, "/v1/start", "x".repeat(2048)), 413, "payload_too_large");
  assert.equal(layout.gateway.puts.length, 0);
  // The start rate: two this minute, then 429, before any PUT.
  const a = await start(layout.socket);
  const b = await start(layout.socket);
  refusal(await start(layout.socket), 429, "capacity_exceeded");
  assert.equal(layout.gateway.puts.length, 2);
  a.drop();
  b.drop();
});

test("signer: the start rate is counted from the journal, so a restart does not reset it", async () => {
  const { layout, signer } = await boot({ policy: (p) => (p.startsPerMinute = 1) });
  const a = await start(layout.socket);
  a.drop();
  await until(() => layout.gateway.deletes.length === 1, "the launcher-loss DELETE");
  await signer.close();
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const again = await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life: quietLife().life });
  cleanups.push(() => again.close());
  refusal(await start(layout.socket), 429, "capacity_exceeded");
});

test("signer: gateway refusals pass through by code; a pin mismatch or no answer is 503 state_unavailable, with no token file", async () => {
  let answer: { status: number; code: string } | "drop" | null = null;
  const { layout, out } = await boot({
    policy: (p) => (p.startsPerMinute = 50),
    reply: (_p, _n, res) => {
      if (!answer) return false;
      if (answer === "drop") res.socket?.destroy();
      else res.writeHead(answer.status, { "x-blacksand-refusal": answer.code }).end("{}");
      return true;
    },
  }, { admitRetryMs: 5 });
  for (const [status, code] of [[403, "policy_denied"], [403, "issuer_suspended"], [409, "run_conflict"], [401, "expired"], [429, "capacity_exceeded"], [503, "suspend_unavailable"]] as const) {
    answer = { status, code };
    refusal(await start(layout.socket), status, code);
  }
  answer = { status: 400, code: "invalid_request" };
  refusal(await start(layout.socket, { profile: "wide" }), 503, "state_unavailable");
  answer = "drop";
  const before = layout.gateway.puts.length;
  refusal(await start(layout.socket, { profile: "wide" }), 503, "state_unavailable");
  assert.equal(layout.gateway.puts.length - before, 3, "an unanswered first PUT is tried three times in all");
  answer = null;
  layout.gateway.pins.policySha256 = "9".repeat(64);
  refusal(await start(layout.socket, { profile: "wide" }), 503, "state_unavailable");
  assert.equal(out.at(-1).event, "unavailable");
  assert.equal(out.at(-1).code, "pin_mismatch");
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), [], "a token file only after a verified ACK");
  // The pinned gateway again: the next verified ACK makes the signer ready again.
  layout.gateway.pins.policySha256 = PINS.policySha256;
  const back = await start(layout.socket, { profile: "wide" });
  assert.equal(back.status, 200);
  assert.equal(out.at(-1).event, "ready");
  back.drop();
  // Every run that reached the gateway is closed: a refused, uncertain or mismatched admission is never left behind (an
  // unanswered one was tried three times first, the same bytes each time).
  const runIds = new Set(layout.gateway.puts.map((p) => p.claims.runId));
  await until(() => layout.gateway.deletes.length === runIds.size, "a DELETE per run");
  assert.deepEqual(new Set(layout.gateway.deletes), new Set([...runIds].map((id) => `/control/v1/runs/${id}`)));
});

test("signer: launcher loss (the start connection closes) ends renewal, removes the file and DELETEs the run", async () => {
  const { layout, signer } = await boot();
  const started = await start(layout.socket);
  assert.equal(signer.runs.size, 1);
  started.drop();
  await until(() => layout.gateway.deletes.length === 1 && signer.runs.size === 0, "launcher loss");
  assert.equal(fs.existsSync(started.line.tokenFile), false);
  refusal(await rpc(layout.socket, "/v1/renew", { runId: started.line.runId }), 401, "run_unknown");
});

test("signer: one renewal every 240 s replaces the token file atomically after its verified ACK; a refusal ends the run", async (t) => {
  let clock = Date.now();
  let refuse = false;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { layout, signer } = await boot(
    { reply: (_p, _n, res) => (refuse ? (res.writeHead(403, { "x-blacksand-refusal": "issuer_suspended" }).end("{}"), true) : false) },
    { now: () => clock },
  );
  const started = await start(layout.socket);
  const file = started.line.tokenFile;
  const first = fs.readFileSync(file, "utf8");
  const inode = fs.statSync(file).ino;
  clock += 239_000;
  t.mock.timers.tick(239_000);
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(layout.gateway.puts.length, 1, "nothing at 239 s");
  clock += 1_000;
  t.mock.timers.tick(1_000);
  await until(() => layout.gateway.puts.length === 2 && fs.readFileSync(file, "utf8") !== first, "the 240 s renewal");
  const second = fs.readFileSync(file, "utf8");
  assert.equal(second, JSON.parse(layout.gateway.puts[1]!.raw).token);
  assert.notEqual(fs.statSync(file).ino, inode, "replaced by rename, never rewritten in place");
  assert.equal(fs.statSync(file).mode & 0o7777, 0o640);
  const keys = parseJwks(createEd25519Authority({ issuer: "cli", audience: "fixture.cli", privateKeyPem: fs.readFileSync(layout.keyFile, "utf8") }).jwks());
  const claims = verifyRunJwt(second, keys, { issuer: "cli", audience: "fixture.cli", prefix: "cli-", nowSeconds: Math.floor(clock / 1000) });
  assert.ok(claims.exp <= Math.min(claims.iat + 600, claims.deadline));
  assert.equal(claims.iat, layout.gateway.puts[0]!.claims.iat + 240);

  // The renew RPC sends nothing while the token is fresh.
  const fresh = await rpc(layout.socket, "/v1/renew", { runId: started.line.runId });
  assert.equal(fresh.status, 200);
  assert.equal(layout.gateway.puts.length, 2);

  refuse = true;
  clock += 240_000;
  t.mock.timers.tick(240_000);
  await until(() => signer.runs.size === 0 && layout.gateway.deletes.length === 1, "the refused renewal ending the run");
  await started.ended;
  assert.equal(fs.existsSync(file), false, "a failed renewal never leaves (or extends) a token");
});

test("signer: the renew RPC renews only when a renewal is due", async () => {
  let clock = Date.now();
  const { layout } = await boot({}, { now: () => clock });
  const started = await start(layout.socket);
  assert.equal((await rpc(layout.socket, "/v1/renew", { runId: started.line.runId })).status, 200);
  assert.equal(layout.gateway.puts.length, 1);
  clock += 241_000;
  const due = await rpc(layout.socket, "/v1/renew", { runId: started.line.runId });
  assert.equal(due.status, 200);
  assert.equal(layout.gateway.puts.length, 2);
  assert.equal(due.body.leaseExpiresAt, new Date(layout.gateway.puts[1]!.claims.exp * 1000).toISOString());
  started.drop();
});

test("signer: a start an earlier process left open is closed at boot, never resumed; an unanswered DELETE is retried until answered", async () => {
  const layout = await signerLayout();
  cleanups.push(() => layout.cleanup());
  const runId = "cli-1797165000.0123456789abcdef";
  fs.writeFileSync(path.join(layout.stateDir, "journal.jsonl"), `${JSON.stringify({ v: 1, op: "start", at: 1, runId, sessionId: "cli-sx", deadline: 1797165000, profile: "docs", keySha256: "a".repeat(64) })}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(layout.tokenRoot, runId), "stale", { mode: 0o640 });
  layout.gateway.deleteAnswer = "drop";
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const signer = await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life: quietLife().life, closeRetryMs: 5 });
  cleanups.push(() => signer.close());
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), [], "leftover token files are removed");
  await until(() => layout.gateway.deletes.length >= 2, "a retried DELETE");
  layout.gateway.deleteAnswer = 200;
  await until(() => journal(layout).includes('"op":"end"'), "the reconciled end");
  assert.equal(layout.gateway.puts.length, 0, "never a PUT: the run is not resurrected");
  assert.match(journal(layout), /"result":"closed"/);
});

test("signer: startup refuses unpinned policy bytes, another uid, unprotected key or bearer, an open state directory or a wrong token directory", async () => {
  const layout = await signerLayout();
  cleanups.push(() => layout.cleanup());
  const load = () => loadSignerPolicy(layout.policyFile, layout.policySha256);
  const tryStart = (o: Partial<Parameters<typeof startSigner>[0]> = {}) => startSigner({ ...load(), policySha256: layout.policySha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life: quietLife().life, ...o } as Parameters<typeof startSigner>[0]);
  const code = (c: string) => (e: unknown) => e instanceof Fatal && e.code === c;
  // The process reports this as pin_mismatch on stderr (contract no-extra-cli-signer below).
  assert.throws(() => loadSignerPolicy(layout.policyFile, "0".repeat(64)), code("pin_mismatch"));
  await assert.rejects(tryStart({ uid: () => process.getuid!() + 1 }), code("invalid_config"));
  fs.chmodSync(layout.keyFile, 0o640);
  await assert.rejects(tryStart(), code("invalid_config"));
  fs.chmodSync(layout.keyFile, 0o600);
  const control = layout.policy.controlFile as string;
  fs.chmodSync(control, 0o644);
  await assert.rejects(tryStart(), code("invalid_config"));
  fs.chmodSync(control, 0o600);
  fs.chmodSync(layout.stateDir, 0o750);
  await assert.rejects(tryStart(), code("state_unavailable"));
  fs.chmodSync(layout.stateDir, 0o700);
  fs.chmodSync(layout.tokenRoot, 0o755);
  await assert.rejects(tryStart(), code("bind_unsafe"));
  fs.chmodSync(layout.tokenRoot, process.platform === "linux" ? 0o2750 : 0o750);
  // A symlinked key is not followed.
  const link = path.join(layout.root, "key-link");
  fs.symlinkSync(layout.keyFile, link);
  layout.rewrite((p) => (p.keyFile = link));
  await assert.rejects(tryStart(), code("invalid_config"));
  layout.rewrite((p) => (p.keyFile = layout.keyFile));
  const ok = await tryStart();
  await ok.close();
  assert.equal(fs.existsSync(layout.socket), false, "close removes the socket it bound");
});

test("contract linux-mode: on Linux a shared leaf at 0750 (no setgid) is bind_unsafe: exit 1, nothing listens", async () => {
  const c = contractCase("linux-mode");
  const layout = await signerLayout();
  cleanups.push(() => layout.cleanup());
  // The token directory as Linux needs it, so the socket's leaf is the one wrong thing.
  fs.chmodSync(layout.tokenRoot, 0o2750);
  fs.chmodSync(path.dirname(layout.socket), 0o750);
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const err: string[] = [];
  const exits: number[] = [];
  const out: string[] = [];
  const life = createLifecycle({ role: "signer", mode: "production", stdout: { write: (l: string) => out.push(l) }, stderr: { write: (l: string) => err.push(l) }, exit: (n) => exits.push(n) });
  let failure: unknown;
  try {
    await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, life, system: { ...noAclSystem, platform: "linux" } });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof Fatal && /2750|setgid|mode/i.test(failure.message), String(failure));
  assert.throws(() => life.fatal(fatalCode(failure)));
  assert.deepEqual([exits, err, out], [[c.exit], [`${c.code}\n`], []]);
  assert.equal(fs.existsSync(layout.socket), false);
});

test("R1-12 A3 an unanswered first PUT is sent again, byte for byte, and the run is admitted", async () => {
  // Astra's stand-in: PUT 1 is read and closed without an ACK; every later PUT is answered as usual.
  const { layout, signer } = await boot({ reply: (_p, n, res) => (n === 1 ? (res.socket?.destroy(), true) : false) }, { admitRetryMs: 5 });
  const started = await start(layout.socket);
  assert.equal(started.status, 200, JSON.stringify(started.line));
  assert.equal(layout.gateway.puts.length, 2);
  assert.equal(layout.gateway.puts[1]!.raw, layout.gateway.puts[0]!.raw, "the same bytes while that token is valid");
  assert.deepEqual(layout.gateway.deletes, [], "admitted, not closed");
  assert.equal(fs.readFileSync(started.line.tokenFile, "utf8"), JSON.parse(layout.gateway.puts[0]!.raw).token);
  assert.equal(signer.runs.size, 1);
  started.drop();
  await until(() => layout.gateway.deletes.length === 1, "the close");
});

// R2-3 F2 N5 (Astra's round 2 probe): the stand-in sends the 200 head and part of the ACK, then closes the socket; later PUTs are
// answered normally. That cut answer is unanswered: the same PUT goes again, byte for byte, and the run is admitted.
test("R2-3 F2 N5 an ACK cut after its 200 head is unanswered: the same PUT is sent again and the run is admitted", async () => {
  const { layout, signer } = await boot({ reply: (_p, n, res) => {
    if (n !== 1) return false;
    res.writeHead(200, { "content-type": "application/json", "content-length": "400" });
    res.write('{"runId":');
    setTimeout(() => res.socket?.destroy(), 10);
    return true;
  } }, { admitRetryMs: 5 });
  const started = await start(layout.socket);
  assert.equal(started.status, 200, JSON.stringify(started.line));
  assert.equal(layout.gateway.puts.length, 2);
  assert.equal(layout.gateway.puts[1]!.raw, layout.gateway.puts[0]!.raw, "the same bytes");
  assert.deepEqual(layout.gateway.deletes, []);
  assert.equal(signer.runs.size, 1);
  started.drop();
  await until(() => layout.gateway.deletes.length === 1, "the close");
});

test("R1-12 A3 the launcher leaving between attempts ends the retries, and the run is closed", async () => {
  const { layout, signer } = await boot({ reply: (_p, _n, res) => (res.socket?.destroy(), true) }, { admitRetryMs: 60_000 });
  const req = http.request({ socketPath: layout.socket, path: "/v1/start", method: "POST", headers: { "content-type": "application/json", "content-length": "2" } });
  req.on("error", () => undefined);
  req.end("{}");
  await until(() => layout.gateway.puts.length === 1, "the first PUT");
  req.destroy();
  await until(() => layout.gateway.deletes.length === 1 && signer.runs.size === 0, "the close after the launcher left");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(layout.gateway.puts.length, 1, "no attempt after the launcher left");
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), []);
});

test("R1-13 A4 a deadline-capped lease is not renewed needlessly: renewal is due 240 s after the last verified issuance", async () => {
  let clock = Date.now();
  let drop = false;
  const { layout } = await boot({
    policy: (p) => (p.profiles.docs.limits.runSeconds = 300),
    reply: (_p, _n, res) => (drop ? (res.socket?.destroy(), true) : false),
  }, { now: () => clock });
  const started = await start(layout.socket);
  assert.equal(started.line.leaseExpiresAt, new Date(layout.gateway.puts[0]!.claims.deadline * 1000).toISOString(), "the lease is the deadline's");
  assert.equal((await rpc(layout.socket, "/v1/renew", { runId: started.line.runId })).status, 200);
  assert.equal(layout.gateway.puts.length, 1, "a fresh, deadline-capped token is not replaced");
  clock += 239_000;
  assert.equal((await rpc(layout.socket, "/v1/renew", { runId: started.line.runId })).status, 200);
  assert.equal(layout.gateway.puts.length, 1, "not yet due at 239 s");
  // Two callers that both find it due send one PUT: the check is repeated inside the serialized step.
  clock += 1_000;
  const both = await Promise.all([rpc(layout.socket, "/v1/renew", { runId: started.line.runId }), rpc(layout.socket, "/v1/renew", { runId: started.line.runId })]);
  assert.deepEqual(both.map((a) => a.status), [200, 200]);
  assert.equal(layout.gateway.puts.length, 2, "due at 240 s, one PUT");
  started.drop();
  // A renewal that got no answer is re-sent at the next renew, due or not, with the same bytes (another run, 600 s).
  const wide = await start(layout.socket, { profile: "wide" });
  const at = layout.gateway.puts.length;
  clock += 240_000;
  drop = true;
  assert.equal((await rpc(layout.socket, "/v1/renew", { runId: wide.line.runId })).status, 503);
  drop = false;
  assert.equal((await rpc(layout.socket, "/v1/renew", { runId: wide.line.runId })).status, 200);
  assert.equal(layout.gateway.puts.length, at + 2);
  assert.equal(layout.gateway.puts[at + 1]!.raw, layout.gateway.puts[at]!.raw);
  wide.drop();
});

test("R1-11 A2 N7 under umask 0022 and 0077 the signer is ready and its initial and renewed token files are 0640", async () => {
  const before = process.umask();
  try {
    for (const mask of [0o022, 0o077]) {
      process.umask(mask);
      let clock = Date.now();
      const { layout, out } = await boot({}, { now: () => clock });
      assert.equal(out.at(-1).event, "ready", `ready under ${mask.toString(8)}`);
      assert.deepEqual(fs.readdirSync(layout.tokenRoot), [], "the readiness probe leaves nothing");
      const started = await start(layout.socket);
      assert.equal(started.status, 200, `start under ${mask.toString(8)}: ${JSON.stringify(started.line)}`);
      assert.equal(fs.statSync(started.line.tokenFile).mode & 0o7777, 0o640);
      clock += 240_000;
      assert.equal((await rpc(layout.socket, "/v1/renew", { runId: started.line.runId })).status, 200);
      assert.equal(layout.gateway.puts.length, 2);
      assert.equal(fs.readFileSync(started.line.tokenFile, "utf8"), JSON.parse(layout.gateway.puts[1]!.raw).token);
      assert.equal(fs.statSync(started.line.tokenFile).mode & 0o7777, 0o640, `renewed under ${mask.toString(8)}`);
      started.drop();
      await until(() => layout.gateway.deletes.length === 1, "the close");
    }
  } finally {
    process.umask(before);
  }
});

test("ruling: the real signer starts, renews and stops a run at the real v3 gateway over its TLS control socket", async () => {
  // One clock for both, moved forward for the renewal (the gateway refuses to start behind its own records).
  let skew = 0;
  const now = () => Date.now() + skew;
  const layout = await signerLayout();
  cleanups.push(() => layout.cleanup());
  const cli = createEd25519Authority({ issuer: "cli", audience: "fixture.cli", privateKeyPem: fs.readFileSync(layout.keyFile, "utf8") });
  const signers = Object.fromEntries(ISSUERS.map((iss) => [iss, iss === "cli" ? cli : testAuthority(iss)])) as Record<Issuer, typeof cli>;
  const p = await startPaths({ signers, now });
  cleanups.push(() => p.close());
  const control = p.policy.binds.find((b) => b.listener === "cli-control")!.at as { socket: string };
  fs.writeFileSync(layout.policy.controlFile, `${BEARER.cli}\n`, { mode: 0o600 });
  layout.rewrite((policy) => {
    policy.controlSocket = control.socket;
    policy.listener = "cli-gw";
    policy.gatewayPolicySha256 = POLICY_SHA;
    policy.gatewayImageDigest = IMAGE;
    policy.profiles = { docs: { limits: { runSeconds: 1800 }, grants: PATH_GRANTS.cli } };
  });
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const signer = await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life: quietLife().life, now });
  cleanups.push(() => signer.close());

  const started = await start(layout.socket);
  assert.equal(started.status, 200, JSON.stringify(started.line));
  const { runId } = started.line;
  const sessionId = (JSON.parse(journal(layout).trim().split("\n").at(-1)!) as { sessionId: string }).sessionId;
  const records = async () => {
    const page = await p.control("cli", "GET", `/control/v1/sessions/${sessionId}/records`);
    assert.equal(page.status, 200, page.body);
    return (page.json.records as { kind: string; event: string; run?: string }[]).filter((r) => r.kind === "control" && r.run === runId).map((r) => r.event);
  };
  assert.deepEqual(await records(), ["admit"]);
  const first = fs.readFileSync(started.line.tokenFile, "utf8");

  skew += 240_000;
  const renewed = await rpc(layout.socket, "/v1/renew", { runId });
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.deepEqual(await records(), ["admit", "renew"]);
  assert.notEqual(fs.readFileSync(started.line.tokenFile, "utf8"), first);
  assert.ok(Date.parse(renewed.body.leaseExpiresAt) > Date.parse(started.line.leaseExpiresAt), "the gateway extended the lease");

  const stopped = await rpc(layout.socket, "/v1/stop", { runId });
  assert.deepEqual(stopped.body, { runId, stopped: true });
  assert.deepEqual((await records()).slice(-2), ["closing", "end"]);
  assert.equal(fs.existsSync(started.line.tokenFile), false);
  assert.match(journal(layout), /"op":"end".*"result":"closed"/);
  // The run is closed at the gateway: its authority cannot be brought back.
  const again = await p.control("cli", "PUT", `/control/v1/runs/${runId}`, { token: cli.sign({ runId, sessionId, deadline: Number(runId.slice(4, 14)), subject: "cli/docs", grants: PATH_GRANTS.cli, nowSeconds: Math.floor(now() / 1000) + 1 }), runKeySha256: "0".repeat(64), deadline: Number(runId.slice(4, 14)), delegations: {} });
  assert.notEqual(again.status, 200);
});

/** `node src/signer.ts` under `env`; a child is killed, and waited for, when the test ends: a failed assertion leaves no signer running. */
function spawnSigner(env: NodeJS.ProcessEnv, onCleanup: (fn: () => Promise<void> | void) => void = (fn) => void cleanups.push(fn)) {
  const child = spawn(process.execPath, [SIGNER], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  onCleanup(async () => void (child.kill("SIGKILL"), await exited));
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (c: Buffer) => (out.stdout += c.toString()));
  child.stderr.on("data", (c: Buffer) => (out.stderr += c.toString()));
  /** Resolves with the first stdout line; rejects if the process exits first. */
  const firstLine = new Promise<string>((resolve, reject) => {
    child.stdout.on("data", () => out.stdout.includes("\n") && resolve(out.stdout.split("\n")[0]!));
    void exited.then(() => reject(new Error(`the signer exited: ${out.stderr}`)));
  });
  void firstLine.catch(() => undefined);
  return { child, out, exited, firstLine };
}

/** A start the signer must refuse: its exit status and output. One that writes to stdout (it got as far as ready) is killed. */
async function refusedStart(env: NodeJS.ProcessEnv, onCleanup?: (fn: () => Promise<void> | void) => void): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const s = spawnSigner(env, onCleanup);
  s.child.stdout.on("data", () => s.child.kill("SIGKILL"));
  const status = await s.exited;
  return { status, ...s.out };
}

// main()'s own refusals, as the process reports them: an input only the gateway takes, and policy bytes that are not the pinned
// ones. signer-process.deep.test.ts sweeps every gateway-only input.
describe("signer process", { concurrency: true }, () => {
test("contract no-extra-cli-signer: a gateway-only input in the signer's environment exits 1 invalid_config before anything else", { timeout: 20_000 }, async (t) => {
  const local: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const fn of local.splice(0).reverse()) await fn();
  });
  const add = (fn: () => Promise<void> | void) => void local.push(fn);
  const c = contractCase("no-extra-cli-signer");
  const layout = await signerLayout();
  add(() => layout.cleanup());
  const env = { PATH: process.env.PATH ?? "", BLACKSAND_POLICY_FILE: layout.policyFile, BLACKSAND_POLICY_SHA256: layout.policySha256, BLACKSAND_STATE_DIR: layout.stateDir };
  const [extra, pinned] = await Promise.all([
    refusedStart({ ...env, BLACKSAND_UPSTREAM_MCP_TOKEN: "x".repeat(32) }, add),
    refusedStart({ ...env, BLACKSAND_POLICY_SHA256: "0".repeat(64) }, add),
  ]);
  assert.deepEqual(extra, { status: c.exit, stdout: "", stderr: `${c.code}\n` }, "a gateway-only input");
  assert.deepEqual(pinned, { status: 1, stdout: "", stderr: "pin_mismatch\n" }, "unpinned policy bytes");
  assert.equal(fs.existsSync(layout.socket), false, "nothing bound");
});

test("signer process: exactly the three inputs bind and say ready once; SIGTERM withdraws readiness and exits 0", { timeout: 20_000 }, async (t) => {
  const local: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const fn of local.splice(0).reverse()) await fn();
  });
  const add = (fn: () => Promise<void> | void) => void local.push(fn);
  const layout = await signerLayout();
  add(() => layout.cleanup());
  const s = spawnSigner({ BLACKSAND_POLICY_FILE: layout.policyFile, BLACKSAND_POLICY_SHA256: layout.policySha256, BLACKSAND_STATE_DIR: layout.stateDir }, add);
  assert.deepEqual(JSON.parse(await s.firstLine), { event: "ready", role: "signer", mode: "production", policySha256: layout.policySha256, listeners: ["cli-signer"] });
  s.child.kill("SIGTERM");
  assert.equal(await s.exited, 0);
  assert.match(s.out.stdout.trim().split("\n").at(-1)!, /"event":"unavailable".*"code":"shutdown"/);
  assert.equal(fs.existsSync(layout.socket), false, "the socket is removed");
});
});

// R2-2 F1 N2 (Neon round 2 probe B, in process): PUT 1 is dropped, PUT 2 would be answered; close() while the retry waits. The
// wait is held open (no timer) until the close; the close must abort it and return without waiting on it (one that waited times
// the test out). Then the wait ends as its timer would: no PUT after the DELETE, no token file, no ready after shutdown.
test("R2-2 F1 N2 shutdown during the first-PUT retry wait: no PUT after DELETE, no token file, no ready after shutdown, close returns", { timeout: 10_000 }, async () => {
  const layout = await signerLayout({ reply: (_p, n, res) => (n === 1 ? (res.socket?.destroy(), true) : false) });
  cleanups.push(() => layout.cleanup());
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const { life, out } = quietLife();
  // The retry wait: entered once, held until aborted or until the test ends it as its timer would.
  let wait!: { signal: AbortSignal | undefined; end: () => void };
  let waiting!: () => void;
  const entered = new Promise<void>((resolve) => (waiting = resolve));
  const admitSleep = (_ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
    wait = { signal, end: resolve };
    signal?.addEventListener("abort", () => resolve(), { once: true });
    waiting();
  });
  const signer = await startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life, admitSleep });
  const req = http.request({ socketPath: layout.socket, path: "/v1/start", method: "POST", headers: { "content-type": "application/json", "content-length": "2" } });
  req.on("error", () => undefined);
  req.on("response", (res) => res.resume());
  req.end("{}");
  await entered;
  assert.equal(layout.gateway.puts.length, 1, "in the retry wait after the first PUT");
  await signer.close();
  assert.equal(wait.signal?.aborted, true, "the close aborts the retry wait");
  wait.end();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(layout.gateway.puts.length, 1, "no PUT after the DELETE");
  assert.equal(layout.gateway.deletes.length, 1);
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), []);
  const events = out.map((l) => (l.event === "ready" ? "ready" : `unavailable:${l.code}`));
  assert.deepEqual(events.slice(events.indexOf("unavailable:shutdown")), ["unavailable:shutdown"], "nothing after shutdown");
});

// R2-4 F3 (Astra round 2 probe, mock timers): a 300 s profile started at second 0 + 800 ms; a renew RPC after 239.4 s reaches
// issuance second 240; the 240 s timer fires 600 ms later. It must not send a third PUT for a renewal the RPC just made.
test("R2-4 F3 the renewal timer takes the RPC's due check: no PUT right after a manual renewal", async (t) => {
  const base = Math.floor(Date.now() / 1000) * 1000 + 800;
  let clock = base;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { layout } = await boot({ policy: (p) => (p.profiles.docs.limits.runSeconds = 300) }, { now: () => clock });
  const started = await start(layout.socket);
  clock = base + 239_400;
  t.mock.timers.tick(239_400);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal((await rpc(layout.socket, "/v1/renew", { runId: started.line.runId })).status, 200);
  assert.equal(layout.gateway.puts.length, 2, "the RPC renewed at issuance second 240");
  clock = base + 240_000;
  t.mock.timers.tick(600);
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(layout.gateway.puts.length, 2, "the timer finds nothing due");
  started.drop();
});

// A3-1 (Astra round 3 probe): PUT 1 answered; the clock moves 240 s (the timer not); /v1/renew; PUT 2 is held open with no
// headers; close() then. The close finishes promptly with one DELETE and no token file, the renewal socket still unanswered.
test("A3-1 close during a manual renewal held open without headers finishes promptly: one DELETE, token file gone", async () => {
  let clock = Date.now();
  const held: http.ServerResponse[] = [];
  const { layout, signer } = await boot({ reply: (_p, n, res) => (n === 2 ? (held.push(res), true) : false) }, { now: () => clock });
  const started = await start(layout.socket);
  clock += 240_000;
  const renewing = rpc(layout.socket, "/v1/renew", { runId: started.line.runId }).catch(() => null);
  await until(() => held.length === 1, "PUT 2 arrives");
  const t0 = Date.now();
  let guard!: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([signer.close(), new Promise((_r, reject) => (guard = setTimeout(() => reject(new Error("close still pending after 2 s")), 2000)))]);
  } finally {
    clearTimeout(guard);
  }
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(layout.gateway.deletes.length, 1);
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), []);
  await renewing;
  held[0]!.destroy();
});

// N3-1 (Neon round 3, the timer variant): the 240 s timer's PUT is held open; /v1/stop and close() each finish promptly.
test("N3-1 a timer renewal held open: /v1/stop finishes promptly with one DELETE and no token file", async (t) => {
  let clock = Date.now();
  const held: http.ServerResponse[] = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { layout } = await boot({ reply: (_p, n, res) => (n === 2 ? (held.push(res), true) : false) }, { now: () => clock });
  const started = await start(layout.socket);
  clock += 240_000;
  t.mock.timers.tick(240_000);
  await until(() => held.length === 1, "the timer's PUT arrives");
  // Timers are mocked here (the 30 s control timeout never fires): the stop answers while PUT 2 is still held, within until()'s
  // 10 s wall-time bound.
  let answered: { status: number } | null = null;
  void rpc(layout.socket, "/v1/stop", { runId: started.line.runId }).then((a) => (answered = a));
  await until(() => answered !== null, "the stop's answer while the renewal is held");
  assert.equal(answered!.status, 200);
  assert.equal(layout.gateway.deletes.length, 1);
  assert.deepEqual(fs.readdirSync(layout.tokenRoot), []);
  held[0]!.destroy();
});

// A3-2 (Astra round 3 probe): PUT 2 answers 200, declares 500 bytes, writes `{"runId":` and stays open past the control timeout.
// That renewal is unanswered: the run is kept, and the next renewal sends PUT 2 again byte for byte and succeeds, no DELETE between.
test("A3-2 a renewal ACK cut by the timeout mid-body keeps the run; the next renewal resends the same PUT and succeeds", async () => {
  let clock = Date.now();
  const stalled: http.ServerResponse[] = [];
  const { layout, signer } = await boot({ reply: (_p, n, res) => {
    if (n !== 2) return false;
    res.writeHead(200, { "content-type": "application/json", "content-length": "500" });
    res.write('{"runId":');
    stalled.push(res);
    return true;
  } }, { now: () => clock, controlTimeoutMs: 120 });
  const started = await start(layout.socket);
  clock += 240_000;
  const first = await rpc(layout.socket, "/v1/renew", { runId: started.line.runId });
  assert.equal(first.status, 503, "unanswered this time");
  assert.equal(signer.runs.size, 1, "the run is kept");
  assert.deepEqual(layout.gateway.deletes, []);
  const again = await rpc(layout.socket, "/v1/renew", { runId: started.line.runId });
  assert.equal(again.status, 200);
  assert.equal(layout.gateway.puts.length, 3);
  assert.equal(layout.gateway.puts[2]!.raw, layout.gateway.puts[1]!.raw, "PUT 2 again, byte for byte");
  assert.deepEqual(layout.gateway.deletes, []);
  for (const r of stalled) r.destroy();
  started.drop();
});

// ---- run fix F1: bind before state, serve when ready ----

/** Every file under `dir` by relative path, with its bytes: a second start must leave this unchanged. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = entry.isFile() ? fs.readFileSync(file).toString("base64") : entry.isSocket() ? "<socket>" : "<dir>";
  }
  return out;
}
const isBindUnsafe = (e: unknown): boolean => e instanceof Fatal && e.code === "bind_unsafe";

test("RUN-F1 signer: a second start while the first is live exits bind_unsafe and leaves the token files and journal byte-identical", async () => {
  const { layout, signer } = await boot();
  const started = await start(layout.socket, { profile: "docs" });
  assert.equal(started.status, 200);
  const before = { tokens: tree(layout.tokenRoot), state: tree(layout.stateDir) };
  assert.ok(Object.keys(before.tokens).includes(started.line.runId), "the live run has its token file");
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const second = quietLife();
  await assert.rejects(startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life: second.life, closeRetryMs: 5 }), isBindUnsafe);
  // Anything the second start sent would be on its way now: give it the time a DELETE takes against the stand-in.
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ tokens: tree(layout.tokenRoot), state: tree(layout.stateDir) }, before, "token files and journal are byte-identical");
  assert.deepEqual(layout.gateway.deletes, [], "no DELETE for the live run");
  assert.deepEqual(second.out, [], "the second start never reported ready");
  // The live signer still serves, on the same socket.
  assert.equal(signer.runs.size, 1);
  const stopped = await rpc(layout.socket, "/v1/stop", { runId: started.line.runId });
  assert.deepEqual([stopped.status, stopped.body?.stopped], [200, true]);
});

test("RUN-F1 signer: two starts at the same moment leave exactly one running, and what an earlier process left is closed once", async () => {
  const layout = await signerLayout();
  cleanups.push(() => layout.cleanup());
  // An earlier process left a run open: exactly one of the two starts may close it.
  const runId = "cli-1797165000.0123456789abcdef";
  fs.writeFileSync(path.join(layout.stateDir, "journal.jsonl"), `${JSON.stringify({ v: 1, op: "start", at: 1, runId, sessionId: "cli-sx", deadline: 1797165000, profile: "docs", keySha256: "a".repeat(64) })}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(layout.tokenRoot, runId), "stale", { mode: 0o640 });
  const { policy, sha256 } = loadSignerPolicy(layout.policyFile, layout.policySha256);
  const lives = [quietLife(), quietLife()];
  const results = await Promise.allSettled(lives.map(({ life }) => startSigner({ policy, policySha256: sha256, stateDir: layout.stateDir, fs: unflushedFs, system: noAclSystem, life })));
  for (const r of results) if (r.status === "fulfilled") cleanups.push(() => r.value.close());
  const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  assert.equal(won.length, 1, "exactly one signer runs");
  assert.ok(results.some((r) => r.status === "rejected" && isBindUnsafe(r.reason)), "the other exits bind_unsafe");
  assert.equal(lives.filter((l) => l.out.some((line) => line.event === "ready")).length, 1, "one ready line");
  await until(() => journal(layout).includes('"op":"end"'), "the leftover run's end");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(layout.gateway.deletes, [`/control/v1/runs/${runId}`], "the leftover run is DELETEd once");
  assert.equal(journal(layout).match(/"op":"end"/g)?.length, 1, "one end line");
  // The one running serves.
  const started = await start(layout.socket, { profile: "docs" });
  assert.equal(started.status, 200);
  assert.ok(fs.existsSync(started.line.tokenFile));
  started.drop();
});
