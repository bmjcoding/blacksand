// node --test test/: the update's network check (lib/looks.mjs). The new build's
// packaged server runs under the tripwire while Chrome opens its screens, and any
// outbound attempt it makes fails the update even when Chrome couldn't open them.
// A check that couldn't run (no server, no browser, no pairing, a screen that didn't
// render or had nothing to hover) fails it too; only a machine without Chrome skips it.
// No DevTools request can wait forever, a server's start and stop leave no timers
// behind, and the preview's theme is one upstream accepts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

import { PREFERENCES, bootServer, cdpClient, launchChrome, networkCheck, packagedEgress } from "../lib/looks.mjs";

/** A stand-in WebSocket: records what's sent; `reply`, `close` and `error` drive it. */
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

  // One that dies at once is reported, with its timers cleared too.
  fs.writeFileSync(entry, "process.exit(5)");
  await assert.rejects(bootServer({ exec: process.execPath, entry, electron: false }, home), /server exited with 5/);
  assert.equal(timers(), before);
  fs.rmSync(home, { recursive: true, force: true });
});

test("the preview's theme is one upstream accepts, set explicitly", () => {
  const store = new Map();
  const localStorage = { setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k), getItem: (k) => store.get(k) ?? null };
  assert.equal(vm.runInNewContext(PREFERENCES, { localStorage }), true);
  // apps/web/src/hooks/useTheme.ts: light, dark, system or a defined theme's id; and an explicit appearance mode.
  assert.ok(["light", "dark", "system"].includes(store.get("t3code:theme")));
  assert.equal(store.get("t3code:theme-appearance-mode"), "dark");
  assert.equal(store.get("t3code:theme-follow-system"), "false");
});

/** A stand-in server: tries `host` (if any) through the tripwire, then prints its pairing URL and waits. */
function server(host) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const entry = path.join(dir, "server.cjs");
  const attempt = host ? `require("node:net").connect(443, ${JSON.stringify(host)}).on("error", () => {});` : "";
  fs.writeFileSync(entry, `${attempt}\nconsole.log("pairingUrl: http://localhost:1/pair#token=x");\nsetInterval(() => {}, 1000);`);
  return { exec: process.execPath, entry, electron: false };
}

test("the new build's outbound attempts are read and fail the update, though Chrome failed", async () => {
  const check = await networkCheck(server("phone-home.example.org"), { chromeBinary: "/usr/bin/false" });
  assert.deepEqual(check.attempts.map((a) => `${a.kind} ${a.host}:${a.port}`), ["connect phone-home.example.org:443"]);
  assert.match(packagedEgress(check), /packaged server tried to reach the network while its screens were open: phone-home\.example\.org:443 \(connect\)\..*Nothing was installed/);
});

/**
 * A stand-in Chrome: prints its DevTools URL and answers the protocol over a
 * WebSocket, logging each navigation and hover to `log`. `mode`: "unloaded" (no
 * page finishes loading), "unpaired" (the
 * pairing page never moves on), "blank" (screens never render), "nohover" (no
 * version stamp), anything else (all is well).
 */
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
    : expression.includes("getBoundingClientRect") ? (MODE === "nohover" ? null : { x: 1, y: 1 })
    : true;
  const answer = ({ id, method, params }) => {
    if (method === "Page.navigate") fs.appendFileSync(LOG, "navigate " + new URL(params.url).pathname + "\\n");
    if (method === "Input.dispatchMouseEvent") fs.appendFileSync(LOG, "hover\\n");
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

/** Short enough for a test, long enough for the stand-ins. */
const QUICK = { start: 10_000, pair: 300, load: 300, render: 300, settle: 10, hover: 10 };

test("a quiet new build passes once it has paired and every screen has opened, the version card hovered", async () => {
  const chrome = browser("ok");
  const check = await networkCheck(server(null), { chromeBinary: chrome.binary, waits: QUICK });
  assert.deepEqual(check, { attempts: [], completed: true, failure: null });
  assert.equal(packagedEgress(check), null);
  assert.deepEqual(chrome.calls(), ["navigate /pair", "navigate /", "hover", "navigate /settings/appearance", "navigate /settings/general"]);
});

test("a check that couldn't run fails the update: no server, no browser, no page or pairing, a screen not ready, nothing to hover", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const silent = path.join(dir, "silent.cjs");
  fs.writeFileSync(silent, "setInterval(() => {}, 1000);");
  const cases = [
    ["a server that won't start", { exec: process.execPath, entry: path.join(dir, "missing.cjs"), electron: false }, browser("ok").binary, {}, /server exited with 1/],
    ["a browser that fails", server(null), "/usr/bin/false", {}, /Chrome exited \(1\)/],
    ["a server that never pairs", { exec: process.execPath, entry: silent, electron: false }, browser("ok").binary, { start: 200 }, /server printed no pairing URL in 0\.2 s/],
    ["a page that doesn't load", server(null), browser("unloaded").binary, {}, /^\/pair didn't load$/],
    ["a browser that never pairs", server(null), browser("unpaired").binary, {}, /pairing didn't finish/],
    ["a screen that isn't ready", server(null), browser("blank").binary, {}, /^\/ didn't render$/],
    ["a missing hover target", server(null), browser("nohover").binary, {}, /^\/ has no \.t3b-version-stamp to hover$/],
  ];
  const checks = await Promise.all(cases.map(([, app, chromeBinary, waits]) => networkCheck(app, { chromeBinary, waits: { ...QUICK, ...waits } })));
  for (const [i, [label, , , , why]] of cases.entries()) {
    const check = checks[i];
    assert.equal(check.completed, false, label);
    assert.deepEqual(check.attempts, [], label);
    assert.match(check.failure, why, label);
    assert.match(packagedEgress(check), /^the network check couldn't run: .+\. Nothing was installed\.$/, label);
  }
  // A result that says nothing of having finished doesn't pass either.
  assert.match(packagedEgress({ attempts: [] }), /couldn't run: it didn't finish/);
  assert.match(packagedEgress(undefined), /couldn't run/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("without Chrome the check is skipped, says so loudly, and doesn't hold the update", async () => {
  const said = [];
  const print = console.log;
  console.log = (line) => said.push(line);
  try {
    const check = await networkCheck(server("phone-home.example.org"), { chromeBinary: null });
    assert.deepEqual(check, { attempts: [], completed: false, failure: null, skipped: "no Chrome" });
    assert.equal(packagedEgress(check), null);
  } finally {
    console.log = print;
  }
  assert.ok(said.some((line) => /network check SKIPPED: no Chrome or Chromium found/.test(line)), said.join("\n"));
});

test("a new build whose server won't start is still checked for what it tried", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const entry = path.join(dir, "server.cjs");
  fs.writeFileSync(entry, 'require("node:net").connect(443, "early.example.org").on("error", () => {}); setTimeout(() => process.exit(3), 200);');
  const check = await networkCheck({ exec: process.execPath, entry, electron: false }, { chromeBinary: "/usr/bin/false" });
  assert.deepEqual(check.attempts.map((a) => a.host), ["early.example.org"]);
  assert.equal(check.completed, false);
  // Its attempt is what the update reports, ahead of the check not finishing.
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
