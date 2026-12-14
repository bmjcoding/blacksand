// The run's control client (addendum v2 §5), shared by the Kubernetes runner and the signer: TLS on a Unix socket verified for the
// gateway's name, increasing issuance, byte-identical retry of an uncertain PUT, the full ACK with both pins on every admission and
// renewal, and one renewal timer every 240 s. Real sockets; time is a test clock plus mock timers.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";

import { createEd25519Authority, newRunId, newRunKey, runKeySha256, type RunClaims, type RunGrants } from "../src/ed25519-jwt.ts";
import { admitRetrying, ControlError, PinMismatch, RENEW_MS, Unanswered, controlClient, renewLoop, runSession } from "../src/run-client.ts";
import { BEARER, CA, PINS, controlStandIn, type Put, tlsFile } from "./control-stand-in.ts";
const GRANTS: RunGrants = { allowedTools: ["web_fetch"], allowedModels: [], billing: [], operations: [], egress: [], intranet: [], repos: {}, creditFallback: false };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const gateway = async (authority: ReturnType<typeof createEd25519Authority>, reply?: Parameters<typeof controlStandIn>[1]) => {
  const gw = await controlStandIn(authority, reply);
  cleanups.push(() => gw.close());
  return gw;
};

async function setup(reply?: Parameters<typeof gateway>[1], o: { deadline?: number } = {}) {
  const clock = { ms: Date.UTC(2026, 11, 13, 12, 0, 0) };
  const authority = createEd25519Authority({ issuer: "cli", audience: "fixture.cli" });
  const deadline = o.deadline ?? Math.floor(clock.ms / 1000) + 1800;
  const binding = { runId: newRunId("cli-", deadline), sessionId: "cli-s1", deadline, subject: "cli/docs", grants: GRANTS, limits: { runSeconds: 1800 }, runKeySha256: runKeySha256(newRunKey()), delegations: {} };
  const gw = await gateway(authority, reply);
  const client = controlClient({ socketPath: gw.socket, tls: { ca: CA, serverName: "gateway.test" }, bearer: BEARER });
  const run = runSession({ client, authority, binding, pins: PINS, now: () => clock.ms });
  return { clock, gw, run, binding };
}

test("run-client: control calls go over TLS on a Unix socket, verified for the gateway's name against the CA file", async () => {
  const authority = createEd25519Authority({ issuer: "cli", audience: "fixture.cli" });
  const gw = await gateway(authority);
  const call = (o: { ca?: Buffer; serverName?: string; bearer?: string }) =>
    controlClient({ socketPath: gw.socket, tls: { ca: o.ca ?? CA, serverName: o.serverName ?? "gateway.test" }, bearer: o.bearer ?? BEARER })("DELETE", "/control/v1/runs/cli-1.00000000");
  assert.equal((await call({})).status, 200);
  assert.equal((await call({ bearer: "another-bearer-0123456789-0123456789" })).status, 401, "the bearer is what the gateway checks");
  // Another name than the certificate's, or a CA that did not sign it: refused before any request is written.
  await assert.rejects(call({ serverName: "other.example" }), (e: Error) => e instanceof Unanswered && /altnames|other\.example/i.test(e.message));
  await assert.rejects(call({ ca: tlsFile("server.pem") }), (e: Error) => e instanceof Unanswered && /certificate|issuer/i.test(e.message));
  assert.equal(gw.puts.length, 0);
  assert.throws(() => controlClient({ socketPath: gw.socket, tls: { ca: CA, serverName: "gateway.test" }, bearer: "short" }), /one bearer/);
});

test("run-client: every PUT signs a higher integer iat, a new jti and exp ≤ min(iat + 600, deadline), keeping the binding", async () => {
  const { clock, gw, run, binding } = await setup();
  await run.put();
  await run.put(); // same second: the next iat is still higher
  clock.ms += RENEW_MS;
  await run.put();
  const [a, b, c] = gw.puts.map((p) => p.claims) as [RunClaims, RunClaims, RunClaims];
  assert.equal(b.iat, a.iat + 1);
  assert.equal(c.iat, a.iat + 240);
  assert.equal(new Set([a.jti, b.jti, c.jti]).size, 3);
  for (const claims of [a, b, c]) {
    assert.ok(Number.isSafeInteger(claims.iat));
    assert.equal(claims.exp, Math.min(claims.iat + 600, binding.deadline));
    // The binding never changes, and renewals never widen: the same grants and limits every time.
    assert.deepEqual([claims.runId, claims.sessionId, claims.sub, claims.deadline, claims.grants, claims.limits], [binding.runId, binding.sessionId, binding.subject, binding.deadline, GRANTS, { runSeconds: 1800 }]);
    assert.equal(JSON.parse(gw.puts[0]!.raw).runKeySha256, binding.runKeySha256);
  }
  assert.equal(run.lastIat, c.iat);

  // Near the deadline exp is the deadline; at it nothing is signed.
  const near = await setup(undefined, { deadline: Math.floor(Date.UTC(2026, 11, 13, 12, 0, 0) / 1000) + 100 });
  await near.run.put();
  assert.equal(near.gw.puts[0]!.claims.exp, near.binding.deadline);
  near.clock.ms += 100_000;
  await assert.rejects(near.run.put(), /deadline/);
  assert.equal(near.gw.puts.length, 1);
});

test("run-client: a PUT that got no answer is re-sent byte for byte while its token is valid, then a fresh one is signed", async () => {
  let drop = true;
  const { clock, gw, run } = await setup((_put, _n, res) => {
    if (!drop) return false;
    res.socket?.destroy();
    return true;
  });
  await assert.rejects(run.put(), Unanswered);
  await assert.rejects(run.put(), Unanswered);
  assert.equal(gw.puts[1]!.raw, gw.puts[0]!.raw, "the same bytes, not a new issuance over an uncertain one");
  drop = false;
  clock.ms += 599_000;
  await run.put();
  assert.equal(gw.puts[2]!.raw, gw.puts[0]!.raw, "still valid at 599 s: the same bytes again");
  assert.equal(run.token, JSON.parse(gw.puts[0]!.raw).token);
  // Answered: the next PUT is a new issuance. And an uncertain one that expired is replaced, never re-sent.
  await run.put();
  assert.notEqual(gw.puts[3]!.raw, gw.puts[0]!.raw);
  drop = true;
  await assert.rejects(run.put(), Unanswered);
  clock.ms += 601_000;
  drop = false;
  await run.put();
  assert.notEqual(gw.puts[5]!.raw, gw.puts[4]!.raw, "past its exp: signed afresh");
  assert.ok(gw.puts[5]!.claims.iat > gw.puts[4]!.claims.iat);
});

test("run-client: the policy and image pins are checked on every admission and renewal", async () => {
  const { gw, run } = await setup();
  await run.put();
  const lease = run.leaseExpiresAt;
  gw.pins.policySha256 = "9".repeat(64);
  await assert.rejects(run.put(), (e: Error) => e instanceof PinMismatch && /policy/.test(e.message));
  assert.equal(run.leaseExpiresAt, lease, "a refused renewal never extends the lease");
  gw.pins.policySha256 = PINS.policySha256;
  gw.pins.imageDigest = `sha256:${"9".repeat(64)}`;
  await assert.rejects(run.put(), (e: Error) => e instanceof PinMismatch && /image/.test(e.message));

  const fresh = await setup();
  fresh.gw.pins.imageDigest = `sha256:${"8".repeat(64)}`;
  await assert.rejects(fresh.run.put(), PinMismatch, "admission too");
  assert.equal(fresh.run.token, null);
});

test("run-client: only the full ACK is accepted: exact fields, this run and session, a lease inside the token", async () => {
  const answers: ((p: Put) => Record<string, unknown>)[] = [
    (p) => ({ runId: p.claims.runId, sessionId: p.claims.sessionId, leaseExpiresAt: new Date(p.claims.exp * 1000).toISOString(), ...PINS, extra: 1 }),
    (p) => ({ runId: p.claims.runId, sessionId: "cli-other", leaseExpiresAt: new Date(p.claims.exp * 1000).toISOString(), ...PINS }),
    (p) => ({ runId: p.claims.runId, sessionId: p.claims.sessionId, leaseExpiresAt: new Date((p.claims.exp + 1) * 1000).toISOString(), ...PINS }),
    (p) => ({ runId: p.claims.runId, sessionId: p.claims.sessionId, leaseExpiresAt: new Date(p.claims.iat * 1000).toISOString(), ...PINS }),
    (p) => ({ runId: p.claims.runId, sessionId: p.claims.sessionId, leaseExpiresAt: "tomorrow", ...PINS }),
    (p) => ({ runId: "cli-1.00000000", sessionId: p.claims.sessionId, leaseExpiresAt: new Date(p.claims.exp * 1000).toISOString(), ...PINS }),
  ];
  for (const answer of answers) {
    const { run } = await setup((p, _n, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer(p)));
      return true;
    });
    await assert.rejects(run.put(), ControlError);
    assert.equal(run.leaseExpiresAt, null);
  }
  const { run } = await setup((_p, _n, res) => {
    res.writeHead(403, { "x-blacksand-refusal": "policy_denied" }).end("{}");
    return true;
  });
  await assert.rejects(run.put(), (e: Error) => e instanceof ControlError && e.status === 403 && e.refusal === "policy_denied");
});

test("run-client: one renewal timer at 240 s (not 239), run_unknown reattached at once by a full PUT, a refusal ends the loop", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let restarted = false;
  const { clock, gw, run, binding } = await setup((_p, n, res) => {
    if (!restarted || n !== 3) return false;
    res.writeHead(401, { "x-blacksand-refusal": "run_unknown" }).end("{}");
    return true;
  });
  await run.put();
  const ends: string[] = [];
  let renewed = 0;
  const loop = renewLoop({ deadlineMs: binding.deadline * 1000, now: () => clock.ms, put: (signal) => run.put(signal).then(() => undefined), onEnd: (r) => ends.push(r), onRenewed: () => void renewed++ });
  const settle = async () => {
    for (let i = 0; i < 200 && gw.puts.length < want; i++) await new Promise((r) => setImmediate(r));
  };
  let want = 1;
  clock.ms += 239_000;
  t.mock.timers.tick(239_000);
  await settle();
  assert.equal(gw.puts.length, 1, "nothing at 239 s");
  clock.ms += 1_000;
  t.mock.timers.tick(1_000);
  want = 2;
  await settle();
  assert.equal(gw.puts.length, 2, "one renewal at 240 s");
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(renewed, 1);
  // The gateway restarted: its run_unknown is answered by an immediate full PUT, a fresh issuance with the same binding.
  restarted = true;
  clock.ms += 240_000;
  t.mock.timers.tick(240_000);
  want = 4;
  await settle();
  assert.equal(gw.puts.length, 4);
  assert.ok(gw.puts[3]!.claims.iat > gw.puts[2]!.claims.iat);
  assert.equal(JSON.parse(gw.puts[3]!.raw).runKeySha256, binding.runKeySha256);
  await loop.stop();
  assert.deepEqual(ends, []);
  assert.equal(loop.renewals, 2);
});

test("run-client: an unanswered renewal is retried at the next round within the 600 s token; a refusal ends renewal once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let mode: "ok" | "drop" | "refuse" = "ok";
  const { clock, gw, run, binding } = await setup((_p, _n, res) => {
    if (mode === "ok") return false;
    if (mode === "drop") res.socket?.destroy();
    else res.writeHead(403, { "x-blacksand-refusal": "issuer_suspended" }).end("{}");
    return true;
  });
  await run.put();
  const ends: string[] = [];
  const loop = renewLoop({ deadlineMs: binding.deadline * 1000, now: () => clock.ms, put: (signal) => run.put(signal).then(() => undefined), onEnd: (r) => ends.push(r) });
  const waitPuts = async (n: number) => {
    for (let i = 0; i < 400 && gw.puts.length < n; i++) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  mode = "drop";
  clock.ms += RENEW_MS;
  t.mock.timers.tick(RENEW_MS);
  await waitPuts(2);
  assert.deepEqual(ends, [], "no answer is not a refusal");
  mode = "ok";
  clock.ms += RENEW_MS;
  t.mock.timers.tick(RENEW_MS);
  await waitPuts(3);
  assert.equal(gw.puts[2]!.raw, gw.puts[1]!.raw, "at 480 s the uncertain 240 s token is still valid: re-sent as is");
  mode = "refuse";
  clock.ms += RENEW_MS;
  t.mock.timers.tick(RENEW_MS);
  await waitPuts(4);
  assert.equal(ends.length, 1);
  assert.match(ends[0]!, /issuer_suspended/);
  clock.ms += RENEW_MS;
  t.mock.timers.tick(RENEW_MS);
  await waitPuts(5);
  assert.equal(gw.puts.length, 4, "nothing after the loop ended");
  await loop.stop();
});

// What the gateway is told of the run key: only its SHA-256, so the key never crosses the control plane.
test("run-client: the PUT carries the run key's digest, never the key", async () => {
  const { gw, run, binding } = await setup();
  await run.put();
  const raw = gw.puts[0]!.raw;
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["deadline", "delegations", "runKeySha256", "token"]);
  assert.equal(createHash("sha256").update(raw).digest("hex").length, 64);
  assert.equal(JSON.parse(raw).runKeySha256, binding.runKeySha256);
});

test("R1-12 A3 admitRetrying: only an unanswered PUT is tried again, at most three times, never past a refusal or cancellation", async () => {
  const calls: string[] = [];
  const failing = (error: Error) => async () => (calls.push(error.name), Promise.reject(error));
  const noWait = async () => undefined;
  await assert.rejects(admitRetrying(failing(new Unanswered("socket hang up")), { sleep: noWait }), Unanswered);
  assert.equal(calls.length, 3);
  calls.length = 0;
  await assert.rejects(admitRetrying(failing(new ControlError(403, "policy_denied", "refused")), { sleep: noWait }), ControlError);
  assert.equal(calls.length, 1, "a refusal is final");
  calls.length = 0;
  let n = 0;
  assert.equal(await admitRetrying(async () => (++n === 1 ? Promise.reject(new Unanswered("x")) : "ack"), { sleep: noWait }), "ack");
  const cut = new AbortController();
  await assert.rejects(admitRetrying(failing(new Unanswered("x")), { signal: cut.signal, sleep: async () => cut.abort(new Error("the launcher went away")) }), /launcher went away/);
  assert.equal(calls.length, 1, "nothing sent after the cancellation");
});
