// The update's network check: the new build's packaged server boots on its own
// (no network, an empty profile, the tripwire loaded), headless Chrome pairs
// with it and opens the app's screens, and what the tripwire saw it try is read
// once it has stopped. An outbound attempt fails the update (packagedEgress, in
// bin/t3), even when Chrome couldn't open a screen; so does a check that couldn't
// run, short of a machine with no Chrome at all. Chrome is driven over the
// DevTools protocol, so nothing needs installing; lib/preview.mjs shares the
// server and browser helpers. Every DevTools request has a deadline and fails
// the moment Chrome goes away, and the server and browser are stopped within
// bounded time, so a hung Chrome can't hold an update (and its lock) open.

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { readAttempts } from "./smoke.mjs";
import { ROOT, freePort, log, sleep, sleepUnless } from "./util.mjs";

const TRIPWIRE = path.join(ROOT, "lib", "files", "tripwire.cjs");
const VIEWPORT = { width: 1280, height: 820 };
/** How long one DevTools request, a server's or Chrome's start, and a stop may take. */
const CDP_TIMEOUT_MS = 30_000;
const SERVER_START_MS = 90_000;
const STOP_MS = 5_000;
/**
 * How long the network check waits: for the server's pairing URL (start),
 * pairing, a page to load and render; then on each screen, and after a hover.
 */
const WAITS = { start: SERVER_START_MS, pair: 30_000, load: 15_000, render: 20_000, settle: 1000, hover: 600 };
const DEFAULT_OBSERVE_MS = Number(process.env.BLACKSAND_T3_OBSERVE_MS ?? 8_000);

/** Settles when `child` has exited (by code or signal) or failed to start. */
const exitOf = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", resolve);
    child.once("error", resolve);
  });

/** SIGTERM (or straight to SIGKILL with `force`), then SIGKILL; waits at most twice STOP_MS. */
async function stopProcess(child, exited, { force = false } = {}) {
  const done = () => child.exitCode !== null || child.signalCode !== null;
  if (done()) return;
  if (!force) {
    child.kill("SIGTERM");
    await sleepUnless(STOP_MS, exited);
    if (done()) return;
  }
  child.kill("SIGKILL");
  await sleepUnless(STOP_MS, exited);
}

/** Rejects with `message` after `ms` unless cancelled; `cancel` clears the timer. */
function deadline(ms, message) {
  let timer;
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/**
 * The pages the network check opens, each for a few seconds. `hover`: a selector
 * to point at once it's open (the version stamp's card loads on hover).
 */
export const SCREENS = [
  { path: "/" },
  { path: "/settings/appearance" },
  { path: "/settings/general" },
];

/** The browser the network check and the preview use, or null. */
export function findChrome() {
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
  for (const candidate of candidates) {
    if (candidate.startsWith("/")) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      const found = childProcess.spawnSync("/bin/sh", ["-c", `command -v ${candidate}`], { encoding: "utf8" }).stdout?.trim();
      if (found) return found;
    }
  }
  return null;
}

/**
 * Boots an app's server like the smoke test does; resolves once it prints its
 * pairing URL. By default it gets an empty profile and opens an empty folder
 * named "project". `baseDir`: a profile to use instead (then no folder opens).
 * `env`: added to the environment. `preload`: more modules to --require.
 * `wrap(command, args)`: runs it inside something, returning [command, args]
 * (the preview's sandbox). `startMs`: how long it may take to print the URL.
 */
export async function bootServer({ exec, entry, electron }, home, { baseDir = null, env = {}, preload = [], wrap = null, startMs = SERVER_START_MS } = {}) {
  const port = await freePort();
  const tripLog = path.join(home, "tripwire.jsonl");
  // Both sides open a folder of the same name, so the project's name and badge match.
  const workspace = baseDir ? null : path.join(home, "project");
  if (workspace) fs.mkdirSync(workspace, { recursive: true });
  const args = [...[TRIPWIRE, ...preload].flatMap((module) => ["--require", module]), entry, "--base-dir", baseDir ?? path.join(home, "t3"), "--port", String(port), "--no-browser", "--mode", "web", ...(workspace ? [workspace] : [])];
  const [command, commandArgs] = wrap ? wrap(exec, args) : [exec, args];
  const child = childProcess.spawn(command, commandArgs, {
    cwd: home,
    env: {
      HOME: home,
      USER: process.env.USER ?? "",
      TMPDIR: os.tmpdir(),
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      BLACKSAND_T3_TRIPWIRE_LOG: tripLog,
      ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = exitOf(child);
  let output = "";
  const pairing = new Promise((resolve, reject) => {
    const scan = (chunk) => {
      output = (output + chunk).slice(-20_000);
      const url = /pairingUrl:\s*(\S+)/.exec(output)?.[1];
      if (url) resolve(url.replace("localhost", "127.0.0.1"));
    };
    child.stdout.on("data", scan);
    child.stderr.on("data", scan);
    exited.then(() => {
      const how = child.signalCode ? `was killed by ${child.signalCode}` : `exited with ${child.exitCode}`;
      reject(new Error(`server ${how}: ${output.trim().split("\n").slice(-3).join(" ")}`));
    });
  });
  const timeout = deadline(startMs, `server printed no pairing URL in ${startMs / 1000} s`);
  const stop = () => stopProcess(child, exited);
  try {
    return { pairingUrl: await Promise.race([pairing, timeout.promise]), stop, tripLog };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    timeout.cancel();
  }
}

/**
 * A DevTools protocol client over `ws` (a WebSocket, or anything with send and
 * the on* handlers): `send(method, params, sessionId)` rejects after
 * `timeoutMs`, and every pending request rejects as soon as the socket closes or
 * errors or `gone` (say, Chrome exiting) settles. `listeners` hear events.
 */
export function cdpClient(ws, { timeoutMs = CDP_TIMEOUT_MS, gone = null } = {}) {
  let nextId = 0;
  let failure = null;
  const pending = new Map();
  const listeners = new Set();
  const fail = (error) => {
    failure ??= error;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(failure);
    }
    pending.clear();
  };
  ws.onmessage = (message) => {
    let data;
    try {
      data = JSON.parse(message.data);
    } catch {
      return;
    }
    const waiting = data.id !== undefined ? pending.get(data.id) : undefined;
    if (!waiting) {
      for (const listener of listeners) listener(data);
      return;
    }
    pending.delete(data.id);
    clearTimeout(waiting.timer);
    if (data.error) waiting.reject(new Error(data.error.message));
    else waiting.resolve(data.result);
  };
  ws.onclose = () => fail(new Error("Chrome's DevTools connection closed"));
  ws.onerror = () => fail(new Error("Chrome's DevTools connection failed"));
  gone?.then(() => fail(new Error("Chrome exited")));
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome didn't answer ${method} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  return { send, listeners, fail, pending };
}

/** The DevTools WebSocket URL Chrome prints on stderr; rejects if it exits or takes over `ms`. */
function devtoolsUrl(child, exited, ms) {
  return new Promise((resolve, reject) => {
    let err = "";
    const timer = setTimeout(() => finish(new Error("Chrome didn't start")), ms);
    const scan = (chunk) => {
      err = (err + chunk).slice(-20_000);
      const url = /DevTools listening on (ws:\/\/\S+)/.exec(err)?.[1];
      if (url) finish(null, url);
    };
    function finish(error, url) {
      clearTimeout(timer);
      child.stderr.off("data", scan);
      // Keep draining stderr so Chrome never blocks writing to it.
      child.stderr.resume();
      if (error) reject(error);
      else resolve(url);
    }
    child.stderr.on("data", scan);
    exited.then(() => finish(new Error(`Chrome exited (${child.signalCode ?? child.exitCode})`)));
  });
}

/** Resolves once `ws` is open; rejects on its error or after `ms`. */
function opened(ws, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("couldn't connect to Chrome")), ms);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("couldn't connect to Chrome"));
    };
  });
}

/**
 * Chrome with the DevTools protocol over a WebSocket: headless, or with
 * `window` (extra flags) a window of its own. `exited` settles when it quits;
 * `close()` quits it (killing it if need be) within bounded time.
 */
/**
 * A new page in `chrome`, with no network: for rendering from data: and file: URLs only
 * (scripts/backdrop-icons.mjs). Offline before anything runs in it, so a request it makes,
 * loopback included, fails. Returns its session id. The screenshots don't use it: they load
 * the app's own server.
 */
export async function openOfflineTarget(chrome) {
  const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true });
  await chrome.send("Network.enable", {}, sessionId);
  await chrome.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId);
  return sessionId;
}

export async function launchChrome(binary, profile, { window = null } = {}) {
  const child = childProcess.spawn(
    binary,
    [
      ...(window ?? ["--headless=new"]),
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-domain-reliability",
      "--disable-sync",
      "--disable-features=OptimizationHints,MediaRouter,Translate",
      "--metrics-recording-only",
      "--no-pings",
      ...(window ? [] : ["--hide-scrollbars"]),
      "--force-color-profile=srgb",
      ...(window ? [] : ["about:blank"]),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const exited = exitOf(child);
  let ws = null;
  try {
    ws = new WebSocket(await devtoolsUrl(child, exited, CDP_TIMEOUT_MS));
    await opened(ws, CDP_TIMEOUT_MS);
  } catch (error) {
    ws?.close();
    await stopProcess(child, exited, { force: true });
    throw error;
  }
  const { send, listeners } = cdpClient(ws, { gone: exited });
  const close = async () => {
    // Asked nicely first, but never waited on for long.
    await Promise.race([send("Browser.close").catch(() => {}), sleepUnless(STOP_MS, exited)]);
    ws.close();
    await stopProcess(child, exited, { force: true });
  };
  return { send, listeners, close, exited };
}

/** A tab: navigate, wait, hover. */
async function openTab(chrome) {
  const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => chrome.send(method, params, sessionId);
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) =>
    (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.value;
  const waitFor = async (expression, ms = 15_000) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(250)) {
      if (await evaluate(expression).catch(() => false)) return true;
    }
    return false;
  };
  return {
    waitFor,
    async goto(url, ms) {
      await send("Page.navigate", { url });
      if (!(await waitFor("document.readyState === 'complete'", ms))) throw new Error(`${new URL(url).pathname} didn't load`);
    },
    async hover(selector) {
      const point = await evaluate(
        `(() => { const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return r && r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`,
      );
      if (!point) return false;
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      return true;
    },
    close: () => chrome.send("Target.closeTarget", { targetId }),
  };
}

/**
 * The theme the preview uses, set before the app reads it:
 * the default theme (Ink) in dark, picked explicitly so it doesn't follow the
 * system. Upstream accepts only light, dark, system or a defined theme's id
 * (apps/web/src/hooks/useTheme.ts); anything else falls back to its default.
 */
export const PREFERENCES = `(() => {
  localStorage.setItem("t3code:theme", "dark");
  localStorage.setItem("t3code:theme-follow-system", "false");
  localStorage.setItem("t3code:theme-appearance-mode", "dark");
  localStorage.removeItem("t3code:theme-halves:v1");
  return true;
})()`;

/** Pairs with the server and opens every screen, hovering where asked; throws unless each did. */
async function openScreens(chrome, server, waits) {
  const tab = await openTab(chrome);
  try {
    const origin = new URL(server.pairingUrl).origin;
    await tab.goto(server.pairingUrl, waits.load);
    if (!(await tab.waitFor("!location.pathname.startsWith('/pair')", waits.pair))) throw new Error("pairing didn't finish");
    for (const screen of SCREENS) {
      await tab.goto(origin + screen.path, waits.load);
      // The app renders after its connection settles; give it a moment to do what it does.
      if (!(await tab.waitFor("document.querySelector('#root')?.childElementCount > 0", waits.render))) throw new Error(`${screen.path} didn't render`);
      await sleep(waits.settle);
      if (screen.hover) {
        if (!(await tab.hover(screen.hover))) throw new Error(`${screen.path} has no ${screen.hover} to hover`);
        await sleep(waits.hover);
      }
    }
  } finally {
    await tab.close().catch(() => {});
  }
}

/**
 * Runs the unified zero-egress network check on `app` (the packaged server):
 * boots the packaged server with tripwire.cjs and an empty profile, verifies
 * GET / serves the blacksand CSP, opens SCREENS in headless Chrome when
 * available, and ensures the server was watched for at least `observeMs`
 * (default 8 s locally, override via BLACKSAND_T3_OBSERVE_MS=20000 in CI).
 */
export async function networkCheck(app, { chromeBinary = findChrome(), waits = {}, observeMs = DEFAULT_OBSERVE_MS } = {}) {
  waits = { ...WAITS, ...waits };
  log(`network check: booting the packaged server with tripwire (${observeMs / 1000} s window${chromeBinary ? ", Chrome" : ", server-only"})`);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-network-check-"));
  const home = path.join(scratch, "server");
  fs.mkdirSync(home);
  let server = null;
  let chrome = null;
  let completed = false;
  let failure = null;
  const startedAt = Date.now();
  try {
    server = await bootServer(app, home, { startMs: waits.start });
    const origin = new URL(server.pairingUrl).origin;
    const res = await fetch(`${origin}/`, { signal: AbortSignal.timeout(5_000) });
    const cspHeader = res.headers.get("content-security-policy") ?? "";
    const html = res.ok ? await res.text() : "";
    if (!cspHeader && !html.includes('http-equiv="Content-Security-Policy"')) {
      throw new Error("packaged server index.html is missing the blacksand CSP");
    }
    if (chromeBinary) {
      chrome = await launchChrome(chromeBinary, path.join(scratch, "chrome"));
      await openScreens(chrome, server, waits);
      log(`network check: all ${SCREENS.length} screens opened`);
    }
    const remaining = observeMs - (Date.now() - startedAt);
    if (remaining > 0) await sleep(remaining);
    completed = true;
  } catch (error) {
    failure = error?.message || String(error);
    log(`network check couldn't run: ${failure}`);
  } finally {
    await chrome?.close();
    await server?.stop();
  }
  const attempts = readAttempts(path.join(home, "tripwire.jsonl"));
  fs.rmSync(scratch, { recursive: true, force: true });
  return { attempts, completed, failure };
}

/** Attempts as "host:port (kind)", each once. */
export const describeAttempts = (attempts) => [...new Set(attempts.map((a) => `${a.host}${a.port ? `:${a.port}` : ""} (${a.kind})`))].join(", ");

/**
 * Why the new build mustn't be installed, from networkCheck's result: its
 * packaged server tried to leave the machine, or the check couldn't run. Null
 * when it ran clean, or was skipped for want of Chrome (docs/building/pipeline.md#limits).
 */
export function packagedEgress(check) {
  const attempts = check?.attempts ?? [];
  if (attempts.length) {
    return (
      `the new build's packaged server tried to reach the network while its screens were open: ${describeAttempts(attempts)}. ` +
      "No harness credentials are visible to it, so this is T3's own traffic. Nothing was installed; add a strip rule for it in lib/rules.mjs."
    );
  }
  if (check?.skipped === "no Chrome" || check?.completed === true) return null;
  return `the network check couldn't run: ${check?.failure ?? "it didn't finish"}. Nothing was installed.`;
}
