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
import { createSocket } from "node:dgram";
import { once } from "node:events";
import * as http from "node:http";
import * as net from "node:net";
import { networkInterfaces } from "node:os";
import { test } from "node:test";

import { AddressRefused, addressAllowed, checkedRequest, cidrLists, dial, embeddedV4, isPublic, resolveChecked, resolverFor, type AddressRules } from "../src/transport.ts";

const PUBLIC: AddressRules = { private: false, internalCidrs: [], protectedCidrs: [] };
const OPEN: AddressRules = { private: true, internalCidrs: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "0.0.0.0/0", "::/0"], protectedCidrs: [] };

test("loopback, unspecified, link-local, metadata, multicast and broadcast are refused whatever the rules open", () => {
  for (const address of ["127.0.0.1", "127.255.0.9", "0.0.0.0", "::", "::1", "169.254.169.254", "169.254.170.2", "fe80::1", "fd00:ec2::254", "224.0.0.1", "239.1.2.3", "ff02::1", "255.255.255.255"]) {
    assert.equal(addressAllowed(address, OPEN), false, address);
  }
});

test("IPv4-mapped and NAT64 forms are judged as the IPv4 address they carry", () => {
  for (const address of ["::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "64:ff9b::169.254.169.254", "::ffff:a9fe:a9fe", "::FFFF:10.1.2.3"]) {
    assert.equal(addressAllowed(address, { ...OPEN, internalCidrs: [] }), false, address);
  }
  assert.equal(addressAllowed("::ffff:1.1.1.1", PUBLIC), true);
  assert.equal(addressAllowed("64:ff9b::101:101", PUBLIC), true, "DNS64 of a public address");
  assert.equal(addressAllowed("::ffff:10.1.2.3", { private: true, internalCidrs: ["10.0.0.0/8"], protectedCidrs: [] }), true, "a mapped internal address under its rule");
  assert.equal(embeddedV4("::ffff:c000:0201"), "192.0.2.1");
  assert.equal(embeddedV4("2606:4700::1111"), "2606:4700::1111");
  assert.equal(addressAllowed("2002:7f00:1::", OPEN), false, "6to4 stays non-public");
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

/** A loopback DNS stub: an A query for "a.example.com" gets 192.0.2.7; anything else gets an empty NOERROR answer. */
async function dnsStub() {
  const server = createSocket("udp4");
  const queries: string[] = [];
  server.on("message", (query, peer) => {
    let at = 12;
    const labels: string[] = [];
    while (query[at]! > 0) (labels.push(query.subarray(at + 1, at + 1 + query[at]!).toString()), (at += query[at]! + 1));
    const question = query.subarray(12, at + 5);
    const type = query.readUInt16BE(at + 1);
    const name = labels.join(".");
    queries.push(`${name}/${type}`);
    const answer = name === "a.example.com" && type === 1 ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 7]) : Buffer.alloc(0);
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answer.length ? 1 : 0, 6);
    server.send(Buffer.concat([header, question, answer]), peer.port, peer.address);
  });
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  return { server, queries, address: `127.0.0.1:${server.address().port}` };
}

test("the resolver asks only its listed servers, for A and AAAA, and never reads the hosts file", async () => {
  const dns = await dnsStub();
  try {
    const resolve = resolverFor([dns.address]);
    assert.deepEqual(await resolve("a.example.com"), ["192.0.2.7"]);
    assert.deepEqual(await resolve("localhost"), [], "localhost is whatever the listed server says: here, nothing");
    assert.deepEqual(dns.queries.sort(), ["a.example.com/1", "a.example.com/28", "localhost/1", "localhost/28"]);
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
