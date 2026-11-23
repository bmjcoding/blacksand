// The sender (ci/pipeline/report.mjs send) against a real HTTPS endpoint on this machine, with a certificate made
// for the test and trusted in this process alone: a 200 is accepted; a 500, a redirect (never followed), a timeout
// and a plain-HTTP URL are not, and the plain-HTTP one reaches nothing; the bearer key arrives in the Authorization
// header and nowhere else; the body is the envelope. Deep: a real TLS server, a real deadline.

import assert from "node:assert/strict";
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import { after, test } from "node:test";

import { cleanup, scratch, selfSigned } from "../test/fixtures.ts";
import { ACCEPTED, NotAccepted, envelope, send } from "./report.mjs";

after(cleanup);

const KEY = "synthetic-bearer-key-0002";
const env = envelope({ kind: "tripwire", time: "2026-11-12T01:13:00.000Z", message: "Urgent: 1 evaluator-signed pin commit on main that the signer's records don't account for (0123456789)." });

// One certificate for the file: fetch keeps the CA set it first reads, so it's trusted once, before any request.
const { cert, key } = selfSigned(scratch("send"));
tls.setDefaultCACertificates([...tls.getCACertificates("default"), cert]);

/** An HTTPS endpoint answering each path as `routes` says, recording every request it gets. */
async function endpoint(routes) {
  const seen = [];
  const handler = (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const route = routes[req.url];
      if (route === "hang") return;
      res.writeHead(route?.status ?? 404, route?.headers ?? {}).end(route?.body ?? "");
    });
  };
  const server = https.createServer({ cert, key }, handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const plain = http.createServer(handler);
  await new Promise((resolve) => plain.listen(0, "127.0.0.1", resolve));
  return {
    seen,
    url: (p) => `https://127.0.0.1:${server.address().port}${p}`,
    plainUrl: (p) => `http://127.0.0.1:${plain.address().port}${p}`,
    close: () => {
      server.closeAllConnections();
      plain.closeAllConnections();
      return Promise.all([new Promise((resolve) => server.close(resolve)), new Promise((resolve) => plain.close(resolve))]);
    },
  };
}

const secretFor = (url) => ({ messenger: { kind: "grok-routine", url, key: KEY } });

test("a 200 from the routine's HTTPS webhook is accepted; the key is in the Authorization header alone, and the body is the envelope", async () => {
  const e = await endpoint({ "/hooks/ok": { status: 200, body: "run started" } });
  try {
    assert.equal(await send(env, secretFor(e.url("/hooks/ok"))), ACCEPTED);
    assert.equal(e.seen.length, 1);
    const [request] = e.seen;
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, `Bearer ${KEY}`);
    assert.equal(request.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(request.body), env);
    assert.ok(!request.body.includes(KEY) && !request.url.includes(KEY));
    const elsewhere = Object.entries(request.headers).filter(([name, value]) => name !== "authorization" && String(value).includes(KEY));
    assert.deepEqual(elsewhere, [], "in no other header");
  } finally {
    await e.close();
  }
});

test("a 500, a redirect, a timeout or a plain-HTTP URL isn't accepted; the redirect isn't followed and plain HTTP reaches nothing", async () => {
  const e = await endpoint({ "/hooks/error": { status: 500 }, "/hooks/moved": { status: 307, headers: { location: "/hooks/ok" } }, "/hooks/ok": { status: 200 }, "/hooks/slow": "hang" });
  try {
    await assert.rejects(send(env, secretFor(e.url("/hooks/error"))), (error) => error instanceof NotAccepted && error.message === "status 500");
    await assert.rejects(send(env, secretFor(e.url("/hooks/moved"))), (error) => error instanceof NotAccepted && error.message === "a redirect (307), not followed");
    assert.ok(!e.seen.some((r) => r.url === "/hooks/ok"), "the redirect's target was never asked");
    const started = Date.now();
    await assert.rejects(send(env, secretFor(e.url("/hooks/slow")), { deadlineMs: 300 }), (error) => error instanceof NotAccepted && error.message === "no answer before the deadline");
    assert.ok(Date.now() - started < 5_000, "the deadline holds");
    const before = e.seen.length;
    await assert.rejects(send(env, secretFor(e.plainUrl("/hooks/ok"))), (error) => error instanceof NotAccepted && /isn't HTTPS/.test(error.message));
    assert.equal(e.seen.length, before, "nothing reached the plain-HTTP server");
    for (const r of e.seen) assert.equal(r.headers.authorization, `Bearer ${KEY}`);
  } finally {
    await e.close();
  }
});
