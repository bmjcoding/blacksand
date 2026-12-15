// The runner against a scripted cluster and a loopback gateway control plane:
// what it checks before anything is created, the order of admission, sandbox,
// agent, close and receipt, renewal (and re-admission after a gateway
// restart), the receipt's verification, teardown by UID, and what never
// leaves the runner (the signing key, the bearer, the user's tokens). Breaks
// if the runner launches past a failed check, skips the close or the receipt,
// accepts an unverifiable receipt as complete, or lets a secret reach the
// sandbox or the record.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { profileSha256 } from "../../../services/gateway/src/qualify.ts";
import { Unanswered } from "../../../services/gateway/src/run-client.ts";
import { AGENTS, launchProfile } from "../src/agents.ts";
import { DEADLINE, LABEL, NS, runNames, sandboxObjects } from "../src/manifests.ts";
import { FLOOR } from "../src/node.ts";
import { parseAllow, sha256 } from "../src/policy.ts";
import { provisionReceipts, receiptDir } from "../src/receipt.ts";
import { recordProblems, type RunRecord } from "../src/record.ts";
import { controlClient } from "../src/gateway.ts";
import { hostBundle, reconcile, runOnce, type RunDeps, type RunSpec } from "../src/run.ts";
import { AGENT_IMAGE, GATEWAY_IP, TRIPWIRE_IMAGE, fakeCluster, fakeRepo, gatewayPods, gatewaySet, labelled, type Call } from "./fake-cluster.ts";
import { BEARER, fakeGateway, releaseOf, type FakeGatewayOptions } from "./fixtures/fake-gateway.ts";

/** One real repository for the file; each run gets its own output directory. */
const repo = fakeRepo();

/** The run's calls as the gateway records them: a model call, a refusal and a tunnel. */
const CALLS = () => [
  { kind: "call", event: "accept", id: "a1", opKind: "model", operation: "messages", model: "claude-opus-5-5" },
  { kind: "deny", event: "deny", reason: "policy_denied" },
  { kind: "call", event: "end", id: "a1", result: "ok", status: 200, returned_model: "claude-opus-5-5-20261001" },
  { kind: "call", event: "accept", id: "t1", opKind: "tunnel", operation: "connect", host: "example.com", port: 443 },
  { kind: "call", event: "end", id: "t1", result: "ok" },
];

async function setup(overrides: Parameters<typeof fakeCluster>[2] = {}, extra: Partial<RunDeps> = {}, existing: Record<string, any>[] = [], gw: FakeGatewayOptions = {}) {
  const gateway = await fakeGateway({ calls: CALLS, ...gw });
  const cluster = fakeCluster(repo.head, repo.exportTar, overrides, existing);
  let time = Date.parse("2026-11-01T00:00:00Z");
  let hex = 0;
  const deps: RunDeps = {
    kubectl: cluster.kubectl,
    now: () => (time += 1000),
    randomHex: (bytes) => (hex++ ? "f".repeat(bytes * 2) : "abcdef012345"),
    bundle: hostBundle,
    progress: () => {},
    sleep: async () => {},
    ...extra,
  };
  const base: Omit<RunSpec, "release"> = {
    repo: repo.repo,
    prompt: "add a file",
    agent: "fake",
    model: "claude-opus-5-5",
    models: ["claude-opus-5-5"],
    operations: ["messages"],
    billing: ["subscription:anthropic"],
    tools: [],
    allow: [parseAllow("example.com:443")],
    image: AGENT_IMAGE,
    toolsImage: null,
    tripwireImage: TRIPWIRE_IMAGE,
    gateway: gateway.settings,
    timeoutSeconds: 60,
    key: "case-7/repeat-2",
    out: receiptDir(provisionReceipts(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-run-"))), "case-7/repeat-2"),
    fake: { allowed: "example.com:443", denied: "example.org:443", direct: ["1.1.1.1:443"] },
  };
  const spec: RunSpec = { release: releaseOf(base), ...base };
  return { cluster, deps, spec, gateway };
}

const index = (calls: Call[], match: (c: Call) => boolean) => calls.findIndex(match);
const deletes = (calls: Call[]) => calls.filter((c) => c.args[0] === "delete");
/** What each delete named, and the UID it required. */
const deleted = (calls: Call[]) => deletes(calls).map((c) => [c.args[c.args.indexOf("--raw") + 1], (JSON.parse(c.stdin) as { preconditions: { uid: string } }).preconditions.uid]);
const NOW = Date.parse("2026-11-01T00:00:00Z") / 1000;
const v2 = (r: Awaited<ReturnType<typeof runOnce>>) => r as RunRecord;
const methods = (g: { calls: { method: string }[] }) => g.calls.map((c) => c.method);

/** Every object a live run has, as the runner creates them (the controller adds the Pod). */
function runObjects(id: string, deadline: number | null) {
  const names = runNames(id);
  const made = sandboxObjects({ names, image: AGENT_IMAGE, toolsImage: null, tripwire: { image: TRIPWIRE_IMAGE, canary: { host: "10.43.0.10", port: 53 } }, gateway: { name: "gateway.blacksand.example", ip: GATEWAY_IP }, inputs: {}, env: {}, deadlineSeconds: 600, shutdownTime: "2026-11-01T00:10:00.000Z", deadline: deadline ?? 0 }) as Record<string, any>[];
  if (deadline === null) for (const o of made) (delete o.metadata.annotations[DEADLINE], o.spec?.podTemplate && delete o.spec.podTemplate.metadata.annotations[DEADLINE]);
  return made;
}
const of = (cluster: { objects: Record<string, any>[] }, id: string) => cluster.objects.filter((o) => o.metadata.labels?.[LABEL.run] === id).map((o) => `${o.metadata.namespace}/${o.kind}/${o.metadata.name}`).sort();
const created = (calls: Call[]) => calls.some((c) => c.args[0] === "create");
const createdItems = (calls: Call[]) => calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Record<string, any>[] }).items);

test("a run is admitted, runs, is closed, and its verified receipt and lines are kept outside the gateway", async () => {
  const { cluster, deps, spec, gateway } = await setup();
  const record = v2(await runOnce(spec, deps));
  assert.deepEqual(recordProblems(record), []);
  assert.equal(record.run.status, "completed", record.run.error ?? "");
  assert.equal(record.run.complete, true, JSON.stringify(record.gateway.problems));
  assert.equal(record.sandbox.name, "sabcdef012345");
  assert.equal(record.sandbox.runtime_class, FLOOR.runtimes.sandbox);
  assert.equal(record.source.base, repo.head);
  // The gateway block: its identity, the Pod checked at preflight, and the receipt's bounds, count and digests.
  const g = record.gateway;
  assert.equal(g.issuer, "lab");
  assert.match(g.run, /^lab-[0-9]+\.f{32}$/);
  assert.equal(g.session, `lab-s${"f".repeat(32)}`);
  assert.equal(g.pod_ip, GATEWAY_IP);
  assert.equal(g.image_digest, `sha256:${"a".repeat(64)}`);
  assert.equal(g.rows, 8, "admit, five call and refusal lines, closing and end; not the other run's line");
  assert.ok((g.last_seq ?? 0) - (g.first_seq ?? 0) + 1 > (g.rows ?? 0), "another run's line sits between: a legal gap");
  const lines = fs.readFileSync(path.join(spec.out, "gateway.jsonl"));
  assert.equal(sha256(lines), g.digest, "shasum gateway.jsonl is the receipt's digest");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(spec.out, "gateway-receipt.json"), "utf8")).digest, g.digest);
  // What the run did, from its own lines.
  assert.deepEqual(record.egress.model_calls, [{ operation: "messages", model: "claude-opus-5-5", result: "ok", status: 200, returned_model: "claude-opus-5-5-20261001" }]);
  assert.deepEqual(record.egress.tunnels, [{ host: "example.com", port: 443, result: "ok" }]);
  assert.deepEqual(record.egress.denied, { policy_denied: 1 });
  // The grant it asked for.
  assert.deepEqual(record.policy.grants, { allowedTools: [], allowedModels: ["claude-opus-5-5"], billing: ["subscription:anthropic"], operations: ["messages"], egress: [{ host: "example.com", port: 443, private: false }], intranet: [], creditFallback: false, repos: {} });
  // Exactly its three objects, the controller's Pod among them, each by the UID it was found with; never the gateway's.
  assert.deepEqual(deleted(cluster.calls).map(([p]) => p).sort(), [
    "/api/v1/namespaces/blacksand-runs/configmaps/sabcdef012345",
    "/api/v1/namespaces/blacksand-runs/pods/sabcdef012345",
    "/apis/agents.x-k8s.io/v1beta1/namespaces/blacksand-runs/sandboxes/sabcdef012345",
  ]);
  assert.deepEqual(record.cleanup, { status: "verified-absent", remaining: [], foreign: [] });
  for (const file of ["record.json", "patch.diff", "agent.stdout", "agent.stderr", "gateway.jsonl", "gateway-receipt.json", "policies.json", "prepare.txt", "workspace.tar"]) assert.ok(fs.existsSync(path.join(spec.out, file)), file);
  assert.equal(fs.statSync(path.join(spec.out, "record.json")).mode & 0o777, 0o600);
  assert.equal(record.policy.effective_sha256, record.artifacts.find((a) => a.file === "policies.json")?.sha256, "the policy digest is the file's");
  // The control plane: one admission, one close, one receipt page; the claim names the full IDs.
  assert.deepEqual(methods(gateway), ["PUT", "DELETE", "GET"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(spec.out, "claim.json"), "utf8")).gateway, { issuer: "lab", run: g.run, session: g.session });
  // The launch profile as qualification evidence names it.
  assert.equal(record.agent.profile_sha256, profileSha256(launchProfile(AGENTS.fake)));
});

test("admission comes before the sandbox; freeze, export, close and the receipt come before teardown", async () => {
  const { cluster, deps, spec, gateway } = await setup();
  const order: string[] = [];
  const kubectl = deps.kubectl;
  const seen = (what: string) => (order.includes(what) ? null : order.push(what));
  deps.kubectl = async (args, o) => {
    const at = gateway.calls.length;
    if (at && !order.includes(`gateway:${at}`)) for (let i = 1; i <= at; i++) seen(`gateway:${i}`);
    if (args[0] === "create") seen("create");
    if (args[0] === "exec") seen(`exec:${args.at(-1)}`);
    if (args[0] === "delete") seen("delete");
    return kubectl(args, o);
  };
  await runOnce(spec, deps);
  const at = (what: string) => order.indexOf(what);
  assert.ok(at("gateway:1") < at("create"), "PUT before the Sandbox exists");
  assert.ok(at("exec:agent") < at("exec:freeze") && at("exec:freeze") < at("exec:export"), "agent, freeze, export");
  assert.ok(at("gateway:3") < at("delete"), "DELETE and the receipt before teardown");
  assert.deepEqual(methods(gateway), ["PUT", "DELETE", "GET"]);
  assert.ok(index(cluster.calls, (c) => c.args[0] === "create") >= 0);
});

test("the sandbox holds the run key and nothing else secret: no signing key, no bearer; the gateway gets only the key's digest", async () => {
  const { cluster, deps, spec, gateway } = await setup();
  const record = v2(await runOnce(spec, deps));
  const key = "f".repeat(64);
  const sandboxCreate = cluster.calls.find((c) => c.args[0] === "create" && c.stdin.includes('"kind":"Sandbox"'));
  assert.ok(sandboxCreate?.stdin.includes(key), "the run key");
  assert.ok(!sandboxCreate?.stdin.includes(BEARER), "never the control bearer");
  assert.ok(!sandboxCreate?.stdin.includes("PRIVATE KEY"), "never the signing key");
  const put = gateway.calls.find((c) => c.method === "PUT");
  assert.equal(put?.body?.runKeySha256, sha256(key));
  assert.ok(!JSON.stringify(put?.body).includes(key), "the gateway is told the digest, never the key");
  assert.ok(!fs.readFileSync(path.join(spec.out, "record.json"), "utf8").includes(key), "the record holds env names, not the key");
  // The token's claims: the run's identity, its absolute deadline, its grants, at most 600 s of life.
  const claims = put?.claims;
  assert.equal(claims?.runId, record.gateway.run);
  assert.equal(claims?.sessionId, record.gateway.session);
  assert.equal(claims?.sub, "abcdef012345");
  assert.ok(claims && claims.exp - claims.iat <= 600 && claims.exp <= claims.deadline);
  assert.deepEqual(claims?.grants, record.policy.grants);
  // The sandbox reaches the gateway by name: hostAliases maps it to the checked IP, and the proxy and base use the name.
  const sandbox = createdItems(cluster.calls).find((o) => o.kind === "Sandbox");
  const pod = sandbox?.spec.podTemplate.spec;
  assert.deepEqual(pod.hostAliases, [{ ip: GATEWAY_IP, hostnames: ["gateway.blacksand.example"] }]);
  const env = Object.fromEntries((pod.containers[0].env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
  assert.equal(env.HTTPS_PROXY, `https://run:${key}@gateway.blacksand.example:3128`);
  assert.equal(env.https_proxy, env.HTTPS_PROXY);
  assert.equal(env.NO_PROXY, `gateway.blacksand.example,${GATEWAY_IP}`);
  assert.equal(env.BLACKSAND_GATEWAY_URL, "https://gateway.blacksand.example:8080");
  assert.equal(env.HTTP_PROXY, undefined, "no plaintext proxy");
  const inputs = createdItems(cluster.calls).find((o) => o.kind === "ConfigMap" && o.metadata.namespace === NS.runs)?.data;
  assert.match(inputs["gateway-ca.pem"], /BEGIN CERTIFICATE/, "the installation CA, for the clients");
});

test("without the egress floor nothing is created and nothing is admitted", async () => {
  for (const override of [{ "get runtimeclass": { stdout: Buffer.from(JSON.stringify({ handler: FLOOR.runtimes.sandbox })) } }, { "get nodes": { stdout: Buffer.from('{"items":[]}') } }]) {
    const { cluster, deps, spec, gateway } = await setup(override);
    const record = v2(await runOnce(spec, deps));
    assert.equal(record.run.status, "failed");
    assert.match(record.run.error ?? "", /egress floor/);
    assert.equal(created(cluster.calls), false);
    assert.deepEqual(methods(gateway), []);
  }
});

test("a gateway Pod that isn't Ready, in range, on its pin and alone stops the run before admission", async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [gatewayPods(GATEWAY_IP, `registry.example.com/blacksand/gateway@sha256:${"1".repeat(64)}`), /isn't running its pinned image/],
    [gatewayPods(GATEWAY_IP, undefined, false), /isn't Ready/],
    [gatewayPods("10.42.0.7"), /isn't in 10\.247\.1\.0\/24/],
    [{ items: [...gatewayPods().items, ...gatewayPods().items] }, /2 gateway Pods/],
    [{ items: [] }, /0 gateway Pods/],
  ];
  for (const [pods, error] of cases) {
    const { cluster, deps, spec, gateway } = await setup({ "get pods": { stdout: Buffer.from(JSON.stringify(pods)) } });
    const record = v2(await runOnce(spec, deps));
    assert.match(record.run.error ?? "", error);
    assert.equal(created(cluster.calls), false);
    assert.deepEqual(methods(gateway), [], "never admitted");
    assert.equal(record.run.complete, false);
  }
});

test("a NetworkPolicy blacksand didn't create, a missing one, or a changed sandbox policy stops the run before anything", async () => {
  const items = (names: string[], spec: unknown = { podSelector: {} }) => ({ stdout: Buffer.from(JSON.stringify({ items: names.map((name) => ({ metadata: { name }, spec })) })) });
  const cases: [Record<string, any>, RegExp][] = [
    [{ "get networkpolicy": items(["default-deny", "sandbox-egress", "allow-all-egress"]) }, /allow-all-egress/],
    [{ "get networkpolicy": items(["default-deny"]) }, /missing sandbox-egress/],
    [{ "get networkpolicy": items(["default-deny", "sandbox-egress"]) }, /isn't the one for this gateway's ports/],
  ];
  for (const [override, error] of cases) {
    const { cluster, deps, spec, gateway } = await setup(override);
    const record = v2(await runOnce(spec, deps));
    assert.match(record.run.error ?? "", error);
    assert.equal(created(cluster.calls), false);
    assert.deepEqual(methods(gateway), []);
    assert.equal(record.cleanup.status, "not-run");
  }
});

test("a refused admission, or one naming another policy or image, never starts the sandbox, and the run is still closed", async () => {
  const cases: [FakeGatewayOptions, RegExp][] = [
    [{ refusePut: () => ({ status: 403, refusal: "policy_denied" }) }, /403 policy_denied/],
    [{ admitted: { policySha256: "9".repeat(64) } }, /loaded policy isn't the pinned one/],
    [{ admitted: { imageDigest: `sha256:${"9".repeat(64)}` } }, /another image than the pinned one/],
  ];
  for (const [gw, error] of cases) {
    const { cluster, deps, spec, gateway } = await setup({}, {}, [], gw);
    const record = v2(await runOnce(spec, deps));
    assert.match(record.run.error ?? "", error);
    assert.ok(!cluster.calls.some((c) => c.stdin.includes('"kind":"Sandbox"')), "no sandbox");
    assert.equal(methods(gateway)[1], "DELETE", "closed all the same");
    assert.equal(record.run.complete, false);
  }
});

test("a sandbox that reaches the canary directly is stopped before the agent runs, and the run is closed and torn down", async () => {
  const { cluster, deps, spec, gateway } = await setup({ "logs tripwire": { stdout: Buffer.from('{"canary":"10.43.0.10:53","reached":true}\n') } });
  const record = v2(await runOnce(spec, deps));
  assert.match(record.run.error ?? "", /floor isn't in effect/);
  assert.ok(!cluster.calls.some((c) => c.args[0] === "exec" && c.args.at(-1) === "agent"), "the agent never ran");
  assert.deepEqual(methods(gateway), ["PUT", "DELETE", "GET"]);
  assert.equal(record.cleanup.status, "verified-absent");
});

test("a receipt that doesn't verify makes the run incomplete, whatever the agent did", async () => {
  const cases: [FakeGatewayOptions, RegExp][] = [
    [{ tamperPage: (a) => void (a.lines[2] = (a.lines[2] ?? "").replace('"reason":"policy_denied"', '"reason":"tampered"')) }, /don't hash to the receipt's digest/],
    [{ tamperPage: (a) => void a.lines.splice(1, 1) }, /counts 8 lines, 7 came back/],
    [{ tamperPage: (a) => void (a.lines[1] = (a.lines[1] ?? "").replace(/"run":"[^"]+"/, '"run":"lab-intruder.1"')) }, /another run's/],
    [{ calls: () => [{ kind: "call", event: "accept", id: "a9", operation: "messages" }] }, /accepted and never ended/],
    [{ tamperPage: (a) => void (a.receipt.session = "lab-sother") }, /pages belong to another receipt than the close returned/],
  ];
  for (const [gw, problem] of cases) {
    const { deps, spec } = await setup({}, {}, [], gw);
    const record = v2(await runOnce(spec, deps));
    assert.equal(record.run.status, "completed", record.run.error ?? "");
    assert.equal(record.run.complete, false);
    assert.ok(record.gateway.problems.some((p) => problem.test(p)), `${problem}: ${record.gateway.problems.join("; ")}`);
    assert.match(record.run.error ?? "", /verified receipt/);
    assert.deepEqual(recordProblems(record), []);
  }
});

test("a receipt is read page by page to the run's last line", async () => {
  const { deps, spec, gateway } = await setup({}, {}, [], { pageLimit: 2 });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.complete, true, JSON.stringify(record.gateway.problems));
  const gets = gateway.calls.filter((c) => c.method === "GET");
  assert.equal(gets.length, 4, "8 lines, 2 a page");
  assert.match(gets[0]?.path ?? "", /\/receipt\?after=0&limit=500$/);
  assert.equal(fs.readFileSync(path.join(spec.out, "gateway.jsonl"), "utf8").trim().split("\n").length, 8);
});

/** Lets the event loop turn a while: an answer in flight is read, and what follows it scheduled. */
const settle = async () => {
  for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Lets the event loop run (sockets, promises) until `done` holds, without timers (they're mocked). */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 5000 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(done(), "timed out waiting");
}

test("authority is renewed every 240 s with a full PUT, and re-sent at once after the gateway restarts (run_unknown)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let gw: Awaited<ReturnType<typeof setup>>["gateway"] | null = null;
  const { deps, spec, gateway } = await setup({
    "exec agent": async () => {
      const puts = () => gw?.calls.filter((c) => c.method === "PUT").length ?? 0;
      t.mock.timers.tick(240_000);
      await until(() => puts() === 2);
      await settle(); // the answer read and the next renewal scheduled
      gw?.restart();
      t.mock.timers.tick(240_000);
      await until(() => puts() === 4);
      return { stdout: Buffer.from('{"done":true}\n') };
    },
  });
  gw = gateway;
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.complete, true, `${record.run.error} ${record.gateway.problems.join("; ")}`);
  const puts = gateway.calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 4, "admit, renew, run_unknown, re-admit");
  assert.equal(record.gateway.renewals, 2);
  // Every renewal is the full body with a fresh token for the same run, session, key and deadline.
  for (const put of puts) {
    assert.deepEqual(Object.keys(put.body ?? {}).sort(), ["deadline", "delegations", "runKeySha256", "token"]);
    assert.equal(put.claims?.runId, record.gateway.run);
    assert.equal(put.body?.runKeySha256, puts[0]?.body?.runKeySha256);
  }
  assert.notEqual(puts[0]?.claims?.jti, puts[1]?.claims?.jti);
});

// Item 31: a refused renewal stopped only the timer, and the agent kept working without authority until it finished. The
// refusal now cuts the run's work at once; cleanup still runs. Breaks if the agent's step isn't aborted by the refusal (this
// test's agent waits for that signal), or if close and teardown don't follow.
test("a renewal the gateway refuses stops the agent at once, the run incomplete, and still closes and tears down", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cut = false;
  const { cluster, deps, spec, gateway } = await setup({
    "exec agent": async (_call, options) => {
      t.mock.timers.tick(240_000);
      await until(() => options.signal?.aborted === true);
      cut = true;
      throw options.signal?.reason;
    },
  }, {}, [], { refusePut: (n) => (n === 2 ? { status: 403, refusal: "run_killed" } : null) });
  const record = v2(await runOnce(spec, deps));
  assert.ok(cut, "the agent's step was aborted by the refusal");
  assert.equal(record.run.status, "failed");
  assert.equal(record.run.complete, false);
  assert.match(record.run.error ?? "", /403 run_killed/);
  assert.ok(record.gateway.problems.some((p) => /renewal stopped: .*403 run_killed/.test(p)), record.gateway.problems.join("; "));
  assert.equal(gateway.calls.filter((c) => c.method === "PUT").length, 2, "no PUT after the refusal");
  assert.equal(methods(gateway).at(2), "DELETE", "still closed");
  assert.equal(record.cleanup.status, "verified-absent");
  assert.equal(cluster.calls.filter((c) => c.args[0] === "exec" && c.args.at(-1) === "export").length, 0, "nothing exported past the refusal");
});

// Item 31: at the run's absolute deadline the loop renewed once more and the run went on. Now no PUT is sent at the deadline
// and the run's work is cut. Breaks if a PUT goes at or past the deadline, or the agent isn't aborted there.
test("the run's deadline stops the agent, with no renewal at or past it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = Date.parse("2026-11-01T00:00:00Z");
  let cut = false;
  const { deps, spec, gateway } = await setup({
    "exec agent": async (_call, options) => {
      clock += 3_600_000; // the agent has run past the run's absolute deadline (40 s after its start)
      t.mock.timers.tick(240_000);
      await until(() => options.signal?.aborted === true);
      cut = true;
      throw options.signal?.reason;
    },
  }, { now: () => (clock += 1000) });
  const record = v2(await runOnce({ ...spec, timeoutSeconds: 10, slackSeconds: 30 }, deps));
  assert.ok(cut, "the agent's step was aborted at the deadline");
  assert.equal(record.run.complete, false);
  assert.match(record.run.error ?? "", /the run reached its deadline/);
  const puts = gateway.calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 1, "the admission only: no renewal at the deadline");
});

test("a gateway Pod whose address changes mid-run ends the run, incomplete, and it is never replayed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let moved = false;
  const { cluster, deps, spec, gateway } = await setup({
    "get pods": () => ({ stdout: Buffer.from(JSON.stringify(gatewayPods(moved ? "10.247.1.44" : GATEWAY_IP))) }),
    "exec agent": async (_call, options) => {
      moved = true;
      t.mock.timers.tick(240_000);
      await until(() => options.signal?.aborted === true);
      throw options.signal?.reason;
    },
  });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.status, "failed");
  assert.equal(record.run.complete, false);
  assert.match(record.run.error ?? "", /address changed from 10\.247\.1\.9 to 10\.247\.1\.44/);
  assert.equal(gateway.calls.filter((c) => c.method === "PUT").length, 1, "no renewal past the move, no replay");
  assert.equal(methods(gateway).at(1), "DELETE", "still closed");
  assert.equal(record.cleanup.status, "verified-absent");
  assert.equal(cluster.calls.filter((c) => c.args[0] === "exec" && c.args.at(-1) === "agent").length, 1);
});

// k3s run F3: control was a fixed https://HOST:PORT, and on k3s the only address is the gateway Pod's, which a replacement
// changes: the interrupted run's close and receipt read went to the old address and failed, though the replacement held the
// receipt. Now control is the checked Pod's address (`pod`), and the close goes to the one Ready gateway Pod then, waited
// for while it starts. Breaks if the close or receipt read dials the old address, or goes before the replacement is Ready.
test("a gateway Pod replaced mid-run at a new address: the run ends incomplete, and its close and receipt reach the replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const NEW_IP = "10.247.1.44";
  let phase: "old" | "gone" | "starting" | "ready" = "old";
  const { cluster, deps, spec, gateway } = await setup({
    "get pods": () => {
      const pods = phase === "old" ? gatewayPods(GATEWAY_IP) : phase === "gone" ? { items: [] } : gatewayPods(NEW_IP, undefined, phase === "ready", "replacement-pod-uid");
      if (phase === "gone") phase = "starting";
      else if (phase === "starting") phase = "ready";
      return { stdout: Buffer.from(JSON.stringify(pods)) };
    },
    "exec agent": async (_call, options) => {
      phase = "gone";
      t.mock.timers.tick(240_000);
      await until(() => options.signal?.aborted === true);
      throw options.signal?.reason;
    },
  });
  // The fake gateway answers on its socket; what's checked is the Pod address each call was made to.
  const dialed: string[] = [];
  deps.control = (_settings, address) => {
    const fake = controlClient(gateway.settings);
    return (method, target, body, signal) => (dialed.push(`${method} ${address()}`), fake(method, target, body, signal));
  };
  const record = v2(await runOnce({ ...spec, gateway: { ...spec.gateway, control: "pod" } }, deps));
  assert.equal(record.run.complete, false);
  assert.match(record.run.error ?? "", /there are 0 gateway Pods, not one/);
  assert.deepEqual(dialed, [`PUT ${GATEWAY_IP}`, `DELETE ${NEW_IP}`, `GET ${NEW_IP}`], "admitted at the checked Pod; closed and read at the replacement once Ready");
  assert.deepEqual(record.gateway.problems.filter((p) => p.startsWith("no verified receipt")), [], record.gateway.problems.join("; "));
  assert.ok(record.gateway.problems.includes("the gateway Pod was replaced during the run (gateway-pod-uid → replacement-pod-uid): its receipt comes from the replacement"), record.gateway.problems.join("; "));
  assert.ok((record.gateway.rows ?? 0) > 0, "the receipt came back");
  assert.equal(record.gateway.pod_ip, GATEWAY_IP, "the record names the Pod the sandbox was given");
  assert.equal(record.cleanup.status, "verified-absent");
  assert.equal(cluster.calls.filter((c) => c.args[0] === "exec" && c.args.at(-1) === "agent").length, 1, "never replayed");
});

// k3s run O2 (fix 12): an env var set on the gateway's StatefulSet by hand (NODE_EXTRA_CA_CERTS) survived every re-install,
// since `kubectl apply` keeps what it didn't set, and the runner's pins (image, policy) didn't see it. Breaks if a set whose
// container isn't gateway-install's rendering for this release (an extra, changed or missing env var, a token by value,
// another image, args, envFrom, a sidecar) admits a run, if the error quotes a value, or if the installer's own token
// references stop one.
test("a gateway StatefulSet edited outside the installer stops the run before admission; the installer's token references don't", async () => {
  const OTHER = `registry.example.com/blacksand/gateway@sha256:${"1".repeat(64)}`;
  const drifted: [(c: Record<string, any>) => void, RegExp][] = [
    [(c) => c.env.push({ name: "NODE_EXTRA_CA_CERTS", value: "/etc/blacksand/tls/ca.crt" }), /env NODE_EXTRA_CA_CERTS isn't the installer's/],
    [(c) => (c.env[1].value = "0".repeat(64)), /env BLACKSAND_POLICY_SHA256 differs/],
    [(c) => c.env.splice(4, 1), /env BLACKSAND_TLS_CERT_FILE is missing/],
    [(c) => c.env.push({ name: "BLACKSAND_HOOK_CONTENT_SCAN_TOKEN", value: "tok-by-value" }), /env BLACKSAND_HOOK_CONTENT_SCAN_TOKEN isn't the installer's/],
    [(c) => c.env.push({ ...c.env[0] }), /env BLACKSAND_POLICY_FILE is set twice/],
    [(c) => (c.image = OTHER), /its image isn't the release's/],
    [(c) => (c.args = ["--inspect=0.0.0.0:9229"]), /its command or args are set/],
    [(c) => (c.envFrom = [{ configMapRef: { name: "extra" } }]), /whole ConfigMap or Secret/],
  ];
  for (const [change, problem] of drifted) {
    const { cluster, deps, spec, gateway } = await setup({ "get statefulset": { stdout: Buffer.from(JSON.stringify(gatewaySet(change))) } });
    const record = v2(await runOnce(spec, deps));
    assert.match(record.run.error ?? "", /the gateway's StatefulSet isn't what gateway-install renders for this release/, problem.source);
    assert.match(record.run.error ?? "", problem);
    assert.doesNotMatch(record.run.error ?? "", /\/etc\/blacksand\/tls\/ca\.crt|0{64}|tok-by-value|9229/, "no value is quoted back");
    assert.deepEqual(methods(gateway), [], "never admitted");
    assert.equal(created(cluster.calls), false, "nothing created");
  }
  const sidecar = gatewaySet();
  (sidecar.spec.template.spec.containers as unknown[]).push({ name: "debug", image: OTHER });
  const extra = await setup({ "get statefulset": { stdout: Buffer.from(JSON.stringify(sidecar)) } });
  assert.match(v2(await runOnce(extra.spec, extra.deps)).run.error ?? "", /it has another container/);
  // The installer's own token references (an MCP token and a hook, by reference to one Secret) are its rendering.
  const tokens = await setup({
    "get statefulset": {
      stdout: Buffer.from(JSON.stringify(gatewaySet((c) => c.env.push(
        { name: "BLACKSAND_UPSTREAM_MCP_TOKEN", valueFrom: { secretKeyRef: { name: "gateway-tokens", key: "mcp-token" } } },
        { name: "BLACKSAND_HOOK_CONTENT_SCAN_TOKEN", valueFrom: { secretKeyRef: { name: "gateway-tokens", key: "hook-content_scan" } } },
      )))),
    },
  });
  const ok = v2(await runOnce(tokens.spec, tokens.deps));
  assert.equal(ok.run.complete, true, `${ok.run.error} ${ok.gateway.problems.join("; ")}`);
});

test("a process still running after the freeze fails the run before the export", async () => {
  const { cluster, deps, spec } = await setup({ "exec freeze": { stdout: Buffer.from("running=42\n") } });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.status, "failed");
  assert.match(record.run.error ?? "", /still running after the freeze/);
  assert.ok(!cluster.calls.some((c) => c.args.includes("export")));
});

test("a failed step still closes the run, reads its receipt and tears down, and the record says it's incomplete", async () => {
  const { cluster, deps, spec, gateway } = await setup({ "exec prepare": { status: 128, stderr: "fatal: not a git repository" } });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.status, "failed");
  assert.equal(record.run.complete, false);
  assert.match(record.run.error ?? "", /prepare failed.*not a git repository/);
  assert.ok(cluster.calls.some((c) => c.args.includes("freeze")), "the sandbox is frozen anyway");
  assert.deepEqual(methods(gateway), ["PUT", "DELETE", "GET"]);
  assert.equal(deletes(cluster.calls).length, 3);
  assert.equal(record.cleanup.status, "verified-absent");
  assert.ok(fs.existsSync(path.join(spec.out, "gateway.jsonl")));
  assert.deepEqual(recordProblems(record), []);
});

test("a clone that isn't the repository's HEAD fails the run", async () => {
  const { deps, spec } = await setup({ "exec prepare": { stdout: Buffer.from(`base=${"9".repeat(40)}\n`) } });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.status, "failed");
  assert.match(record.run.error ?? "", /not the repository's HEAD/);
});

test("cancelling a run still closes it and tears it down, and the record says cancelled", async () => {
  const abort = new AbortController();
  const { cluster, deps, spec, gateway } = await setup({
    "exec agent": () => {
      abort.abort(new Error("cancelled"));
      throw new Error("killed");
    },
  });
  const record = v2(await runOnce(spec, { ...deps, signal: abort.signal }));
  assert.equal(record.run.status, "cancelled");
  assert.equal(record.run.complete, false);
  assert.equal(deletes(cluster.calls).length, 3);
  assert.deepEqual(methods(gateway), ["PUT", "DELETE", "GET"]);
  assert.equal(record.cleanup.status, "verified-absent");
});

test("an object left after teardown is reported, and the run doesn't pass for it", async () => {
  // The API refuses this one delete (its UID no longer matches): it's still there afterwards, so cleanup isn't verified.
  const { cluster, deps, spec } = await setup();
  const kubectl = cluster.kubectl;
  const record = v2(await runOnce(spec, { ...deps, kubectl: (args, o) => (args.includes("/api/v1/namespaces/blacksand-runs/configmaps/sabcdef012345") ? Promise.resolve({ status: 1, stdout: Buffer.alloc(0), stderr: "Error from server (Conflict)" }) : kubectl(args, o)) }));
  assert.equal(record.cleanup.status, "incomplete");
  assert.deepEqual(record.cleanup.remaining, [`${NS.runs}/ConfigMap/sabcdef012345`]);
});

test("an agent that runs past its timeout is recorded as timed out, with its patch", async () => {
  const { deps, spec } = await setup({ "exec agent": { status: null, killed: "timeout" } });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.status, "timed_out");
  assert.equal(record.run.complete, false);
  assert.ok(record.result.patch);
});

test("an agent that floods its output is stopped and the run fails, rather than passing as a timeout", async () => {
  const { deps, spec } = await setup({ "exec agent": { status: null, killed: "output-limit" } });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.status, "failed");
  assert.match(record.run.error ?? "", /64 MiB/);
});

// Item 32 (launch half): a resolved image other than the pin was only recorded, and the agent still ran. Breaks if the agent
// step runs on an image that isn't the pinned one.
test("a resolved agent image that isn't the pinned one stops the run before the agent runs", async () => {
  const other = "docker.io/library/node@sha256:" + "1".repeat(64);
  const { deps, spec } = await setup({
    "get sandbox": { stdout: Buffer.from('{"metadata":{"uid":"sandbox-uid"}}') },
    "get pod": { stdout: Buffer.from(JSON.stringify({ metadata: { uid: "u", ownerReferences: [{ kind: "Sandbox", uid: "sandbox-uid" }] }, spec: { nodeName: "node-a" }, status: { containerStatuses: [{ imageID: other }] } })) },
  });
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.complete, false);
  assert.match(record.run.error ?? "", /isn't running the pinned agent image/);
  assert.equal(record.agent.exit_status, null, "the agent never ran");
  assert.equal(record.cleanup.status, "verified-absent");
});

// Item 32 (launch half): the runner recorded a launch profile digest without comparing it to anything, and took the gateway's
// pins from flags. A run now matches the verified release before its claim: the gateway, the CA, and the model client's image,
// tools image and launch profile. Breaks if a mismatched launch claims a key, touches the cluster or reaches the gateway.
test("a launch that isn't the verified release's stops before the claim, the cluster or the gateway", async () => {
  const { cluster, deps, spec, gateway } = await setup();
  const cases: [Partial<RunSpec>, RegExp][] = [
    [{ image: `docker.io/library/node@sha256:${"1".repeat(64)}` }, /the fake image isn't the release's/],
    [{ toolsImage: `blacksand.local/agent-tools@sha256:${"2".repeat(64)}` }, /the fake tools image isn't the release's/],
    [{ release: { ...spec.release, clients: { fake: { ...(spec.release.clients.fake as NonNullable<RunSpec["release"]["clients"][string]>), profileSha256: "9".repeat(64) } } } }, /the fake launch profile isn't the release's/],
    [{ release: { ...spec.release, clients: {} } }, /the release pins no fake client/],
    [{ release: { ...spec.release, policySha256: "9".repeat(64) } }, /the policy digest isn't the release's/],
    [{ release: { ...spec.release, gatewayImage: spec.gateway.image.replace(/a{4}$/, "0000") } }, /the gateway image isn't the release's/],
    [{ release: { ...spec.release, caSha256: "9".repeat(64) } }, /the trusted roots file isn't the release's installation CA/],
  ];
  for (const [change, problem] of cases) await assert.rejects(runOnce({ ...spec, ...change }, deps), problem, problem.source);
  assert.deepEqual(cluster.calls, [], "the cluster untouched");
  assert.deepEqual(gateway.calls, [], "the gateway untouched");
  assert.ok(!fs.existsSync(spec.out), "no claim");
});

// The 0f.4 ruling: the runner can ask for the gateway's internal credit fallback, off unless given, so owner qualification can
// exercise the opted-in case. Breaks if the grant says true without the flag, or false with it.
test("the credit fallback is in the signed grant only when the run asks for it", async () => {
  for (const asked of [false, true]) {
    const { deps, spec, gateway } = await setup();
    const record = v2(await runOnce({ ...spec, ...(asked ? { creditFallback: true } : {}) }, deps));
    assert.equal(record.run.complete, true, record.run.error ?? "");
    assert.equal(gateway.calls.find((c) => c.method === "PUT")?.claims?.grants.creditFallback, asked);
    assert.equal(record.policy.grants.creditFallback, asked);
  }
});

test("two runs live at once: starting one leaves the other alone, its controller-made Pod included", async () => {
  const { cluster, deps, spec } = await setup({}, {}, runObjects("aaaaaaaaaaaa", NOW + 600));
  const live = of(cluster, "aaaaaaaaaaaa");
  assert.ok(live.includes("blacksand-runs/Pod/saaaaaaaaaaaa"), "the controller's Pod is in the list reconcile sees");
  const record = v2(await runOnce(spec, deps));
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.deepEqual(of(cluster, "aaaaaaaaaaaa"), live, "every object of the other run is still there");
  assert.ok(!deletes(cluster.calls).some((c) => c.args.some((a) => a.includes("aaaaaaaaaaaa"))));
});

test("an expired run is deleted object by object, each by its UID, while a live one stays", async () => {
  const { cluster } = await setup({}, {}, [...runObjects("aaaaaaaaaaaa", NOW - 1), ...runObjects("bbbbbbbbbbbb", NOW + 600)]);
  const uids = new Map(cluster.objects.map((o) => [`${o.metadata.namespace}/${o.kind}/${o.metadata.name}`, o.metadata.uid]));
  assert.deepEqual(await reconcile(cluster.kubectl, NOW * 1000), { deleted: ["aaaaaaaaaaaa"], undated: [], foreign: [] });
  assert.deepEqual(of(cluster, "aaaaaaaaaaaa"), []);
  assert.equal(of(cluster, "bbbbbbbbbbbb").length, 3);
  assert.equal(deleted(cluster.calls).length, 3);
  for (const [p, uid] of deleted(cluster.calls)) assert.ok([...uids.values()].includes(uid ?? ""), `${p} named the UID it was found with`);
});

test("a live run whose Pod lacks the deadline still isn't deleted, and an undated run is reported, never deleted", async () => {
  const { cluster } = await setup({}, {}, runObjects("aaaaaaaaaaaa", NOW + 600));
  for (const o of cluster.objects) if (o.kind === "Pod" && o.metadata.name === "saaaaaaaaaaaa") delete o.metadata.annotations[DEADLINE];
  assert.deepEqual(await reconcile(cluster.kubectl, NOW * 1000), { deleted: [], undated: [], foreign: [] });
  const undated = await setup({}, {}, runObjects("cccccccccccc", null));
  assert.deepEqual(await reconcile(undated.cluster.kubectl, NOW * 1000), { deleted: [], undated: ["cccccccccccc"], foreign: [] });
  assert.equal(of(undated.cluster, "cccccccccccc").length, 3);
});

test("a foreign labelled object, an older version's per-run proxy among them, survives reconcile and teardown, and is reported", async () => {
  const foreign = [
    labelled("ConfigMap", NS.runs, "foreign-owner-config", { [LABEL.run]: "feedfeedfeed" }, null),
    labelled("ConfigMap", NS.runs, "sabcdef012345-extra", { [LABEL.run]: "abcdef012345", [LABEL.role]: "sandbox" }, NOW - 1),
    labelled("Pod", NS.egress, "pabcdef012345", { [LABEL.run]: "abcdef012345", [LABEL.role]: "proxy" }, NOW - 1),
  ];
  const { cluster, deps, spec } = await setup({}, {}, foreign);
  assert.deepEqual((await reconcile(cluster.kubectl, NOW * 1000)).foreign, ["blacksand-egress/Pod/pabcdef012345", "blacksand-runs/ConfigMap/foreign-owner-config", "blacksand-runs/ConfigMap/sabcdef012345-extra"]);
  assert.equal(deletes(cluster.calls).length, 0, "nothing is deleted for them");
  const record = v2(await runOnce(spec, deps));
  assert.ok(record.cleanup.foreign.includes("blacksand-runs/ConfigMap/sabcdef012345-extra"));
  for (const name of ["foreign-owner-config", "sabcdef012345-extra", "pabcdef012345"]) assert.ok(cluster.objects.some((o) => o.metadata.name === name), name);
});

test("a Pod with the sandbox's name but another Sandbox as its owner isn't the run's", async () => {
  const { cluster } = await setup({}, {}, runObjects("aaaaaaaaaaaa", NOW - 1));
  const pod = cluster.objects.find((o) => o.kind === "Pod" && o.metadata.name === "saaaaaaaaaaaa");
  pod!.metadata.ownerReferences[0].uid = "some-other-sandbox";
  const result = await reconcile(cluster.kubectl, NOW * 1000);
  assert.deepEqual(result.foreign, ["blacksand-runs/Pod/saaaaaaaaaaaa"]);
  assert.deepEqual(of(cluster, "aaaaaaaaaaaa"), ["blacksand-runs/Pod/saaaaaaaaaaaa"], "the rest of the expired run went; that Pod stayed");
});

test("every run starts by deleting expired runs, before it creates anything", async () => {
  const { cluster, deps, spec } = await setup({}, {}, runObjects("aaaaaaaaaaaa", NOW - 600));
  await runOnce(spec, deps);
  const firstDelete = index(cluster.calls, (c) => c.args[0] === "delete");
  assert.ok(firstDelete >= 0 && firstDelete < index(cluster.calls, (c) => c.args[0] === "create"));
  assert.deepEqual(of(cluster, "aaaaaaaaaaaa"), []);
});

test("specs that can't run safely are refused before the cluster or the gateway is touched", async () => {
  const { spec: base } = await setup();
  const cases: [Partial<RunSpec>, RegExp][] = [
    [{ image: "docker.io/library/node:24" }, /pinned by digest/],
    [{ tripwireImage: "docker.io/library/node:24" }, /pinned by digest/],
    [{ repo: "https://user:token@github.com/example/repo.git" }, /credentials/],
    [{ model: "m; rm -rf /" }, /isn't a model id/],
    [{ models: ["claude-sonnet-5-5"] }, /must be among the granted models/],
    [{ operations: [], release: { ...base.release, operations: {} } }, /needs the gateway operations/],
    [{ billing: ["api:anthropic"] }, /isn't subscription/],
    [{ timeoutSeconds: 0 }, /timeout/],
    [{ maxModelRequests: 0 }, /request budget/],
    [{ maxModelRequests: 100_001 }, /request budget/],
    [{ agent: "agy" }, /isn't qualified/],
    [{ agent: "muse" }, /isn't qualified/],
    [{ gateway: { ...base.gateway, ports: { data: 8081, connect: 3128, control: 9443 } } }, /must be the floor's/],
    [{ gateway: { ...base.gateway, ports: { data: 8080, connect: 3128, control: 3128 } } }, /outside both floor ports/],
    [{ gateway: { ...base.gateway, image: "registry.example.com/gateway:latest" } }, /gateway image isn't pinned/],
    [{ gateway: { ...base.gateway, control: "http://gateway.example:9443" } }, /control address/],
  ];
  for (const [change, error] of cases) {
    const { cluster, deps, spec, gateway } = await setup();
    await assert.rejects(runOnce({ ...spec, ...change }, deps), error);
    assert.equal(cluster.calls.length, 0);
    assert.deepEqual(methods(gateway), []);
    assert.equal(fs.existsSync(spec.out), false, "not even claimed");
  }
});

test("a signing key or bearer file that others can read is refused before the claim", async () => {
  for (const which of ["signingKeyFile", "controlBearerFile"] as const) {
    const { cluster, deps, spec, gateway } = await setup();
    fs.chmodSync(spec.gateway[which], 0o644);
    await assert.rejects(runOnce(spec, deps), /readable by others/);
    assert.equal(cluster.calls.length, 0);
    assert.deepEqual(methods(gateway), []);
    assert.equal(fs.existsSync(spec.out), false);
  }
});

test("an unqualified adapter runs only when enabled explicitly, and the record names it", async () => {
  const { deps, spec } = await setup();
  const muse = { ...spec, agent: "muse" as const, model: "claude-opus-5-5", enableUnqualified: true, billing: ["subscription:meta"] };
  const record = v2(await runOnce({ ...muse, release: releaseOf(muse) }, deps));
  assert.equal(record.agent.name, "muse");
  assert.equal(record.agent.qualified, false);
});

test("the model-call limit reaches the token's limits and the record; none when not given", async () => {
  for (const [budget, expected] of [[undefined, undefined], [20, 20]] as const) {
    const { deps, spec, gateway } = await setup();
    const record = v2(await runOnce({ ...spec, ...(budget === undefined ? {} : { maxModelRequests: budget }) }, deps));
    assert.equal(record.run.complete, true, record.run.error ?? "");
    assert.equal(gateway.calls.find((c) => c.method === "PUT")?.claims?.limits?.modelCalls, expected);
    assert.equal(record.policy.limits.modelCalls, expected);
  }
});

// ---- Acting as the user on intranet endpoints ----

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "RS256" })}.${b64(claims)}.dXNlci10b2tlbi1zaWduYXR1cmUtbmV2ZXItcmVjb3JkZWQ`;
const START = Date.parse("2026-11-01T00:00:00Z") / 1000;
const USER_TOKEN = jwt({ iss: "https://idp.example", sub: "user@example.internal", aud: "api://wiki", exp: START + 3600, jti: "j-1" });

test("a run that acts as the user: its token goes only to the gateway's admission; the record keeps its facts, never it", async () => {
  const { cluster, deps, spec, gateway } = await setup({}, {}, [], {
    calls: () => [
      { kind: "call", event: "accept", id: "i1", opKind: "intranet", endpoint: "wiki", operation: "page.get" },
      { kind: "call", event: "end", id: "i1", result: "ok", status: 401 },
    ],
  });
  const record = v2(await runOnce({ ...spec, intranet: new Map([["wiki", USER_TOKEN]]), fake: { ...(spec.fake as NonNullable<RunSpec["fake"]>), intranet: "wiki/rest/api/content/1" } }, deps));
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.deepEqual(record.delegation, [{ endpoint: "wiki", audience: "api://wiki", sub: "user@example.internal", iss: "https://idp.example", jti: "j-1", exp: "2026-11-01T01:00:00.000Z" }]);
  assert.deepEqual(record.policy.grants.intranet, ["wiki"]);
  assert.deepEqual(record.egress.intranet_calls, [{ endpoint: "wiki", operation: "page.get", result: "ok", status: 401 }]);
  // In the PUT body's delegations, and nowhere else: no argv, no object, nothing for the sandbox, on every renewal too.
  const put = gateway.calls.find((c) => c.method === "PUT");
  assert.deepEqual(put?.body?.delegations, { wiki: USER_TOKEN });
  assert.ok(cluster.calls.every((c) => !c.args.some((a) => a.includes(USER_TOKEN)) && !c.stdin.includes(USER_TOKEN)), "never sent to the cluster");
  const items = createdItems(cluster.calls);
  assert.ok(!items.some((o) => o.kind === "Secret"), "no Secret for it");
  const sandbox = items.find((o) => o.kind === "Sandbox");
  const env = Object.fromEntries((sandbox?.spec.podTemplate.spec.containers[0].env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
  assert.equal(env.BLACKSAND_INTRANET_URL, "https://gateway.blacksand.example:8080/intranet");
  const inputs = items.find((o) => o.kind === "ConfigMap" && o.metadata.namespace === NS.runs)?.data;
  assert.deepEqual(JSON.parse(inputs["intranet.json"]), { url: "https://gateway.blacksand.example:8080/intranet", endpoints: ["wiki"] });
  for (const file of fs.readdirSync(spec.out)) {
    const text = fs.readFileSync(path.join(spec.out, file), "latin1");
    assert.ok(!text.includes(USER_TOKEN) && !text.includes(USER_TOKEN.split(".")[2] ?? "-"), file);
  }
});

test("the user's tokens are checked before anything is touched: each a live, short-lived JWT for a named endpoint", async () => {
  const cases: [Map<string, string>, RegExp][] = [
    [new Map([["wiki", jwt({ exp: START - 5 })]]), /wiki has expired/],
    [new Map([["wiki", jwt({ exp: START + 30 })]]), /within 60 s/],
    [new Map([["wiki", jwt({ exp: START + 30 * 86400 })]]), /more than an hour past the run's deadline/],
    [new Map([["wiki", "opaque-token-not-a-jwt"]]), /isn't a JWT/],
    [new Map([["Wiki", USER_TOKEN]]), /the name must match/],
    [new Map([["wiki", jwt({ exp: START + 3600, padding: "x".repeat(17000) })]]), /over 16384 bytes/],
  ];
  for (const [intranet, error] of cases) {
    const { cluster, deps, spec, gateway } = await setup();
    await assert.rejects(runOnce({ ...spec, intranet }, deps), (e: Error) => error.test(e.message) && ![...intranet.values()].some((t) => e.message.includes(t)));
    assert.equal(cluster.calls.length, 0);
    assert.deepEqual(methods(gateway), []);
    assert.equal(fs.existsSync(spec.out), false);
  }
});

test("a kubectl error that quoted the run key or a token wouldn't carry it into the record", async () => {
  const { deps, spec } = await setup({ create: (call) => ({ status: 1, stderr: `error: invalid value ${call.stdin.match(/f{64}/)?.[0] ?? ""}` }) });
  const record = v2(await runOnce({ ...spec, intranet: new Map([["wiki", USER_TOKEN]]) }, deps));
  assert.match(record.run.error ?? "", /invalid value \[token\]/);
  assert.ok(!fs.readFileSync(path.join(spec.out, "record.json"), "utf8").includes("f".repeat(64)));
});

// R2-F2 (k3s run 2): Codex's models call was refused `policy_denied` because the grant named only `codex-responses`. The
// runner grants every operation the release qualified for the run's agent (the gateway still narrows to the issuer's
// ceiling), and none qualified for another agent.
// Breaks if: a client's side operation is left out of its grant, or another agent's operation is granted.
test("R2-F2 the signed grant names every operation the release maps to the run's agent, and only those", async () => {
  const { deps, spec, gateway } = await setup();
  const release = { ...spec.release, operations: { messages: "fake", "fake-models": "fake", "codex-responses": "codex" } };
  const record = v2(await runOnce({ ...spec, release }, deps));
  assert.equal(record.run.status, "completed", record.run.error ?? "");
  assert.deepEqual(record.policy.grants.operations, ["fake-models", "messages"]);
  const put = gateway.calls.find((c) => c.method === "PUT") as { claims?: { grants: { operations: string[] } } } | undefined;
  assert.deepEqual(put?.claims?.grants.operations, ["fake-models", "messages"], "the signed token, not only the record");
  // `--operation` may be left out when the release maps the agent's operations.
  const { deps: deps2, spec: spec2 } = await setup();
  const bare = v2(await runOnce({ ...spec2, operations: [], release }, deps2));
  assert.deepEqual(bare.policy.grants.operations, ["fake-models", "messages"]);
});

// R2-F1 (k3s run 2, high): a short run cut by a gateway Pod replacement was recorded `completed`, `complete: true`, no
// problems: the renewal tick (every 240 s) never ran, and the close followed the replacement without asking whether it was
// the Pod the run was admitted on. Breaks if a close at a gateway Pod with another UID leaves the run complete.
test("R2-F1 a short run whose gateway Pod was replaced before the close (no renewal tick) is incomplete, the receipt still read", async () => {
  const NEW_IP = "10.247.1.44";
  let replaced = false;
  const { deps, spec, gateway } = await setup({
    "get pods": () => ({ stdout: Buffer.from(JSON.stringify(replaced ? gatewayPods(NEW_IP, undefined, true, "replacement-pod-uid") : gatewayPods(GATEWAY_IP))) }),
    "exec agent": () => ((replaced = true), { stdout: Buffer.from('{"done":true}\n'), stderr: "working\n" }),
  });
  const dialed: string[] = [];
  deps.control = (_settings, address) => {
    const fake = controlClient(gateway.settings);
    return (method, target, body, signal) => (dialed.push(`${method} ${address()}`), fake(method, target, body, signal));
  };
  const record = v2(await runOnce({ ...spec, gateway: { ...spec.gateway, control: "pod" } }, deps));
  assert.equal(record.gateway.renewals, 0, "no renewal saw the move");
  assert.deepEqual(dialed, [`PUT ${GATEWAY_IP}`, `DELETE ${NEW_IP}`, `GET ${NEW_IP}`]);
  assert.ok((record.gateway.rows ?? 0) > 0, "the receipt came back from the replacement");
  assert.equal(record.run.complete, false, JSON.stringify(record.gateway.problems));
  assert.deepEqual(record.gateway.problems, ["the gateway Pod was replaced during the run (gateway-pod-uid → replacement-pod-uid): its receipt comes from the replacement"]);
});

// R1-12 A3: the runner called put() once before its loop, so a first PUT the gateway read but never answered aborted the launch.
// Breaks if the first admission isn't retried through the same session (same bytes), or if retries that end leave the run open.
test("R1-12 A3 an unanswered first PUT is sent again byte for byte and the run goes on; retries that end still close the run", async () => {
  for (const unanswered of [1, Infinity]) {
    const { cluster, deps, spec, gateway } = await setup();
    let puts = 0;
    deps.control = (settings, address) => {
      const real = controlClient(settings, address);
      // Astra's stand-in: the gateway reads the PUT, and the caller gets no answer.
      return async (method, target, body, signal) => {
        const answer = await real(method, target, body, signal);
        if (method === "PUT" && ++puts <= unanswered) throw new Unanswered("socket hang up");
        return answer;
      };
    };
    const record = v2(await runOnce(spec, deps));
    const sent = gateway.calls.filter((c) => c.method === "PUT");
    if (unanswered === 1) {
      assert.equal(record.run.complete, true, `${record.run.error} ${record.gateway.problems.join("; ")}`);
      assert.equal(sent.length, 2);
      assert.equal(sent[1]?.body?.token, sent[0]?.body?.token, "the same token while it is valid");
      assert.deepEqual(methods(gateway), ["PUT", "PUT", "DELETE", "GET"]);
    } else {
      assert.equal(record.run.complete, false);
      assert.match(record.run.error ?? "", /socket hang up/);
      assert.equal(sent.length, 3, "bounded: three attempts in all");
      assert.ok(sent.every((c) => c.body?.token === sent[0]?.body?.token));
      assert.equal(methods(gateway).at(3), "DELETE", "closed all the same");
      assert.ok(!cluster.calls.some((c) => c.stdin.includes('"kind":"Sandbox"')), "no sandbox");
    }
  }
});
