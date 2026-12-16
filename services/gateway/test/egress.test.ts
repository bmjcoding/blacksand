// Standing egress CONNECT (addendum v2 §1, §3.5 egress side) over real Unix sockets. Protects: each listener reaches only its own
// list, exact host and port; names are the one validator's (no numeric spellings); every answer must be public, unprotected,
// off-link and not a mapped, NAT64, special-use or non-global IPv6 form, with zero dials on refusal; no model, admin or other HTTP
// route (405); caps on open work and accepts per rolling minute (429); the head and byte cap; production stays closed without a
// live snapshot and cuts a path any suspended issuer uses while a run kill alone changes nothing; lost eligibility is cut on the
// next poll; tightening by restart closes what the new policy removed; audit lines are synced before the dial and at close.
// Breaks if any check is dropped, reordered after the dial, or a refusal still dials.
import assert from "node:assert/strict";
import fs from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { afterEach } from "node:test";

import { realFs } from "../src/atomic.ts";
import { startEgress, type Egress } from "../src/egress.ts";
import { parseEgressPolicy } from "../src/egress-policy.ts";
import { dial } from "../src/transport.ts";
import { contractCase, type ContractCase } from "./contract.ts";
import { channel, connectVia, darwin, rawRequest, refusal, stand, TooFewGroups, until, VOLUME, type Stand, test } from "./egress-stand.ts";
import { stateDir, unflushedFs } from "./fixture.ts";
import { startPaths } from "./paths.ts";

let s: Stand | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const lines = (st: Stand): Record<string, unknown>[] =>
  fs.readdirSync(path.join(st.state, "log")).sort().flatMap((f) => fs.readFileSync(path.join(st.state, "log", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));

/** Expect a contract case's CONNECT refusal: status and code, and no dial. */
async function expectRefused(st: Stand, c: ContractCase): Promise<void> {
  const id = c.id;
  const t = await connectVia(st.socket(c.on), c.target!);
  assert.equal(t.status, c.status, id);
  assert.equal(refusal(t), c.code, id);
  assert.equal(st.upstream.connections, 0, `${id}: no dial`);
}

/** Expect a contract case's CONNECT to open and carry bytes both ways. */
async function expectOpen(st: Stand, c: ContractCase): Promise<void> {
  const id = c.id;
  const t = await connectVia(st.socket(c.on), c.target!);
  assert.equal(t.status, c.status, id);
  t.socket.write("ping");
  await until(() => t.data().toString() === "ping");
  t.socket.destroy();
}

test("contract build-only, offline, apps-list: each scratch listener opens its own list's exact target", async () => {
  s = await stand({ mode: "scratch" });
  for (const c of [contractCase("build-only"), contractCase("offline"), contractCase("apps-list")]) await expectOpen(s, c);
  assert.equal(contractCase("build-only").on, "build-out");
  await until(() => lines(s!).filter((l) => l.kind === "end").length === 3);
  const accept = lines(s).find((l) => l.kind === "accept" && l.listener === "cli-out")!;
  assert.deepEqual(Object.keys(accept).sort(), ["generation", "host", "kind", "listener", "port", "t", "v"], "the accept names listener, generation and approved host/port only");
  const end = lines(s).find((l) => l.kind === "end" && l.listener === "cli-out")!;
  assert.equal(end.up, 4);
  assert.equal(end.down, 4);
  assert.equal(end.result, "ok");
});

test("contract wrong-list, wrong-port: another list's host or another port is refused with no dial", async () => {
  s = await stand({ mode: "scratch" });
  await expectRefused(s, contractCase("wrong-list"));
  await expectRefused(s, contractCase("wrong-port"));
});

test("contract name: a numeric spelling of an address is not a name (400), nor any other non-canonical target", async () => {
  s = await stand({ mode: "scratch" });
  await expectRefused(s, contractCase("name"));
  for (const target of ["127.0.0.1:443", "0x7f.1:443", "2130706433:443", "CACHE.example:443", "cache.example.:443", "cache.example:0443", "[::1]:443", "*.example:443"]) {
    const t = await connectVia(s.socket("cli-out"), target);
    assert.equal(t.status, 400, target);
  }
  const mismatch = await rawRequest(s.socket("cli-out"), "CONNECT cache.example:443 HTTP/1.1\r\nHost: other.example:443\r\n\r\n");
  assert.equal(mismatch.status, 400, "Host must match the target");
  assert.equal(s.upstream.connections, 0);
});

test("Origin, credentials, framing bodies and upgrades on CONNECT are refused before any dial", async () => {
  s = await stand({ mode: "scratch" });
  const cases: [[string, string], number, string][] = [
    [["Origin", "https://evil.example"], 403, "origin_forbidden"], [["Proxy-Authorization", "Basic YXBwczp4"], 400, "invalid_request"],
    [["Authorization", "Bearer x"], 400, "invalid_request"], [["Content-Length", "4"], 400, "invalid_request"], [["Upgrade", "websocket"], 400, "invalid_request"],
  ];
  for (const [header, status, code] of cases) {
    const t = await connectVia(s.socket("cli-out"), "cache.example:443", [header]);
    assert.equal(t.status, status, header[0]);
    assert.equal(refusal(t), code, header[0]);
  }
  assert.equal(s.upstream.connections, 0);
});

test("an excluded host is refused before DNS, even when listed", async () => {
  // The loader refuses an excluded host on a list, so this checks the loader.
  // A user with too few groups skips (TooFewGroups propagates to the wrapper) instead of failing this check.
  const error = await stand({ mode: "scratch", excludedHosts: ["cache.example"] }).then(() => null, (e: unknown) => e);
  if (error instanceof TooFewGroups) throw error;
  assert.match(String(error), /excluded host/);
});

const v4 = (cidr: string): NetworkInterfaceInfo => ({ address: cidr.split("/")[0]!, cidr, netmask: "", family: "IPv4", mac: "00:00:00:00:00:00", internal: false });

test("contract on-link, mixed-dns, mapped, nat64, special-v6, not-global: refused answers are never dialed", async () => {
  s = await stand({ mode: "scratch" });
  const given: [ContractCase, string[]][] = [
    [contractCase("on-link"), ["93.184.215.14"]], [contractCase("mixed-dns"), ["93.184.215.14", "10.0.0.1"]], [contractCase("mapped"), ["::ffff:93.184.215.14"]],
    [contractCase("nat64"), ["64:ff9b::5db8:d70e"]], [contractCase("special-v6"), ["2001:db8::1"]], [contractCase("not-global"), ["4000::1"]],
  ];
  s.interfaces.push(v4("93.184.215.1/24"));
  for (const [c, answers] of given) {
    s.answers.set("cache.example", answers);
    await expectRefused(s, c);
  }
  assert.equal(contractCase("mixed-dns").given, "mixed-public-private");
});

test("a lookup that fails, or gives no address, is refused with no dial", async () => {
  s = await stand({ mode: "scratch" });
  s.answers.set("cache.example", []);
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 403);
  assert.equal(s.upstream.connections, 0);
});

test("contract no-admin, no-model: any request other than CONNECT is 405, nothing else is served", async () => {
  s = await stand({ mode: "scratch" });
  for (const c of [contractCase("no-admin"), contractCase("no-model")]) {
    const id = c.id;
    const [method, route] = c.op.split(" ") as [string, string];
    const t = await rawRequest(s.socket(c.on), `${method} ${route} HTTP/1.1\r\nHost: egress\r\nContent-Length: 0\r\n\r\n`);
    assert.equal(t.status, c.status, id);
    assert.equal(refusal(t), c.code, id);
  }
  for (const route of ["GET /healthz", "GET /", "POST /v1/fetch", "GET /admin/v1/records"]) {
    const t = await rawRequest(s.socket("cli-out"), `${route} HTTP/1.1\r\nHost: egress\r\n\r\n`);
    assert.equal(t.status, 405, route);
  }
});

test("contract rate: accepts per listener per rolling minute are capped before the dial (429)", async () => {
  let clock = Date.parse("2026-12-13T12:00:00Z");
  s = await stand({ mode: "scratch", limits: { acceptsPerMinute: 2 } }, { now: () => clock });
  const c = contractCase("rate");
  for (let i = 0; i < 2; i++) (await connectVia(s.socket(c.on), c.target!)).socket.destroy();
  await until(() => s!.upstream.connections === 2);
  const t = await connectVia(s.socket(c.on), c.target!);
  assert.equal(t.status, c.status);
  assert.equal(refusal(t), c.code);
  assert.equal(s.upstream.connections, 2, "the refused one was not dialed");
  const other = await connectVia(s.socket("apps-out"), "apps.example:443");
  assert.equal(other.status, 200, "per listener");
  other.socket.destroy();
  clock += 60_001;
  const later = await connectVia(s.socket(c.on), c.target!);
  assert.equal(later.status, 200, "the minute rolled");
  later.socket.destroy();
});

test("open work is capped globally and per listener (429 capacity_exceeded)", async () => {
  s = await stand({ mode: "scratch", limits: { connections: 3, perListener: 2 } });
  const a = await connectVia(s.socket("cli-out"), "cache.example:443");
  const b = await connectVia(s.socket("cli-out"), "cache.example:443");
  const c = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.deepEqual([a.status, b.status, c.status], [200, 200, 429]);
  assert.equal(refusal(c), "capacity_exceeded");
  const d = await connectVia(s.socket("apps-out"), "apps.example:443");
  const e = await connectVia(s.socket("build-out"), "image.example:443");
  assert.deepEqual([d.status, e.status], [200, 429], "global cap");
  a.socket.destroy();
  await until(() => s!.egress.work === 2);
  const f = await connectVia(s.socket("build-out"), "image.example:443");
  assert.equal(f.status, 200, "a closed tunnel frees its slot");
  for (const t of [b, d, f]) t.socket.destroy();
});

test("head and byte edges: the initial head counts, and the combined cap is never crossed on the wire", async () => {
  s = await stand({ mode: "scratch", limits: { tunnelBytes: 10 } });
  const over = await connectVia(s.socket("cli-out"), "cache.example:443", [], "x".repeat(11)).catch(() => null);
  assert.equal(over, null, "a head over the cap never gets its 200: the connection is cut");
  const exact = await connectVia(s.socket("cli-out"), "cache.example:443", [], "12345");
  assert.equal(exact.status, 200);
  await until(() => exact.data().toString() === "12345");
  exact.socket.write("x");
  await exact.closed;
  assert.equal(exact.data().toString(), "12345", "the byte that would cross the cap is not forwarded");
  await until(() => lines(s!).some((l) => l.kind === "end" && l.result === "limit" && l.up === 5));
});

test("idle and lifetime timeouts cut both ends", async () => {
  s = await stand({ mode: "scratch", limits: { idleMs: 30, totalMs: 10_000 } });
  const idle = await connectVia(s.socket("cli-out"), "cache.example:443");
  await idle.closed;
  await until(() => s!.upstream.open.size === 0);
  await s.restart({ ...s.json, limits: { ...(s.json.limits as object), idleMs: 10_000, totalMs: 60 } });
  const life = await connectVia(s.socket("cli-out"), "cache.example:443");
  const keep = setInterval(() => life.socket.write("."), 10);
  await life.closed;
  clearInterval(keep);
  await until(() => lines(s!).filter((l) => l.kind === "end" && l.result === "timeout").length === 2);
});

test("contract poll: an address that becomes on-link is cut on the next poll, both ends", async () => {
  s = await stand({ mode: "scratch" }, { pollMs: 10 });
  const c = contractCase("poll");
  const t = await connectVia(s.socket(c.on), c.target!);
  assert.equal(t.status, 200);
  await until(() => s!.upstream.open.size === 1);
  s.interfaces.push(v4("127.0.0.0/8")); // the loopback stand-in's address is now a directly attached prefix
  await t.closed;
  await until(() => s!.upstream.open.size === 0);
  assert.equal(c.effect, "closed-on-next-poll");
});

// Protects (round 1 fixes item 7, N11): an answer that becomes on-link between DNS and dial is refused by the pre-dial recheck as
// 403 policy_denied (not swallowed into 502), and no further address of that answer is dialed. Breaks if dial errors are caught as
// null again.
test("R1-7 N11 egress: an on-link recheck refusal at dial is 403 policy_denied and stops dialing", async () => {
  const tried: string[] = [];
  s = await stand({ mode: "scratch" }, {
    resolve: async () => ["127.0.0.1", "127.0.0.2"],
    dial: (address, _port, timeoutMs, signal, rules) => {
      tried.push(address);
      s!.interfaces.push(v4("127.0.0.0/8")); // the answer is attached now, after the resolve-time check
      return dial(address, s!.upstream.port, timeoutMs, signal, rules);
    },
  });
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 403);
  assert.equal(refusal(t), "policy_denied");
  assert.deepEqual(tried, ["127.0.0.1"], "no second address dialed");
  assert.equal(s.upstream.connections, 0);
});

test("churn: many short tunnels open and close with every accept paired with its end", async () => {
  s = await stand({ mode: "scratch", limits: { perListener: 32, connections: 64 } });
  await Promise.all(Array.from({ length: 30 }, async () => {
    const t = await connectVia(s!.socket("cli-out"), "cache.example:443");
    t.socket.destroy();
  }));
  await until(() => s!.egress.work === 0);
  await until(() => lines(s!).filter((l) => l.kind === "end").length === 30);
  assert.equal(lines(s).filter((l) => l.kind === "accept").length, 30);
});

test("a blocked scratch listener refuses (pinned scratch state)", async () => {
  s = await stand({ mode: "scratch", blocked: ["apps-out"] });
  const t = await connectVia(s.socket("apps-out"), "apps.example:443");
  assert.equal(t.status, 403);
  assert.equal(refusal(t), "policy_denied");
  (await connectVia(s.socket("cli-out"), "cache.example:443")).socket.destroy();
});

test("contract tighten: replacing the policy stops, cuts every tunnel, and the restart refuses the removed target", async () => {
  s = await stand({ mode: "scratch" });
  const c = contractCase("tighten");
  const open = await connectVia(s.socket(c.on), "cache.example:443");
  assert.equal(open.status, 200);
  const lists = { ...(s.json.lists as Record<string, unknown>), cli: [] };
  const tighter = { ...s.json, lists };
  await s.restart(tighter); // close (cuts all), verify the new pins, start
  await open.closed;
  const t = await connectVia(s.socket(c.on), "cache.example:443");
  assert.equal(t.status, 403);
  assert.equal(c.effect, "closed");
});

test("refusals are aggregated by listener and code in the private log", async () => {
  s = await stand({ mode: "scratch" });
  for (let i = 0; i < 3; i++) await connectVia(s.socket("cli-out"), "image.example:443");
  await rawRequest(s.socket("cli-out"), "GET / HTTP/1.1\r\nHost: egress\r\n\r\n");
  await s.egress.close();
  const agg = lines(s).filter((l) => l.kind === "refusals");
  assert.deepEqual(agg.map((l) => [l.listener, l.counts]), [["cli-out", { policy_denied: 3, method_not_allowed: 1 }]]);
  assert.ok(!JSON.stringify(lines(s)).includes("image.example"), "refused targets are not logged");
});

// ---- production ----

/** A raw publisher that answers the hello with `suspended` at `generation` and returns once acked. */
async function publish(st: Stand, generation: number, suspended: string[], o: { policySha256?: string } = {}) {
  const ch = await channel(st.socket("suspend"));
  ch.send({ v: 1, nonce: ch.hello.nonce, volume: VOLUME, policySha256: o.policySha256 ?? st.sha256, generation, suspended });
  const ack = await ch.next();
  return { ch, ack };
}

test("contract closed-at-boot: production refuses every CONNECT until a snapshot applies on a live channel", async () => {
  s = await stand({ mode: "production" });
  await expectRefused(s, contractCase("closed-at-boot"));
  assert.deepEqual(s.reports, ["suspend_unavailable"], "bound closed, not ready");
  const { ch, ack } = await publish(s, 0, []);
  assert.equal(ack?.applied, true);
  assert.deepEqual(s.reports, ["suspend_unavailable", "ready"]);
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 200);
  ch.close();
  await t.closed;
  const after = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(after.status, 503, "a disconnect closes production egress again");
  assert.equal(refusal(after), "suspend_unavailable");
});

// Protects (round 1 fixes item 5, A5 N9 probe 9): readiness has one calculation for every transition, so a failed log sink keeps
// egress unavailable through a channel drop and reconnect until a healthy restart. Breaks if a reconnect reports ready again while
// every CONNECT is still 503 records_unavailable.
test("R1-5 A5 N9 egress never reports ready while its log sink has failed", async () => {
  let broken = false;
  const fsOps = { ...unflushedFs, fsync: (fd: number) => (broken ? (() => { throw new Error("EIO"); })() : unflushedFs.fsync(fd)) };
  s = await stand({ mode: "production" }, { fs: fsOps });
  const first = await publish(s, 1, []);
  assert.deepEqual(s.reports, ["suspend_unavailable", "ready"]);
  broken = true;
  assert.equal(refusal(await connectVia(s.socket("cli-out"), "cache.example:443")), "records_unavailable");
  broken = false;
  first.ch.close();
  await until(() => !s!.egress.receiver!.open);
  const again = await publish(s, 1, []);
  assert.equal(again.ack?.applied, true, "the channel itself reconnects");
  assert.equal(refusal(await connectVia(s.socket("cli-out"), "cache.example:443")), "records_unavailable", "still refused");
  assert.deepEqual(s.reports, ["suspend_unavailable", "ready", "records_unavailable"], "never ready again");
  again.ch.close();
  await s.restart();
  const healthy = await publish(s, 1, []);
  assert.equal(healthy.ack?.applied, true);
  assert.equal(s.reports.at(-1), "ready", "a healthy restart is ready");
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 200);
  t.socket.destroy();
  healthy.ch.close();
});

test("contract shared-cut: a sibling issuer suspended after restart closes the shared path (403 issuer_suspended)", async () => {
  s = await stand({ mode: "production" });
  const first = await publish(s, 1, ["sandbox"]);
  assert.equal(first.ack?.applied, true);
  first.ch.close();
  await s.restart();
  const replay = await publish(s, 1, ["sandbox"]);
  assert.equal(replay.ack?.applied, true);
  await expectRefused(s, contractCase("shared-cut"));
  const apps = await connectVia(s.socket("apps-out"), "apps.example:443");
  assert.equal(apps.status, 200, "an unaffected issuer's path stays open");
  apps.socket.destroy();
  replay.ch.close();
});

test("a suspension cuts open tunnels on its path at once, before the ACK", async () => {
  s = await stand({ mode: "production" });
  const { ch } = await publish(s, 0, []);
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  const apps = await connectVia(s.socket("apps-out"), "apps.example:443");
  assert.equal(t.status, 200);
  ch.send({ v: 1, nonce: ch.hello.nonce, volume: VOLUME, policySha256: s.sha256, generation: 1, suspended: ["cli"] });
  const ack = await ch.next();
  assert.equal(ack?.generation, 1);
  await t.closed;
  assert.equal(apps.socket.destroyed, false, "apps-out has no suspended issuer");
  apps.socket.destroy();
  ch.close();
});

// Protects (round 1 fixes item 23b, A15): a real run kill through the real gateway, over the real suspend channel, leaves standing
// egress alone: a tunnel open across the kill keeps carrying bytes, a new CONNECT opens after it, and the snapshot egress holds
// (generation and digest, the persisted watermark) is the one it had. Breaks if a run kill starts changing the published snapshot.
test("R1-23b A15 contract run-kill-only: a run kill through the gateway leaves standing traffic and the snapshot alone", async () => {
  const c = contractCase("run-kill-only");
  const state = stateDir();
  const volume = (JSON.parse(fs.readFileSync(path.join(state, "volume.json"), "utf8")) as { volumeId: string }).volumeId;
  s = await stand({ mode: "production", volume });
  const p = await startPaths({ standing: "channel", suspendSocket: s.socket("suspend"), stateDir: state, mutate: (raw) => (raw.standing.egressPolicySha256 = s!.sha256) });
  try {
    await until(() => s!.egress.receiver!.open, 10_000);
    const watermark = () => fs.readFileSync(path.join(s!.state, "watermark.json"), "utf8");
    const before = { generation: s.egress.receiver!.generation, suspended: [...s.egress.receiver!.suspended], watermark: watermark() };
    const standing = await connectVia(s.socket(c.on), c.target!);
    assert.equal(standing.status, c.status, "standing traffic before the kill");
    const run = await p.admit("cli");
    assert.equal(p.gateway.gw.runs.find("cli", run.runId)!.state, "live", "the run is live");
    const killed = await p.admin("POST", `/admin/v1/issuers/cli/runs/${run.runId}/kill`, { reason: "operator" });
    assert.deepEqual(killed.json, { ok: true, killed: true });
    assert.equal((await p.messages("cli-gw", run.runKey)).headers["x-blacksand-refusal"], "run_killed", "the kill is in force");
    assert.equal(p.gateway.gw.journal.isRunKilled("cli", run.runId), true);
    standing.socket.write("after");
    await until(() => standing.data().toString() === "after");
    assert.equal(standing.socket.destroyed, false, "the open tunnel was not cut");
    const next = await connectVia(s.socket(c.on), c.target!);
    assert.equal(next.status, c.status, "standing traffic after the kill");
    next.socket.destroy();
    standing.socket.destroy();
    assert.deepEqual({ generation: s.egress.receiver!.generation, suspended: [...s.egress.receiver!.suspended], watermark: watermark() }, before, "the snapshot did not change");
    assert.equal(s.egress.receiver!.open, true);
  } finally {
    await p.close();
  }
});

test("rebinding: one lookup per CONNECT, and the dial goes to the checked number whatever the name answers later", async () => {
  let lookups = 0;
  s = await stand({ mode: "scratch" }, { resolve: async () => (lookups++ === 0 ? ["127.0.0.1"] : ["10.0.0.1"]) });
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 200);
  assert.equal(lookups, 1, "no second lookup");
  t.socket.write("x");
  await until(() => t.data().toString() === "x");
  t.socket.destroy();
  const second = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(second.status, 403, "the rebound answer is checked afresh and refused");
  assert.equal(s.upstream.connections, 1);
});

test("a client gone during DNS cancels that lookup: no accept line, no dial, its slot freed", async () => {
  let cancelled = false;
  s = await stand({ mode: "scratch" }, {
    resolve: (_host, signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => ((cancelled = true), reject(signal!.reason)), { once: true })),
  });
  const socket = (await import("node:net")).connect(s.socket("cli-out"));
  socket.on("error", () => {});
  socket.write("CONNECT cache.example:443 HTTP/1.1\r\nHost: cache.example:443\r\n\r\n");
  await until(() => s!.egress.work === 1);
  socket.destroy();
  await until(() => cancelled && s!.egress.work === 0);
  assert.equal(lines(s).filter((l) => l.kind === "accept").length, 0);
  assert.equal(s.upstream.connections, 0);
});

test("DNS through dial share connectMs: a lookup that never answers is 504 upstream_timeout, never dialed", async () => {
  s = await stand({ mode: "scratch", limits: { connectMs: 40 } }, {
    resolve: (_host, signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })),
  });
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 504);
  assert.equal(refusal(t), "upstream_timeout");
  assert.equal(s.upstream.connections, 0);
});

test("a sender that never finishes its headers is cut after headersMs", async () => {
  s = await stand({ mode: "scratch", limits: { headersMs: 50 } });
  const socket = (await import("node:net")).connect(s.socket("cli-out"));
  socket.on("error", () => {});
  socket.resume();
  socket.write("CONNECT cache.example:443 HTTP/1.1\r\nHost: cache.ex");
  const started = Date.now();
  await new Promise((r) => socket.once("close", r));
  assert.ok(Date.now() - started < 1500, "cut within twice headersMs, not Node's 30 s default check");
});

test("backpressure: a large transfer through a slow reader arrives whole, both ways counted", async () => {
  s = await stand({ mode: "scratch" });
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 200);
  const size = 512 * 1024;
  t.socket.pause();
  t.socket.write(Buffer.alloc(size, 7));
  await new Promise((r) => setTimeout(r, 15));
  t.socket.resume();
  await until(() => t.data().length === size, 10_000);
  t.socket.destroy();
  await until(() => lines(s!).some((l) => l.kind === "end" && l.up === size && l.down === size));
});

// ---- run fix F1: bind before state, serve when ready ----

/** Every file under `dir` by relative path, with its bytes (sockets and directories by kind). */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = entry.isFile() ? fs.readFileSync(file).toString("base64") : entry.isSocket() ? "<socket>" : "<dir>";
  }
  return out;
}

/** Another egress on `st`'s policy and state, as a second `egress serve` would start (the stand's resolver and dial doubles). */
function startAgain(st: Stand, reports: string[] = []): Promise<Egress> {
  const policy = parseEgressPolicy(fs.readFileSync(st.file));
  return startEgress({
    policy, policySha256: st.sha256, stateDir: st.state, system: darwin, fs: unflushedFs,
    rules: { private: false, internalCidrs: [], protectedCidrs: [], allowLoopback: true },
    resolve: async () => ["127.0.0.1"],
    dial: (address, _port, timeoutMs, signal, r) => dial(address, st.upstream.port, timeoutMs, signal, r),
    report: { ready: () => reports.push("ready"), unavailable: (code) => reports.push(code) },
  });
}
const isBindUnsafe = (e: unknown): boolean => (e as { code?: string }).code === "bind_unsafe";

test("RUN-F1 egress: a second start while the first is live exits bind_unsafe and leaves every log segment and the directory listing byte-identical", async () => {
  s = await stand({ mode: "scratch" });
  // A tunnel held open: its accept is in the live egress's active segment.
  const open = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(open.status, 200);
  await until(() => lines(s!).some((l) => l.kind === "accept"));
  const before = tree(s.state);
  const reports: string[] = [];
  for (let i = 0; i < 3; i++) await assert.rejects(startAgain(s, reports), isBindUnsafe);
  assert.deepEqual(tree(s.state), before, "no segment opened or evicted, nothing else written");
  assert.deepEqual(reports, [], "a refused start reports nothing");
  // The live egress keeps serving: the open tunnel carries bytes, and a new tunnel's lines reach the segment on disk.
  open.socket.write("ping");
  await until(() => open.data().toString() === "ping");
  open.socket.destroy();
  const next = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(next.status, 200);
  next.socket.destroy();
  await until(() => lines(s!).filter((l) => l.kind === "end").length === 2);
  assert.equal(lines(s).filter((l) => l.kind === "accept").length, 2);
});

test("RUN-F1 egress: two starts at the same moment leave exactly one running and one new log segment", async () => {
  s = await stand({ mode: "scratch" });
  await s.egress.close();
  const before = fs.readdirSync(path.join(s.state, "log")).sort();
  const reports: string[][] = [[], []];
  const results = await Promise.allSettled(reports.map((r) => startAgain(s!, r)));
  const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  // The stand closes the one that runs.
  if (won[0]) s.egress = won[0];
  assert.equal(won.length, 1, "exactly one egress runs");
  assert.ok(results.some((r) => r.status === "rejected" && isBindUnsafe(r.reason)), "the other exits bind_unsafe");
  assert.deepEqual(reports.map((r) => r.join(",")).sort(), ["", "ready"], "one ready report");
  const after = fs.readdirSync(path.join(s.state, "log")).sort();
  assert.equal(after.length, before.length + 1, "one segment opened, by the one that runs");
  assert.deepEqual(after.slice(0, before.length), before, "no segment evicted");
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 200);
  t.socket.destroy();
});
