// The proxy's Amazon Bedrock route on loopback, with real sockets: the SigV4
// signer against AWS's own test vectors; the Pod Identity credential
// provider against a fake agent; and signed requests to a fake Bedrock that
// checks each signature by recomputing it from what it received, with a
// signer of its own (so a header changed after signing, or a body other than
// the one signed, fails here).

import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { after, before, test } from "node:test";

import { readAudit } from "../src/audit.ts";
import { DEFAULT_LIMITS } from "../src/policy.ts";
import { POD_IDENTITY_URIS, podIdentity, sigv4, startProxy, type AwsCredentials, type ProxyConfig, type SigV4Route } from "../sandbox/proxy.ts";

const RUN = "abcdef012345";
const TOKEN = "run-token-0123456789";
const POD_TOKEN = "eyJhbGciOiJSUzI1NiJ9.pod-identity-token.signature";
const NOW = Date.parse("2026-11-01T12:00:00Z");
/** What the fake agent hands out: a session like EKS's, an hour long. */
const credentials = (n: number, expiresMs = NOW + 3_600_000): AwsCredentials => ({ AccessKeyId: `ASIAFAKE${String(n).padStart(8, "0")}`, SecretAccessKey: `secret-access-key-${n}`, Token: `session-token-${n}`, Expiration: new Date(expiresMs).toISOString() });

const listen = (server: net.Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
const servers: net.Server[] = [];
const proxies: { seal(reason: string): Promise<void> }[] = [];
let dir = "";

/** The fake Pod Identity agent: answers each GET with `answer()`, after `hold`; records the Authorization it was sent. */
const agent = { port: 0, uri: "", seen: [] as string[], answer: (): { status: number; body: string } => ({ status: 200, body: JSON.stringify(credentials(1)) }), hold: Promise.resolve() };

/** The fake Bedrock: what each request carried, and whether its signature recomputes. */
const bedrock = { port: 0, seen: [] as { url: string; headers: http.IncomingHttpHeaders; body: string; signatureOk: boolean }[] };

/** An independent SigV4 check: the signature recomputed from the request as received, with the secret this test handed out. */
function signatureOk(req: http.IncomingMessage, body: Buffer, secrets: Map<string, string>): boolean {
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(String(req.headers.authorization));
  if (!m) return false;
  const [, key = "", date = "", region = "", service = "", signed = "", signature = ""] = m;
  const amzDate = String(req.headers["x-amz-date"]);
  if (!amzDate.startsWith(date)) return false;
  const hash = (d: string | Buffer) => createHash("sha256").update(d).digest("hex");
  const mac = (k: string | Buffer, d: string) => createHmac("sha256", k).update(d).digest();
  const names = signed.split(";");
  const canonical = [req.method, req.url, "", ...names.map((n) => `${n}:${String(req.headers[n]).trim()}`), "", signed, hash(body)].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, `${date}/${region}/${service}/aws4_request`, hash(canonical)].join("\n");
  const k = [date, region, service, "aws4_request"].reduce<Buffer | string>((acc, part) => mac(acc, part), `AWS4${secrets.get(key) ?? ""}`);
  return createHmac("sha256", k).update(toSign).digest("hex") === signature;
}

const issued = new Map<string, string>();

before(async () => {
  const fakeAgent = http.createServer((req, res) => {
    agent.seen.push(String(req.headers.authorization));
    void agent.hold.then(() => {
      const { status, body } = agent.answer();
      try {
        const c = JSON.parse(body) as AwsCredentials;
        issued.set(c.AccessKeyId, c.SecretAccessKey);
      } catch {}
      res.writeHead(status, { "content-type": "application/json" }).end(body);
    });
  });
  const fakeBedrock = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      bedrock.seen.push({ url: req.url ?? "", headers: req.headers, body: body.toString(), signatureOk: signatureOk(req, body, issued) });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_1", model: "us.anthropic.claude-sonnet-5-5", content: [] }));
    });
  });
  servers.push(fakeAgent, fakeBedrock);
  [agent.port, bedrock.port] = await Promise.all([listen(fakeAgent), listen(fakeBedrock)]);
  agent.uri = `http://127.0.0.1:${agent.port}/v1/credentials`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-bedrock-"));
  fs.writeFileSync(path.join(dir, "token"), POD_TOKEN);
});

after(async () => {
  await Promise.all(proxies.map((p) => p.seal("test")));
  for (const s of servers) s.close();
});

const env = (token = path.join(dir, "token"), uri = agent.uri) => ({ AWS_CONTAINER_CREDENTIALS_FULL_URI: uri, AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: token });
const fresh = () => ((agent.seen = []), (agent.answer = () => ({ status: 200, body: JSON.stringify(credentials(1)) })), (agent.hold = Promise.resolve()));

test("the signer reproduces AWS's SigV4 test vectors post-vanilla and post-sts-header-before", () => {
  const keys = { AccessKeyId: "AKIDEXAMPLE", SecretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
  const base = { method: "POST", path: "/", body: "", region: "us-east-1", service: "service", amzDate: "20150830T123600Z", credentials: keys };
  assert.equal(
    sigv4({ ...base, headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" } }),
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
  );
  // The session token is signed too, as Bedrock may require of temporary credentials.
  const token = "AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQWLWsKWHGBuFqwAeMicRXmxfpSPfIeoIYRqTflfKD8YUuwthAx7mSEI/qkPpKPi/kMcGdQrmGdeehM4IC1NtBmUpp2wUE8phUZampKsburEDy0KPkyQDYwT7WZ0wq5VSXDvp75YU9HFvlRd8Tx6q6fE8YQcHNVXAkiY9q6d+xo0rKwT38xVqr7ZD0u0iPPkUL64lIZbqBAz+scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA==";
  assert.equal(
    sigv4({ ...base, headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z", "x-amz-security-token": token } }),
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=85d96828115b5dc0cfc3bd16ad9e210dd772bbebba041836c64533a82be05ead",
  );
});

test("Pod Identity: credentials from the agent with the token file as Authorization, kept until 5 minutes before they expire", async () => {
  fresh();
  let clock = NOW;
  const get = podIdentity(env(), () => clock, [agent.uri]);
  assert.deepEqual(await get(), credentials(1));
  assert.deepEqual(agent.seen, [POD_TOKEN], "the token file's contents, as they are");
  clock = NOW + 3_600_000 - 300_001;
  await get();
  assert.equal(agent.seen.length, 1, "kept while more than 5 minutes are left");
  // Then fetched again, with the token file read afresh (the kubelet rotates it).
  fs.writeFileSync(path.join(dir, "token2"), "rotated-pod-token");
  const rotated = podIdentity(env(path.join(dir, "token2")), () => clock, [agent.uri]);
  await rotated();
  fs.writeFileSync(path.join(dir, "token2"), "rotated-again");
  agent.answer = () => ({ status: 200, body: JSON.stringify(credentials(2, NOW + 7_200_000)) });
  clock = NOW + 3_600_000 - 299_000;
  assert.deepEqual(await rotated(), credentials(2, NOW + 7_200_000));
  assert.deepEqual(agent.seen.slice(1), ["rotated-pod-token", "rotated-again"]);
});

test("Pod Identity: one fetch at a time, however many requests are waiting", async () => {
  fresh();
  let release!: () => void;
  agent.hold = new Promise<void>((resolve) => (release = resolve));
  const get = podIdentity(env(), () => NOW, [agent.uri]);
  const waiting = Array.from({ length: 8 }, () => get());
  await new Promise((r) => setTimeout(r, 50));
  release();
  const got = await Promise.all(waiting);
  assert.equal(agent.seen.length, 1);
  assert.ok(got.every((c) => c.AccessKeyId === credentials(1).AccessKeyId));
});

test("Pod Identity refuses another URI, a token file with CR or LF, and expired or malformed credentials", async () => {
  fresh();
  // The only URIs it will send the Pod's token to: the node agent's own, by IPv4 or IPv6.
  assert.deepEqual(POD_IDENTITY_URIS, ["http://169.254.170.23/v1/credentials", "http://[fd00:ec2::23]/v1/credentials"]);
  for (const uri of [agent.uri, "http://169.254.170.23:80/v1/credentials", "https://169.254.170.23/v1/credentials", "http://169.254.170.23/v1/credentials?x", "http://169.254.170.2/v1/credentials", ""]) {
    await assert.rejects(podIdentity(env(undefined, uri), () => NOW)(), /Pod Identity's URI/, uri);
  }
  assert.deepEqual(agent.seen, [], "the token went nowhere");
  for (const bad of [`${POD_TOKEN}\n`, `${POD_TOKEN}\r\nx-injected: 1`, ""]) {
    fs.writeFileSync(path.join(dir, "bad-token"), bad);
    await assert.rejects(podIdentity(env(path.join(dir, "bad-token")), () => NOW, [agent.uri])(), /token file/, JSON.stringify(bad));
  }
  assert.deepEqual(agent.seen, [], "nor did a token that would split its header");
  const answers: [number, string][] = [
    [200, JSON.stringify(credentials(1, NOW - 1))],
    [200, JSON.stringify({ ...credentials(1), Token: undefined })],
    [200, JSON.stringify({ ...credentials(1), Token: "has\nnewline" })],
    [200, "not json"],
    [500, JSON.stringify(credentials(1))],
  ];
  for (const [status, body] of answers) {
    agent.answer = () => ({ status, body });
    await assert.rejects(podIdentity(env(), () => NOW, [agent.uri])(), Error, body);
  }
});

/** A proxy with one Bedrock route and the audit captured. */
async function proxy(route: Omit<SigV4Route, "origin" | "auth" | "region" | "service" | "base_path">, awsCredentials: () => Promise<AwsCredentials>) {
  const lines: string[] = [];
  const out = new Writable({ write: (chunk: Buffer, _enc, done) => (lines.push(...chunk.toString().split("\n").filter(Boolean)), done()) });
  const config: ProxyConfig = {
    run: RUN,
    expires_at: NOW + 3_600_000,
    token_sha256: createHash("sha256").update(TOKEN).digest("hex"),
    limits: DEFAULT_LIMITS,
    connect: { port: 0, allow: [] },
    model: { port: 0, routes: [{ ...route, origin: `http://127.0.0.1:${bedrock.port}`, base_path: `/${route.name}`, auth: "sigv4", region: "us-east-1", service: "bedrock" }] },
  };
  const started = await startProxy(config, { host: "127.0.0.1", out, now: () => NOW, awsCredentials });
  proxies.push(started);
  return { ...started, audit: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>), log: () => lines.join("\n") };
}

/** A request to the proxy's model listener, as an agent sends it. */
function call(port: number, target: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    // A header given as "" isn't sent at all.
    const sent = Object.fromEntries(Object.entries({ "content-type": "application/json", "x-api-key": TOKEN, ...headers }).filter(([, v]) => v !== ""));
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: target, headers: sent }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

const CLAUDE = { name: "anthropic" as const, models: ["claude-sonnet-5-5"], backend_models: { "claude-sonnet-5-5": "us.anthropic.claude-sonnet-5-5" } };

test("a Bedrock request is signed with the Pod's credentials, carries the Bedrock model id, and the signature recomputes", async () => {
  fresh();
  const p = await proxy(CLAUDE, podIdentity(env(), () => NOW, [agent.uri]));
  const before = bedrock.seen.length;
  // Claude Code sends ?beta=true and its own API version; Bedrock's path takes neither. A content type with doubled whitespace
  // (which SigV4 canonicalises its own way) isn't signed or sent: the body is the proxy's JSON, and so is its type.
  const res = await call(p.ports.model, "/anthropic/v1/messages?beta=true", { model: "claude-sonnet-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }, { "anthropic-version": "2026-10-21", "anthropic-beta": "claude-code-20250219", "content-type": "application/json;  charset=utf-8" });
  assert.equal(res.status, 200, res.body);
  const sent = bedrock.seen.at(-1);
  assert.equal(bedrock.seen.length, before + 1);
  assert.equal(sent?.signatureOk, true, "the signature recomputes from what arrived");
  assert.equal(sent?.url, "/anthropic/v1/messages", "no query");
  assert.equal(sent?.headers["content-type"], "application/json");
  assert.equal(sent?.headers["anthropic-version"], "2023-06-01");
  assert.equal(sent?.headers["anthropic-beta"], "claude-code-20250219");
  assert.equal(sent?.headers["x-amz-security-token"], credentials(1).Token);
  assert.equal(sent?.headers["x-amz-date"], "20261101T120000Z");
  assert.match(String(sent?.headers.authorization), /^AWS4-HMAC-SHA256 Credential=ASIAFAKE00000001\/20261101\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, /);
  assert.equal(sent?.headers["x-api-key"], undefined, "the run token isn't passed on");
  assert.equal(JSON.parse(sent?.body ?? "{}").model, "us.anthropic.claude-sonnet-5-5", "the body names the Bedrock id");
  // The audit names the granted model and what came back; no credential.
  const end = p.audit().find((e) => e.event === "end");
  assert.equal(end?.model, "claude-sonnet-5-5");
  assert.equal(end?.returned_model, "us.anthropic.claude-sonnet-5-5");
  assert.equal(end?.destination, `http://127.0.0.1:${bedrock.port}`);
  for (const secret of [credentials(1).AccessKeyId, credentials(1).SecretAccessKey, credentials(1).Token, POD_TOKEN]) assert.ok(!p.log().includes(secret), secret);
  await p.seal("stopped");
  assert.deepEqual(readAudit(p.log(), RUN).model_calls.map((c) => [c.model, c.returned_model]), [["claude-sonnet-5-5", "us.anthropic.claude-sonnet-5-5"]]);
});

test("the grant stays in first-party ids: a Bedrock id, or a model with no Bedrock id, is refused before anything is signed", async () => {
  fresh();
  const p = await proxy({ ...CLAUDE, models: ["claude-sonnet-5-5", "claude-opus-5-5"] }, podIdentity(env(), () => NOW, [agent.uri]));
  const before = bedrock.seen.length;
  assert.equal((await call(p.ports.model, "/anthropic/v1/messages", { model: "us.anthropic.claude-sonnet-5-5", messages: [] })).status, 403);
  assert.equal((await call(p.ports.model, "/anthropic/v1/messages", { model: "constructor", messages: [] })).status, 403);
  assert.equal((await call(p.ports.model, "/anthropic/v1/messages", { model: "claude-opus-5-5", messages: [] })).status, 502, "granted, but with no Bedrock id");
  assert.equal(bedrock.seen.length, before);
  assert.deepEqual(agent.seen, [], "no credentials were even fetched");
});

test("on a Bedrock Responses route the service tier is dropped and the body is still checked and rebuilt", async () => {
  fresh();
  const p = await proxy({ name: "openai", models: ["gpt-6.1-sol"], backend_models: { "gpt-6.1-sol": "us.openai.gpt-6.1-sol" } }, podIdentity(env(), () => NOW, [agent.uri]));
  const res = await call(p.ports.model, "/openai/v1/responses", { model: "gpt-6.1-sol", input: "hi", service_tier: "priority", stream: true }, { "x-api-key": "", authorization: `Bearer ${TOKEN}` });
  assert.equal(res.status, 200, res.body);
  const sent = bedrock.seen.at(-1);
  assert.equal(sent?.url, "/openai/v1/responses");
  assert.equal(sent?.signatureOk, true);
  assert.deepEqual(JSON.parse(sent?.body ?? "{}"), { model: "us.openai.gpt-6.1-sol", input: "hi", stream: true, store: false, background: false });
  assert.equal(sent?.headers["anthropic-version"], undefined);
  assert.equal(sent?.headers.authorization?.startsWith("AWS4-HMAC-SHA256 "), true, "the agent's Bearer is replaced by the signature");
  assert.equal((await call(p.ports.model, "/openai/v1/responses", { model: "gpt-6.1-sol", input: "hi", tools: [{ type: "web_search" }] }, { "x-api-key": "", authorization: `Bearer ${TOKEN}` })).status, 403, "provider tools are still refused");
});

test("no credentials, no request: a failing Pod Identity agent gets the agent a 502, and nothing reaches Bedrock or the audit", async () => {
  fresh();
  agent.answer = () => ({ status: 500, body: "{}" });
  const p = await proxy(CLAUDE, podIdentity(env(), () => NOW, [agent.uri]));
  const before = bedrock.seen.length;
  const res = await call(p.ports.model, "/anthropic/v1/messages", { model: "claude-sonnet-5-5", messages: [] });
  assert.equal(res.status, 502);
  assert.match(res.body, /no-backend-credentials/);
  assert.equal(bedrock.seen.length, before);
  assert.equal(p.audit().at(-1)?.reason, "no-backend-credentials");
  assert.ok(!p.log().includes(POD_TOKEN));
  // And a proxy whose environment points anywhere else never sends the token at all.
  const elsewhere = await proxy(CLAUDE, podIdentity(env(undefined, agent.uri), () => NOW));
  assert.equal((await call(elsewhere.ports.model, "/anthropic/v1/messages", { model: "claude-sonnet-5-5", messages: [] })).status, 502);
  assert.equal(agent.seen.length, 1, "only the first proxy's one try reached the agent");
  await p.seal("stopped");
  assert.deepEqual(readAudit(p.log(), RUN).problems, [], "a refused request leaves the audit whole");
});
