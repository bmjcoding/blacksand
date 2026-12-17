// Deep tier: additional fake-Chrome and server-timeout failure modes for lib/looks.mjs (moved from build-looks.test.mjs to
// stay within the fast-tier wall/CPU budget; build-looks.test.mjs keeps the happy path, server crash, missing CSP, Chrome exit,
// and fake-Chrome page-load failure).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { networkCheck, packagedEgress } from "../lib/looks.mjs";

function server() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const entry = path.join(dir, "server.cjs");
  const html = '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'">';
  fs.writeFileSync(
    entry,
    `const http = require("node:http");
const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(${JSON.stringify(html)}); });
srv.listen(0, "127.0.0.1", () => console.log("pairingUrl: http://127.0.0.1:" + srv.address().port + "/pair#token=x"));
`,
  );
  return { exec: process.execPath, entry, electron: false };
}

function browser(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const binary = path.join(dir, "chrome");
  fs.writeFileSync(
    binary,
    `#!${process.execPath}
const crypto = require("node:crypto"), http = require("node:http");
const MODE = ${JSON.stringify(mode)};
const server = http.createServer();
server.on("upgrade", (req, socket) => {
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  const send = (message) => {
    const data = Buffer.from(JSON.stringify(message));
    socket.write(Buffer.concat([data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]), data]));
  };
  const value = (expression) =>
    expression.includes("readyState") ? true
    : expression.includes("/pair") ? MODE !== "unpaired"
    : expression.includes("#root") ? MODE !== "blank"
    : true;
  const answer = ({ id, method, params }) => {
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
  return binary;
}

const QUICK = { start: 10_000, pair: 50, load: 50, render: 50, settle: 0, hover: 0 };

test("networkCheck timeout failure modes: silent server, unpaired browser, blank render", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-build-looks-"));
  const silent = path.join(dir, "silent.cjs");
  fs.writeFileSync(silent, "setInterval(() => {}, 1000);");
  const cases = [
    ["a server that never pairs", { exec: process.execPath, entry: silent, electron: false }, "/usr/bin/false", { start: 80 }, /server printed no pairing URL in 0\.08 s/],
    ["a browser that never pairs", server(), browser("unpaired"), {}, /pairing didn't finish/],
    ["a screen that isn't ready", server(), browser("blank"), {}, /^\/ didn't render$/],
  ];
  const checks = await Promise.all(cases.map(([, app, chromeBinary, waits]) => networkCheck(app, { chromeBinary, waits: { ...QUICK, ...waits }, observeMs: 10 })));
  for (const [i, [label, , , , why]] of cases.entries()) {
    const check = checks[i];
    assert.equal(check.completed, false, label);
    assert.deepEqual(check.attempts, [], label);
    assert.match(check.failure, why, label);
    assert.match(packagedEgress(check), /^the network check couldn't run: .+\. Nothing was installed\.$/, label);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an early server exit after serving CSP fails the packaged observation", async (t) => {
  const app = server();
  t.after(() => fs.rmSync(path.dirname(app.entry), { recursive: true, force: true }));
  fs.appendFileSync(app.entry, 'srv.on("request", () => setTimeout(() => process.exit(7), 50));\n');
  const check = await networkCheck(app, { chromeBinary: null, observeMs: 5000 });
  assert.equal(check.completed, false);
  assert.match(check.failure, /server exited with 7/);
});
