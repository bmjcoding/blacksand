// The listeners and planes after round 1 of review (items 1, 7, 11, 12, 23, 26, 35 and the low-space ruling), on real sockets.
// Breaks if: a kill is refused while the record sink fails; the owner check reflects a gateway secret, double-runs or works
// while disabled or expired; a management socket is ever wider than 0660; an off route is refused without a charge; refusal
// counters stay zero; requests plus tunnels pass the per-run connection cap; low space goes unreported.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { SHARED_LEAF, testRoot } from "./test-root.ts";
import { afterEach, test } from "node:test";

import { protectedAddresses } from "../src/connect.ts";
import { realSystem } from "../src/listen.ts";
import { RecordsUnavailable } from "../src/records.ts";
import { openState } from "../src/state.ts";
import { ERASURE, OPENAI_CLIENT, OPENAI_ISSUER, codexAuthJson } from "./stub-vendor.ts";
import { HOOK_TOKEN, MCP_TOKEN, messagesStream, startStack, type Stack } from "./stack.ts";
import { startPaths, type Paths } from "./paths.ts";

let stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.map((s) => s.close()));
  stacks = [];
});
const start = async (o: Parameters<typeof startStack>[0]): Promise<Stack> => {
  const s = await startStack(o);
  stacks.push(s);
  return s;
};

/** Adds an OpenAI provider whose owner check (`codex-usage`, no local path) is enabled in this qualification deployment. */
const codexOwner = (p: Record<string, any>, port: number): void => {
      p.network.destinations.push({ host: "chatgpt.com", port }, { host: "auth.openai.com", port });
      const transport = { host: { source: "authority", reason: "pinned destination" }, "accept-encoding": { source: "identity", reason: "scannable reply" } };
      p.providers.openai = {
        acknowledgement: { mode: "chatgpt-cli-import-refresh-substitution", record: "owner-2026-12-12" },
        credentials: [{ label: "main", kind: "chatgpt" }], models: ["demo-codex"], quotaCheck: { enabled: true, operation: "codex-usage" },
        refresh: { issuer: OPENAI_ISSUER, clientId: OPENAI_CLIENT, url: `https://auth.openai.com:${port}/oauth/token`, encoding: "json", leadSeconds: 300, timeoutMs: 5000, responseBytes: 65536, add: { ...transport, "content-length": { source: "bodyBytes", reason: "checked serialization" }, "content-type": { source: "constant", value: "application/json", reason: "encoding" } } },
        routes: {
          "codex-responses": { route: "qualify", class: "subscription", client: "codex", method: "POST", path: "/openai/v1/responses", url: `https://chatgpt.com:${port}/backend-api/codex/responses`, requestBytes: 1048576, responseBytes: 8388608, pass: ["content-type"], betas: [], return: ["content-type"], qualified: null, add: { authorization: { source: "grantBearer", reason: "subscription authentication" }, ...transport, "content-length": { source: "bodyBytes", reason: "checked serialization" } } },
          "codex-usage": { route: "qualify", class: "subscription", client: "codex", method: "GET", path: null, url: `https://chatgpt.com:${port}/backend-api/wham/usage`, requestBytes: 1, responseBytes: 65536, pass: [], betas: [], return: ["content-type"], qualified: null, add: { authorization: { source: "grantBearer", reason: "subscription authentication" }, ...transport } },
        },
      };
    };

test("a kill works while the record sink is failing: in force, work cut, durability not claimed", async () => {
  let release: (() => void) | null = null;
  const s = await start({
    handler: (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: {"type":"message_start","message":{"model":"demo-model","usage":{"input_tokens":1}}}\n\n`);
      release = () => res.end();
    },
    logins: 1,
  });
  const run = await s.admit();
  const open = s.messages(run.runKey);
  while (!release) await new Promise((r) => setTimeout(r, 5));
  const records = s.gateway.gw.records;
  Object.defineProperty(records, "healthy", { get: () => false, configurable: true });
  records.append = () => {
    throw new RecordsUnavailable("injected");
  };
  const killed = await s.control("POST", `/control/v1/runs/${run.runId}/kill`);
  assert.equal(killed.status, 503, "the kill could not be recorded, so it does not claim durability");
  assert.equal(s.gateway.gw.journal.isRunKilled("lab", run.runId), true, "but it is journaled and in force");
  const cut = await open;
  assert.ok(!cut.body.includes("message_stop"));
  (release as () => void)();
});

test("an off route is charged and its first refusal recorded; refusal counters count", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res), mutate: (p) => {
    p.providers.anthropic.routes.messages.route = "off";
    delete p.providers.anthropic.routes.messages.fixtures;
  }, logins: 1 });
  const run = await s.admit({ operations: ["messages"] });
  const r = await s.messages(run.runKey);
  assert.equal(r.headers["x-blacksand-refusal"], "policy_denied");
  const live = s.gateway.gw.runs.find("lab", run.runId)!;
  assert.equal(live.spent.calls, 1, "charged before refusing");
  assert.equal(live.denials.get("policy_denied"), 1);
  assert.equal(s.vendor.requests.length, 0);
  const on = await start({ handler: (_q, res) => messagesStream(res), logins: 1 });
  const run2 = await on.admit();
  assert.equal((await on.messages(run2.runKey, { headers: { "anthropic-beta": "files-api-2025-04-14" } })).headers["x-blacksand-refusal"], "unsupported-beta");
  const catalogue = await on.admin("GET", "/admin/v1/providers");
  assert.equal(catalogue.json.counters["unsupported-beta"], 1);
});

// Protects (round 2 F19, item 14): a data connection counts for its run until it closes, keep-alive idle time included, and with
// tunnels it is bounded by `connections`. Breaks if: the count drops when the handler returns while the socket stays open.
test("a keep-alive connection counts toward the run's cap until it closes", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res), mutate: (p) => Object.assign(p.principals.lab.limits, { connections: 1 }), logins: 1 });
  const run = await s.admit();
  const live = s.gateway.gw.runs.find("lab", run.runId)!;
  const port = Number(new URL(s.data).port);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const body = JSON.stringify({ model: "demo-model", max_tokens: 10, stream: true, messages: [{ role: "user", content: "hi" }] });
  const send = (a: http.Agent | undefined): Promise<{ status: number; code: string | undefined }> => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/anthropic/v1/messages?beta=true", ...(a ? { agent: a } : { agent: false }), headers: { authorization: `Bearer ${run.runKey}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "content-length": String(Buffer.byteLength(body)) } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, code: res.headers["x-blacksand-refusal"] as string | undefined }));
    });
    req.on("error", reject);
    req.end(body);
  });
  assert.equal((await send(agent)).status, 200);
  assert.equal(live.sockets.size, 1, "the idle keep-alive connection still counts");
  assert.equal(s.gateway.gw.runs.charge(live, "tunnels"), false, "no tunnel beside it");
  assert.equal((await send(undefined)).code, "capacity_exceeded", "nor a second connection");
  assert.equal((await send(agent)).status, 200, "the same connection serves again");
  agent.destroy();
  while (live.sockets.size) await new Promise((r) => setTimeout(r, 5));
  assert.ok(s.gateway.gw.runs.charge(live, "tunnels"), "after it closes the slot is free");
});

test("health reports degraded and records one line when free space falls below twice the reserve", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res), logins: 1 });
  const records = s.gateway.gw.records;
  records.available = () => records.reserveBytes;
  const port = Number(new URL(s.data).port);
  const get = (): Promise<string> => new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: "/healthz" }, (res) => {
    let t = "";
    res.on("data", (c: Buffer) => (t += c));
    res.on("end", () => resolve(t));
  }));
  assert.equal(JSON.parse(await get()).status, "degraded");
  await get();
  const lines = [...records.replay()].filter((x) => x.record.event === "low-space");
  assert.equal(lines.length, 1, "one line for the crossing");
});

// Addendum §2 with listen.ts: a shared control socket is 0660 in its connector group, the owner's admin socket 0600, both bound
// through the one bind helper; the admin socket answers the owner. Breaks if either is wider or bound outside listen.ts.
test("Unix management sockets: shared control 0660 in its group, private admin 0600", async () => {
  // A trusted root and the host's shared-leaf mode (2750 with setgid on Linux), as the binder requires (round 1 A13).
  const dir = testRoot("gw-sock-");
  const gid = process.getgid!();
  for (const [leaf, mode] of [["control", SHARED_LEAF], ["admin", 0o700]] as const) {
    fs.mkdirSync(path.join(dir, leaf));
    fs.chownSync(path.join(dir, leaf), -1, gid);
    fs.chmodSync(path.join(dir, leaf), mode);
  }
  const control = path.join(dir, "control", "s");
  const admin = path.join(dir, "admin", "s");
  const s = await start({ handler: (_q, res) => messagesStream(res), mutate: (p) => {
    const floor = p.listeners["cluster-gw"];
    p.listeners["cluster-gw"] = { ...floor, planes: ["data", "connect"], ports: { data: floor.ports.data, connect: floor.ports.connect } };
    p.listeners["cluster-control"] = { planes: ["control"], for: "cluster-gw", socket: control, gid };
    p.listeners["cluster-admin"] = { planes: ["admin"], socket: admin };
  }, logins: 1 });
  assert.equal(fs.statSync(control).mode & 0o777, 0o660);
  assert.equal(fs.statSync(control).gid, gid);
  assert.equal(fs.statSync(admin).mode & 0o777, 0o600);
  assert.equal((await s.admin("GET", "/admin/v1/providers")).status, 200);
  await s.close();
  stacks = stacks.filter((x) => x !== s);
  assert.equal(fs.existsSync(control) || fs.existsSync(admin), false, "close removes the sockets it bound");
});

test("owner check: disabled, expired, busy, guarded against every gateway secret, projection only", async () => {
  let echo: string | null = null;
  let hold: (() => void) | null = null;
  const s = await start({
    handler: (q, res) => {
      if (q.path !== "/backend-api/wham/usage") return messagesStream(res);
      const reply = () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ plan_type: "pro", email: "owner@example.com", rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_after_seconds: 600 } }, ...(echo ? { note: echo } : {}) }));
      if (hold === null) return reply();
      hold = reply;
    },
    mutate: codexOwner,
    logins: 1,
  });
  const check = (label = "main") => s.admin("POST", `/admin/v1/providers/openai/credentials/${label}/quota-check`, {});
  assert.equal((await s.admin("POST", "/admin/v1/providers/anthropic/credentials/ultra-a/quota-check", {})).json.error.code, "policy_denied", "disabled for Claude");
  assert.equal((await check()).json.error.code, "credential_needs_owner", "no grant imported yet");
  const nowS = Math.floor(Date.now() / 1000);
  await s.admin("POST", "/admin/v1/providers/openai/credentials", { label: "main", material: codexAuthJson(nowS + 10) });
  await s.admin("POST", "/admin/v1/providers/openai/credentials/main/activate", ERASURE(new Date(Date.now() - 1000).toISOString()));
  const ok = await check();
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.json.quota), ["rate_limit"], "the projection only: no plan, no email");
  assert.equal(s.vendor.requests.filter((q) => q.path === "/backend-api/wham/usage").length, 1, "exactly one GET");
  echo = MCP_TOKEN;
  assert.equal((await check()).json.error.code, "secret_in_response", "the MCP bearer is a gateway secret too");
  echo = HOOK_TOKEN;
  assert.equal((await check()).json.error.code, "secret_in_response", "so is every hook bearer");
  echo = null;
  hold = () => {};
  const first = check();
  while (!hold || hold.toString() === "() => {}") await new Promise((r) => setTimeout(r, 5));
  assert.equal((await check()).json.error.code, "check_busy");
  (hold as () => void)();
  assert.equal((await first).status, 200);
  hold = null;
  // Expired access: no refresh is attempted for an owner check.
  await s.admin("DELETE", "/admin/v1/providers/openai/credentials/main");
  await s.admin("POST", "/admin/v1/providers/openai/credentials", { label: "main", material: codexAuthJson(nowS - 10) });
  await s.admin("POST", "/admin/v1/providers/openai/credentials/main/activate", ERASURE(new Date(Date.now() - 1000).toISOString()));
  const before = s.vendor.requests.length;
  assert.equal((await check()).json.error.code, "credential_needs_owner");
  assert.equal(s.vendor.requests.length, before, "zero upstream calls on a local refusal");
});

// Protects (round 2 N2 a–b, item 2): one blocked check on every plane. A blocked grant store or journal stops admission and
// CONNECT with 503 state_unavailable (not 407). Breaks if: any plane checks only part of the blocked state.
test("blocked state stops admission and CONNECT on every source of blocking", async () => {
  const s = await start({ handler: (_q, res) => messagesStream(res), logins: 1 });
  const run = await s.admit();
  const gw = s.gateway.gw;
  const connect = (): Promise<string> => new Promise((resolve) => {
    const socket = net.connect(s.ports.connect, "127.0.0.1", () => socket.write(`CONNECT example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`run:${run.runKey}`).toString("base64")}\r\n\r\n`));
    let text = "";
    socket.on("data", (c) => (text += c));
    socket.on("close", () => resolve(text.split("\r\n")[0] ?? ""));
  });
  for (const [name, block] of [
    ["grants", () => Object.defineProperty(gw.grants, "blocked", { get: () => true, configurable: true })],
    ["journal", () => Object.defineProperty(gw.journal, "blocked", { get: () => true, configurable: true })],
  ] as const) {
    block();
    assert.match(await connect(), /^HTTP\/1\.1 503 state_unavailable/, `${name}: CONNECT`);
    const put = await s.admit().catch((e: Error) => e.message);
    assert.match(String(put), /state_unavailable/, `${name}: admission`);
    Object.defineProperty(name === "grants" ? gw.grants : gw.journal, "blocked", { get: () => false, configurable: true });
  }
});

// Protects (round 2 F8, item 4): shutdown after the clock stepped back writes no backdated stop line.
test("shutdown on a rolled-back clock writes no stop line", async () => {
  let now = Date.now() + 1000;
  const s = await startStack({ handler: (_q, res) => messagesStream(res), logins: 1, now: () => now });
  const dir = s.dir;
  const last = s.gateway.gw.records.lastTime;
  now = last - 60_000;
  await s.close();
  now = Date.now() + 5000;
  const state = openState(dir, { ...s.gateway.gw.policy.records, now: () => now });
  const events = [...state.records.replay()].map((x) => x.record);
  assert.notEqual(events.at(-1)!.event, "stop");
  assert.ok(state.records.lastTime >= last, "record time never moved back");
  state.records.close();
});

// Protects (round 2 N5, item 5): a private CONNECT resolves only dispatchable routes' hosts (never an `off` route's), bounded.
test("private CONNECT never resolves an off route's host", async () => {
  const lookups: string[] = [];
  const s = await start({
    handler: (_q, res) => messagesStream(res),
    mutate: (p) => {
      p.providers.anthropic.routes.messages.route = "off";
      delete p.providers.anthropic.routes.messages.fixtures;
      p.network.internalCidrs = ["10.0.0.0/8"];
      p.network.destinations.push({ host: "int.example", port: 8443 });
      p.principals.lab.grants.egress = [{ host: "int.example", port: 8443, private: true }];
    },
    logins: 1,
  });
  const gw = s.gateway.gw;
  gw.resolve = async (host: string) => {
    lookups.push(host);
    return host === "int.example" ? ["10.1.2.3"] : ["10.9.9.9"];
  };
  const taken = await protectedAddresses(gw, new AbortController().signal);
  assert.ok(!lookups.includes("api.anthropic.com"), `looked up ${lookups.join(", ")}`);
  assert.equal(taken.v4.check("10.1.2.3", "ipv4"), false);
});

// Protects (round 2 N7, F11, item 11): the owner check's body read is bounded by the remaining total time (504 timeout, not a
// 502), and its projected observations are reserved with the accept, so they commit when ordinary space runs out.
test("owner check: total bound on the body, observations reserved with the accept", async () => {
  let slow = false;
  const s = await start({
    handler: (q, res) => {
      if (q.path !== "/backend-api/wham/usage") return messagesStream(res);
      const json = JSON.stringify({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 60, reset_after_seconds: 5 }, secondary_window: { used_percent: 2, limit_window_seconds: 600, reset_after_seconds: 50 } } });
      if (!slow) return void res.writeHead(200, { "content-type": "application/json" }).end(json);
      res.writeHead(200, { "content-type": "application/json" });
      const t = setInterval(() => res.write(" "), 25);
      const done = setTimeout(() => (clearInterval(t), res.end(json)), 400);
      res.once("close", () => (clearInterval(t), clearTimeout(done)));
    },
    mutate: (p, port) => {
      codexOwner(p, port);
      Object.assign(p.capacity, { totalMs: 200, headersMs: 200, idleMs: 1000 });
    },
    logins: 1,
  });
  const nowS = Math.floor(Date.now() / 1000);
  await s.admin("POST", "/admin/v1/providers/openai/credentials", { label: "main", material: codexAuthJson(nowS + 3600) });
  await s.admin("POST", "/admin/v1/providers/openai/credentials/main/activate", ERASURE(new Date(Date.now() - 1000).toISOString()));
  const records = s.gateway.gw.records;
  const claim = records.claim.bind(records);
  let starve = false;
  records.claim = (n) => {
    const c = claim(n);
    if (n >= 3) starve = true; // the check's accept took its reservation; ordinary claims fail from here
    return starve && n < 3 ? null : c;
  };
  const ok = await s.admin("POST", "/admin/v1/providers/openai/credentials/main/quota-check", {});
  assert.equal(ok.status, 200);
  assert.equal([...records.replay()].filter((x) => x.record.kind === "quota").length, 2, "both observations committed from the reservation");
  records.claim = claim;
  slow = true;
  const timed = await s.admin("POST", "/admin/v1/providers/openai/credentials/main/quota-check", {});
  assert.equal(timed.json.error.code, "upstream_timeout");
  const ends = [...records.replay()].filter((x) => x.record.kind === "credential" && x.record.event === "end" && x.record.action === "quota-check");
  assert.equal(ends.at(-1)!.record.result, "timeout");
});

// A3-R3 (Astra round 3, R3), Responses side: on the Codex Responses route, a stream with Messages' `message_stop` and no
// `response.completed` is not a completed stream: usage must be error.
test("A3-R3 Responses: another protocol's completion marker is not success", async () => {
  const s = await start({
    handler: (q, res) => {
      if (q.path !== "/backend-api/codex/responses") return messagesStream(res);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"type":"response.created","response":{"model":"demo-codex"}}\n\ndata: {"type":"message_stop"}\n\n');
    },
    mutate: (p, port) => {
      codexOwner(p, port);
      const g = p.principals.lab.grants;
      g.operations.push("codex-responses");
      g.billing.push("subscription:openai");
      g.allowedModels.push("demo-codex");
      p.providers.openai.routes["codex-responses"].maxOutputTokens = 100;
    },
    logins: 1,
  });
  const nowS = Math.floor(Date.now() / 1000);
  await s.admin("POST", "/admin/v1/providers/openai/credentials", { label: "main", material: codexAuthJson(nowS + 3600) });
  await s.admin("POST", "/admin/v1/providers/openai/credentials/main/activate", ERASURE(new Date(Date.now() - 1000).toISOString()));
  const run = await s.admit({ operations: ["codex-responses"], billing: ["subscription:anthropic", "subscription:openai"], allowedModels: ["demo-model", "demo-codex"] });
  const body = JSON.stringify({ model: "demo-codex", input: "hi", store: false, stream: true });
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: Number(new URL(s.data).port), method: "POST", path: "/openai/v1/responses", headers: { authorization: `Bearer ${run.runKey}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(body);
  });
  assert.equal(status, 200);
  const ends = [...s.gateway.gw.records.replay()].map((x) => x.record).filter((r) => r.kind === "call" && r.event === "end");
  assert.equal(ends.at(-1)!.result, "error");
});

// ---- run fix F1: bind before state, serve when ready ----

/** Every file under `dir` by relative path, with its bytes (sockets and directories by kind). */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = entry.isFile() ? fs.readFileSync(file).toString("base64") : entry.isSocket() ? "<socket>" : "<dir>";
  }
  return out;
}
const isBindUnsafe = (e: unknown): boolean => (e as { code?: string }).code === "bind_unsafe";
/** The start records in a state directory's record segments. */
const startRecords = (state: string): number =>
  fs.readdirSync(path.join(state, "records")).filter((f) => f.endsWith(".jsonl")).flatMap((f) => fs.readFileSync(path.join(state, "records", f), "utf8").split("\n")).filter((l) => l.includes('"kind":"start"')).length;

test("RUN-F1 gateway: a second start while the first is live exits bind_unsafe and leaves the records and journal byte-identical; the live copy keeps serving and restarts cleanly", async () => {
  const p = await startPaths();
  let restarted: Paths | null = null;
  try {
    await p.admit("cli");
    const before = tree(p.stateDir);
    for (let i = 0; i < 2; i++) await assert.rejects(startPaths({ dir: p.dir, stateDir: p.stateDir, signers: p.signers }), isBindUnsafe);
    assert.deepEqual(tree(p.stateDir), before, "every record segment and the journal are byte-identical");
    assert.equal((await p.call("cli-gw", "GET", "/healthz")).status, 200, "the live gateway still serves");
    await p.admit("cli");
    await p.close();
    // Its chain was never forked: the next start verifies it and serves.
    restarted = await startPaths({ dir: p.dir, stateDir: p.stateDir, signers: p.signers });
    assert.equal((await restarted.call("cli-gw", "GET", "/healthz")).status, 200);
  } finally {
    await (restarted ?? p).close();
  }
});

test("RUN-F1 gateway: two starts at the same moment leave exactly one running, one new start record and a chain that restarts cleanly", async () => {
  const first = await startPaths();
  const { dir, stateDir, signers } = first;
  await first.close();
  const starts = startRecords(stateDir);
  const results = await Promise.allSettled([startPaths({ dir, stateDir, signers }), startPaths({ dir, stateDir, signers })]);
  const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  try {
    assert.equal(won.length, 1, "exactly one gateway runs");
    assert.ok(results.some((r) => r.status === "rejected" && isBindUnsafe(r.reason)), "the other exits bind_unsafe");
    assert.equal(startRecords(stateDir), starts + 1, "one start record, by the one that runs");
    assert.equal((await won[0]!.call("cli-gw", "GET", "/healthz")).status, 200);
    await won[0]!.admit("cli");
  } finally {
    await Promise.all(won.map((w) => w.close()));
  }
  const again = await startPaths({ dir, stateDir, signers });
  try {
    assert.equal((await again.call("cli-gw", "GET", "/healthz")).status, 200, "the chain verifies on the next start");
  } finally {
    await again.close();
  }
});

test("startGateway passes StartOptions.system to bindHeld and refuses a real macOS ACL on a leaf directory", { skip: process.platform !== "darwin" && "macOS ACLs" }, async () => {
  const first = await startPaths();
  const { dir, stateDir, signers } = first;
  await first.close();
  const adminLeaf = path.join(dir, "admin");
  const add = spawnSync("/bin/chmod", ["+a", "everyone allow read", adminLeaf], { encoding: "utf8" });
  assert.equal(add.status, 0, add.stderr);
  let unexpected: Paths | null = null;
  try {
    await assert.rejects(
      async () => {
        unexpected = await startPaths({ dir, stateDir, signers, system: realSystem });
      },
      isBindUnsafe,
      "realSystem refuses a leaf directory with an ACL",
    );
  } finally {
    await (unexpected as Paths | null)?.close();
    spawnSync("/bin/chmod", ["-N", adminLeaf]);
  }
  const clean = await startPaths({ dir, stateDir, signers, system: realSystem });
  try {
    assert.equal((await clean.call("cli-gw", "GET", "/healthz")).status, 200, "clean leaf passes realSystem");
  } finally {
    await clean.close();
  }
});
