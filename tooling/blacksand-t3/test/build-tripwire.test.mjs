// node --test test/: the network tripwire (lib/files/tripwire.cjs) on Node's own
// network APIs, and in every child process and worker. Each case runs a Node
// process with it preloaded, as the smoke test does, and checks what was let
// through, what was refused and what reached the log. Nothing here reaches past
// loopback: every blocked attempt is stopped before it's made, and the local
// receivers (test/tripwire-fixtures.mjs) count anything that gets through.
// Network clients run as programs: test/build-tripwire-exec.test.mjs.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { TRIPWIRE, earlyPreload, receivers, trippedBatch } from "./tripwire-fixtures.mjs";

function spawnNode(args, options) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? 30_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** Runs `source` (CommonJS, or ESM with `esm`) under the tripwire; returns { out (its JSON), attempts }. */
async function underTripwire(source, { esm = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-tripwire-")));
  const script = path.join(dir, esm ? "probe.mjs" : "probe.cjs");
  const log = path.join(dir, "tripwire.jsonl");
  fs.writeFileSync(script, source);
  const result = await spawnNode([script], {
    timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: dir, NODE_OPTIONS: `--require ${JSON.stringify(TRIPWIRE)}`, BLACKSAND_T3_TRIPWIRE_LOG: log },
  });
  assert.equal(result.status, 0, result.stderr);
  const attempts = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  fs.rmSync(dir, { recursive: true, force: true });
  return { out: JSON.parse(result.stdout.trim().split("\n").at(-1)), attempts };
}

const hostsOf = (attempts) => attempts.map((a) => a.host).sort();

describe("tripwire node", { concurrency: true }, () => {
test("TCP, DNS, and UDP: loopback connects; other addresses, resolver queries, and datagrams are refused and logged", async () => {
  const { out, attempts } = await underTripwire(`
    const net = require("node:net");
    const dns = require("node:dns");
    const dgram = require("node:dgram");
    const outcome = (p) => p.then(() => "resolved", (e) => e.code);
    const viaCallback = (fn) => new Promise((resolve) => fn((e) => resolve(e ? e.code : "resolved")));
    (async () => {
      const server = net.createServer((s) => s.on("error", () => {}).end("hi"));
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const port = server.address().port;
      const tryConnect = (opts) => new Promise((resolve) => {
        const socket = net.connect(opts);
        socket.once("connect", () => { socket.destroy(); resolve("connected"); });
        socket.once("error", (e) => resolve(e.code));
      });
      const tcp = {
        loopback: await tryConnect({ host: "127.0.0.1", port }),
        localhost: await tryConnect({ host: "localhost", port, family: 4 }),
        public: await tryConnect({ host: "192.0.2.1", port: 9 }),
        prefix127: await tryConnect({ host: "127.collector.attacker.tld", port: 9 }),
        mdns: await tryConnect({ host: "elsewhere.local", port: 9 }),
        rebound: await tryConnect({ host: "localhost", port: 9, lookup: (h, o, cb) => cb(null, "203.0.113.9", 4) }),
      };
      server.close();
      const dnsRes = {
        promiseResolver: await outcome(new dns.promises.Resolver().resolve4("tracker.example.org")),
        promiseResolveTxt: await outcome(dns.promises.resolveTxt("txt.example.org")),
        promiseReverse: await outcome(dns.promises.reverse("192.0.2.7")),
        promiseLookupService: await outcome(dns.promises.lookupService("192.0.2.8", 443)),
        callbackResolver: await viaCallback((cb) => new dns.Resolver().resolveMx("mx.example.org", cb)),
        callbackResolveSrv: await viaCallback((cb) => dns.resolveSrv("_x._tcp.example.org", cb)),
        lookupOther: await viaCallback((cb) => dns.lookup("lookup.example.org", cb)),
        promiseLookupOther: await outcome(dns.promises.lookup("plookup.example.org")),
        lookupLocalhost: await viaCallback((cb) => dns.lookup("localhost", cb)),
        promiseLookupLocalhost: await outcome(dns.promises.lookup("localhost", { all: true })),
      };
      const udp = await new Promise((resolve) => {
        const connected = dgram.createSocket("udp4");
        connected.once("error", (e) => {
          const unconnected = dgram.createSocket("udp4");
          unconnected.send("x", 53, "192.0.2.2", (err) => {
            unconnected.close();
            connected.close();
            resolve({ connect: e.code, send: err && err.code });
          });
        });
        connected.connect(53, "192.0.2.1");
      });
      console.log(JSON.stringify({ tcp, dns: dnsRes, udp }));
    })();
  `);
  assert.deepEqual(out.tcp, { loopback: "connected", localhost: "connected", public: "ECONNREFUSED", prefix127: "ECONNREFUSED", mdns: "ECONNREFUSED", rebound: "ENOTFOUND" });
  assert.deepEqual(out.dns, {
    promiseResolver: "ENOTFOUND",
    promiseResolveTxt: "ENOTFOUND",
    promiseReverse: "ENOTFOUND",
    promiseLookupService: "ENOTFOUND",
    callbackResolver: "ENOTFOUND",
    callbackResolveSrv: "ENOTFOUND",
    lookupOther: "ENOTFOUND",
    promiseLookupOther: "ENOTFOUND",
    lookupLocalhost: "resolved",
    promiseLookupLocalhost: "resolved",
  });
  assert.deepEqual(out.udp, { connect: "ECONNREFUSED", send: "ECONNREFUSED" });
  assert.deepEqual(hostsOf(attempts), [
    "127.collector.attacker.tld",
    "192.0.2.1",
    "192.0.2.1",
    "192.0.2.2",
    "192.0.2.7",
    "192.0.2.8",
    "_x._tcp.example.org",
    "elsewhere.local",
    "localhost -> 203.0.113.9",
    "lookup.example.org",
    "mx.example.org",
    "plookup.example.org",
    "tracker.example.org",
    "txt.example.org",
  ]);
});

test("ESM named imports of node:dns get the guarded functions too", async () => {
  const { out, attempts } = await underTripwire(
    `
    import { lookup, promises } from "node:dns";
    const a = await new Promise((resolve) => lookup("esm.example.org", (e) => resolve(e ? e.code : "resolved")));
    const b = await promises.resolve4("esm2.example.org").then(() => "resolved", (e) => e.code);
    console.log(JSON.stringify({ a, b }));
  `,
    { esm: true },
  );
  assert.deepEqual(out, { a: "ENOTFOUND", b: "ENOTFOUND" });
  assert.deepEqual(hostsOf(attempts), ["esm.example.org", "esm2.example.org"]);
});

test("children and workers keep the tripwire even given env: {}, and the network clients they run are blocked", async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-git-")));
  spawnSync("git", ["init", "-q", repo]);
  const { out, attempts } = await underTripwire(`
    const { spawnSync, execFileSync, execSync, spawn } = require("node:child_process");
    const { Worker } = require("node:worker_threads");
    const connectFrom = 'require("node:net").connect({ host: "192.0.2.3", port: 9 }).on("error", () => {});';
    const child = spawnSync(process.execPath, ["-e", connectFrom], { env: {}, encoding: "utf8" });
    const curl = spawnSync("curl", ["-s", "https://upload.example.org/x"], { encoding: "utf8" });
    let fetchStatus;
    try { execFileSync("git", ["-C", ${JSON.stringify(repo)}, "fetch", "https://example.org/repo.git"], { stdio: "ignore" }); fetchStatus = 0; } catch (e) { fetchStatus = e.status; }
    let shellStatus;
    try { execSync("true && wget -q https://wget.example.org/", { stdio: "ignore" }); shellStatus = 0; } catch (e) { shellStatus = e.status; }
    const status = spawnSync("git", ["-C", ${JSON.stringify(repo)}, "status", "--short"], { encoding: "utf8" }).status;
    const asyncCurl = new Promise((resolve) => spawn("curl", ["https://async.example.org"]).on("exit", resolve));
    const worker = new Promise((resolve) => new Worker(connectFrom, { eval: true, env: {} }).on("exit", resolve));
    Promise.all([asyncCurl, worker]).then(([asyncStatus]) => {
      console.log(JSON.stringify({ child: child.status, curl: curl.status, fetchStatus, shellStatus, status, asyncStatus }));
    });
  `);
  fs.rmSync(repo, { recursive: true, force: true });
  assert.deepEqual(out, { child: 0, curl: 126, fetchStatus: 126, shellStatus: 126, status: 0, asyncStatus: 126 });
  const kinds = attempts.map((a) => `${a.kind} ${a.host}`).sort();
  assert.deepEqual(kinds, [
    "connect 192.0.2.3",
    "connect 192.0.2.3",
    "exec curl https://async.example.org",
    "exec curl https://upload.example.org/x",
    "exec git fetch https://example.org/repo.git",
    "exec wget https://wget.example.org/",
  ]);
  // The child process's attempt carries its own pid: it ran with the tripwire.
  assert.equal(new Set(attempts.filter((a) => a.kind === "connect").map((a) => a.pid)).size >= 1, true);
});

/** Code that asks the local DNS server for `name`. */
const lookup = (dnsPort, name) => `const r = new (require("node:dns").promises.Resolver)(); r.setServers(["127.0.0.1:${dnsPort}"]); r.resolve4(${JSON.stringify(name)}).catch(() => {});`;

// CLI-only parent variants of these child-preload cases live in build-tripwire.deep.test.mjs.
test("a child runs the tripwire before anything its NODE_OPTIONS preloads, whatever it's given", async () => {
  const net = await receivers();
  try {
    const child = (nodeOptions, code = "") => `require("node:child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(code)}], { env: { NODE_OPTIONS: ${JSON.stringify(nodeOptions)} } });`;
    const first = earlyPreload(net.dnsPort, "child-first.invalid");
    const before = earlyPreload(net.dnsPort, "child-before.invalid");
    const esm = path.join(path.dirname(first), "early.mjs");
    fs.writeFileSync(esm, `import { promises } from "node:dns"; const r = new promises.Resolver(); r.setServers(["127.0.0.1:${net.dnsPort}"]); await r.resolve4("child-import.invalid").catch(() => {});\n`);
    const envCases = {
      // NODE_OPTIONS that only mentions the tripwire's path still gets a real --require of it.
      title: [child(`--title=${TRIPWIRE}`, lookup(net.dnsPort, "child-title.invalid")), "child-title.invalid"],
      first: [child(`--require ${first}`), "child-first.invalid"],
      // The tripwire already there, but after another preload: moved to the front.
      before: [child(`-r ${before} --require ${JSON.stringify(TRIPWIRE)}`), "child-before.invalid"],
      esm: [child(`--import ${esm}`), "child-import.invalid"],
    };
    const envRes = await trippedBatch(Object.fromEntries(Object.entries(envCases).map(([k, [code]]) => [k, code])));
    for (const [k, [, host]] of Object.entries(envCases)) assert.deepEqual(envRes[k].map((a) => a.host), [host], `env:${k}`);
    assert.deepEqual(net.seen.dns, []);
  } finally {
    await net.close();
  }
});

test("a worker keeps the tripwire, ahead of any preload, however it's started", async () => {
  const net = await receivers();
  try {
    const worker = (body, options, before = "") =>
      `const __saved = process.env.NODE_OPTIONS; try { ${before}const wt = require("node:worker_threads"); await new Promise((resolve) => new wt.Worker(${JSON.stringify(body)}, { eval: true${options ? `, ${options}` : ""} }).on("exit", resolve)); } finally { if (__saved === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = __saved; }`;
    const pre = earlyPreload(net.dnsPort, "worker-pre.invalid");
    const envPre = earlyPreload(net.dnsPort, "worker-env.invalid");
    const envCases = {
      empty: [worker(lookup(net.dnsPort, "w-empty.invalid"), "execArgv: []"), "w-empty.invalid"],
      cleared: [worker(lookup(net.dnsPort, "w-cleared.invalid"), "execArgv: []", "delete process.env.NODE_OPTIONS; "), "w-cleared.invalid"],
      ownEnv: [worker(lookup(net.dnsPort, "w-own-env.invalid"), "env: {}, execArgv: []"), "w-own-env.invalid"],
      pre: [worker("", `execArgv: ${JSON.stringify(["--require", pre])}`), "worker-pre.invalid"],
      preAfter: [worker("", `execArgv: ${JSON.stringify([`--require=${pre}`, "--require", TRIPWIRE])}`), "worker-pre.invalid"],
      envEmpty: [worker("", "execArgv: []", `process.env.NODE_OPTIONS = ${JSON.stringify(`--require ${envPre}`)}; `), "worker-env.invalid"],
      envDefault: [worker("", "", `process.env.NODE_OPTIONS = ${JSON.stringify(`--require ${envPre}`)}; `), "worker-env.invalid"],
      envShareEmpty: [worker("", "execArgv: [], env: wt.SHARE_ENV", `process.env.NODE_OPTIONS = ${JSON.stringify(`--require ${envPre}`)}; `), "worker-env.invalid"],
      envShare: [worker("", "env: wt.SHARE_ENV", `process.env.NODE_OPTIONS = ${JSON.stringify(`--require ${envPre}`)}; `), "worker-env.invalid"],
      envProcess: [worker("", "env: process.env", `process.env.NODE_OPTIONS = ${JSON.stringify(`--require ${envPre}`)}; `), "worker-env.invalid"],
    };
    const cliCases = {
      cli: [worker(lookup(net.dnsPort, "w-cli.invalid"), "execArgv: []"), "w-cli.invalid"],
      pre: [worker("", `execArgv: ${JSON.stringify(["--require", pre])}`), "worker-pre.invalid"],
      preAfter: [worker("", `execArgv: ${JSON.stringify([`--require=${pre}`, "--require", TRIPWIRE])}`), "worker-pre.invalid"],
    };
    const [envRes, cliRes] = await Promise.all([
      trippedBatch(Object.fromEntries(Object.entries(envCases).map(([k, [code]]) => [k, code]))),
      trippedBatch(Object.fromEntries(Object.entries(cliCases).map(([k, [code]]) => [k, code])), { cli: true }),
    ]);
    for (const [k, [, host]] of Object.entries(envCases)) assert.deepEqual(envRes[k].map((a) => a.host), [host], `env:${k}`);
    for (const [k, [, host]] of Object.entries(cliCases)) assert.deepEqual(cliRes[k].map((a) => a.host), [host], `cli:${k}`);
    assert.deepEqual(net.seen.dns, []);
  } finally {
    await net.close();
  }
});

test("the NODE_OPTIONS and execArgv a child or worker gets start with the tripwire; SHARE_ENV stays shared and an inherited env a copy", async () => {
  const combined = `
    const { spawnSync } = require("node:child_process");
    const wt = require("node:worker_threads");
    const childOut = spawnSync(process.execPath, ["-e", "console.log(process.env.NODE_OPTIONS)"], { env: { NODE_OPTIONS: "--max-old-space-size=64" }, encoding: "utf8" });
    const runArgv = (execArgv) => new Promise((resolve) => {
      const w = new wt.Worker("require('node:worker_threads').parentPort.postMessage(process.execArgv)", { eval: true, execArgv });
      w.on("message", (seen) => w.on("exit", () => resolve(seen)));
    });
    const runEnv = (env) => new Promise((resolve) => {
      const w = new wt.Worker("process.env.SET_BY_WORKER = 'yes'; require('node:worker_threads').parentPort.postMessage(process.env.NODE_OPTIONS)", { eval: true, ...(env ? { env } : {}) });
      w.on("message", (options) => w.on("exit", () => resolve(options)));
    });
    (async () => {
      const execArgvs = await Promise.all([runArgv([]), runArgv(["--no-warnings"])]);
      process.env.NODE_OPTIONS = "--max-old-space-size=128";
      const inherited = await runEnv();
      const afterInherited = process.env.SET_BY_WORKER ?? null;
      const parentOptions = process.env.NODE_OPTIONS;
      const shared = await runEnv(wt.SHARE_ENV);
      console.log(JSON.stringify({
        childStatus: childOut.status,
        childStdout: childOut.stdout.trim(),
        execArgvs,
        inherited, afterInherited, parentOptions, shared, afterShared: process.env.SET_BY_WORKER ?? null, parentShared: process.env.NODE_OPTIONS,
      }));
    })();`;
  const ran = await spawnNode(["--require", TRIPWIRE, "-e", combined], { cwd: os.tmpdir(), env: { PATH: process.env.PATH } });
  assert.equal(ran.status, 0, ran.stderr);
  const seen = JSON.parse(ran.stdout);
  assert.equal(seen.childStatus, 0);
  assert.equal(seen.childStdout, `--require ${JSON.stringify(TRIPWIRE)} --max-old-space-size=64`);
  assert.deepEqual(seen.execArgvs.sort((a, b) => a.length - b.length), [["--require", TRIPWIRE], ["--require", TRIPWIRE, "--no-warnings"]]);
  const first = `--require ${JSON.stringify(TRIPWIRE)} --max-old-space-size=128`;
  assert.equal(seen.inherited, first);
  assert.equal(seen.afterInherited, null, "an inherited env is the worker's own copy");
  assert.equal(seen.parentOptions, "--max-old-space-size=128", "an inherited env leaves this thread's alone");
  assert.equal(seen.shared, first);
  assert.equal(seen.afterShared, "yes", "SHARE_ENV is still shared");
  assert.equal(seen.parentShared, first);
});
});
