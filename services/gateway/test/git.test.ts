// Git smart HTTP through the gateway (addendum v2 §4 Git · C1) over real sockets: the production-shaped gateway (test/paths.ts),
// a stub forge on loopback TLS (canned smart-HTTP replies, every request recorded) and a stub App mint.
// Protects: the Basic challenge; the run key bound to the request's data path; reviewed repositories and the grant's permission;
// durable gitCalls across a restart; the push check before dispatch (only refs/heads/agent/<runId>), the exact probe, chunked
// pushes and a JWT renewal between probe and push; gzip only on upload-pack; the forge token added upstream, never returned; the
// receive-pack advertisement rewritten; scope-checked mints (503 credential_needs_owner); LFS named.
// Breaks if any of those is dropped, or a refused request reaches the forge.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";

import type { MintPost } from "../src/git-custody.ts";
import { contractCase } from "./contract.ts";
import { GRANTS, type Admitted, type Paths, startPaths } from "./paths.ts";

const CERT = fs.readFileSync(new URL("./tls/server.pem", import.meta.url));
const KEY = fs.readFileSync(new URL("./tls/server.key", import.meta.url));
const TEST_RSA_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const TOKEN = "ghs_forgetoken000000000000000000001";
const pkt = (s: string): string => `${(Buffer.byteLength(s, "latin1") + 4).toString(16).padStart(4, "0")}${s}`;
const A = "a".repeat(40);
const B = "b".repeat(40);

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }
interface Forge { port: number; seen: Seen[]; echoToken: boolean; open: number; peak: number; answer: ((url: string, res: http.ServerResponse) => boolean) | null; close(): Promise<void> }

async function forge(): Promise<Forge> {
  const f: Forge = { port: 0, seen: [], echoToken: false, open: 0, peak: 0, answer: null, close: async () => {} };
  const server = https.createServer({ cert: CERT, key: KEY }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    f.open++;
    f.peak = Math.max(f.peak, f.open);
    res.once("close", () => f.open--);
    req.on("end", () => {
      f.seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      const url = req.url!;
      if (f.answer?.(url, res)) return;
      if (url === "/team/demo.git/info/refs?service=git-upload-pack") {
        res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement", "set-cookie": "s=1", "www-authenticate": "Basic" });
        return res.end(`${pkt("# service=git-upload-pack\n")}0000${pkt(`${A} HEAD\0multi_ack side-band-64k\n`)}0000${f.echoToken ? TOKEN : ""}`);
      }
      if (url === "/team/demo.git/info/refs?service=git-receive-pack") {
        res.writeHead(200, { "content-type": "application/x-git-receive-pack-advertisement" });
        return res.end(`${pkt("# service=git-receive-pack\n")}0000${pkt(`${A} refs/heads/main\0report-status atomic push-options delete-refs side-band-64k ofs-delta\n`)}0000`);
      }
      if (url === "/team/demo.git/git-upload-pack") return (res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" }), res.end("0008NAK\n"));
      if (url === "/team/demo.git/git-receive-pack") return (res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" }), res.end(`${pkt("unpack ok\n")}0000`));
      return res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  f.port = (server.address() as AddressInfo).port;
  f.close = () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r())));
  return f;
}

const mintReply = (o: Record<string, unknown> = {}) => (permission: string) => ({ token: TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: permission, metadata: "read" }, repositories: [{ id: 17, full_name: "team/demo" }], ...o });

interface Setup { p: Paths; f: Forge; mints: { body: string }[]; run: Admitted; basic: string; reply: (perm: string) => unknown }

type SetupOptions = { gitCalls?: number; reply?: (perm: string) => unknown; stateDir?: string; dir?: string; f?: Forge; maxPushBytes?: number; signers?: Paths["signers"]; mintDelayMs?: number; totalMs?: number; idleMs?: number; inflight?: number; connections?: number };
async function setup(o: SetupOptions = {}): Promise<Setup> {
  const f = o.f ?? (await forge());
  try {
    return await build(f, o);
  } catch (error) {
    await f.close();
    throw error;
  }
}

async function build(f: Forge, o: SetupOptions): Promise<Setup> {
  const mints: { body: string }[] = [];
  const s = { reply: o.reply ?? mintReply() } as Setup;
  const gitPost: MintPost = async (_url, _headers, body) => {
    mints.push({ body });
    if (o.mintDelayMs) await new Promise((r) => setTimeout(r, o.mintDelayMs));
    const permission = (JSON.parse(body) as { permissions: { contents: string } }).permissions.contents;
    return { status: 201, body: Buffer.from(JSON.stringify(s.reply(permission))) };
  };
  const gitOrigin = `https://intranet.example:${f.port}`;
  const p = await startPaths({
    gitPost, ...(o.stateDir ? { stateDir: o.stateDir } : {}), ...(o.dir ? { dir: o.dir } : {}), ...(o.signers ? { signers: o.signers } : {}),
    mutate: (raw) => {
      raw.git = {
        apps: { pilot: { appId: 21, installationId: 42, apiOrigin: "https://issuer.example:8443", gitOrigin, refreshLeadSeconds: 60 } },
        repositories: { "gh/team/demo": { id: 17, origin: `${gitOrigin}/team/demo.git`, reviewed: "2026-12-13", label: "pilot", maxPushBytes: o.maxPushBytes ?? 16777216 } },
        limits: { responseBytes: 1048576, idleMs: o.idleMs ?? 5000, totalMs: o.totalMs ?? 10000 },
      };
      raw.network.destinations.push({ host: "intranet.example", port: f.port }, { host: "issuer.example", port: 8443 });
      // New objects: the harness's grant constants are shared between tests.
      raw.principals.cli.grants = { ...raw.principals.cli.grants, repos: { "gh/team/demo": "write" } };
      raw.principals.cli.limits = { ...raw.principals.cli.limits, gitCalls: o.gitCalls ?? 20, ...(o.inflight ? { inflight: o.inflight } : {}), ...(o.connections ? { connections: o.connections } : {}) };
    },
  });
  if (!o.stateDir) {
    const imported = await p.admin("POST", "/admin/v1/git/credentials/pilot", { privateKeyPem: TEST_RSA_PEM });
    assert.equal(imported.status, 200, imported.body);
  }
  const run = await p.admit("cli", { grants: { ...GRANTS.cli, repos: { "gh/team/demo": "write" } } });
  return Object.assign(s, { p, f, mints, run, basic: `Basic ${Buffer.from(`run:${run.runKey}`).toString("base64")}` });
}

let current: Setup | null = null;
afterEach(async () => {
  await current?.p.close().catch(() => {});
  await current?.f.close();
  current = null;
});

const refs = (s: Setup, service: string, auth?: string) => s.p.call("cli-gw", "GET", `/git/gh/team/demo/info/refs?service=${service}`, auth ? { authorization: auth } : {});
const post = (s: Setup, service: string, body: Buffer | string, headers: Record<string, string> = {}) =>
  s.p.call("cli-gw", "POST", `/git/gh/team/demo.git/${service}`, { authorization: s.basic, "content-type": `application/x-${service}-request`, ...headers }, body.toString("latin1"));
/** A POST with chunked framing, the body written in `parts`. */
function chunked(s: Setup, target: string, parts: Buffer[], gapMs = 0): Promise<number> {
  const bind = s.p.policy.binds.find((b) => b.listener === "cli-gw")!;
  return new Promise((resolve, reject) => {
    const req = https.request({ socketPath: (bind.at as { socket: string }).socket, method: "POST", path: target, agent: false, ca: fs.readFileSync(new URL("./tls/ca.pem", import.meta.url)), servername: "gateway.test", headers: { authorization: s.basic, "content-type": "application/x-git-receive-pack-request" } }, (res) => (res.resume(), res.on("end", () => resolve(res.statusCode!))));
    req.on("error", reject);
    void (async () => {
      for (const part of parts) {
        req.write(part);
        if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
      }
      req.end();
    })();
  });
}
const pushBody = (ref: string) => Buffer.from(`${pkt(`${A} ${B} ${ref}\0report-status side-band-64k\n`)}0000PACK\0\0\0\x02\0\0\0\0`, "latin1");

test("contract git-challenge: no carrier gets 401 unauthorized with a Basic challenge, and nothing reaches the forge or the App", async () => {
  const c = contractCase("git-challenge");
  current = await setup();
  const a = await refs(current, "git-upload-pack");
  assert.equal(a.status, c.status);
  assert.equal(a.headers["x-blacksand-refusal"], c.code);
  assert.match(String(a.headers["www-authenticate"]), new RegExp(`^${c.challenge}`));
  for (const bad of [`Bearer ${current.run.runKey}`, `Basic ${Buffer.from(`git:${current.run.runKey}`).toString("base64")}`, `Basic ${Buffer.from(`run:${current.run.runKey}`).toString("base64")}=`]) {
    const r = await refs(current, "git-upload-pack", bad);
    assert.equal(r.status, 401, bad);
  }
  assert.equal(current.f.seen.length + current.mints.length, 0);
});

test("Git read: the forge gets exactly the policy origin with the minted token and identity encoding; the reply keeps no cookie, challenge or token", async () => {
  current = await setup();
  const a = await refs(current, "git-upload-pack", current.basic);
  assert.equal(a.status, 200, a.body);
  assert.equal(a.headers["set-cookie"], undefined);
  assert.equal(a.headers["www-authenticate"], undefined);
  assert.deepEqual(JSON.parse(current.mints[0]!.body), { repository_ids: [17], permissions: { contents: "read" } });
  const seen = current.f.seen[0]!;
  assert.equal(seen.url, "/team/demo.git/info/refs?service=git-upload-pack");
  assert.equal(seen.headers.authorization, `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  assert.equal(seen.headers["accept-encoding"], "identity");
  assert.doesNotMatch(a.body, /ghs_/);
  // A reply that would spell the token is cut, never relayed.
  current.f.echoToken = true;
  const echoed = await refs(current, "git-upload-pack", current.basic);
  assert.doesNotMatch(echoed.body, /ghs_/);
  // LFS is named; an unreviewed repository is not found; a write without the write grant is refused.
  assert.equal((await current.p.call("cli-gw", "GET", "/git/gh/team/demo/info/lfs/objects/batch", { authorization: current.basic })).headers["x-blacksand-refusal"], "lfs_unsupported");
  assert.equal((await current.p.call("cli-gw", "GET", "/git/gh/team/other/info/refs?service=git-upload-pack", { authorization: current.basic })).headers["x-blacksand-refusal"], "not_found");
  const reader = await current.p.admit("cli", { grants: { ...GRANTS.cli, repos: { "gh/team/demo": "read" } } });
  const denied = await refs(current, "git-receive-pack", `Basic ${Buffer.from(`run:${reader.runKey}`).toString("base64")}`);
  assert.equal(denied.headers["x-blacksand-refusal"], "policy_denied");
  // The key of a run of another path is unknown here (addendum §2).
  const apps = await current.p.admit("apps");
  const away = await refs(current, "git-upload-pack", `Basic ${Buffer.from(`run:${apps.runKey}`).toString("base64")}`);
  assert.equal(away.headers["x-blacksand-refusal"], "run_unknown");
});

test("contract git-main: a push to main is 403 git_ref_denied before dispatch; the run's own branch goes through, advertisement rewritten", async () => {
  const c = contractCase("git-main");
  current = await setup();
  const adv = await refs(current, "git-receive-pack", current.basic);
  assert.equal(adv.status, 200);
  assert.doesNotMatch(adv.body, /atomic|push-options|delete-refs/);
  assert.match(adv.body, /report-status side-band-64k ofs-delta/);
  const before = current.f.seen.length;
  const main = await post(current, "git-receive-pack", pushBody("refs/heads/main"));
  assert.equal(main.status, c.status);
  assert.equal(main.headers["x-blacksand-refusal"], c.code);
  assert.equal(current.f.seen.length, before, "never dispatched");
  const own = await post(current, "git-receive-pack", pushBody(`refs/heads/agent/${current.run.runId}`));
  assert.equal(own.status, 200, own.body);
  const pushed = current.f.seen.at(-1)!;
  assert.deepEqual(pushed.body, pushBody(`refs/heads/agent/${current.run.runId}`), "the original bytes");
  assert.deepEqual(JSON.parse(current.mints.at(-1)!.body).permissions, { contents: "write" });
});

test("contract fetch-gzip and push-gzip: one gzip coding passes through unchanged on upload-pack only", async () => {
  const fetchCase = contractCase("fetch-gzip");
  const pushCase = contractCase("push-gzip");
  current = await setup();
  const wants = gzipSync(Buffer.from(`${pkt(`want ${A}\n`)}00000009done\n`));
  const got = await new Promise<{ status: number }>((resolve, reject) => {
    // Raw bytes: the harness sends strings, a gzip body must arrive byte-exact.
    const bind = current!.p.policy.binds.find((b) => b.listener === "cli-gw")!;
    const req = https.request({ socketPath: (bind.at as { socket: string }).socket, method: "POST", path: "/git/gh/team/demo/git-upload-pack", agent: false, ca: fs.readFileSync(new URL("./tls/ca.pem", import.meta.url)), servername: "gateway.test", headers: { authorization: current!.basic, "content-type": "application/x-git-upload-pack-request", "content-encoding": "gzip", "content-length": String(wants.length) } }, (res) => (res.resume(), res.on("end", () => resolve({ status: res.statusCode! }))));
    req.on("error", reject);
    req.end(wants);
  });
  assert.equal(got.status, fetchCase.status);
  const seen = current.f.seen.at(-1)!;
  assert.equal(seen.headers["content-encoding"], "gzip");
  assert.deepEqual(seen.body, wants, "passed through unchanged");
  const before = current.f.seen.length;
  const push = await post(current, "git-receive-pack", pushBody(`refs/heads/agent/${current.run.runId}`), { "content-encoding": "gzip" });
  assert.equal(push.status, pushCase.status);
  assert.equal(push.headers["x-blacksand-refusal"], pushCase.code);
  const deflate = await post(current, "git-upload-pack", "0000", { "content-encoding": "deflate" });
  assert.equal(deflate.headers["x-blacksand-refusal"], "encoded_request");
  assert.equal(current.f.seen.length, before);
});

test("contract push-renew: the flush-only probe, a JWT renewal, then the chunked push, all on the same run key", async () => {
  const c = contractCase("push-renew");
  current = await setup();
  const probe = await post(current, "git-receive-pack", "0000");
  assert.equal(probe.status, 200, probe.body);
  assert.equal(current.f.seen.at(-1)!.body.toString(), "0000");
  const renewal = current.run.renewal(Math.floor(Date.now() / 1000) + 1);
  const renewed = await current.p.control("cli", "PUT", `/control/v1/runs/${current.run.runId}`, renewal.body);
  assert.equal(renewed.status, 200, renewed.body);
  // Chunked, as Git sends a push over http.postBuffer: no Content-Length, the prefix split across chunks.
  const body = pushBody(`refs/heads/agent/${current.run.runId}`);
  const status = await chunked(current, "/git/gh/team/demo/git-receive-pack", [body.subarray(0, 7), body.subarray(7, 30), body.subarray(30)]);
  assert.equal(status, c.status);
  assert.deepEqual(current.f.seen.at(-1)!.body, body);
});

test("contract git-budget: gitCalls charged per request (discovery and probes) and durable across a restart", async () => {
  const c = contractCase("git-budget");
  current = await setup({ gitCalls: 2 });
  assert.equal((await refs(current, "git-upload-pack", current.basic)).status, 200);
  assert.equal((await post(current, "git-receive-pack", "0000")).status, 200);
  const { stateDir, dir, signers } = current.p;
  const run = current.run;
  await current.p.close();
  current = await setup({ gitCalls: 2, stateDir, dir, signers, f: current.f });
  // The run again, by its full PUT: its spent gitCalls come back from the records.
  const again = await current.p.control("cli", "PUT", `/control/v1/runs/${run.runId}`, run.renewal(Math.floor(Date.now() / 1000) + 2).body);
  assert.equal(again.status, 200, again.body);
  const spent = await refs(current, "git-upload-pack", `Basic ${Buffer.from(`run:${run.runKey}`).toString("base64")}`);
  assert.equal(spent.status, c.status);
  assert.equal(spent.headers["x-blacksand-refusal"], c.code);
});

test("contract git-scope: a mint for another repository, an extra permission or no key is 503 credential_needs_owner; nothing reaches the forge", async () => {
  const c = contractCase("git-scope");
  current = await setup({ reply: mintReply({ repositories: [{ id: 17, full_name: "team/other" }] }) });
  const a = await refs(current, "git-upload-pack", current.basic);
  assert.equal(a.status, c.status);
  assert.equal(a.headers["x-blacksand-refusal"], c.code);
  current.reply = (perm) => ({ ...(mintReply()(perm) as object), permissions: { contents: perm, metadata: "read", pull_requests: "write" } });
  assert.equal((await refs(current, "git-upload-pack", current.basic)).headers["x-blacksand-refusal"], "credential_needs_owner");
  assert.equal((await current.p.admin("DELETE", "/admin/v1/git/credentials/pilot")).status, 200);
  current.reply = mintReply();
  assert.equal((await refs(current, "git-upload-pack", current.basic)).headers["x-blacksand-refusal"], "credential_needs_owner");
  const listed = await current.p.admin("GET", "/admin/v1/git/credentials");
  assert.deepEqual(listed.json, { labels: [{ label: "pilot", generation: 2, state: "missing", cached: [] }] });
  assert.equal(current.f.seen.length, 0);
});

test("a push over the repository's maxPushBytes is 413 payload_too_large", async () => {
  current = await setup({ maxPushBytes: 64 });
  const big = Buffer.concat([pushBody(`refs/heads/agent/${current.run.runId}`), Buffer.alloc(200, 1)]);
  const a = await post(current, "git-receive-pack", big);
  assert.equal(a.status, 413);
  assert.equal(a.headers["x-blacksand-refusal"], "payload_too_large");
});

// R1-10 A1: the forge answered 200 but rejected the ref (`ng … non-fast-forward`): the push's end must say rejected, not ok.
test("R1-10 A1 a push the forge rejects with ng is recorded rejected; ok with ok; unknown without a status for the ref", async () => {
  current = await setup();
  const ref = `refs/heads/agent/${current.run.runId}`;
  const reply = (lines: string[]) => (url: string, res: http.ServerResponse) => url.endsWith("/git-receive-pack") && (res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" }), res.end(`${lines.map(pkt).join("")}0000`), true);
  // Side band 1 wraps the report status when the push asked for side-band-64k (pushBody does).
  const banded = (lines: string[]) => [`\x01${lines.map(pkt).join("")}0000`];
  const ends = () => current!.p.gateway.gw.records;
  const lastEnd = () => [...ends().replay()].map((x) => x.record).filter((r) => r.kind === "call" && r.event === "end" && r.operation === "git.git-receive-pack.rpc").at(-1)!;
  for (const [lines, push, result] of [
    [banded(["unpack ok\n", `ng ${ref} non-fast-forward\n`]), "rejected", "error"],
    [banded(["unpack index-pack failed\n", `ng ${ref} unpacker error\n`]), "rejected", "error"],
    [banded(["unpack ok\n", `ok ${ref}\n`]), "ok", "ok"],
    [banded(["unpack ok\n"]), "unknown", "error"],
  ] as const) {
    current.f.answer = reply([...lines]);
    const a = await post(current, "git-receive-pack", pushBody(ref));
    assert.equal(a.status, 200, "the forge's answer reaches the client unchanged");
    assert.deepEqual([lastEnd().push, lastEnd().result], [push, result], String(lines));
  }
});

// R1-4 N4: Git requests count against the run's in-flight cap like every data request.
test("R1-4 N4 Git requests are held to the run's inflight cap", async () => {
  current = await setup({ inflight: 1 });
  const held: http.ServerResponse[] = [];
  current.f.answer = (url, res) => url.includes("info/refs") && (held.push(res), true);
  const first = refs(current, "git-upload-pack", current.basic);
  while (held.length === 0) await new Promise((r) => setTimeout(r, 5));
  const second = await refs(current, "git-upload-pack", current.basic);
  assert.equal(second.status, 429);
  assert.equal(second.headers["x-blacksand-refusal"], "capacity_exceeded");
  assert.equal(current.f.peak, 1, "one at the forge");
  held[0]!.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" }).end("0000");
  assert.equal((await first).status, 200);
});

// R1-15 A8 N4: total time holds through the whole reply, not only to its head: a trickle past totalMs is cut, never recorded ok.
test("R1-15 A8 a Git reply that trickles past totalMs is cut 504 upstream_timeout through to its last byte", async () => {
  current = await setup({ totalMs: 90, idleMs: 250 });
  current.f.answer = (url, res) => {
    if (!url.endsWith("/git-upload-pack")) return false;
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
    let n = 0;
    const tick = setInterval(() => (n++ < 6 ? res.write("0008NAK\n") : (clearInterval(tick), res.end())), 25);
    res.once("close", () => clearInterval(tick));
    return true;
  };
  await post(current, "git-upload-pack", "0000");
  const end = [...current.p.gateway.gw.records.replay()].map((x) => x.record).filter((r) => r.kind === "call" && r.event === "end" && r.operation === "git.git-upload-pack.rpc").at(-1)!;
  assert.equal(end.refusal, "upstream_timeout");
  assert.notEqual(end.result, "ok");
});

// R1-16 N5: a chunked push over maxPushBytes is 413, as a declared one is before any byte is read.
test("R1-16 N5 a chunked or declared push over maxPushBytes is 413 payload_too_large, never 502", async () => {
  current = await setup({ maxPushBytes: 256 });
  const body = Buffer.concat([pushBody(`refs/heads/agent/${current.run.runId}`), Buffer.alloc(500, 1)]);
  const status = await chunked(current, "/git/gh/team/demo/git-receive-pack", [body.subarray(0, 100), body.subarray(100, 300), body.subarray(300)]);
  assert.equal(status, 413);
  const declared = await post(current, "git-receive-pack", body);
  assert.equal(declared.status, 413);
  assert.equal(declared.headers["x-blacksand-refusal"], "payload_too_large");
});

// R2-1 N1 (Neon round 2 probe A): a chunked push over maxPushBytes while the token mint is pending. The body stream errored with
// no listener and the 'error' event ended the gateway process. Now the request is read only once the exchange owns the body.
test("R2-1 N1 a chunked push over maxPushBytes during a pending mint leaves the gateway alive and answers 413", async () => {
  current = await setup({ maxPushBytes: 256, mintDelayMs: 50 });
  const crashed: unknown[] = [];
  const onError = (e: unknown) => crashed.push(e);
  process.on("uncaughtException", onError);
  try {
    const body = Buffer.concat([pushBody(`refs/heads/agent/${current.run.runId}`), Buffer.alloc(400, 1)]);
    // The prefix first, then the overflow while the mint is still out (as the probe streamed it).
    const prefix = pushBody(`refs/heads/agent/${current.run.runId}`).length;
    const status = await chunked(current, "/git/gh/team/demo/git-receive-pack", [body.subarray(0, prefix), body.subarray(prefix)], 15);
    assert.equal(status, 413);
    assert.deepEqual(crashed, [], "no unhandled error");
    assert.equal((await refs(current, "git-upload-pack", current.basic)).status, 200, "the gateway still serves");
  } finally {
    process.off("uncaughtException", onError);
  }
});

// R2-5 F4 (Astra round 2: R1-4 with a normal close): a Git capacity refusal is one denial, not two, in the run's close record.
test("R2-5 F4 a Git capacity refusal is counted once in the run's denials at close", async () => {
  current = await setup({ inflight: 1 });
  const held: http.ServerResponse[] = [];
  current.f.answer = (url, res) => url.includes("info/refs") && (held.push(res), true);
  const first = refs(current, "git-upload-pack", current.basic);
  while (held.length === 0) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await refs(current, "git-upload-pack", current.basic)).status, 429);
  held[0]!.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" }).end("0000");
  assert.equal((await first).status, 200);
  assert.equal((await current.p.control("cli", "DELETE", `/control/v1/runs/${current.run.runId}`)).status, 200);
  const closing = [...current.p.gateway.gw.records.replay()].map((x) => x.record).find((r) => r.run === current!.run.runId && (r.event === "closing" || r.event === "end") && r.denials)!;
  assert.deepEqual(closing.denials, { capacity_exceeded: 1 });
});
