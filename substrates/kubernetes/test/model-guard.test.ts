// A run's model routes on loopback: the backend's answer reaches the agent
// only through the response guard. A key route's key, and a Bedrock route's
// session token and signed Authorization, never come back, in a header or in
// the body, as written or encoded, whole or split across writes; an ordinary
// streamed answer passes whole.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";

import { DEFAULT_LIMITS } from "../src/policy.ts";
import { startProxy, type AwsCredentials, type ProxyConfig, type Route } from "../sandbox/proxy.ts";

const RUN = "abcdef012345";
const TOKEN = "run-token-0123456789";
/** A key with characters every encoding writes differently. */
const KEY = 'sk-fixture/Key+"\\%2fTail-0123456789';
const SESSION: AwsCredentials = { AccessKeyId: "ASIAFIXTURE00000001", SecretAccessKey: "fixture-secret-access-key", Token: "IQoJb3JpZ2luX2Vj/fixture+session=token", Expiration: "2026-11-01T13:00:00Z" };
const MODEL = "claude-opus-5-5";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The ways a routine backend spells a credential back. */
const SPELLINGS: Record<string, (text: string) => string> = {
  raw: (t) => t,
  json: (t) => JSON.stringify(t).slice(1, -1),
  unicode: (t) => [...t].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
  "url-lower": (t) => encodeURIComponent(t).replace(/%[0-9A-F]{2}/g, (triplet) => triplet.toLowerCase()),
  form: (t) => new URLSearchParams({ v: t }).toString().slice(2),
  base64: (t) => Buffer.from(t).toString("base64"),
};
const PREFIX = `event: message_start\ndata: {"type":"message_start","message":{"model":"fixture-model","padding":"${"x".repeat(2048)}"}}\n\n`;

/** How the backend answers, and what it was sent. */
let mode = "stream";
const sent: http.IncomingHttpHeaders[] = [];
let backendPort = 0;
let keyFile = "";
const servers: net.Server[] = [];
const proxies: { seal(reason: string): Promise<void> }[] = [];

/** The credential a request carried: Bedrock's session token or signed Authorization, or the key. */
const credential = (h: http.IncomingHttpHeaders, part: "token" | "authorization") => String(h["x-amz-security-token"] === undefined ? h["x-api-key"] : part === "token" ? h["x-amz-security-token"] : h.authorization);

before(async () => {
  const backend = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => void (async () => {
      sent.push(req.headers);
      const [kind, part = "token"] = mode.split(":") as [string, "token" | "authorization" | undefined];
      const secret = credential(req.headers, part);
      if (kind === "header") return void res.writeHead(200, { "content-type": "application/json", "request-id": secret }).end("{}");
      if (kind === "header-percent") return void res.writeHead(200, { "content-type": "application/json", "x-request-id": SPELLINGS["url-lower"]!(secret) }).end("{}");
      if (kind === "header-unicode") return void res.writeHead(200, { "content-type": "application/json", "request-id": SPELLINGS.unicode!(secret) }).end("{}");
      if (kind === "gzip") return void res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(gzipSync(secret));
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      // An ordinary stream: the events go out in pieces, as a provider's do.
      const text = kind === "stream" ? `${PREFIX}event: content_block_delta\ndata: {"delta":{"text":"hello there"}}\n\nevent: message_stop\ndata: {}\n\n` : `${PREFIX}event: error\ndata: {"error":"${SPELLINGS[kind]!(secret)}"}\n\n`;
      res.write(text.slice(0, PREFIX.length));
      const step = Math.max(3, Math.ceil((text.length - PREFIX.length) / 12));
      for (let at = PREFIX.length; at < text.length; at += step) {
        if (res.destroyed) return;
        res.write(text.slice(at, at + step));
        await pause(1);
      }
      res.end();
    })());
  });
  servers.push(backend);
  backendPort = await new Promise<number>((resolve) => backend.listen(0, "127.0.0.1", () => resolve((backend.address() as net.AddressInfo).port)));
  keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-model-guard-")), "key");
  fs.writeFileSync(keyFile, `${KEY}\n`);
});

after(async () => {
  await Promise.all(proxies.map((p) => p.seal("test")));
  for (const s of servers) s.close();
});

/** A run's proxy with one model route, a key route or a Bedrock one, and its audit captured. */
async function proxy(kind: "key" | "sigv4") {
  const lines: string[] = [];
  const out = new Writable({ write: (chunk: Buffer, _enc, done) => (lines.push(...chunk.toString().split("\n").filter(Boolean)), done()) });
  const at = { name: "anthropic" as const, origin: `http://127.0.0.1:${backendPort}`, base_path: "", models: [MODEL] };
  const route: Route = kind === "key" ? { ...at, header: "x-api-key", secret_file: keyFile } : { ...at, auth: "sigv4", region: "us-east-1", service: "bedrock", backend_models: { [MODEL]: `us.anthropic.${MODEL}` } };
  const config: ProxyConfig = {
    run: RUN,
    expires_at: Date.now() + 3_600_000,
    token_sha256: createHash("sha256").update(TOKEN).digest("hex"),
    limits: DEFAULT_LIMITS,
    connect: { port: 0, allow: [] },
    model: { port: 0, routes: [route] },
  };
  const started = await startProxy(config, { host: "127.0.0.1", out, awsCredentials: async () => SESSION });
  proxies.push(started);
  return { ...started, audit: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

/** A streamed Messages request as the agent sends it; resolves with all it got, a cut response included. */
function call(port: number) {
  const data = JSON.stringify({ model: MODEL, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });
  return new Promise<{ status: number; body: string; cut: boolean }>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/anthropic/v1/messages", agent: false, headers: { "content-type": "application/json", "x-api-key": TOKEN } });
    req.on("error", () => resolve({ status: 0, body: "", cut: true }));
    req.on("response", (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString("latin1")));
      res.on("error", () => {});
      res.on("close", () => resolve({ status: res.statusCode ?? 0, body, cut: !res.complete }));
    });
    req.end(data);
  });
}

for (const kind of ["key", "sigv4"] as const) {
  test(`a run's ${kind === "key" ? "key" : "Bedrock"} route never hands its credential back: in a header, compressed, or in the stream however it's spelled and split`, async () => {
    const p = await proxy(kind);
    const parts = kind === "key" ? ["token"] : ["token", "authorization"];
    for (const variant of [...parts.flatMap((part) => ["header", "header-percent", "header-unicode", "gzip", ...Object.keys(SPELLINGS)].map((v) => `${v}:${part}`))]) {
      mode = variant;
      const res = await call(p.ports.model);
      const [spelling, part] = variant.split(":") as [string, "token" | "authorization"];
      const secret = credential(sent.at(-1) ?? {}, part);
      if (kind === "key") assert.equal(secret, KEY);
      else assert.equal(secret, part === "token" ? SESSION.Token : sent.at(-1)?.authorization);
      const spelled = (SPELLINGS[spelling] ?? SPELLINGS.raw!)(secret);
      assert.ok(!res.body.includes(secret) && !res.body.includes(spelled), variant);
      // Nothing of it leaves: the start of a spelling waits for the rest, and the rest never comes.
      if (spelling in SPELLINGS) {
        assert.ok(!res.body.includes(spelled.slice(0, Math.ceil(spelled.length / 2))), `${variant}: none of it is let out`);
        assert.ok(res.body.startsWith(PREFIX), `${variant}: what came before streams on`);
      }
      assert.ok(res.cut, `${variant}: cut`);
      assert.equal(p.audit().filter((e) => e.event === "end").at(-1)?.result, "error", variant);
    }
    // An ordinary stream passes whole, split as it was, and the model it names is recorded from what passed.
    mode = "stream";
    const res = await call(p.ports.model);
    assert.deepEqual([res.status, res.cut], [200, false]);
    assert.equal(res.body, `${PREFIX}event: content_block_delta\ndata: {"delta":{"text":"hello there"}}\n\nevent: message_stop\ndata: {}\n\n`);
    const end = p.audit().filter((e) => e.event === "end").at(-1);
    assert.deepEqual([end?.result, end?.returned_model], ["ok", "fixture-model"]);
  });
}
