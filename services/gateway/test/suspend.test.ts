// The suspension channel (addendum v2 §3 steps 4–5) between a real egress and a raw or real publisher, over its Unix socket.
// Protects: the digest is exactly the compact sorted form; every frame must carry our nonce, volume, policy pin and unique known
// issuers; a lower generation (stale), another set at the same generation (equivocation) or a wrong pin closes the channel and all
// production egress; a policy change alone keeps generation and digest; a changed watermark is persisted before the ACK, an
// identical heartbeat writes nothing; the lease bounds silence; a failed persist fences; one publisher only; the gateway-side
// publisher replays, resolves only on its ACK, times out, reconnects and refuses an egress that is ahead of it.
// Breaks if any check is dropped, the ACK precedes the persist, or a heartbeat touches the disk.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach } from "node:test";

import { type FsOps, realFs } from "../src/atomic.ts";
import { SuspendPublisher, snapshotDigest } from "../src/suspend.ts";
import { contractCase } from "./contract.ts";
import { channel, connectVia, refusal, stand, until, VOLUME, type Stand, test } from "./egress-stand.ts";
import { unflushedFs } from "./fixture.ts";

let s: Stand | null = null;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
  await s?.close();
  s = null;
});

const watermark = (st: Stand) => JSON.parse(fs.readFileSync(path.join(st.state, "watermark.json"), "utf8"));
const frame = (st: Stand, ch: { hello: Record<string, unknown> }, generation: number, suspended: string[], over: Record<string, unknown> = {}) =>
  ({ v: 1, nonce: ch.hello.nonce, volume: VOLUME, policySha256: st.sha256, generation, suspended, ...over });

async function expectClosed(st: Stand): Promise<void> {
  const t = await connectVia(st.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 503);
  assert.equal(refusal(t), "suspend_unavailable");
}

test("the digest is SHA-256 of compact {v,volume,generation,suspended} with ids sorted", () => {
  const text = `{"v":1,"volume":"${VOLUME}","generation":7,"suspended":["apps","cli"]}`;
  assert.equal(snapshotDigest(VOLUME, 7, ["cli", "apps"]), createHash("sha256").update(text).digest("hex"));
  assert.notEqual(snapshotDigest(VOLUME, 7, []), snapshotDigest(VOLUME, 8, []));
});

test("the hello carries a fresh nonce and the persisted watermark; an applied frame is persisted, then ACKed", async () => {
  s = await stand({ mode: "production" });
  const ch = await channel(s.socket("suspend"));
  assert.match(ch.hello.nonce as string, /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...ch.hello, nonce: 0 }, { v: 1, nonce: 0, volume: VOLUME, generation: 0, digest: null });
  ch.send(frame(s, ch, 2, ["cli"]));
  const ack = await ch.next();
  const digest = snapshotDigest(VOLUME, 2, ["cli"]);
  assert.deepEqual(ack, { v: 1, nonce: ch.hello.nonce, generation: 2, digest, applied: true });
  assert.deepEqual(watermark(s), { v: 1, mode: "production", volume: VOLUME, generation: 2, digest }, "persisted before the ACK");
  ch.close();
  await until(() => !s!.egress.receiver!.open);
  const again = await channel(s.socket("suspend"));
  assert.notEqual(again.hello.nonce, ch.hello.nonce, "fresh nonce per connection");
  assert.equal(again.hello.digest, digest);
  again.close();
});

test("contract stale: an older generation closes the channel and all production egress", async () => {
  s = await stand({ mode: "production" });
  const c = contractCase("stale");
  const ch = await channel(s.socket(c.on));
  ch.send(frame(s, ch, 3, []));
  await ch.next();
  ch.send(frame(s, ch, 2, []));
  assert.equal(await ch.next(), null, "closed, no ACK");
  await expectClosed(s);
  assert.equal(watermark(s).generation, 3);
  assert.equal(c.code, "suspend_unavailable");
});

test("contract equivocation: the same generation with a different set closes the channel", async () => {
  s = await stand({ mode: "production" });
  const c = contractCase("equivocation");
  const ch = await channel(s.socket(c.on));
  ch.send(frame(s, ch, 3, ["cli"]));
  await ch.next();
  ch.send(frame(s, ch, 3, []));
  assert.equal(await ch.next(), null);
  await expectClosed(s);
  // After a restart too: the persisted digest still pins generation 3 to {cli}.
  await s.restart();
  const next = await channel(s.socket("suspend"));
  next.send(frame(s, next, 3, []));
  assert.equal(await next.next(), null);
  assert.equal(c.effect, "closed");
});

test("contract policy-mismatch: a frame pinning another egress policy closes the channel", async () => {
  s = await stand({ mode: "production" });
  const c = contractCase("policy-mismatch");
  const ch = await channel(s.socket(c.on));
  ch.send(frame(s, ch, 0, [], { policySha256: "b".repeat(64) }));
  assert.equal(await ch.next(), null);
  await expectClosed(s);
  assert.equal(c.code, "suspend_unavailable");
});

test("contract policy-change: a new matching pin at the same generation and set is ACKed with the unchanged digest", async () => {
  s = await stand({ mode: "production" });
  const c = contractCase("policy-change");
  const first = await channel(s.socket(c.on));
  first.send(frame(s, first, 4, ["apps"]));
  const before = await first.next();
  first.close();
  const oldSha = s.sha256;
  await s.restart({ ...s.json, limits: { ...(s.json.limits as object), idleMs: 29_000 } });
  assert.notEqual(s.sha256, oldSha, "the policy changed");
  const ch = await channel(s.socket(c.on));
  ch.send(frame(s, ch, 4, ["apps"], { policySha256: oldSha }));
  assert.equal(await ch.next(), null, "the old pin no longer matches");
  const again = await channel(s.socket(c.on));
  again.send(frame(s, again, 4, ["apps"]));
  const ack = await again.next();
  assert.equal(ack?.digest, before?.digest);
  assert.equal(ack?.generation, 4);
  again.close();
  assert.equal(c.effect, "ack-unchanged-digest");
});

test("malformed frames close the channel: bad nonce, volume, unknown or repeated issuer, extra keys, oversize, not JSON", async () => {
  s = await stand({ mode: "production" });
  const bad: ((ch: { hello: Record<string, unknown> }) => unknown)[] = [
    (ch) => frame(s!, ch, 1, [], { nonce: "0".repeat(32) }),
    (ch) => frame(s!, ch, 1, [], { volume: "c".repeat(64) }),
    (ch) => frame(s!, ch, 1, ["nobody"]),
    (ch) => frame(s!, ch, 1, ["cli", "cli"]),
    (ch) => frame(s!, ch, 1, [], { extra: true }),
    (ch) => frame(s!, ch, -1, []),
    (ch) => frame(s!, ch, 1.5, []),
    () => "not json",
    () => `{"v":1,"nonce":"x","nonce":"y"}`,
    () => "x".repeat(70 * 1024),
  ];
  for (const make of bad) {
    const ch = await channel(s.socket("suspend"));
    ch.send(make(ch));
    assert.equal(await ch.next(), null, String(make));
  }
  assert.equal(watermark(s).generation, 0);
});

test("one publisher at a time: a second connection is closed", async () => {
  s = await stand({ mode: "production" });
  const ch = await channel(s.socket("suspend"));
  const second = net.connect(s.socket("suspend"));
  second.on("error", () => {});
  await new Promise((r) => second.once("close", r));
  ch.send(frame(s, ch, 0, []));
  assert.equal((await ch.next())?.applied, true, "the first publisher is unaffected");
  ch.close();
});

// The clock is frozen while sockets keep the loop alive: an expected answer that never comes would otherwise wait forever.
test("an identical heartbeat renews the lease without a disk write; silence past the lease closes egress", { timeout: 10_000 }, async (t) => {
  let writes = 0;
  const counting: FsOps = { ...unflushedFs, open: (file, flags, mode) => (flags === "wx" && file.includes("watermark.json") && writes++, realFs.open(file, flags, mode)) };
  s = await stand({ mode: "production", suspend: { heartbeatMs: 20, ackMs: 40, leaseMs: 150 } }, { fs: counting });
  // The lease is egress's own timer: mocked from before the channel opens, it moves only when the test ticks it.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const ch = await channel(s.socket("suspend"));
  ch.send(frame(s, ch, 1, []));
  await ch.next();
  const after = writes;
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(100);
    ch.send(frame(s, ch, 1, []));
    assert.equal((await ch.next())?.applied, true, `heartbeat ${i + 1}, 100 ms after the last`);
  }
  assert.equal(writes, after, "heartbeats write nothing");
  const tunnel = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(tunnel.status, 200, "the lease was renewed past its 150 ms");
  t.mock.timers.tick(149);
  assert.equal(s.egress.receiver!.open, true, "open until the lease runs out");
  t.mock.timers.tick(1);
  assert.equal(s.egress.receiver!.open, false, "closed at the lease's end");
  assert.equal(await ch.next(), null, "silence: the lease expires and the channel closes");
  await tunnel.closed;
  await expectClosed(s);
});

test("a failed persist fences egress: blocks stay, no ACK, no permission until restart", async () => {
  let fail = false;
  const flaky: FsOps = { ...unflushedFs, rename: (from, to) => (fail && to.endsWith("watermark.json") ? (() => { throw new Error("disk full"); })() : realFs.rename(from, to)) };
  s = await stand({ mode: "production" }, { fs: flaky });
  const ch = await channel(s.socket("suspend"));
  ch.send(frame(s, ch, 0, []));
  await ch.next();
  const t = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(t.status, 200);
  fail = true;
  ch.send(frame(s, ch, 1, ["cli"]));
  assert.equal(await ch.next(), null, "no ACK");
  await t.closed;
  const after = await connectVia(s.socket("cli-out"), "cache.example:443");
  assert.equal(refusal(after), "state_unavailable");
  const retry = net.connect(s.socket("suspend"));
  retry.on("error", () => {});
  await new Promise((r) => retry.once("close", r));
  assert.ok(s.reports.includes("state_unavailable"));
});

test("the gateway-side publisher: replay, publish resolves on its ACK, admission waits for it, reconnect after egress restarts", async () => {
  s = await stand({ mode: "production", suspend: { heartbeatMs: 30, ackMs: 300, leaseMs: 600 } });
  const states: boolean[] = [];
  const p = new SuspendPublisher({ socket: s.socket("suspend"), volume: VOLUME, policySha256: s.sha256, heartbeatMs: 30, ackMs: 300, snapshot: { generation: 0, suspended: [] }, backoff: { minMs: 10, maxMs: 40 }, onState: (r) => states.push(r) });
  cleanup.push(() => p.close());
  p.start();
  await until(() => p.ready());
  assert.equal((await connectVia(s.socket("cli-out"), "cache.example:443")).status, 200);
  const published = p.publish({ generation: 1, suspended: ["sandbox"] });
  assert.equal(p.ready(), false, "admission closes until the ACK");
  await published;
  assert.equal(p.ready(), true);
  assert.equal(refusal(await connectVia(s.socket("cli-out"), "cache.example:443")), "issuer_suspended");
  await assert.rejects(p.publish({ generation: 0, suspended: [] }), /lowers/);
  await assert.rejects(p.publish({ generation: 1, suspended: [] }), /without a new generation/);
  const falls = states.filter((x) => !x).length;
  await s.restart();
  await until(() => states.filter((x) => !x).length > falls && p.ready(), 3000);
  assert.equal(watermark(s).generation, 1, "replayed after the restart");
  assert.equal(refusal(await connectVia(s.socket("cli-out"), "cache.example:443")), "issuer_suspended");
  assert.ok(states.includes(false) && states.at(-1) === true);
});

test("the publisher rejects and disconnects when the ACK does not come within ackMs", async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "bsp-"));
  const socketPath = path.join(root, "s");
  const seen: net.Socket[] = [];
  let hungUp = false;
  const silent = net.createServer((c) => {
    seen.push(c);
    c.once("close", () => (hungUp = true));
    c.resume();
    c.on("error", () => {});
    c.write(`${JSON.stringify({ v: 1, nonce: "1".repeat(32), volume: VOLUME, generation: 0, digest: null })}\n`);
  });
  await new Promise<void>((r) => silent.listen(socketPath, r));
  cleanup.push(() => new Promise<void>((r) => (seen.forEach((c) => c.destroy()), silent.close(() => r()))));
  const p = new SuspendPublisher({ socket: socketPath, volume: VOLUME, policySha256: "b".repeat(64), heartbeatMs: 20, ackMs: 60, snapshot: { generation: 0, suspended: [] }, backoff: { minMs: 1000, maxMs: 1000 } });
  cleanup.push(() => p.close());
  p.start();
  const started = Date.now();
  await assert.rejects(p.publish({ generation: 1, suspended: ["cli"] }), /did not acknowledge/);
  assert.ok(Date.now() - started < 1000);
  await until(() => hungUp);
  assert.equal(p.ready(), false);
});

test("the publisher refuses an egress whose watermark is ahead of it (rollback), and never becomes ready", async () => {
  s = await stand({ mode: "production" });
  const ch = await channel(s.socket("suspend"));
  ch.send(frame(s, ch, 5, ["cli"]));
  await ch.next();
  ch.close();
  const p = new SuspendPublisher({ socket: s.socket("suspend"), volume: VOLUME, policySha256: s.sha256, heartbeatMs: 20, ackMs: 60, snapshot: { generation: 3, suspended: [] }, backoff: { minMs: 10, maxMs: 20 } });
  cleanup.push(() => p.close());
  p.start();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(p.ready(), false);
  assert.equal(watermark(s).generation, 5, "nothing was published");
  await expectClosed(s);
});
