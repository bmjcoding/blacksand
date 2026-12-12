// node --test test/: the update's network check (lib/looks.mjs). The new build's
// packaged server runs under the tripwire, verifies CSP, opens screens in Chrome
// when available, and fails the update on any outbound attempt or server failure.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

import { PREFERENCES, bootServer, cdpClient, launchChrome, networkCheck, packagedEgress } from "../lib/looks.mjs";

function fakeSocket() {
  const ws = {
    sent: [],
    send(text) {
      ws.sent.push(JSON.parse(text));
    },
    reply: (message) => ws.onmessage({ data: JSON.stringify(message) }),
    close: () => ws.onclose?.(),
    error: () => ws.onerror?.(),
  };
  return ws;
}

test("a DevTools request answers, times out, or fails when the connection or Chrome goes", async () => {
  const ws = fakeSocket();
  const events = [];
  const cdp = cdpClient(ws, { timeoutMs: 100 });
  cdp.listeners.add((event) => events.push(event.method));
  const answered = cdp.send("Target.getTargets");
  ws.reply({ method: "Target.targetCreated" });
  ws.reply({ id: ws.sent[0].id, result: { targetInfos: [] } });
  assert.deepEqual(await answered, { targetInfos: [] });
  assert.deepEqual(events, ["Target.targetCreated"]);

  await assert.rejects(cdp.send("Page.navigate"), /didn't answer Page.navigate within 0.1 s/);
  assert.equal(cdp.pending.size, 0);

  const waiting = cdp.send("Runtime.evaluate");
  ws.close();
  await assert.rejects(waiting, /connection closed/);
  await assert.rejects(cdp.send("Browser.close"), /connection closed/);

  let exit;
  const gone = new Promise((resolve) => (exit = resolve));
  const other = cdpClient(fakeSocket(), { timeoutMs: 60_000, gone });
  const pending = other.send("Target.getTargets");
  exit();
  await assert.rejects(pending, /Chrome exited/);
  assert.equal(other.pending.size, 0);
});

test("a Chrome that exits before it starts DevTools fails fast", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const fake = path.join(dir, "chrome");
  fs.writeFileSync(fake, "#!/bin/sh\necho 'no devtools here' >&2\nexit 7\n", { mode: 0o755 });
  const started = Date.now();
  await assert.rejects(launchChrome(fake, path.join(dir, "profile")), /Chrome exited \(7\)/);
  assert.ok(Date.now() - started < 5000);
  fs.rmSync(dir, { recursive: true, force: true });
});

const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;

test("booting and stopping a server leaves no timer running", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const entry = path.join(home, "server.cjs");
  fs.writeFileSync(entry, "console.log('pairingUrl: http://localhost:1/pair#token=x'); setInterval(() => {}, 1000);");
  const before = timers();
  const server = await bootServer({ exec: process.execPath, entry, electron: false }, home);
  assert.equal(server.pairingUrl, "http://127.0.0.1:1/pair#token=x");
  await server.stop();
  assert.equal(timers(), before);

  fs.writeFileSync(entry, "process.exit(5)");
  await assert.rejects(bootServer({ exec: process.execPath, entry, electron: false }, home), /server exited with 5/);
  assert.equal(timers(), before);
  fs.rmSync(home, { recursive: true, force: true });
});

test("the preview's theme is one upstream accepts, set explicitly", () => {
  const store = new Map();
  const localStorage = { setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k), getItem: (k) => store.get(k) ?? null };
  assert.equal(vm.runInNewContext(PREFERENCES, { localStorage }), true);
  assert.ok(["light", "dark", "system"].includes(store.get("t3code:theme")));
  assert.equal(store.get("t3code:theme-appearance-mode"), "dark");
  assert.equal(store.get("t3code:theme-follow-system"), "false");
});

/** A stand-in HTTP server: listens on loopback, serves CSP, tries `host` (if any), and prints its pairing URL. */
function server(host, { csp = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const entry = path.join(dir, "server.cjs");
  const attempt = host ? `require("node:net").connect(443, ${JSON.stringify(host)}).on("error", () => {});` : "";
  const html = csp ? '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'">' : "<html></html>";
  fs.writeFileSync(
    entry,
    `const http = require("node:http");
${attempt}
const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(${JSON.stringify(html)}); });
srv.listen(0, "127.0.0.1", () => console.log("pairingUrl: http://127.0.0.1:" + srv.address().port + "/pair#token=x"));
`,
  );
  return { exec: process.execPath, entry, electron: false };
}

test("the new build's outbound attempts are read and fail the update, though Chrome failed", async () => {
  const check = await networkCheck(server("phone-home.example.org"), { chromeBinary: "/usr/bin/false", observeMs: 50 });
  assert.deepEqual(check.attempts.map((a) => `${a.kind} ${a.host}:${a.port}`), ["connect phone-home.example.org:443"]);
  assert.match(packagedEgress(check), /packaged server tried to reach the network while its screens were open: phone-home\.example\.org:443 \(connect\)\..*Nothing was installed/);
});

function browser(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const binary = path.join(dir, "chrome");
  const log = path.join(dir, "cdp.log");
  fs.writeFileSync(
    binary,
    `#!${process.execPath}
const crypto = require("node:crypto"), fs = require("node:fs"), http = require("node:http");
const MODE = ${JSON.stringify(mode)}, LOG = ${JSON.stringify(log)};
const server = http.createServer();
server.on("upgrade", (req, socket) => {
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  const send = (message) => {
    const data = Buffer.from(JSON.stringify(message));
    socket.write(Buffer.concat([data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]), data]));
  };
  const value = (expression) =>
    expression.includes("readyState") ? MODE !== "unloaded"
    : expression.includes("/pair") ? MODE !== "unpaired"
    : expression.includes("#root") ? MODE !== "blank"
    : true;
  const answer = ({ id, method, params }) => {
    if (method === "Page.navigate") fs.appendFileSync(LOG, "navigate " + new URL(params.url).pathname + "\\n");
    const result = method === "Target.createTarget" ? { targetId: "t" } : method === "Target.attachToTarget" ? { sessionId: "s" } : method === "Runtime.evaluate" ? { result: { value: value(params.expression) } } : {};
    send({ id, result });
    if (method === "Browser.close") setTimeout(() => process.exit(0), 10);
  };
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      let length = buffer[1] & 127, at = 2;
      if (length === 126) [length, at] = [buffer.length >= 4 ? buffer.readUInt16BE(2) : Infinity, 4];
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4);
      const data = Buffer.from(buffer.subarray(at + 4, at + 4 + length)).map((byte, i) => byte ^ mask[i % 4]);
      const opcode = buffer[0] & 15;
      buffer = buffer.subarray(at + 4 + length);
      if (opcode === 1) answer(JSON.parse(data.toString()));
    }
  });
  socket.on("error", () => {});
});
server.listen(0, "127.0.0.1", () => process.stderr.write("DevTools listening on ws://127.0.0.1:" + server.address().port + "/devtools/browser/x\\n"));
`,
    { mode: 0o755 },
  );
  return { binary, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
}

const QUICK = { start: 10_000, pair: 300, load: 300, render: 300, settle: 10, hover: 10 };

test("a quiet new build passes once CSP is verified and every screen has opened", async () => {
  const chrome = browser("ok");
  const check = await networkCheck(server(null), { chromeBinary: chrome.binary, waits: QUICK, observeMs: 50 });
  assert.deepEqual(check, { attempts: [], completed: true, failure: null });
  assert.equal(packagedEgress(check), null);
  assert.deepEqual(chrome.calls(), ["navigate /pair", "navigate /", "navigate /settings/appearance", "navigate /settings/general"]);
});

test("a check that couldn't run fails the update: no server, missing CSP, bad browser, no page/pairing/render", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const silent = path.join(dir, "silent.cjs");
  fs.writeFileSync(silent, "setInterval(() => {}, 1000);");
  const cases = [
    ["a server that won't start", { exec: process.execPath, entry: path.join(dir, "missing.cjs"), electron: false }, browser("ok").binary, {}, /server exited with 1/],
    ["a server missing CSP", server(null, { csp: false }), browser("ok").binary, {}, /missing the blacksand CSP/],
    ["a browser that fails", server(null), "/usr/bin/false", {}, /Chrome exited \(1\)/],
    ["a server that never pairs", { exec: process.execPath, entry: silent, electron: false }, browser("ok").binary, { start: 200 }, /server printed no pairing URL in 0\.2 s/],
    ["a page that doesn't load", server(null), browser("unloaded").binary, {}, /^\/pair didn't load$/],
    ["a browser that never pairs", server(null), browser("unpaired").binary, {}, /pairing didn't finish/],
    ["a screen that isn't ready", server(null), browser("blank").binary, {}, /^\/ didn't render$/],
  ];
  const checks = await Promise.all(cases.map(([, app, chromeBinary, waits]) => networkCheck(app, { chromeBinary, waits: { ...QUICK, ...waits }, observeMs: 50 })));
  for (const [i, [label, , , , why]] of cases.entries()) {
    const check = checks[i];
    assert.equal(check.completed, false, label);
    assert.deepEqual(check.attempts, [], label);
    assert.match(check.failure, why, label);
    assert.match(packagedEgress(check), /^the network check couldn't run: .+\. Nothing was installed\.$/, label);
  }
  assert.match(packagedEgress({ attempts: [] }), /couldn't run: it didn't finish/);
  assert.match(packagedEgress(undefined), /couldn't run/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("without Chrome the packaged server tripwire and CSP check still run and catch egress", async () => {
  const bad = await networkCheck(server("phone-home.example.org"), { chromeBinary: null, observeMs: 50 });
  assert.equal(bad.completed, true);
  assert.deepEqual(bad.attempts.map((a) => a.host), ["phone-home.example.org"]);
  assert.match(packagedEgress(bad), /phone-home\.example\.org:443/);

  const good = await networkCheck(server(null), { chromeBinary: null, observeMs: 50 });
  assert.deepEqual(good, { attempts: [], completed: true, failure: null });
  assert.equal(packagedEgress(good), null);
});

test("a new build whose server won't start is still checked for what it tried", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const entry = path.join(dir, "server.cjs");
  fs.writeFileSync(entry, 'require("node:net").connect(443, "early.example.org").on("error", () => {}); setTimeout(() => process.exit(3), 200);');
  const check = await networkCheck({ exec: process.execPath, entry, electron: false }, { chromeBinary: "/usr/bin/false", observeMs: 50 });
  assert.deepEqual(check.attempts.map((a) => a.host), ["early.example.org"]);
  assert.equal(check.completed, false);
  assert.match(packagedEgress(check), /tried to reach the network while its screens were open: early\.example\.org:443/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an update runs the network check on the staged build and fails on its attempts, before staging or installing", () => {
  const t3 = fs.readFileSync(path.join(import.meta.dirname, "..", "bin", "t3"), "utf8");
  assert.match(
    t3,
    /progress\("checking the app for network calls"\);\n\s*const egress = packagedEgress\(await networkCheck\(platform\.serverOf\(staged\)\)\);\n\s*if \(egress\) throw new Error\(egress\);\n\s*progress\(stageOnly\(\) \? "staging" : "installing"\);/,
  );
});
