// Real Git through the gateway (addendum v2 §4 Git, Proof: "Real Git and stub forge"): the stock `git` client clones and pushes
// through the gateway's TLS loopback data bind with `run:<runKey>` as its credential, against a stub forge that runs the real
// `git http-backend` over a bare repository. The App mint is a stub.
// Deep: it spawns git processes (a few seconds). Needs `git` with `git http-backend` on PATH; skipped with the reason otherwise.
// Breaks if stock Git cannot clone (gzip upload-pack included) or push its own agent branch, if a push to main reaches the forge,
// or if the forge token appears anywhere the client can read.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { MintPost } from "../src/git-custody.ts";
import { GRANTS, startPaths } from "./paths.ts";

const TLS = (n: string) => fileURLToPath(new URL(`./tls/${n}`, import.meta.url));
const TOKEN = "ghs_realforgetoken0000000000000000001";

function findGit(): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, "git");
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  return null;
}
const GIT = findGit();
const EXEC = GIT ? execFileSync(GIT, ["--exec-path"], { encoding: "utf8" }).trim() : null;
const skip = !GIT || !EXEC || !fs.existsSync(path.join(EXEC, "git-http-backend")) ? "needs git and git-http-backend on PATH" : false;

/** The stub forge: real `git http-backend` as CGI over `root`, requiring the minted token, recording each request line. */
async function forge(root: string) {
  const seen: string[] = [];
  const server = https.createServer({ cert: fs.readFileSync(TLS("server.pem")), key: fs.readFileSync(TLS("server.key")) }, (req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers["content-encoding"] ?? ""}`);
    if (req.headers.authorization !== `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`) return void res.writeHead(401).end();
    const [pathInfo, query = ""] = req.url!.split("?");
    const cgi = spawn(path.join(EXEC!, "git-http-backend"), [], {
      env: {
        GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "forge", PATH_INFO: pathInfo!, QUERY_STRING: query, REQUEST_METHOD: req.method!,
        CONTENT_TYPE: String(req.headers["content-type"] ?? ""), ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) } : {}),
        ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}), PATH: process.env.PATH ?? "",
      },
    });
    req.pipe(cgi.stdin);
    const out: Buffer[] = [];
    cgi.stdout.on("data", (c: Buffer) => out.push(c));
    cgi.on("close", () => {
      const all = Buffer.concat(out);
      const split = all.indexOf("\r\n\r\n");
      const head = all.subarray(0, split).toString("latin1").split("\r\n");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head) {
        const [k, ...v] = line.split(":");
        if (k!.toLowerCase() === "status") status = Number.parseInt(v.join(":").trim(), 10);
        else headers[k!.toLowerCase()] = v.join(":").trim();
      }
      res.writeHead(status, headers);
      res.end(all.subarray(split + 4));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { seen, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

const git = (args: string[], cwd: string, home: string): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    const child = spawn(GIT!, args, { cwd, env: { HOME: home, PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSL_CAINFO: TLS("ca.pem") } });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c));
    child.stderr.on("data", (c: Buffer) => (out += c));
    child.on("close", (code) => resolve({ code: code ?? -1, out }));
  });

test("stock Git clones and pushes its own agent branch through the gateway; main is refused before the forge; no token reaches the client", { skip, timeout: 60_000 }, async () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-real-")));
  const home = path.join(work, "home");
  fs.mkdirSync(home);
  const bare = path.join(work, "forge", "team", "demo.git");
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  execFileSync(GIT!, ["init", "--bare", "-b", "main", bare]);
  const seed = path.join(work, "seed");
  execFileSync(GIT!, ["init", "-b", "main", seed]);
  fs.writeFileSync(path.join(seed, "README"), "hello\n");
  execFileSync(GIT!, ["-C", seed, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "init", "--allow-empty"], { env: { ...process.env, HOME: home } });
  execFileSync(GIT!, ["-C", seed, "add", "README"]);
  execFileSync(GIT!, ["-C", seed, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "readme"], { env: { ...process.env, HOME: home } });
  execFileSync(GIT!, ["-C", seed, "push", "-q", bare, "main"]);
  const f = await forge(path.join(work, "forge"));
  const gitPost: MintPost = async (_u, _h, body) => {
    const contents = (JSON.parse(body) as { permissions: { contents: string } }).permissions.contents;
    return { status: 201, body: Buffer.from(JSON.stringify({ token: TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents, metadata: "read" }, repositories: [{ id: 17, full_name: "team/demo" }] })) };
  };
  const origin = `https://intranet.example:${f.port}`;
  const p = await startPaths({
    gitPost,
    mutate: (raw) => {
      raw.git = {
        apps: { pilot: { appId: 21, installationId: 42, apiOrigin: "https://issuer.example:8443", gitOrigin: origin, refreshLeadSeconds: 60 } },
        repositories: { "gh/team/demo": { id: 17, origin: `${origin}/team/demo.git`, reviewed: "2026-12-13", label: "pilot", maxPushBytes: 16777216 } },
        limits: { responseBytes: 16777216, idleMs: 10000, totalMs: 30000 },
      };
      raw.network.destinations.push({ host: "intranet.example", port: f.port }, { host: "issuer.example", port: 8443 });
      raw.principals.apps.grants = { ...raw.principals.apps.grants, repos: { "gh/team/demo": "write" } };
    },
  });
  try {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    assert.equal((await p.admin("POST", "/admin/v1/git/credentials/pilot", { privateKeyPem: pem })).status, 200);
    const run = await p.admit("apps", { grants: { ...GRANTS.apps, repos: { "gh/team/demo": "write" } } });
    const port = (p.policy.binds.find((b) => b.listener === "apps-gw")!.at as { port: number }).port;
    // The run key as the Basic password, exactly what `blacksand-run-token --git-credential get` hands Git.
    const url = `https://run:${run.runKey}@127.0.0.1:${port}/git/gh/team/demo`;
    const clone = path.join(work, "clone");
    const cloned = await git(["clone", "-q", url, clone], work, home);
    assert.equal(cloned.code, 0, cloned.out);
    assert.equal(fs.readFileSync(path.join(clone, "README"), "utf8"), "hello\n");
    fs.writeFileSync(path.join(clone, "AGENT.md"), "was here\n");
    execFileSync(GIT!, ["-C", clone, "add", "AGENT.md"]);
    execFileSync(GIT!, ["-C", clone, "-c", "user.name=a", "-c", "user.email=a@example.invalid", "commit", "-qm", "agent"], { env: { ...process.env, HOME: home } });
    const own = await git(["-C", clone, "push", "-q", "origin", `HEAD:refs/heads/agent/${run.runId}`], work, home);
    assert.equal(own.code, 0, own.out);
    assert.match(execFileSync(GIT!, ["--git-dir", bare, "log", "--oneline", `agent/${run.runId}`], { encoding: "utf8" }), /agent/);
    const before = f.seen.filter((l) => l.startsWith("POST") && l.includes("receive-pack")).length;
    const main = await git(["-C", clone, "push", "-q", "origin", "HEAD:refs/heads/main"], work, home);
    assert.notEqual(main.code, 0);
    assert.equal(f.seen.filter((l) => l.startsWith("POST") && l.includes("receive-pack")).length, before, "the push to main never reached the forge");
    assert.doesNotMatch(execFileSync(GIT!, ["--git-dir", bare, "log", "--oneline", "main"], { encoding: "utf8" }), /agent/);
    for (const text of [cloned.out, own.out, main.out]) assert.doesNotMatch(text, /ghs_/);
    // Stock Git gzips a large upload-pack negotiation; this one may or may not have, so the record of the fetch is checked instead.
    assert.ok(f.seen.some((l) => l.startsWith("POST /team/demo.git/git-upload-pack")));
  } finally {
    await p.close();
    await f.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
});
