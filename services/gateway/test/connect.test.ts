// CONNECT tunnels (S §6.5 bullets 1–2, §2.1 carriers) over loopback: the one Basic carrier, exact canonical destinations under
// the run's grant, protected destinations, accept before dial, the byte, lifetime and count caps, and a kill cutting an open
// tunnel. Breaks if: any other carrier form opens a tunnel, a refused destination is dialed, the byte cap is crossed on the wire,
// a tunnel outlives its lifetime or its run, or a record line names more than the approved host and port.

import assert from "node:assert/strict";
import net from "node:net";
import { afterEach, mock, test } from "node:test";

import { connectKey } from "../src/connect.ts";
import { parseConnectTarget } from "../src/names.ts";
import { ISS, type Harness, harness } from "./stub-tools.ts";

let h: Harness | null = null;
afterEach(async () => {
  mock.timers.reset();
  await h?.close();
  h = null;
});

const basic = (key: string, user = "run"): string => `Basic ${Buffer.from(`${user}:${key}`).toString("base64")}`;

interface Tunnel {
  status: number;
  head: string;
  socket: net.Socket;
  /** Bytes after the response head. */
  data(): Buffer;
  closed: Promise<void>;
}

/** Send a CONNECT by hand and read the response head. `extra` goes in the same write as the request head. */
function open(h: Harness, target: string, headers: [string, string][], extra = ""): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(h.connectPort, "127.0.0.1");
    let buf = Buffer.alloc(0);
    let tunnel: Tunnel | null = null;
    const closed = new Promise<void>((r) => socket.once("close", () => r()));
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (tunnel) return;
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = buf.subarray(0, end).toString("latin1");
      buf = buf.subarray(end + 4);
      tunnel = { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]), head, socket, data: () => buf, closed };
      resolve(tunnel);
    });
    socket.once("close", () => tunnel ?? reject(new Error(`closed without an answer: ${buf.toString("latin1")}`)));
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${headers.map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${extra}`);
  });
}

const until = async (check: () => boolean): Promise<void> => {
  while (!check()) await new Promise((r) => setImmediate(r));
};

test("carrier parsing: canonical base64 of run:<key>, at most 700 characters", () => {
  const key = "a".repeat(64);
  const req = (values: string[], other: Record<string, string> = {}) => ({ headersDistinct: { "proxy-authorization": values }, headers: other }) as never;
  assert.equal(connectKey(req([basic(key)])), key);
  assert.equal(connectKey(req([basic(key).replace(/=+$/, "")])), null, "padding stripped is not canonical");
  assert.equal(connectKey(req([basic(key, "agent")])), null);
  assert.equal(connectKey(req([basic(key.toUpperCase())])), null);
  assert.equal(connectKey(req([`Basic ${"A".repeat(704)}`])), null);
  assert.equal(connectKey(req([basic(key), basic(key)])), null);
  assert.equal(connectKey(req([basic(key)], { authorization: `Bearer ${key}` })), null, "mixed carriers");
  assert.equal(connectKey(req([`Bearer ${key}`])), null);
  // The per-run CONNECT parser is the shared names.ts one: DNS names only, never an IP literal (addendum §1 Names).
  assert.deepEqual(parseConnectTarget("egress.example:443", undefined), { host: "egress.example", port: 443 });
  for (const bad of ["EGRESS.example:443", "egress.example.:443", "egress.example:0443", "egress.example:70000", "egress.example", "[2001:db8::1]:443", "2001:db8::1:443", "127.0.0.1:443", "a b:1"]) assert.equal(parseConnectTarget(bad, undefined), null, bad);
});

test("every carrier form but one Basic run:<key> is a 407 with a challenge, and nothing is dialed", async () => {
  h = await harness();
  const { key } = await h.admit();
  const target = `egress.example:${h.egress.port}`;
  const forms: [string, string][][] = [
    [], [["Proxy-Authorization", `Bearer ${key}`]], [["Proxy-Authorization", basic(key)], ["Authorization", `Bearer ${key}`]],
    [["Proxy-Authorization", basic(key).replace(/=+$/, "")]], [["Proxy-Authorization", basic(key, "agent")]],
    [["Proxy-Authorization", `Basic ${Buffer.from(`run:${key}${"x".repeat(600)}`).toString("base64")}`]],
    [["Proxy-Authorization", basic(key)], ["Proxy-Authorization", basic(key)]], [["Proxy-Authorization", basic("b".repeat(64))]],
  ];
  for (const headers of forms) {
    const t = await open(h, target, headers);
    assert.equal(t.status, 407, JSON.stringify(headers));
    assert.match(t.head, /Proxy-Authenticate: Basic realm="blacksand"/);
    assert.match(t.head, /x-blacksand-refusal: proxy_auth_required/);
  }
  assert.equal(h.egress.connections, 0);
  assert.equal(h.lines("call").length, 0);
});

test("a granted destination tunnels; accept names only the approved host and port and comes before the dial", async () => {
  h = await harness();
  const { key, runId } = await h.admit();
  const t = await open(h, `egress.example:${h.egress.port}`, [["Proxy-Authorization", basic(key)]], "early");
  assert.equal(t.status, 200);
  t.socket.write("-hello");
  await until(() => t.data().toString() === "early-hello");
  t.socket.end();
  await t.closed;
  await until(() => h!.lines("call").some((l) => l.event === "end"));
  const [accept, end] = h.lines("call");
  assert.deepEqual({ ...accept, seq: 0, t: "", prev: "", id: "", requestId: "" }, {
    v: 1, seq: 0, t: "", prev: "", kind: "call", event: "accept", iss: ISS, run: runId, session: accept!.session, id: "", requestId: "",
    operation: "connect", opKind: "tunnel", host: "egress.example", port: h.egress.port, private: false, reserved: { input_bytes: 0, output_tokens: null },
  });
  assert.equal(end!.result, "ok");
  assert.equal(end!.bytes_up, 11, "the initial head counts");
  assert.equal(end!.bytes_down, 11);
  assert.equal(typeof end!.ms, "number");
});

test("ungranted, aliased, IP-literal and protected destinations are refused with zero dials", async () => {
  h = await harness();
  const { key } = await h.admit();
  const auth: [string, string][] = [["Proxy-Authorization", basic(key)]];
  const cases: [string, number][] = [
    [`other.example:${h.egress.port}`, 403], [`127.0.0.1:${h.egress.port}`, 400], [`0177.0.0.1:${h.egress.port}`, 400], [`EGRESS.example:${h.egress.port}`, 400],
    [`egress.example.:${h.egress.port}`, 400], [`egress.example:0${h.egress.port}`, 400], [`egress.example:${h.egress.port + 1}`, 403],
  ];
  for (const [target, status] of cases) assert.equal((await open(h, target, auth)).status, status, target);
  // A destination the gateway itself calls is refused at connect too, even under a grant (the loader refuses one at load).
  (h.gw.policy.protectedAuthorities as Set<string>).add(`egress.example:${h.egress.port}`);
  const t = await open(h, `egress.example:${h.egress.port}`, auth);
  assert.equal(t.status, 403);
  assert.match(t.head, /x-blacksand-refusal: policy_denied/);
  assert.equal(h.egress.connections, 0);
  assert.ok(h.lines("deny").some((l) => l.reason === "policy_denied" && l.operation === "connect"));
});

// Protects: a private grant whose name resolves to an address a gateway destination (here the tools server) resolves to is refused
// with zero dials, mapped forms included, and so is one checked while a protected name has no answer (round 1 #10, S §6.5).
// Breaks if the tunnel's resolved addresses stop being compared with the gateway's own destinations' addresses.
test("a private grant that resolves to a protected destination's address is refused", async () => {
  h = await harness({
    policy: (p) => {
      p.principals.lab.grants.egress.push({ host: "inner.example", port: 9, private: true });
      p.network.destinations.push({ host: "inner.example", port: 9 });
    },
  });
  const inner = { host: "inner.example", port: h.egress.port, private: true };
  // The grant's port is the echo server's: rewrite the loaded ceiling and destination to it (ports are free per run).
  h.gw.policy.principals.get(ISS)!.grants.egress = h.gw.policy.principals.get(ISS)!.grants.egress.map((g) => (g.host === "inner.example" ? inner : g));
  const { key } = await h.admit({ grants: { egress: [inner] } });
  const auth: [string, string][] = [["Proxy-Authorization", basic(key)]];
  const target = `inner.example:${h.egress.port}`;
  // The harness resolves every listed name to 127.0.0.1, the tools server's address too.
  const t = await open(h, target, auth);
  assert.equal(t.status, 403);
  assert.match(t.head, /x-blacksand-refusal: policy_denied/);
  const real = h.gw.resolve;
  h.gw.resolve = async (host) => (host === "inner.example" ? ["::ffff:127.0.0.1"] : real(host));
  assert.equal((await open(h, target, auth)).status, 403, "an IPv4-mapped answer is the same address");
  h.gw.resolve = async (host) => (host === "inner.example" ? ["127.0.0.1"] : host === "tools.example" ? [] : ["10.9.9.9"]);
  assert.equal((await open(h, target, auth)).status, 403, "a protected name with no answer refuses");
  assert.equal(h.egress.connections, 0);
  assert.equal(h.lines("call").length, 0, "nothing was accepted");
  h.gw.resolve = async (host) => (host === "inner.example" ? ["127.0.0.1"] : ["10.9.9.9"]);
  const ok = await open(h, target, auth);
  assert.equal(ok.status, 200, "a private grant on its own address tunnels");
  assert.equal(h.lines("call")[0]!.opKind, "tunnel");
  ok.socket.destroy();
});

// Protects (round 1 fixes item 2, N2 probe 3, A16): the loaded policy's one protected-destination derivation covers the Git
// apps' API and Git origins and the TCP binds, and CONNECT uses it. Breaks if a second derivation drops the forge again: a
// private alias resolving to the forge's address reached it (200, FORGE bytes) before this fix.
test("R1-2 N2 A16 a private CONNECT alias resolving to the Git forge's address is refused", async () => {
  h = await harness({
    policy: (p) => {
      p.git = {
        apps: { pilot: { appId: 21, installationId: 42, apiOrigin: "https://api.forge.example", gitOrigin: "https://forge.example", refreshLeadSeconds: 60 } },
        repositories: { "gh/team/demo": { id: 17, origin: "https://forge.example/team/demo.git", reviewed: "2026-12-13", label: "pilot", maxPushBytes: 16777216 } },
        limits: { responseBytes: 1048576, idleMs: 30000, totalMs: 120000 },
      };
      p.network.destinations.push({ host: "api.forge.example", port: 443 }, { host: "forge.example", port: 443 }, { host: "alias.internal", port: 9 });
      p.principals.lab.grants.egress.push({ host: "alias.internal", port: 9, private: true });
    },
  });
  const policy = h.gw.policy;
  for (const a of ["forge.example:443", "api.forge.example:443", `tools.example:${h.tools.port}`]) assert.ok(policy.protectedAuthorities.has(a), a);
  for (const b of policy.binds) if ("port" in b.at) assert.ok(policy.protectedAuthorities.has(`${b.at.host}:${b.at.port}`), `bind ${b.id}`);
  for (const host of ["forge.example", "api.forge.example", "tools.example"]) assert.ok(policy.dialedHosts.has(host) && policy.protectedHosts.has(host), host);
  const alias = { host: "alias.internal", port: h.egress.port, private: true };
  policy.principals.get(ISS)!.grants.egress = policy.principals.get(ISS)!.grants.egress.map((g) => (g.host === "alias.internal" ? alias : g));
  const { key } = await h.admit({ grants: { egress: [alias] } });
  // Only the forge shares the alias's address; every other gateway destination answers elsewhere.
  h.gw.resolve = async (host) => (host === "alias.internal" || host === "forge.example" ? ["127.0.0.1"] : ["10.9.9.9"]);
  const t = await open(h, `alias.internal:${h.egress.port}`, [["Proxy-Authorization", basic(key)]]);
  assert.equal(t.status, 403);
  assert.match(t.head, /x-blacksand-refusal: policy_denied/);
  assert.equal(h.egress.connections, 0, "the forge's address was never dialed");
});

test("combined bytes are capped before they reach the wire", async () => {
  h = await harness();
  const { key } = await h.admit({ limits: { tunnelBytes: 64 } });
  const t = await open(h, `egress.example:${h.egress.port}`, [["Proxy-Authorization", basic(key)]]);
  t.socket.write("x".repeat(20));
  await until(() => t.data().length === 20);
  t.socket.write("y".repeat(40)); // 20 up + 20 down + 40 > 64
  await t.closed;
  assert.equal(h.egress.received, 20);
  await until(() => h!.lines("call").some((l) => l.event === "end"));
  assert.equal(h.lines("call").find((l) => l.event === "end")!.result, "limit");
});

test("the lifetime cap closes an open tunnel (fake clock)", async () => {
  h = await harness();
  const { key } = await h.admit({ limits: { tunnelSeconds: 1 } });
  mock.timers.enable({ apis: ["setTimeout"] });
  const t = await open(h, `egress.example:${h.egress.port}`, [["Proxy-Authorization", basic(key)]]);
  assert.equal(t.status, 200);
  mock.timers.tick(1000);
  await t.closed;
  await until(() => h!.lines("call").some((l) => l.event === "end"));
  assert.equal(h.lines("call").find((l) => l.event === "end")!.result, "timeout");
});

test("a kill cuts an open tunnel; the tunnel count is concurrent and a closed tunnel frees its slot", async () => {
  h = await harness();
  const { key, runId } = await h.admit({ limits: { tunnels: 1 } });
  const auth: [string, string][] = [["Proxy-Authorization", basic(key)]];
  const first = await open(h, `egress.example:${h.egress.port}`, auth);
  assert.equal(first.status, 200);
  const second = await open(h, `egress.example:${h.egress.port}`, auth);
  assert.equal(second.status, 429);
  first.socket.end();
  await first.closed;
  await until(() => h!.lines("call").some((l) => l.event === "end"));
  const third = await open(h, `egress.example:${h.egress.port}`, auth);
  assert.equal(third.status, 200);
  h.gw.runs.killRun(ISS, runId, "owner", "operator");
  await third.closed;
  await until(() => h!.lines("call").filter((l) => l.event === "end").length === 2);
  assert.equal(h.lines("call").filter((l) => l.event === "end")[1]!.result, "killed");
  assert.equal((await open(h, `egress.example:${h.egress.port}`, auth)).status, 403, "a killed run's key opens nothing");
});

// Protects (round 1 fixes item 3, N3 probe 2): a suspended issuer's run key gets 403 issuer_suspended on CONNECT, live and after a
// restart (the denial-only hash), never the 407 an unknown key gets. Breaks if the lookup refusal collapses to 407 again.
test("R1-3 N3 per-run CONNECT keeps 403 issuer_suspended live and after restart", async () => {
  h = await harness();
  const { key } = await h.admit();
  const auth: [string, string][] = [["Proxy-Authorization", basic(key)]];
  const target = `egress.example:${h.egress.port}`;
  await h.gw.issuers.suspend(ISS, { reason: "operator" });
  for (const when of ["live", "after restart"]) {
    const t = await open(h, target, auth);
    assert.equal(t.status, 403, when);
    assert.match(t.head, /x-blacksand-refusal: issuer_suspended/, when);
    t.socket.destroy();
    if (when === "live") await h.restart();
  }
  assert.equal((await open(h, target, [["Proxy-Authorization", basic("b".repeat(64))]])).status, 407, "an unknown key is still the one 407");
  assert.equal(h.egress.connections, 0);
});

// Protects (round 1 fixes item 7, N11): per-run CONNECT maps the pre-dial on-link recheck to 403 policy_denied, not 502, and dials
// no further address. The answer becomes attached between the accept and the dial. Breaks if dial errors are swallowed again.
test("R1-7 N11 CONNECT: an on-link recheck refusal at dial is 403 policy_denied and stops dialing", async () => {
  h = await harness();
  const { key } = await h.admit();
  let attached = false;
  const inventory = () => ({ en0: attached ? [{ address: "127.0.0.9", cidr: "127.0.0.0/8", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false }] : [] });
  h.gw.rules = { public: { ...h.gw.rules.public, interfaces: inventory }, internal: { ...h.gw.rules.internal, interfaces: inventory } };
  h.gw.resolve = async () => ["127.0.0.1", "127.0.0.2"];
  const accept = h.gw.runs.accept.bind(h.gw.runs);
  h.gw.runs.accept = ((...args: Parameters<typeof accept>) => ((attached = true), accept(...args))) as typeof accept;
  const t = await open(h, `egress.example:${h.egress.port}`, [["Proxy-Authorization", basic(key)]]);
  assert.equal(t.status, 403);
  assert.match(t.head, /x-blacksand-refusal: policy_denied/);
  assert.equal(h.egress.connections, 0);
  await until(() => h!.lines("call").some((l) => l.event === "end"));
  assert.equal(h.lines("call").find((l) => l.event === "end")!.refusal, "policy_denied");
});

test("a plain request on the CONNECT listener is refused", async () => {
  h = await harness();
  const answer = await fetch(`http://127.0.0.1:${h.connectPort}/`);
  assert.equal(answer.status, 405);
});
