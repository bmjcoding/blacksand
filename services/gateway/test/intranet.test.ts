// /intranet/<endpoint>/<path> (S §6.5 bullet 3) against a stub HTTPS endpoint over loopback: plain-segment targets, the exact
// operation table, directional headers, the latest delegation with its audience and 5 s expiry margin, the response guard and
// byte caps, and a kill mid-stream. Breaks if: a dot segment, escape or unlisted method/query reaches the endpoint, a cookie or
// forwarding header goes out or a cookie or redirect comes back, an expiring delegation is sent, a stale one is used after a
// renewal, a decoded subject or token ID is recorded, or a reply spelling the delegation is released.

import assert from "node:assert/strict";
import http from "node:http";
import { Readable, Writable } from "node:stream";
import { afterEach, mock, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import type { Gateway } from "../src/context.ts";
import { intranetTarget, intranetUrl, matchTemplate, relay } from "../src/intranet.ts";
import type { Attempt, Result } from "../src/runs.ts";
import { ISS, type Harness, type Respond, delegation, harness, json, send } from "./stub-tools.ts";

let h: Harness | null = null;
afterEach(async () => {
  mock.timers.reset();
  await h?.close();
  h = null;
});

const nowS = (h: Harness): number => Math.floor(h.clock.t / 1000);
const get = (h: Harness, key: string, path: string, headers: Record<string, string> = {}, method = "GET", body?: string) =>
  send(h.url, { method, path, headers: { authorization: `Bearer ${key}`, ...headers }, ...(body === undefined ? {} : { body }) });

test("targets and templates: plain segments only, a query only where the operation allows one", () => {
  assert.deepEqual(intranetTarget("/intranet/wiki/rest/content/1?expand=a%20b"), { name: "wiki", path: "/rest/content/1", query: "expand=a%20b" });
  for (const bad of ["/intranet/wiki/rest/../x", "/intranet/wiki/rest/%2e%2e/x", "/intranet/wiki/a;b", "/intranet/wiki//x", "/intranet/Wiki/x", "/intranet/wiki", "/intranet/wiki/./x"]) assert.equal(intranetTarget(bad), null, bad);
  assert.ok(matchTemplate("/rest/content/*", "/rest/content/1"));
  assert.ok(!matchTemplate("/rest/content/*", "/rest/content/1/2"));
  assert.ok(matchTemplate("/rest/**", "/rest/a/b/c"));
  assert.equal(intranetUrl({ origin: "https://intranet.example", basePath: "/base" }, "/x", "q=1").href, "https://intranet.example/base/x?q=1");
});

test("a granted call: the endpoint gets the delegation and the listed headers only; only listed headers come back", async () => {
  h = await harness({ intranet: (_r, res) => json(res, 200, { page: 1 }, { etag: '"v2"', "set-cookie": "sid=1", "x-internal": "1" }) });
  const dlg = delegation("api://wiki", nowS(h) + 3600);
  const { key, runId } = await h.admit({ delegations: { wiki: dlg } });
  const answer = await get(h, key, "/intranet/wiki/rest/content/42?expand=body", { accept: "application/json", "if-none-match": '"v1"', cookie: "a=b", "x-forwarded-for": "10.0.0.1" });
  assert.equal(answer.status, 200);
  assert.equal(answer.body, '{"page":1}');
  assert.equal(answer.headers.etag, '"v2"');
  assert.equal(answer.headers["set-cookie"], undefined);
  assert.equal(answer.headers["x-internal"], undefined);
  const got = h.intranet.requests[0]!;
  assert.equal(got.url, "/base/rest/content/42?expand=body");
  assert.equal(got.headers.authorization, `Bearer ${dlg}`);
  assert.equal(got.headers.accept, "application/json");
  assert.equal(got.headers["if-none-match"], '"v1"');
  assert.equal(got.headers.cookie, undefined);
  assert.equal(got.headers["x-forwarded-for"], undefined);
  assert.ok(!JSON.stringify(got.headers).includes(key), "never the run key");
  const lines = h.lines().filter((l) => l.run === runId);
  assert.equal(lines.find((l) => l.event === "accept")!.operation, "intranet.wiki.page");
  assert.equal(lines.find((l) => l.kind === "call" && l.event === "end")!.result, "ok");
  const text = JSON.stringify(lines);
  for (const leaked of ["user-0001", "dlg-0001", dlg]) assert.ok(!text.includes(leaked), `no ${leaked} in records`);
});

test("refused targets never reach the endpoint: dot segments, escapes, unknown endpoints, methods, templates, queries", async () => {
  h = await harness({ policy: (p) => (p.principals.lab.limits.intranetCalls = 50) });
  const { key } = await h.admit({ delegations: { wiki: delegation("api://wiki", nowS(h) + 3600) } });
  const cases: [string, string, number, string][] = [
    ["GET", "/intranet/wiki/rest/content/..", 400, "invalid_request"], ["GET", "/intranet/wiki/rest/content/%2e%2e", 400, "invalid_request"],
    ["GET", "/intranet/wiki/rest/content/a;b", 400, "invalid_request"], ["GET", "/intranet/nope/x", 404, "not_found"],
    ["GET", "/intranet/wiki/search?q=1", 403, "policy_denied"], ["PUT", "/intranet/wiki/rest/content/1", 403, "policy_denied"],
    ["GET", "/intranet/wiki/rest/content/1/2", 403, "policy_denied"], ["DELETE", "/intranet/wiki/rest/x", 403, "policy_denied"],
  ];
  for (const [method, path, status, code] of cases) {
    const answer = await get(h, key, path, {}, method);
    assert.equal(answer.status, status, `${method} ${path}`);
    assert.equal(answer.headers["x-blacksand-refusal"], code);
  }
  assert.equal((await get(h, key, "/intranet/wiki/rest/a", { "content-type": "text/plain" }, "POST", "x".repeat(65))).status, 413, "request byte cap");
  assert.equal(h.intranet.requests.length, 0);
});

test("an endpoint the run is not granted, or one it holds no delegation for, is refused", async () => {
  h = await harness();
  const ungranted = await h.admit({ grants: { intranet: [] } });
  assert.equal((await get(h, ungranted.key, "/intranet/wiki/search")).headers["x-blacksand-refusal"], "policy_denied");
  const nodelegation = await h.admit();
  assert.equal((await get(h, nodelegation.key, "/intranet/wiki/search")).headers["x-blacksand-refusal"], "policy_denied");
  assert.equal(h.intranet.requests.length, 0);
});

test("a delegation within 5 s of expiry is not sent; a renewal's delegation replaces the old one", async () => {
  h = await harness();
  const old = delegation("api://wiki", nowS(h) + 60);
  const a = await h.admit({ delegations: { wiki: old } });
  h.clock.t += 56_000;
  const expired = await get(h, a.key, "/intranet/wiki/search");
  assert.equal(expired.status, 401);
  assert.equal(expired.headers["x-blacksand-refusal"], "expired");
  assert.equal(h.intranet.requests.length, 0);
  const fresh = delegation("api://wiki", nowS(h) + 3600);
  await h.admit({ runId: a.runId, sessionId: a.sessionId, key: a.key, delegations: { wiki: fresh } });
  assert.equal((await get(h, a.key, "/intranet/wiki/search")).status, 200);
  assert.equal(h.intranet.requests[0]!.headers.authorization, `Bearer ${fresh}`);
});

test("replies: a redirect, a coded body, the delegation spelled in the body or a header, and an oversized stream", async () => {
  let mode = "";
  let dlg = "";
  const respond: Respond = (_r, res) => {
    if (mode === "redirect") return void res.writeHead(302, { location: "https://attacker.example/", "content-type": "text/plain" }).end("moved");
    if (mode === "gzip") return void res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end("{}");
    if (mode === "echo") return json(res, 200, { token: Buffer.from(dlg).toString("base64") });
    if (mode === "header") return json(res, 200, {}, { etag: dlg });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("z".repeat(70_000));
  };
  h = await harness({ intranet: respond, policy: (p) => (p.intranet.wiki.operations[1].return = ["content-type", "etag"]) });
  dlg = delegation("api://wiki", nowS(h) + 3600);
  const { key } = await h.admit({ delegations: { wiki: dlg } });
  for (const [m, code] of [["redirect", "upstream_error"], ["gzip", "encoded_response"], ["echo", "secret_in_response"], ["header", "secret_in_response"]] as const) {
    mode = m;
    const answer = await get(h, key, "/intranet/wiki/search");
    assert.equal(answer.status, 502, m);
    assert.equal(answer.headers["x-blacksand-refusal"], code, m);
    assert.ok(!answer.body.includes(dlg) && !answer.body.includes(Buffer.from(dlg).toString("base64")));
  }
  mode = "big";
  const big = await get(h, key, "/intranet/wiki/search").catch(() => null);
  assert.ok(big === null || big.body.length < 70_000, "the stream is cut at the operation's cap");
  const ends = h.lines("call").filter((l) => l.event === "end");
  assert.equal(ends.at(-1)!.result, "limit");
  assert.equal(h.intranet.requests.length, 5);
});

test("a kill cuts a streaming reply", async () => {
  let hold: http.ServerResponse | null = null;
  h = await harness({ intranet: (_r, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    // Characters no secret spelling uses, so the guard releases them as they come.
    res.write("!!!!!!!!\n");
    setImmediate(() => res.write("????????\n"));
    hold = res;
  } });
  const { key, runId } = await h.admit({ delegations: { wiki: delegation("api://wiki", nowS(h) + 3600) } });
  const outcome = await new Promise<{ received: string; aborted: boolean }>((resolve) => {
    const req = http.request(`${h!.url}/intranet/wiki/search`, { headers: { authorization: `Bearer ${key}` } }, (res) => {
      let received = "";
      res.on("data", (c: Buffer) => {
        received += c.toString();
        if (received.includes("!")) h!.gw.runs.killRun(ISS, runId, "owner", "operator");
      });
      res.on("error", () => resolve({ received, aborted: true }));
      res.on("close", () => resolve({ received, aborted: !res.complete }));
    });
    req.on("error", () => resolve({ received: "", aborted: true }));
    req.end();
  });
  assert.equal(outcome.aborted, true);
  assert.ok(outcome.received.startsWith("!!!!!!!!") && !outcome.received.includes("?"), "the first bytes stand; the held last chunk never goes");
  (hold as http.ServerResponse | null)?.end();
  assert.equal(h.lines("call").find((l) => l.event === "end")!.result, "killed");
});

// Protects: S §6.1 step 6 (round 1 #22): a non-2xx endpoint reply streams back unchanged but its end reads `error`, never `ok`;
// intranet accepts say `opKind: "intranet"` (#25). Breaks if the relay ends every completed reply as ok.
test("a non-2xx endpoint reply is released unchanged and recorded as error", async () => {
  h = await harness({ intranet: (_r, res) => json(res, 500, { failed: true }) });
  const { key } = await h.admit({ delegations: { wiki: delegation("api://wiki", nowS(h) + 3600) } });
  const answer = await get(h, key, "/intranet/wiki/search");
  assert.equal(answer.status, 500);
  assert.equal(answer.body, '{"failed":true}');
  assert.equal(h.lines("call").find((l) => l.event === "accept")!.opKind, "intranet");
  assert.equal(h.lines("call").find((l) => l.event === "end")!.result, "error");
});

// Protects: S §6.1 "Pause upstream idle only while waiting for downstream drain" (round 1 #21): a caller that reads slowly does
// not make the endpoint look silent; the idle timer resumes once the caller drains. Fake timers, no wall time.
// Breaks if the idle timer keeps running while the upstream is paused for backpressure.
test("the idle timer pauses while the caller drains", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const gw = { now: () => 0, policy: { capacity: { totalMs: 60_000, idleMs: 100 } } } as unknown as Gateway;
  const ends: Result[] = [];
  const attempt = { end: (result: Result) => void ends.push(result) } as unknown as Attempt;
  const answer = new Readable({ read() {} });
  let release: (() => void) | null = null;
  const sent: Buffer[] = [];
  // A caller whose socket takes one chunk and then holds it until released: every further write reports backpressure.
  const caller = Object.assign(new Writable({ highWaterMark: 1, write(chunk: Buffer, _e, done) {
    sent.push(chunk);
    release = done;
  } }), { headersSent: false, writeHead(this: { headersSent: boolean }) {
    this.headersSent = true;
    return this;
  } });
  const done = relay(gw, attempt, answer as never, caller as never, 200, {}, ["s".repeat(32)], 1 << 20, new AbortController().signal, { attempt, operation: "x", started: 0, endFields: {} });
  for (let i = 0; i < 4; i++) {
    answer.push(Buffer.alloc(1000, 0x61));
    await tick();
  }
  assert.ok(answer.isPaused(), "the endpoint is paused for the slow caller");
  mock.timers.tick(1000); // ten idle periods while only the caller is slow
  assert.deepEqual(ends, [], "no timeout while waiting for drain");
  assert.equal(caller.destroyed, false);
  // The caller drains: reading resumes, and the idle timer is armed again.
  const drain = (): void => {
    const r = release;
    release = null;
    r?.();
  };
  drain();
  await tick();
  answer.push(null);
  for (let i = 0; i < 10 && ends.length === 0; i++) {
    drain();
    await tick();
  }
  await done;
  assert.deepEqual(ends, ["ok"]);
});
