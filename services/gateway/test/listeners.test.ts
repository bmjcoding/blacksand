// One listener per issuer (addendum §2) on real sockets: TLS Unix and TCP data binds, their control partners, the private Serve
// data socket and the private admin socket (paths.ts), plus the cluster floor (stack.ts).
// Protects: a carrier or control bearer works only on its issuer's own path; unknown and wrong-path keys are indistinguishable;
// no plane answers another's routes; every run and session control route checks ID syntax, then the issuer's prefix, then the
// deadline; status shows only the providers the issuer's billing ceiling names; data floods leave control alone; TLS is
// `tls === true` on Unix too. Breaks if any check moves after a lookup or a charge, or a refusal changes code or body.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tls from "node:tls";
import { after, before, test } from "node:test";

import { newRunId, newRunKey, runKeySha256 } from "../src/ed25519-jwt.ts";
import { LOGIN_HEADER } from "../src/server.ts";
import { contractCase, type ContractCase } from "./contract.ts";
import { EXAMPLE_POLICY, IMAGE, runFor, unflushedFs } from "./fixture.ts";
import { testRoot } from "./test-root.ts";
import { initState } from "../src/state.ts";
import { SHARED_LEAF_MODE, checkAncestors, realSystem } from "../src/listen.ts";
import { BEARER, LOGIN, startPaths, type Answer, type Paths } from "./paths.ts";
import { ADMIN, TEST_CA, call, freePorts, messagesStream, startStack } from "./stack.ts";

let p: Paths;
before(async () => {
  p = await startPaths({ mutate: (raw) => Object.assign(raw.capacity, { connections: 6, perSource: 6, runs: 64 }) });
});
after(async () => {
  await p.close();
});

/** The answer is the case's status, `x-blacksand-refusal` and body code (or a 2xx for a case with no code). */
function is(answer: Answer, c: ContractCase): void {
  assert.equal(answer.status, c.status, `${c.id}: ${answer.body}`);
  if (c.code !== undefined) {
    assert.equal(answer.headers["x-blacksand-refusal"], c.code, c.id);
    assert.equal(answer.json?.error?.code, c.code, c.id);
  }
}
const login = { [LOGIN_HEADER]: LOGIN };

test("contract live: GET /healthz on cli-gw answers the public health body", async () => {
  const c = contractCase("live");
  const r = await p.call(c.on, "GET", "/healthz");
  is(r, c);
  assert.deepEqual(r.json, c.body);
});

test("contract own-put: an issuer admits on its own path's control bind", async () => {
  const c = contractCase("own-put");
  const nowS = Math.floor(Date.now() / 1000);
  const runId = newRunId("cli-", nowS + 600);
  const runKey = newRunKey();
  const token = p.signers.cli.sign({ runId, sessionId: "cli-own", deadline: nowS + 600, subject: "agent", grants: { allowedTools: [], allowedModels: ["demo-model"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [], intranet: [], creditFallback: false, repos: {} }, nowSeconds: nowS });
  is(await p.control("cli", "PUT", `/control/v1/runs/${runId}`, { token, runKeySha256: runKeySha256(runKey), deadline: nowS + 600, delegations: {} }, c.on), c);
});

test("contract jwt-away: a cli JWT on apps-gw is unauthorized before it is verified", async () => {
  const c = contractCase("jwt-away");
  const run = await p.admit("cli");
  is(await p.messages(c.on, run.token), c);
  // Both ways: the apps JWT on cli-gw is refused the same way.
  const apps = await p.admit("apps");
  is(await p.messages("cli-gw", apps.token), c);
  // On its own path the cli token authenticates (and reaches the route).
  assert.notEqual((await p.messages("cli-gw", run.token)).status, 401);
});

test("contract key-away, apps-away, unknown-key: wrong-path and unknown keys get one identical 401 run_unknown", async () => {
  const cli = await p.admit("cli");
  const apps = await p.admit("apps");
  const unknown = contractCase("unknown-key");
  const away = contractCase("key-away");
  const appsAway = contractCase("apps-away");
  const stranger = await p.messages(unknown.on, newRunKey());
  is(stranger, unknown);
  const onServe = await p.messages(away.on, cli.runKey);
  is(onServe, away);
  const onCli = await p.messages(appsAway.on, apps.runKey);
  is(onCli, appsAway);
  // Identical body and challenge headers: nothing tells a wrong-path key from one no run holds.
  assert.equal(onServe.body, stranger.body);
  assert.equal(onCli.body, stranger.body);
  assert.equal(onCli.headers["www-authenticate"], stranger.headers["www-authenticate"]);
  // The victim was neither charged nor changed by the refusals.
  const victim = p.gateway.gw.runs.find("apps", apps.runId)!;
  assert.deepEqual([victim.spent.calls, victim.denials.size, victim.state], [0, 0, "live"]);
});

test("contract control-away: a cli control bearer on apps-control is unauthorized", async () => {
  const c = contractCase("control-away");
  const run = await p.admit("cli");
  const renewal = run.renewal(Math.floor(Date.now() / 1000) + 1);
  is(await p.control("cli", "PUT", `/control/v1/runs/${run.runId}`, renewal.body, c.on), c);
  // Sibling control (both ways): apps' bearer on cli-control, sandbox's on apps-control, remote's on cli-control.
  for (const [iss, on] of [["apps", "cli-control"], ["sandbox", "apps-control"], ["remote", "cli-control"], ["cli", "serve-control"]] as const) {
    is(await p.control(iss, "GET", `/control/v1/sessions/${run.sessionId}/status`, undefined, on), c);
  }
  // The renewal on the run's own control bind works.
  assert.equal((await p.control("cli", "PUT", `/control/v1/runs/${run.runId}`, renewal.body)).status, 200);
});

test("contract same-link: cli's bearer on the shared cli-control reads no sandbox session", async () => {
  const c = contractCase("same-link");
  const sandbox = await p.admit("sandbox");
  is(await p.control("cli", "GET", `/control/v1/sessions/${sandbox.sessionId}/status`), c);
  // Every session route and every run route: the prefix comes before any lookup.
  for (const action of ["records", "usage"]) is(await p.control("cli", "GET", `/control/v1/sessions/${sandbox.sessionId}/${action}`), c);
  is(await p.control("cli", "POST", `/control/v1/sessions/${sandbox.sessionId}/kill`, {}), c);
  is(await p.control("cli", "POST", `/control/v1/runs/${sandbox.runId}/kill`, {}), c);
  is(await p.control("cli", "DELETE", `/control/v1/runs/${sandbox.runId}`), c);
  is(await p.control("cli", "GET", `/control/v1/runs/${sandbox.runId}/receipt`), c);
  is(await p.control("cli", "PUT", `/control/v1/runs/${sandbox.runId}`, {}), c);
  // Nothing happened to the sandbox run.
  assert.equal(p.gateway.gw.journal.isRunKilled("sandbox", sandbox.runId), false);
  assert.equal(p.gateway.gw.runs.find("sandbox", sandbox.runId)!.state, "live");
});

test("contract no-admin-on-data, no-control-on-data, serve-data-only: no plane answers another's routes", async () => {
  const noAdmin = contractCase("no-admin-on-data");
  is(await p.call(noAdmin.on, "GET", "/admin/v1/providers", { authorization: `Bearer ${ADMIN}` }), noAdmin);
  const noControl = contractCase("no-control-on-data");
  const run = await p.admit("cli");
  is(await p.call(noControl.on, "PUT", `/control/v1/runs/${run.runId}`, { authorization: `Bearer ${BEARER.cli}` }, run.renewal(Math.floor(Date.now() / 1000) + 1).body), noControl);
  const serve = contractCase("serve-data-only");
  const target = serve.op.split(" ")[1]!;
  is(await p.call(serve.on, "GET", target, { ...login, authorization: `Bearer ${BEARER.remote}` }), serve);
  // And the other way: a data route on a control bind, and an admin route on a control bind.
  const ctl = await p.control("cli", "GET", "/healthz");
  assert.equal(ctl.headers["x-blacksand-refusal"], "not_found");
  assert.equal((await p.call("cli-control", "GET", "/admin/v1/providers", { authorization: `Bearer ${ADMIN}` })).headers["x-blacksand-refusal"], "unauthorized");
  assert.equal((await p.admin("GET", "/healthz")).headers["x-blacksand-refusal"], "not_found");
});

test("contract syntax, deadline, foreign: ID syntax, then the issuer prefix, then the deadline, on every route", async () => {
  const syntax = contractCase("syntax");
  is(await p.control("cli", "GET", "/control/v1/sessions/bad!id/status"), syntax);
  for (const [method, target] of [["PUT", "/control/v1/runs/bad!id"], ["DELETE", "/control/v1/runs/bad!id"], ["GET", "/control/v1/runs/bad!id/receipt"], ["POST", "/control/v1/runs/bad!id/kill"]] as const) {
    is(await p.control("cli", method, target, method === "PUT" ? {} : undefined), syntax);
  }
  // A cli-prefixed ID without a deadline is the deadline grammar's 400, after the prefix check.
  is(await p.control("cli", "POST", "/control/v1/runs/cli-nodeadline/kill", {}), syntax);
  const nowS = Math.floor(Date.now() / 1000);
  const expired = contractCase("deadline");
  const own = newRunId("cli-", nowS - 10);
  is(await p.control("cli", "PUT", `/control/v1/runs/${own}`, {}), expired);
  for (const [method, target] of [["POST", `/control/v1/runs/${own}/kill`], ["DELETE", `/control/v1/runs/${own}`], ["GET", `/control/v1/runs/${own}/receipt`]] as const) is(await p.control("cli", method, target), expired);
  const foreign = contractCase("foreign");
  const theirs = newRunId("sb-", nowS - 10);
  is(await p.control("cli", "POST", `/control/v1/runs/${theirs}/kill`, {}), foreign);
  for (const [method, target] of [["PUT", `/control/v1/runs/${theirs}`], ["DELETE", `/control/v1/runs/${theirs}`], ["GET", `/control/v1/runs/${theirs}/receipt`]] as const) is(await p.control("cli", method, target, method === "PUT" ? {} : undefined), foreign);
  assert.equal(p.gateway.gw.journal.isRunKilled("sandbox", theirs), false, "no mutation on refusal");
});

test("contract limits: a session's status shows only the providers its issuer's billing ceiling names", async () => {
  const c = contractCase("limits");
  const cli = await p.admit("cli");
  const r = await p.control("cli", "GET", `/control/v1/sessions/${cli.sessionId}/status`);
  is(r, c);
  assert.deepEqual([...new Set(r.json.limits.map((l: { provider: string }) => l.provider))], ["anthropic"]);
  const apps = await p.admit("apps");
  const a = await p.control("apps", "GET", `/control/v1/sessions/${apps.sessionId}/status`);
  assert.deepEqual([...new Set(a.json.limits.map((l: { provider: string }) => l.provider))], ["openai"]);
  // The owner sees every login.
  assert.deepEqual([...new Set((await p.admin("GET", "/admin/v1/limits")).json.limits.map((l: { provider: string }) => l.provider))].sort(), ["anthropic", "openai"]);
});

test("contract no-private: the control plane refuses includePrivate", async () => {
  const c = contractCase("no-private");
  const cli = await p.admit("cli");
  is(await p.control("cli", "GET", `/control/v1/sessions/${cli.sessionId}/records?includePrivate=1`), c);
});

test("contract flood: a saturated data bind leaves its control bind's renewals working", async () => {
  const c = contractCase("flood");
  const run = await p.admit("cli");
  const bind = p.policy.binds.find((b) => b.listener === "cli-gw")!;
  const held: net.Socket[] = [];
  // Fill the data bind's connection budget (capacity.connections = 6) with idle TLS sockets.
  for (let i = 0; i < 6; i++) {
    const s = tls.connect({ path: (bind.at as { socket: string }).socket, ca: TEST_CA, servername: "gateway.test" });
    await new Promise<void>((resolve) => s.once("secureConnect", () => resolve()).once("error", () => resolve()));
    held.push(s);
  }
  try {
    const refusedData = await p.call("cli-gw", "GET", "/healthz").catch(() => ({ status: 0 }) as Answer);
    assert.notEqual(refusedData.status, 200, "the data bind is saturated");
    is(await p.control("cli", "PUT", `/control/v1/runs/${run.runId}`, run.renewal(Math.floor(Date.now() / 1000) + 1).body), c);
    assert.equal((await p.control("cli", "POST", `/control/v1/runs/${run.runId}/kill`, {})).status, 200, "kill too");
    assert.equal((await p.admin("GET", "/admin/v1/providers")).status, 200, "and the owner");
  } finally {
    for (const s of held) s.destroy();
  }
});

test("TLS is tls === true on Unix: a plaintext client to a TLS socket gets no HTTP answer", async () => {
  const bind = p.policy.binds.find((b) => b.listener === "cli-control")!;
  const text = await new Promise<string>((resolve) => {
    const s = net.connect((bind.at as { socket: string }).socket, () => s.write(`GET /control/v1/sessions/cli-x/status HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${BEARER.cli}\r\n\r\n`));
    let buf = "";
    s.on("data", (d) => (buf += d.toString("latin1")));
    s.on("error", () => resolve(buf));
    s.on("close", () => resolve(buf));
  });
  assert.doesNotMatch(text, /^HTTP\/1\.1/, "no plaintext HTTP on a TLS socket");
});

test("forged login headers: only the Serve socket reads its login, and only together with data authentication", async () => {
  const remote = await p.admit("remote");
  const cli = await p.admit("cli");
  // A forged login on cli-gw grants nothing: the cli key still decides, and a remote key is still a wrong-path key.
  assert.equal((await p.call("cli-gw", "GET", "/healthz", login)).status, 200);
  assert.equal((await p.messages("cli-gw", remote.runKey)).headers["x-blacksand-refusal"], "run_unknown");
  // On serve-data: no login, a wrong one, or two are unauthorized even with the right key.
  for (const headers of [{}, { [LOGIN_HEADER]: "other@example.invalid" }]) {
    const r = await p.call("serve-data", "GET", "/healthz", headers);
    assert.equal(r.headers["x-blacksand-refusal"], "unauthorized");
  }
  assert.notEqual((await p.messages("serve-data", remote.runKey)).status, 401, "login plus the run's carrier");
  assert.equal((await p.messages("serve-data", cli.runKey)).headers["x-blacksand-refusal"], "run_unknown");
  // A login on the admin socket is no substitute for the owner's bearer.
  assert.equal((await p.call("admin", "GET", "/admin/v1/providers", login)).headers["x-blacksand-refusal"], "unauthorized");
});

test("carrier × bind × method: every data bind refuses the other paths' keys and tokens, for every native method", async () => {
  const runs = { cli: await p.admit("cli"), sandbox: await p.admit("sandbox"), apps: await p.admit("apps"), remote: await p.admit("remote") };
  const home: Record<string, string[]> = { "cli-gw": ["cli", "sandbox"], "apps-gw": ["apps"], "serve-data": ["remote"] };
  for (const [listener, own] of Object.entries(home)) {
    for (const [iss, run] of Object.entries(runs)) {
      const extra = listener === "serve-data" ? login : {};
      const key = await p.call(listener, "POST", "/anthropic/v1/messages?beta=true", { authorization: `Bearer ${run.runKey}`, ...extra }, "{}");
      const jwt = await p.call(listener, "POST", "/anthropic/v1/messages?beta=true", { authorization: `Bearer ${run.token}`, ...extra }, "{}");
      const apiKey = await p.call(listener, "POST", "/anthropic/v1/messages?beta=true", { "x-api-key": run.runKey, ...extra }, "{}");
      if (own.includes(iss)) {
        for (const r of [key, jwt, apiKey]) assert.notEqual(r.status, 401, `${iss} on ${listener}: ${r.body}`);
      } else {
        assert.equal(key.headers["x-blacksand-refusal"], "run_unknown", `${iss} key on ${listener}`);
        assert.equal(apiKey.headers["x-blacksand-refusal"], "run_unknown", `${iss} x-api-key on ${listener}`);
        assert.equal(jwt.headers["x-blacksand-refusal"], "unauthorized", `${iss} JWT on ${listener}`);
      }
      // The Grok repeated carrier: the same key in Bearer and x-api-key is one carrier, on its own path only.
      const repeated = await p.call(listener, "POST", "/openai/v1/responses", { authorization: `Bearer ${run.runKey}`, "x-api-key": run.runKey, ...extra }, "{}");
      assert.equal(repeated.headers["x-blacksand-refusal"] === "run_unknown", !own.includes(iss), `${iss} repeated carrier on ${listener}`);
    }
  }
  for (const run of Object.values(runs)) {
    const live = p.gateway.gw.runs.find(run.iss, run.runId)!;
    assert.equal(live.denials.get("run_unknown") ?? 0, 0, "a refused foreign request is never recorded against the victim");
  }
});

// The cluster floor (fixture `cluster-gw`): data, CONNECT and control are separate binds; the runner admits on control, and a
// CONNECT with no carrier is the proxy challenge.
test("contract proxy-basic, cluster-control: the cluster floor's CONNECT and control planes", async () => {
  const s = await startStack({ handler: (_q, res) => messagesStream(res), logins: 1 });
  try {
    const put = contractCase("cluster-control");
    const nowS = Math.floor(Date.now() / 1000);
    const lab = s.gateway.gw.policy.principals.get("lab")!;
    const r = runFor(s.lab, nowS, { grants: { ...lab.grants, allowedTools: [] } });
    const answer = await s.control("PUT", `/control/v1/runs/${r.runId}`, r.body());
    assert.equal(answer.status, put.status, JSON.stringify(answer.json));
    const admitted = { sessionId: r.sessionId };
    const basic = contractCase("proxy-basic");
    const head = await new Promise<string>((resolve) => {
      const socket = net.connect(s.ports.connect, "127.0.0.1", () => socket.write(`CONNECT ${basic.target} HTTP/1.1\r\nHost: ${basic.target}\r\n\r\n`));
      let buf = "";
      socket.on("data", (d) => (buf += d.toString("latin1")));
      socket.on("close", () => resolve(buf));
    });
    assert.match(head, new RegExp(`^HTTP/1\\.1 ${basic.status} `));
    assert.match(head, new RegExp(`x-blacksand-refusal: ${basic.code}`));
    assert.match(head, /Proxy-Authenticate: Basic/);
    // Separate binds: the data port takes no CONNECT and no control route; the control port no data route.
    assert.equal((await call(s.ports.data, "GET", `/control/v1/sessions/${admitted.sessionId}/status`, {})).headers["x-blacksand-refusal"], "not_found");
    assert.equal((await call(s.ports.control, "GET", "/healthz", {})).headers["x-blacksand-refusal"], "unauthorized");
  } finally {
    await s.close();
  }
});

// main.ts serve with lifecycle.ts (addendum §6): one `ready` line naming every bind once all are bound, SIGTERM withdraws
// readiness, removes the sockets and exits 0; a bind that cannot be made safe is exit 1 `bind_unsafe` with nothing on stdout.
test("serve: stdio-v1 ready after every bind, SIGTERM exits 0; an unsafe bind exits 1 bind_unsafe", async () => {
  const [data, connect, control, admin, badData, badConnect, badControl] = (await freePorts(7)) as [number, number, number, number, number, number, number];
  const raw = JSON.parse(fs.readFileSync(EXAMPLE_POLICY, "utf8"));
  raw.listeners = { "cluster-gw": { planes: ["data", "connect", "control"], ports: { data, connect, control }, host: "127.0.0.1", tls: false }, "cluster-admin": { planes: ["admin"], host: "127.0.0.1", port: admin, tls: false } };
  // The service refuses state under a temporary folder (Linux's /tmp included): a trusted root that is not one (test-root.ts).
  const dir = testRoot("gw-main-");
  let states = 0;
  const stateDir = (): string => {
    const state = path.join(dir, `state-${++states}`);
    initState(state, { fs: unflushedFs });
    return state;
  };
  const write = (policy: unknown): { file: string; sha: string } => {
    const file = path.join(dir, `policy-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify(policy));
    return { file, sha: createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
  };
  const env = (policy: { file: string; sha: string }, state: string) => ({
    TMPDIR: path.join(os.homedir(), ".nonexistent-tmp-for-gateway-tests"), PATH: process.env.PATH ?? "",
    BLACKSAND_POLICY_FILE: policy.file, BLACKSAND_POLICY_SHA256: policy.sha, BLACKSAND_STATE_DIR: state, BLACKSAND_IMAGE_DIGEST: IMAGE,
    BLACKSAND_UPSTREAM_MCP_TOKEN: "mcp-upstream-token-for-tests-0001", BLACKSAND_HOOK_CONTENT_SCAN_TOKEN: "hook-token-for-tests-00000000001",
  });
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const runServe = (args: string[], childEnv: NodeJS.ProcessEnv) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(process.execPath, [main, ...args], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), 20_000);
    p.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  const good = write(raw);
  // A shared Unix leaf the wrong mode: bind_unsafe, exit 1, no ready line.
  const leafDir = path.join(dir, "bad");
  fs.mkdirSync(leafDir, { mode: 0o777 });
  fs.chmodSync(leafDir, 0o777);
  const bad = write({ ...raw, listeners: { "cluster-gw": { planes: ["data", "connect", "control"], ports: { data: badData, connect: badConnect, control: badControl }, host: "127.0.0.1", tls: false }, "cluster-admin": { planes: ["admin"], socket: path.join(leafDir, "s") } } });
  const liveRun = (async () => {
    const child = spawn(process.execPath, [main, "serve"], { env: env(good, stateDir()), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    while (!out.includes("\n") && child.exitCode === null) await new Promise((r) => setTimeout(r, 2));
    const ready = JSON.parse(out.split("\n")[0]!);
    assert.deepEqual(ready, { event: "ready", role: "gateway", mode: "cluster", policySha256: good.sha, listeners: ["cluster-gw.data", "cluster-gw.connect", "cluster-gw.control", "cluster-admin"] });
    assert.equal((await call(data, "GET", "/healthz", {})).status, 200);
    child.kill("SIGTERM");
    const [code] = (await once(child, "exit")) as [number];
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out.trim().split("\n").at(-1)!), { ...ready, event: "unavailable", code: "shutdown" });
  })();
  const [_, refused, pinned] = await Promise.all([
    liveRun,
    runServe(["serve"], env(bad, stateDir())),
    runServe(["serve"], { ...env(good, stateDir()), BLACKSAND_POLICY_SHA256: "0".repeat(64) }),
  ]);
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, "bind_unsafe\n");
  assert.equal(refused.stdout, "");
  assert.deepEqual([pinned.status, pinned.stderr], [1, "pin_mismatch\n"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

// Protects (round 1 fixes item 22, A13): the shared paths harness provisions what the host's own bind rules demand, so the socket
// suite reaches its assertions on Linux as on the Mac: shared leaves at the platform's mode (2750 with setgid on Linux, 0750 on
// Darwin), private leaves 0700, all under a root whose every ancestor passes listen.ts's ancestor rule. Breaks if the harness
// hard-codes one platform's mode again (Linux: "cli-gw has mode 0750, not 2750") or roots itself under /tmp (1777).
test("R1-22 A13 the paths harness lays out leaves by the host's platform rules under a trusted root", () => {
  const modeOf = (name: string) => fs.statSync(path.join(p.dir, name)).mode & 0o7777;
  for (const name of ["cli-gw", "cli-control", "apps-control", "serve-control"]) assert.equal(modeOf(name), SHARED_LEAF_MODE[realSystem.platform], name);
  for (const name of ["serve-data", "admin"]) assert.equal(modeOf(name), 0o700, name);
  assert.doesNotThrow(() => checkAncestors(path.join(p.dir, "cli-gw"), realSystem));
  assert.equal(SHARED_LEAF_MODE.linux, 0o2750);
});

// R1-23 A14: a repeated `gateway init` exits 1 with the §6 service code alone on stderr, never a free-form message.
test("R1-23 A14 gateway init on a non-empty state directory exits 1 with state_unavailable and LF", () => {
  const dir = testRoot("gw-init-");
  const state = path.join(dir, "state");
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const run = () => spawnSync(process.execPath, [main, "init"], { env: { PATH: process.env.PATH ?? "", BLACKSAND_STATE_DIR: state }, encoding: "utf8" });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const again = run();
  assert.deepEqual([again.status, again.stderr, again.stdout], [1, "state_unavailable\n", ""]);
});
