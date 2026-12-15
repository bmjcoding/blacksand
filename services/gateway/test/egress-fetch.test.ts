// web_fetch's egress side (addendum v2 §4) through the gateway-side client, against a loopback TLS stand-in reached by injected
// resolver and port (no external traffic). Protects: exactly one header-clean verified GET per request, no redirect, retry or
// encoding; only bounded UTF-8 text/plain or text/html 200s; the suspension snapshot, its generation and the issuer rechecked
// (fetch-cut), with a suspension cancelling a fetch in flight; deadline, in-flight and per-minute caps; URL, excluded-host and
// address rules independent of the CONNECT lists; the gateway's disconnect cancels; the log holds only the id and counts.
// Breaks if a header, redirect or encoding slips through, a refused fetch still reaches the stand-in, or a URL is logged.
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach } from "node:test";

import { Refusal } from "../src/http.ts";
import { fetchViaEgress } from "../src/egress-fetch.ts";
import { contractCase } from "./contract.ts";
import { channel, rawRequest, stand, until, VOLUME, type Stand, test } from "./egress-stand.ts";

const CA = fs.readFileSync(new URL("./tls/ca.pem", import.meta.url));
const CERT = fs.readFileSync(new URL("./tls/server.pem", import.meta.url));
const KEY = fs.readFileSync(new URL("./tls/server.key", import.meta.url));
/** A name the test certificate carries; the stand-in answers for it. */
const HOST = "tools.example";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  closed: boolean;
}

async function page() {
  const seen: Seen[] = [];
  const server = https.createServer({ cert: CERT, key: KEY }, (req, res): void => {
    const entry: Seen = { method: req.method!, url: req.url!, headers: req.headers, closed: false };
    seen.push(entry);
    req.once("close", () => (entry.closed = true));
    const route = req.url!.split("?")[0];
    if (route === "/ok") return void res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "set-cookie": "a=b" }).end("hello world");
    if (route === "/html") return void res.writeHead(200, { "content-type": "text/html" }).end("<p>hi</p>");
    if (route === "/redirect") return void res.writeHead(302, { location: `https://${HOST}/ok`, "content-type": "text/plain" }).end();
    if (route === "/gzip") return void res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }).end("x");
    if (route === "/big") return void res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(300));
    if (route === "/bigchunked") return void (res.writeHead(200, { "content-type": "text/plain" }), res.write("x".repeat(200)), res.end("x".repeat(200)));
    if (route === "/json") return void res.writeHead(200, { "content-type": "application/json" }).end("{}");
    if (route === "/latin1") return void res.writeHead(200, { "content-type": "text/plain; charset=iso-8859-1" }).end("x");
    if (route === "/badutf8") return void res.writeHead(200, { "content-type": "text/plain" }).end(Buffer.from([0xc3, 0x28]));
    if (route === "/slow") return void res.writeHead(200, { "content-type": "text/plain" }).write("partial");
    return void res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { seen, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

let s: Stand | null = null;
let stub: Awaited<ReturnType<typeof page>> | null = null;
let publisher: Awaited<ReturnType<typeof channel>> | null = null;
afterEach(async () => {
  publisher?.close();
  publisher = null;
  await s?.close();
  await stub?.close();
  s = null;
  stub = null;
});

async function setup(o: { webFetch?: Record<string, number>; ca?: boolean; suspended?: string[] } = {}) {
  stub = await page();
  s = await stand({ mode: "production", webFetch: o.webFetch ?? { responseBytes: 256, totalMs: 2000 } }, { ...(o.ca === false ? {} : { fetchCa: CA }), fetchPort: stub.port });
  publisher = await channel(s.socket("suspend"));
  publisher.send({ v: 1, nonce: publisher.hello.nonce, volume: VOLUME, policySha256: s.sha256, generation: 1, suspended: o.suspended ?? [] });
  await publisher.next();
}

let n = 0;
const call = (url: string, over: Record<string, unknown> = {}, signal = new AbortController().signal) =>
  fetchViaEgress({
    socket: s!.socket("fetch"),
    request: { generation: 1, id: `f-${++n}`, iss: "cli", run: "cli-1999999999.ab", deadline: Math.floor(Date.now() / 1000) + 600, url, ...over } as never,
    timeoutMs: 5000, signal, maxResponseBytes: 4096,
  });

const refused = (status: number, code: string) => (e: unknown) => e instanceof Refusal && e.status === status && e.code === code;

const logLines = (st: Stand) => fs.readdirSync(path.join(st.state, "log")).flatMap((f) => fs.readFileSync(path.join(st.state, "log", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));

test("one header-clean verified GET: generated Host, identity encoding, nothing else; {id,text} back", async () => {
  await setup();
  const got = await call(`https://${HOST}/ok?q=one`);
  assert.deepEqual(got, { id: `f-${n}`, text: "hello world" });
  assert.equal(stub!.seen.length, 1);
  const [req] = stub!.seen;
  assert.equal(req!.method, "GET");
  assert.equal(req!.url, "/ok?q=one");
  assert.deepEqual(Object.keys(req!.headers).sort(), ["accept-encoding", "connection", "host"]);
  assert.equal(req!.headers.host, HOST);
  assert.equal(req!.headers["accept-encoding"], "identity");
  assert.deepEqual(await call(`https://${HOST}/html`).then((r) => r.text), "<p>hi</p>");
  const lines = logLines(s!).filter((l) => "fetch" in l);
  assert.ok(lines.length >= 2);
  for (const l of lines) assert.deepEqual(Object.keys(l).filter((k) => !["v", "t", "kind"].includes(k)).sort(), l.kind === "accept" ? ["fetch"] : ["bytes", "fetch", "ms", "result"]);
  assert.ok(!JSON.stringify(lines).includes(HOST), "egress logs no URL");
});

test("no redirect, encoding, other type, charset, invalid UTF-8 or oversize body passes", async () => {
  await setup({ webFetch: { perRunPerMinute: 30, responseBytes: 256, totalMs: 2000 } });
  await assert.rejects(call(`https://${HOST}/redirect`), refused(502, "upstream_error"));
  assert.equal(stub!.seen.length, 1, "the redirect was not followed");
  await assert.rejects(call(`https://${HOST}/gzip`), refused(502, "encoded_response"));
  await assert.rejects(call(`https://${HOST}/json`), refused(502, "upstream_error"));
  await assert.rejects(call(`https://${HOST}/latin1`), refused(502, "upstream_error"));
  await assert.rejects(call(`https://${HOST}/badutf8`), refused(502, "upstream_error"));
  await assert.rejects(call(`https://${HOST}/big`), refused(502, "upstream_response_too_large"));
  await assert.rejects(call(`https://${HOST}/bigchunked`), refused(502, "upstream_response_too_large"));
  assert.equal(stub!.seen.length, 7, "no retries");
});

test("the certificate is verified against the URL's name", async () => {
  await setup({ ca: false });
  await assert.rejects(call(`https://${HOST}/ok`), refused(502, "upstream_error"));
});

test("a slow page runs out of time (504), within totalMs", async () => {
  await setup({ webFetch: { totalMs: 200, responseBytes: 256 } });
  const started = Date.now();
  await assert.rejects(call(`https://${HOST}/slow`), refused(504, "upstream_timeout"));
  assert.ok(Date.now() - started < 1500);
  await until(() => stub!.seen[0]!.closed);
});

test("contract fetch-cut: a suspended issuer's fetch is refused (403 issuer_suspended), and a suspension cancels one in flight", async () => {
  await setup({ suspended: ["cli"] });
  const c = contractCase("fetch-cut");
  await assert.rejects(call(`https://${HOST}/ok`, { iss: c.issuer }), refused(c.status!, c.code!));
  assert.equal(stub!.seen.length, 0);
  // Another issuer is unaffected; then its suspension mid-read cancels its fetch.
  const slow = call(`https://${HOST}/slow`, { iss: "apps" });
  await until(() => stub!.seen.length === 1);
  publisher!.send({ v: 1, nonce: publisher!.hello.nonce, volume: VOLUME, policySha256: s!.sha256, generation: 2, suspended: ["apps", "cli"] });
  await assert.rejects(slow, refused(403, "issuer_suspended"));
  await until(() => stub!.seen[0]!.closed);
});

test("the request's generation must be egress's; a closed channel refuses every fetch", async () => {
  await setup();
  await assert.rejects(call(`https://${HOST}/ok`, { generation: 0 }), refused(503, "suspend_unavailable"));
  await assert.rejects(call(`https://${HOST}/ok`, { generation: 2 }), refused(503, "suspend_unavailable"));
  publisher!.close();
  await until(() => !s!.egress.receiver!.open);
  await assert.rejects(call(`https://${HOST}/ok`), refused(503, "suspend_unavailable"));
  assert.equal(stub!.seen.length, 0);
});

test("unknown issuer, passed deadline, malformed body: refused before any request", async () => {
  await setup();
  await assert.rejects(call(`https://${HOST}/ok`, { iss: "nobody" }), refused(403, "policy_denied"));
  await assert.rejects(call(`https://${HOST}/ok`, { deadline: Math.floor(Date.now() / 1000) - 1 }), refused(401, "expired"));
  await assert.rejects(call(`https://${HOST}/ok`, { extra: 1 }), refused(400, "invalid_request"));
  await assert.rejects(call(`https://${HOST}/ok`, { run: "bad run" }), refused(400, "invalid_request"));
  assert.equal(stub!.seen.length, 0);
});

test("URL rules: canonical HTTPS on 443, a DNS name, no credentials or fragment; excluded hosts; resolved addresses eligible", async () => {
  await setup({ webFetch: { perRunPerMinute: 30, perIssuerPerMinute: 30, responseBytes: 256, totalMs: 2000 } });
  for (const url of [`http://${HOST}/ok`, `https://${HOST}:8443/ok`, "https://127.0.0.1/ok", `https://u:p@${HOST}/ok`, `https://${HOST}/ok#x`, `https://${HOST.toUpperCase()}/ok`, `https://${HOST}`]) {
    await assert.rejects(call(url), refused(400, "invalid_request"), url);
  }
  await assert.rejects(call("https://api.model.example/ok"), refused(403, "policy_denied"), "excluded, though on no list at all");
  s!.answers.set(HOST, ["127.0.0.1", "10.0.0.1"]);
  await assert.rejects(call(`https://${HOST}/ok`), refused(403, "policy_denied"), "mixed answers");
  s!.answers.set(HOST, ["::ffff:93.184.215.14"]);
  await assert.rejects(call(`https://${HOST}/ok`), refused(403, "policy_denied"), "mapped");
  assert.equal(stub!.seen.length, 0);
});

test("in-flight and per-run per-minute caps (429 capacity_exceeded)", async () => {
  await setup({ webFetch: { inflight: 1, perRunPerMinute: 3, responseBytes: 256, totalMs: 300 } });
  const slow = call(`https://${HOST}/slow`);
  await until(() => stub!.seen.length === 1);
  await assert.rejects(call(`https://${HOST}/ok`, { run: "cli-1999999999.other" }), refused(429, "capacity_exceeded"));
  await assert.rejects(slow, refused(504, "upstream_timeout"));
  await call(`https://${HOST}/ok`);
  await call(`https://${HOST}/ok`);
  await assert.rejects(call(`https://${HOST}/ok`), refused(429, "capacity_exceeded"), "the run's fourth this minute");
  await call(`https://${HOST}/ok`, { run: "cli-1999999999.other" });
});

// Protects (round 1 fixes item 12, A12 egress half): the per-minute tracker expires keys of runs that never come back, so its size
// follows the last minute's callers, not the installation's history. Breaks if inactive keys (or empty arrays) are kept.
test("R1-12 A12 the per-minute fetch tracker expires inactive runs", async () => {
  const clock = { t: Date.now() };
  stub = await page();
  s = await stand({ mode: "production", webFetch: { perRunPerMinute: 1000, perIssuerPerMinute: 1000, responseBytes: 256, totalMs: 2000 } }, { fetchCa: CA, fetchPort: stub.port, now: () => clock.t });
  publisher = await channel(s.socket("suspend"));
  publisher.send({ v: 1, nonce: publisher.hello.nonce, volume: VOLUME, policySha256: s.sha256, generation: 1, suspended: [] });
  await publisher.next();
  const deadline = Math.floor(clock.t / 1000) + 3600;
  for (let i = 0; i < 200; i++) await assert.rejects(call("http://bad", { run: `cli-1999999999.old${i}`, deadline }), refused(400, "invalid_request"));
  await call(`https://${HOST}/ok`, { run: "cli-1999999999.kept", deadline });
  assert.ok(s.egress.fetch!.trackedKeys >= 200, "the old runs are held within their minute");
  clock.t += 61_000;
  await call(`https://${HOST}/ok`, { run: "cli-1999999999.live", deadline });
  assert.equal(s.egress.fetch!.trackedKeys, 2, "only the live run and its issuer remain");
});

test("the gateway's disconnect cancels the upstream read", async () => {
  await setup();
  const controller = new AbortController();
  const slow = call(`https://${HOST}/slow`, {}, controller.signal);
  await until(() => stub!.seen.length === 1);
  controller.abort(new Refusal(499, "cancel", "gone"));
  await assert.rejects(slow);
  await until(() => stub!.seen[0]!.closed);
  await until(() => s!.egress.fetch!.inflight === 0);
});

test("only POST /v1/fetch: 405 for other methods, 404 for other paths, Origin refused", async () => {
  await setup();
  const get = await rawRequest(s!.socket("fetch"), "GET /v1/fetch HTTP/1.1\r\nHost: egress\r\n\r\n");
  assert.equal(get.status, 405);
  const other = await rawRequest(s!.socket("fetch"), "POST /v1/other HTTP/1.1\r\nHost: egress\r\nContent-Length: 0\r\n\r\n");
  assert.equal(other.status, 404);
  const origin = await rawRequest(s!.socket("fetch"), "POST /v1/fetch HTTP/1.1\r\nHost: egress\r\nOrigin: https://x.example\r\nContent-Length: 0\r\n\r\n");
  assert.equal(origin.status, 403);
});

// RUN-F2 (Mac run F2): web_fetch trusted only Node's bundled roots, not the host's system store. A page whose CA is only in the
// (injected) system store is fetched; the same page with neither the test CA nor that store is refused.
test("RUN-F2 web_fetch trusts the host's system store as well as Node's bundled roots", async () => {
  stub = await page();
  s = await stand({ mode: "production", webFetch: { responseBytes: 256, totalMs: 2000 } }, { fetchSystemRoots: () => [CA.toString("utf8")], fetchPort: stub.port });
  publisher = await channel(s.socket("suspend"));
  publisher.send({ v: 1, nonce: publisher.hello.nonce, volume: VOLUME, policySha256: s.sha256, generation: 1, suspended: [] });
  await publisher.next();
  assert.deepEqual(await call(`https://${HOST}/ok`), { id: `f-${n}`, text: "hello world" });
});

test("RUN-F2 without the CA in any trusted store the fetch is refused (the bundled roots alone)", async () => {
  stub = await page();
  s = await stand({ mode: "production", webFetch: { responseBytes: 256, totalMs: 2000 } }, { fetchSystemRoots: () => [], fetchPort: stub.port });
  publisher = await channel(s.socket("suspend"));
  publisher.send({ v: 1, nonce: publisher.hello.nonce, volume: VOLUME, policySha256: s.sha256, generation: 1, suspended: [] });
  await publisher.next();
  await assert.rejects(call(`https://${HOST}/ok`), refused(502, "upstream_error"));
});
