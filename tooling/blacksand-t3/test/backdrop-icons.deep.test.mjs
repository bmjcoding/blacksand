// node --test test/: scripts/backdrop-icons.mjs renders in a page with no network, from a clean
// checkout. Deep: it launches Chrome (skipped where there is none).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { findChrome, launchChrome, openOfflineTarget } from "../lib/looks.mjs";

const chromeBinary = process.env.CHROME ?? findChrome();

test("the icon page is offline: a loopback request fails and reaches nothing, a data: image still draws", { skip: !chromeBinary && "no Chrome" }, async () => {
  let received = 0;
  const server = http.createServer((req, res) => {
    received++;
    res.end("reached");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/probe`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-offline-"));
  const chrome = await launchChrome(chromeBinary, profile);
  try {
    const sessionId = await openOfflineTarget(chrome);
    const evaluate = async (expression) => (await chrome.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
    const navigation = await chrome.send("Page.navigate", { url }, sessionId);
    assert.match(navigation.errorText ?? "", /ERR_INTERNET_DISCONNECTED/, "navigating to loopback fails");
    await chrome.send("Page.navigate", { url: "about:blank" }, sessionId);
    const fetched = await evaluate(`fetch(${JSON.stringify(url)}).then(() => "reached", (e) => "failed: " + e.message)`);
    assert.match(fetched, /^failed/, "a fetch from the page fails");
    const image = await evaluate(`new Promise((r) => { const i = new Image(); i.onload = () => r("loaded"); i.onerror = () => r("failed"); i.src = ${JSON.stringify(url + ".png")}; })`);
    assert.equal(image, "failed", "an image from loopback fails");
    const svg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#ff0000"/></svg>').toString("base64")}`;
    const red = await evaluate(`(async () => { const i = new Image(); i.src = ${JSON.stringify(svg)}; await i.decode(); const c = document.createElement("canvas"); c.width = c.height = 4; const x = c.getContext("2d"); x.drawImage(i, 0, 0); return x.getImageData(1, 1, 1, 1).data[0]; })()`);
    assert.equal(red, 255, "a data: image still renders");
    assert.equal(received, 0, "nothing reached the server");
  } finally {
    await chrome.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test("a clean checkout at the given commit renders all seven images", { skip: !chromeBinary && "no Chrome" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-backdrop-checkout-"));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (...args) => spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  for (const [from, to] of [["backdrop-macos-1024.png", "black-macos-1024.png"], ["backdrop-universal-1024.png", "black-universal-1024.png"], ["backdrop-180.png", "t3-black-web-apple-touch-180.png"]]) {
    fs.mkdirSync(path.join(dir, "assets/prod"), { recursive: true });
    fs.copyFileSync(new URL(`../lib/files/${from}`, import.meta.url), path.join(dir, "assets/prod", to));
  }
  git("add", "-A");
  git("commit", "-q", "--no-gpg-sign", "-m", "fixture");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-backdrop-out-"));
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/backdrop-icons.mjs", import.meta.url)), dir, out, git("rev-parse", "HEAD")], { encoding: "utf8", env: { ...process.env, CHROME: chromeBinary }, timeout: 180_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(out).sort(), ["backdrop-180.png", "backdrop-favicon-16.png", "backdrop-favicon-32.png", "backdrop-favicon.ico", "backdrop-macos-1024.png", "backdrop-universal-1024.png", "icon-glow.png"]);
  } finally {
    for (const d of [dir, out]) fs.rmSync(d, { recursive: true, force: true });
  }
});
