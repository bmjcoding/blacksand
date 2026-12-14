// The checked transport (S §6.5). Protects: loopback, unspecified,
// link-local, metadata, multicast, own and protected addresses are always
// refused, in IPv4-mapped and NAT64 forms too; private addresses pass only
// when marked private, RFC 1918 or ULA, and inside a listed range; a name is
// resolved once and refused if any answer fails; the resolver asks only its
// listed servers; a request goes to the checked number while TLS and Host
// keep the URL's hostname; cleartext only to an internal destination.
// Breaks if a block list loses a range, mapped forms stop being unwrapped, a
// single bad answer is ignored, or the request dials by name.
//
// Refusal logic is tested on its own with injected resolvers; dialing is
// tested against loopback stubs by passing the already-checked address,
// since loopback is never allowed by the rules.

import assert from "node:assert/strict";
import { once } from "node:events";
import * as http from "node:http";
import * as net from "node:net";
import { isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { test } from "node:test";

import { AddressRefused, EligibilityWatch, ResolveFailed, addressAllowed, checkedRequest, cidrLists, dial, eligible, embeddedV4, isPublic, resolveChecked, resolverFor, type AddressRules } from "../src/transport.ts";
import { dnsStub } from "./dns-stub.ts";

const PUBLIC: AddressRules = { private: false, internalCidrs: [], protectedCidrs: [] };
const OPEN: AddressRules = { private: true, internalCidrs: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "0.0.0.0/0", "::/0"], protectedCidrs: [] };

test("loopback, unspecified, link-local, metadata, multicast and broadcast are refused whatever the rules open", () => {
  for (const address of ["127.0.0.1", "127.255.0.9", "0.0.0.0", "::", "::1", "169.254.169.254", "169.254.170.2", "fe80::1", "fd00:ec2::254", "224.0.0.1", "239.1.2.3", "ff02::1", "255.255.255.255"]) {
    assert.equal(addressAllowed(address, OPEN), false, address);
  }
});

test("mapped, compatible, translated and NAT64 forms are never dialed, under any rules (addendum §1 Transport)", () => {
  for (const address of ["::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "64:ff9b::169.254.169.254", "::ffff:a9fe:a9fe", "::FFFF:10.1.2.3",
    "::ffff:1.1.1.1", "64:ff9b::101:101", "64:ff9b:1::101:101", "::1.1.1.1", "::ffff:0:101:101"]) {
    assert.equal(addressAllowed(address, OPEN), false, address);
    assert.equal(addressAllowed(address, PUBLIC), false, address);
  }
  assert.equal(addressAllowed("::ffff:10.1.2.3", { private: true, internalCidrs: ["10.0.0.0/8"], protectedCidrs: [] }), false, "a mapped internal address is refused too");
  assert.equal(embeddedV4("::ffff:c000:0201"), "192.0.2.1");
  assert.equal(embeddedV4("::ffff:0:c000:0201"), "192.0.2.1", "translated");
  assert.equal(embeddedV4("64:ff9b::c000:0201"), "192.0.2.1", "NAT64");
  assert.equal(embeddedV4("2606:4700::1111"), "2606:4700::1111");
  assert.equal(addressAllowed("2002:7f00:1::", OPEN), false, "6to4 stays non-public");
  assert.equal(addressAllowed("2002:101:101::1", PUBLIC), false, "6to4 of a public address is still refused");
  assert.equal(addressAllowed("2001:0:4136:e378:8000:63bf:3fff:fdd2", PUBLIC), false, "Teredo");
});

test("public addresses pass by default; private ones only when marked, RFC 1918 or ULA, and listed", () => {
  for (const address of ["1.1.1.1", "93.184.215.14", "2606:4700::1111"]) assert.equal(addressAllowed(address, PUBLIC), true, address);
  for (const address of ["10.96.0.10", "192.168.1.1", "100.64.0.1", "fd12::1", "198.18.0.1", "not-an-ip"]) assert.equal(addressAllowed(address, PUBLIC), false, address);
  const internal: AddressRules = { private: true, internalCidrs: ["10.96.0.0/16", "fd12::/16", "100.64.0.0/10"], protectedCidrs: [] };
  assert.equal(addressAllowed("10.96.0.10", internal), true);
  assert.equal(addressAllowed("fd12::1", internal), true);
  assert.equal(addressAllowed("10.97.0.1", internal), false, "outside the listed range");
  assert.equal(addressAllowed("100.64.0.1", internal), false, "listed, but not RFC 1918 or ULA");
  assert.equal(addressAllowed("10.96.0.10", { ...internal, private: false }), false, "not marked private");
});

test("protected ranges are refused even when public, in mapped form too", () => {
  const rules: AddressRules = { private: false, internalCidrs: [], protectedCidrs: ["8.8.8.0/24", "2001:4860::/32"] };
  assert.equal(addressAllowed("8.8.8.8", rules), false);
  assert.equal(addressAllowed("::ffff:8.8.8.8", rules), false);
  assert.equal(addressAllowed("2001:4860::8888", rules), false);
  assert.equal(addressAllowed("8.8.4.4", rules), true);
  assert.throws(() => cidrLists(["10.0.0.0"]));
  assert.throws(() => cidrLists(["10.0.0.0/33"]));
  assert.throws(() => addressAllowed("1.1.1.1", { ...rules, protectedCidrs: ["nonsense/8"] }));
});

test("the gateway's own interface addresses are refused even inside an opened range", (t) => {
  const own = Object.values(networkInterfaces()).flatMap((l) => l ?? []).find((i) => !i.internal && i.family === "IPv4");
  if (!own) return t.skip("no non-loopback IPv4 interface on this machine");
  assert.equal(addressAllowed(own.address, { private: true, internalCidrs: [`${own.address}/32`], protectedCidrs: [] }), false);
});

test("an IP literal is checked as written and never resolved; a name is resolved once and refused if any answer fails", async () => {
  const never = async (): Promise<string[]> => assert.fail("an IP literal must not be resolved");
  assert.deepEqual(await resolveChecked("1.1.1.1", PUBLIC, never), ["1.1.1.1"]);
  assert.deepEqual(await resolveChecked("[2606:4700::1111]", PUBLIC, never), ["2606:4700::1111"]);
  await assert.rejects(resolveChecked("127.0.0.1", OPEN, never), (e: unknown) => e instanceof AddressRefused && e.reason === "address-refused");
  const asked: string[] = [];
  const stub = (answers: string[]) => async (host: string) => (asked.push(host), answers);
  assert.deepEqual(await resolveChecked("API.Example.com.", PUBLIC, stub(["2606:4700::1111", "1.1.1.1", "1.0.0.1"])), ["1.1.1.1", "1.0.0.1", "2606:4700::1111"], "IPv4 first");
  assert.deepEqual(asked, ["api.example.com"], "resolved once, lowercase, no trailing dot");
  await assert.rejects(resolveChecked("api.example.com", PUBLIC, stub(["1.1.1.1", "10.0.0.1"])), (e: unknown) => e instanceof AddressRefused && e.reason === "address-refused");
  await assert.rejects(resolveChecked("api.example.com", PUBLIC, stub(["1.1.1.1", "::ffff:127.0.0.1"])), (e: unknown) => e instanceof AddressRefused && e.reason === "address-refused");
  await assert.rejects(resolveChecked("api.example.com", PUBLIC, stub([])), (e: unknown) => e instanceof AddressRefused && e.reason === "no-address");
});

test("the resolver asks only its listed servers, for A and AAAA, and never reads the hosts file", async () => {
  const dns = await dnsStub((name, type) => ({ rcode: 0, addresses: name === "a.example.com" && type === "A" ? ["192.0.2.7"] : [] }));
  try {
    const resolve = resolverFor([dns.address]);
    assert.deepEqual(await resolve("a.example.com"), ["192.0.2.7"]);
    assert.deepEqual(await resolve("localhost"), [], "localhost is whatever the listed server says: here, nothing");
    assert.deepEqual(dns.queries.sort(), ["a.example.com/A", "a.example.com/AAAA", "localhost/A", "localhost/AAAA"]);
    assert.throws(() => resolverFor([]));
  } finally {
    dns.server.close();
  }
});

const listen = async (server: net.Server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
};

test("a checked request goes to the checked number while Host keeps the URL's hostname", async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => (seen.push(req.headers), res.end("ok")));
  const port = await listen(server);
  try {
    // The name does not resolve anywhere: only the checked address can have been dialed.
    const req = checkedRequest(new URL(`http://scanner.internal.invalid:${port}/v1/hook`), { method: "POST", headers: { "content-type": "application/json" }, address: "127.0.0.1", internal: true });
    req.end("{}");
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    res.resume();
    await once(res, "end");
    assert.equal(seen[0]!.host, `scanner.internal.invalid:${port}`);
  } finally {
    server.close();
  }
});

/** The server name in a TLS ClientHello, or null. */
function sni(hello: Buffer): string | null {
  let at = 5 + 4 + 2 + 32;
  at += 1 + hello[at]!;
  at += 2 + hello.readUInt16BE(at);
  at += 1 + hello[at]!;
  const end = at + 2 + hello.readUInt16BE(at);
  for (at += 2; at + 4 <= end; ) {
    const type = hello.readUInt16BE(at);
    const length = hello.readUInt16BE(at + 2);
    if (type === 0) return hello.subarray(at + 9, at + 9 + hello.readUInt16BE(at + 7)).toString();
    at += 4 + length;
  }
  return null;
}

test("an HTTPS request dials the checked number with the URL's hostname as TLS server name", async () => {
  let hello = Buffer.alloc(0);
  const got = new Promise<string | null>((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("data", (chunk: Buffer) => {
        hello = Buffer.concat([hello, chunk]);
        if (hello.length >= 5 && hello.length >= 5 + hello.readUInt16BE(3)) (resolve(sni(hello)), socket.destroy(), server.close());
      });
    });
    void listen(server).then((port) => {
      const req = checkedRequest(new URL(`https://api.example.com:${port}/v1/messages`), { method: "POST", headers: {}, address: "127.0.0.1" });
      req.on("error", () => {});
      req.end();
    });
  });
  assert.equal(await got, "api.example.com");
});

test("cleartext goes only to an internal destination, and only to a numeric address", () => {
  assert.throws(() => checkedRequest(new URL("http://api.example.com/"), { method: "GET", headers: {}, address: "1.1.1.1" }), /internal/);
  assert.throws(() => checkedRequest(new URL("ftp://api.example.com/"), { method: "GET", headers: {}, address: "1.1.1.1", internal: true }), /internal/);
  assert.throws(() => checkedRequest(new URL("https://api.example.com/"), { method: "GET", headers: {}, address: "api.example.com" }), /numeric/);
});

test("dial connects to a checked numeric address and refuses a name", async () => {
  const server = net.createServer((s) => s.end("hi"));
  const port = await listen(server);
  try {
    const socket = await dial("127.0.0.1", port, 1000);
    const [data] = (await once(socket, "data")) as [Buffer];
    assert.equal(data.toString(), "hi");
    socket.destroy();
    await assert.rejects(dial("localhost", port, 1000), /numeric/);
  } finally {
    server.close();
  }
  await assert.rejects(dial("127.0.0.1", port, 1000), /ECONNREFUSED/, "a closed port fails at once");
  assert.equal(isPublic("127.0.0.1"), false);
});

// Protects: a run's cut destroys a pending CONNECT dial at once instead of leaving the socket to wait out connectMs (round 1 #11).
// Breaks if dial stops listening to its signal, or resolves a socket after the cut.
test("dial gives up a pending connect when its signal aborts", async () => {
  const server = net.createServer((s) => s.end());
  const port = await listen(server);
  try {
    const reason = new Error("run killed");
    const already = new AbortController();
    already.abort(reason);
    await assert.rejects(dial("127.0.0.1", port, 1000, already.signal), (e) => e === reason, "an aborted signal dials nothing");
    const cut = new AbortController();
    const pending = dial("127.0.0.1", port, 60_000, cut.signal);
    cut.abort(reason); // before the connect event: the handshake has not completed yet
    await assert.rejects(pending, (e) => e === reason);
  } finally {
    server.close();
  }
});

// ---- addendum v2 §1 Transport and On-link ----

/** An inventory with one public interface on 203.0.113.0/24-style public prefixes (here real public space, injected). */
const inventory = (cidrs: string[]) => () => ({
  en0: cidrs.map((cidr) => {
    const [address] = cidr.split("/") as [string];
    const v4 = isIP(address) === 4;
    return { address, cidr, netmask: "", family: v4 ? "IPv4" : "IPv6", mac: "00:00:00:00:00:00", internal: false, ...(v4 ? {} : { scopeid: 0 }) } as NetworkInterfaceInfo;
  }),
});

test("public IPv6 is 2000::/3 minus special use: 2001::/23, 2001:db8::/32, 2002::/16, 3fff::/20", () => {
  for (const address of ["2606:4700::1111", "2a00:1450::1", "2001:4860::8888", "2001:200::1", "3ffe::1", "2c0f::1"]) assert.equal(isPublic(address), true, address);
  for (const address of ["2001::1", "2001:1ff::1", "2001:2::1", "2001:10::1", "2001:20::1", "2001:db8::1", "2002::1", "3fff::1", "3fff:fff::1",
    "4000::1", "1fff::1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "::1", "100::1", "64:ff9b::101:101", "::ffff:1.1.1.1"]) {
    assert.equal(isPublic(address), false, address);
    assert.equal(addressAllowed(address, PUBLIC), false, address);
  }
  assert.equal(isPublic("192.88.99.1"), false, "6to4 relay anycast is special use");
});

test("on-link: own addresses and every directly attached prefix are refused even when public; private rules keep theirs", () => {
  const rules: AddressRules = { ...PUBLIC, interfaces: inventory(["93.184.215.14/24", "2606:4700:10::5/64"]) };
  for (const address of ["93.184.215.14", "93.184.215.200", "2606:4700:10::5", "2606:4700:10::ffff"]) assert.equal(addressAllowed(address, rules), false, address);
  for (const address of ["93.184.216.1", "2606:4700:11::1"]) assert.equal(addressAllowed(address, rules), true, address);
  const internal: AddressRules = { private: true, internalCidrs: ["10.0.0.0/8"], protectedCidrs: [], interfaces: inventory(["10.1.0.5/16"]) };
  assert.equal(addressAllowed("10.1.0.5", internal), false, "own address");
  assert.equal(addressAllowed("10.1.0.9", internal), true, "an explicit internal grant keeps the S §6.5 private rules");
});

test("an invalid interface inventory closes access", () => {
  const bad: AddressRules = { ...PUBLIC, interfaces: () => ({ en0: [{ address: "93.184.215.14", cidr: null, netmask: "", family: "IPv4", mac: "", internal: false }] }) };
  assert.throws(() => addressAllowed("1.1.1.1", bad));
  assert.equal(eligible("1.1.1.1", bad), false);
  const broken: AddressRules = { ...PUBLIC, interfaces: () => { throw new Error("no inventory"); } };
  assert.equal(eligible("1.1.1.1", broken), false);
});

test("the resolver needs both families: answers or explicit no-data; NXDOMAIN, SERVFAIL or a timeout of either refuses", async () => {
  const dns = await dnsStub((name, type) => {
    if (name === "both.example") return { rcode: 0, addresses: ["192.0.2.7", "2001:db8::7"] };
    if (name === "v4only.example") return { rcode: 0, addresses: type === "A" ? ["192.0.2.7"] : [] };
    if (name === "servfail6.example") return type === "A" ? { rcode: 0, addresses: ["192.0.2.7"] } : { rcode: 2, addresses: [] };
    if (name === "silent6.example") return type === "A" ? { rcode: 0, addresses: ["192.0.2.7"] } : "silent";
    return { rcode: 3, addresses: [] };
  });
  try {
    const resolve = resolverFor([dns.address], { timeoutMs: 200 });
    assert.deepEqual((await resolve("both.example")).sort(), ["192.0.2.7", "2001:db8::7"]);
    assert.deepEqual(await resolve("v4only.example"), ["192.0.2.7"], "AAAA no-data is an answer");
    await assert.rejects(resolve("servfail6.example"), ResolveFailed);
    await assert.rejects(resolve("silent6.example"), ResolveFailed, "a family that never answers fails the lookup");
    await assert.rejects(resolve("missing.example"), ResolveFailed);
    await assert.rejects(resolveChecked("servfail6.example", PUBLIC, resolve), (e: unknown) => e instanceof AddressRefused && e.reason === "no-address");
  } finally {
    dns.close();
  }
});

test("independent DNS cancellation: an abort cancels both pending queries of that lookup only", async () => {
  const dns = await dnsStub((name) => (name === "slow.example" ? "silent" : { rcode: 0, addresses: ["192.0.2.9"] }));
  try {
    const resolve = resolverFor([dns.address], { timeoutMs: 60_000 });
    const controller = new AbortController();
    const slow = resolve("slow.example", controller.signal);
    const other = resolve("fast.example");
    await new Promise((r) => setTimeout(r, 30));
    const started = Date.now();
    controller.abort(new Error("cut"));
    await assert.rejects(slow, /cut/);
    assert.ok(Date.now() - started < 1000, "cancelled at once, not after the query timeout");
    assert.deepEqual(await other, ["192.0.2.9"], "a sibling lookup is unaffected");
    await assert.rejects(resolveChecked("slow.example", PUBLIC, resolve, AbortSignal.abort(new Error("gone"))), /gone/);
  } finally {
    dns.close();
  }
});

test("every address is rechecked right before its numeric dial", async () => {
  // The client destroys its end at once: on Linux the reply then meets a reset, which is not what this test is about.
  const server = net.createServer((s) => s.on("error", () => {}).end("hi"));
  const port = await listen(server);
  try {
    let open = true;
    const rules: AddressRules = { ...PUBLIC, allowLoopback: true, protectedCidrs: [] };
    const closing: AddressRules = { ...rules, get protectedCidrs() { return open ? [] : ["127.0.0.0/8"]; } };
    const socket = await dial("127.0.0.1", port, 1000, undefined, closing);
    socket.destroy();
    open = false;
    await assert.rejects(dial("127.0.0.1", port, 1000, undefined, closing), (e: unknown) => e instanceof AddressRefused);
    const req = checkedRequest(new URL(`http://x.example:${port}/`), { method: "GET", headers: {}, address: "127.0.0.1", internal: true, rules: closing });
    const [error] = await once(req, "error");
    assert.ok(error instanceof AddressRefused);
  } finally {
    server.close();
  }
});

test("EligibilityWatch polls only while something is watched and reports each lost address once", () => {
  let tick: (() => void) | null = null;
  let cleared = 0;
  const timers = { setInterval: ((fn: () => void) => ((tick = fn), 1)) as unknown as typeof setInterval, clearInterval: (() => void cleared++) as typeof clearInterval };
  let attached = ["93.184.215.14/32"];
  const rules: AddressRules = { ...PUBLIC, interfaces: () => inventory(attached)() };
  const watch = new EligibilityWatch(1000, timers);
  const lost: string[] = [];
  watch.watch("93.184.216.1", rules, () => lost.push("a"));
  const stop = watch.watch("93.184.217.1", rules, () => lost.push("b"));
  tick!();
  assert.deepEqual(lost, []);
  attached = ["93.184.216.1/24"]; // the interface moved onto a's prefix
  tick!();
  assert.deepEqual(lost, ["a"]);
  tick!();
  assert.deepEqual(lost, ["a"], "once");
  stop();
  assert.equal(watch.size, 0);
  assert.equal(cleared, 1, "no timer while nothing is watched");
});
