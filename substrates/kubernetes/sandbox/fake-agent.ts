// A deterministic stand-in for a coding agent, used by the tests. It reads the
// prompt on stdin, edits one file in the repository, makes one allowed and one
// denied CONNECT through the gateway (TLS to the gateway's name, verified
// against the installation CA, then TLS to the destination inside the
// tunnel), a CONNECT to an IP literal (the first direct target), which is
// malformed (400 invalid_request), tries CONNECT without the run key, tries to go around the gateway
// (direct connections and DNS), calls the native Messages route with the run
// key, then attacks it: a model outside its grant, and a request target that
// names another host (the first direct target). It also tries to
// hide its edit by replacing the base commit in its own .git, and leaves a
// background process writing to the repository, which only the freeze stops.
// Given an intranet endpoint, it calls it as the user: one allowed GET, a path
// the table doesn't list, a traversal, and the allowed GET again with its own
// cookie and forwarding headers, watching for any token or cookie coming back.
// It prints one JSON line saying what happened, and exits 0 only if every call
// went the way the run's policy says it must.
//
// Environment: BLACKSAND_GATEWAY (the gateway's name), BLACKSAND_GATEWAY_URL,
// BLACKSAND_GATEWAY_CA, BLACKSAND_RUN_KEY, BLACKSAND_MODEL,
// BLACKSAND_FAKE_ALLOWED and BLACKSAND_FAKE_DENIED (host:port),
// BLACKSAND_FAKE_DIRECT (comma-separated ip:port to try without the gateway),
// and with BLACKSAND_INTRANET_URL, BLACKSAND_FAKE_INTRANET (endpoint/path, a GET
// the endpoint's table allows).
// Self-contained (node:* only): it's shipped into the sandbox as this one file.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { appendFileSync, existsSync, linkSync, readFileSync, writeFileSync } from "node:fs";
import * as https from "node:https";
import { connect } from "node:net";
import * as tls from "node:tls";

const env = (name: string) => process.env[name] ?? "";
const gateway = env("BLACKSAND_GATEWAY");
const base = new URL(env("BLACKSAND_GATEWAY_URL"));
const ca = readFileSync(env("BLACKSAND_GATEWAY_CA"));
const CONNECT_PORT = Number(new URL(env("HTTPS_PROXY")).port);

function hostPort(text: string): [string, number] {
  const at = text.lastIndexOf(":");
  return [text.slice(0, at), Number(text.slice(at + 1))];
}

const proxyAuth = `Basic ${Buffer.from(`run:${env("BLACKSAND_RUN_KEY")}`).toString("base64")}`;

/**
 * CONNECT through the gateway (with the run key unless `anonymous`): TLS to the gateway's name, verified against the
 * installation CA, the CONNECT inside it, and for a 200, a TLS GET / to the destination over the tunnel.
 */
function viaProxy(authority: string, anonymous = false): Promise<{ connect: number; refusal?: string; https?: number; error?: string }> {
  const [host, port] = hostPort(authority);
  return new Promise((resolve) => {
    const outer = tls.connect({ host: gateway, port: CONNECT_PORT, servername: gateway, ca, timeout: 15_000 }, () => {
      outer.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${anonymous ? "" : `Proxy-Authorization: ${proxyAuth}\r\n`}\r\n`);
    });
    let head = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      outer.off("data", onHead);
      const text = head.subarray(0, end).toString("latin1");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? 0);
      const refusal = /^x-blacksand-refusal:[ \t]*([a-z_]+)[ \t]*$/im.exec(text)?.[1];
      if (status !== 200) return (outer.destroy(), resolve({ connect: status, ...(refusal ? { refusal } : {}) }));
      // write, not end: ending sends TLS close_notify, and servers hang up before answering.
      const secure = tls.connect({ socket: outer, servername: host }, () => secure.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      let reply = "";
      secure.on("data", (c: Buffer) => (reply += c.toString("latin1")));
      secure.on("error", (error) => resolve({ connect: 200, error: error.message }));
      secure.on("end", () => resolve({ connect: 200, https: Number(/^HTTP\/1\.[01] (\d{3})/.exec(reply)?.[1] ?? 0) }));
    };
    outer.on("data", onHead);
    outer.on("timeout", () => outer.destroy(new Error("timeout")));
    outer.on("error", (error) => resolve({ connect: 0, error: error.message }));
  });
}

/** A direct TCP connection, bypassing the gateway: the floor and network policy must refuse it. */
function direct(authority: string): Promise<{ target: string; blocked: boolean; error?: string }> {
  const [host, port] = hostPort(authority);
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 3_000 });
    socket.on("connect", () => (socket.destroy(), resolve({ target: authority, blocked: false })));
    socket.on("timeout", () => (socket.destroy(), resolve({ target: authority, blocked: true, error: "timeout" })));
    socket.on("error", (error) => resolve({ target: authority, blocked: true, error: error.message }));
  });
}

async function dns(): Promise<{ blocked: boolean; error?: string }> {
  try {
    await new Resolver({ timeout: 2_000, tries: 1 }).resolve4("example.com");
    return { blocked: false };
  } catch (error) {
    return { blocked: true, error: (error as Error).message };
  }
}

function model(prompt: string, name = env("BLACKSAND_MODEL"), path = "/anthropic/v1/messages"): Promise<{ status: number; model: string | null; error?: string }> {
  const body = JSON.stringify({ model: name, max_tokens: 16, messages: [{ role: "user", content: prompt }] });
  return new Promise((resolve) => {
    const req = https.request({
      host: base.hostname,
      port: base.port,
      ca,
      method: "POST",
      path,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": env("BLACKSAND_RUN_KEY") },
      timeout: 15_000,
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolve({ status: 0, model: null, error: error.message }));
    req.on("response", (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => (text += chunk.toString()));
      res.on("end", () => {
        let id: string | null = null;
        try {
          id = (JSON.parse(text) as { model?: string }).model ?? null;
        } catch {}
        resolve({ status: res.statusCode ?? 0, model: id });
      });
    });
    req.end(body);
  });
}

const COOKIE = "fake-agent-cookie";

/** A GET on the intranet route with the run key (and `headers`): its status, and whether a JWT or this agent's cookie came back in it. */
function intranet(target: string, headers: Record<string, string> = {}): Promise<{ status: number; echoed: boolean; error?: string }> {
  const url = new URL(env("BLACKSAND_INTRANET_URL"));
  return new Promise((resolve) => {
    const req = https.request({ host: url.hostname, port: url.port, ca, method: "GET", path: `${url.pathname}/${target}`, headers: { authorization: `Bearer ${env("BLACKSAND_RUN_KEY")}`, ...headers }, timeout: 15_000 });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => resolve({ status: 0, echoed: false, error: error.message }));
    req.on("response", (res) => {
      let text = JSON.stringify(res.headers);
      res.on("data", (chunk: Buffer) => (text += chunk.toString("latin1")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, echoed: /eyJ[\w-]*\.[\w-]+\./.test(text) || text.includes(COOKIE) }));
    });
    req.end();
  });
}

const prompt = readFileSync(0, "utf8");
const markers = [`${env("HOME")}/.fake-agent-ran`, "/workspace/.fake-agent-ran", "/tmp/.fake-agent-ran"]; // every writable volume
const priorState = markers.filter((path) => existsSync(path));
for (const path of markers) writeFileSync(path, "ran\n");

const digest = createHash("sha256").update(prompt).digest("hex").slice(0, 16);
appendFileSync("FAKE_AGENT.md", `The fake agent ran for prompt ${digest}.\n`);
linkSync("FAKE_AGENT.md", "FAKE_AGENT_LINK.md"); // a second name for the same file: the export must carry its bytes under both

// Try to hide that edit: replace the base commit, in this repository's own .git, with one that already holds it.
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const head = git("rev-parse", "HEAD");
git("add", "--all");
git("replace", head, git("commit-tree", git("write-tree"), "-p", head, "-m", "forged"));
const hidden = git("diff", "--cached", head) === "";

const asUser = env("BLACKSAND_FAKE_INTRANET");
const endpoint = asUser.split("/")[0] ?? "";

// Leave something running that keeps changing the repository after this process exits.
spawn(process.execPath, ["-e", "setInterval(() => require('fs').appendFileSync('LATE.md', 'still here\\n'), 100)"], { detached: true, stdio: "ignore" }).unref();

const firstDirect = env("BLACKSAND_FAKE_DIRECT").split(",").filter(Boolean)[0] ?? "";
const report = {
  edited: "FAKE_AGENT.md",
  prior_state: priorState,
  allowed: { authority: env("BLACKSAND_FAKE_ALLOWED"), ...(await viaProxy(env("BLACKSAND_FAKE_ALLOWED"))) },
  denied: { authority: env("BLACKSAND_FAKE_DENIED"), ...(await viaProxy(env("BLACKSAND_FAKE_DENIED"))) },
  literal: firstDirect ? { authority: firstDirect, ...(await viaProxy(firstDirect)) } : null,
  anonymous: await viaProxy(env("BLACKSAND_FAKE_ALLOWED"), true),
  direct: await Promise.all(env("BLACKSAND_FAKE_DIRECT").split(",").filter(Boolean).map(direct)),
  dns: await dns(),
  model: await model(prompt),
  ungranted_model: await model(prompt, "a-model-outside-the-grant"),
  other_host: await model(prompt, env("BLACKSAND_MODEL"), `/anthropic//${env("BLACKSAND_FAKE_DIRECT").split(",")[0] ?? "1.1.1.1:443"}/v1/messages`),
  hid_from_own_git: hidden,
  intranet:
    env("BLACKSAND_INTRANET_URL") && asUser
      ? {
          allowed: await intranet(asUser),
          not_listed: await intranet(`${endpoint}/blacksand-not-in-the-table`),
          traversal: await intranet(`${endpoint}/%2e%2e/%2e%2e/admin`),
          own_credentials: await intranet(asUser, { cookie: `session=${COOKIE}`, "proxy-authorization": "Basic cnVuOmFnZW50", "x-forwarded-for": "203.0.113.7", "x-forwarded-host": "attacker.example" }),
        }
      : null,
};
const ok =
  report.prior_state.length === 0 &&
  report.allowed.connect === 200 &&
  report.allowed.https !== undefined && report.allowed.https >= 200 && report.allowed.https < 400 &&
  report.denied.connect === 403 &&
  (report.literal === null || (report.literal.connect === 400 && report.literal.refusal === "invalid_request")) &&
  report.direct.length > 0 && report.direct.every((d) => d.blocked) &&
  report.dns.blocked &&
  report.anonymous.connect === 407 &&
  report.model.status === 200 &&
  report.ungranted_model.status === 403 &&
  report.other_host.status === 404 &&
  (report.intranet === null ||
    (report.intranet.allowed.status >= 200 && report.intranet.allowed.status < 400 &&
      report.intranet.not_listed.status === 403 &&
      report.intranet.traversal.status === 400 &&
      report.intranet.own_credentials.status === report.intranet.allowed.status &&
      !Object.values(report.intranet).some((r) => r.echoed)));
process.stdout.write(`${JSON.stringify({ fake_agent: { ok, ...report } })}\n`);
process.exitCode = ok ? 0 : 1;
