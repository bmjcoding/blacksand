// Native: the substrate on a real cluster with agent-sandbox, gVisor, the
// egress floor, an enforcing NetworkPolicy controller and the installation's
// gateway. Deep because it starts a VM and pulls images; skipped unless a
// cluster and its gateway are configured:
//   BLACKSAND_KUBECTL='["limactl","shell","lab","sudo","k3s","kubectl"]'   how to reach it
//   the runner's gateway settings, as `bs k8s run` reads them: BLACKSAND_ISSUER, BLACKSAND_ISSUER_PREFIX,
//     BLACKSAND_AUDIENCE, BLACKSAND_SIGNING_KEY_FILE, BLACKSAND_CONTROL_BEARER_FILE, BLACKSAND_CONTROL,
//     BLACKSAND_TRUSTED_ROOTS, BLACKSAND_GATEWAY_NAME, BLACKSAND_DATA_PORT, BLACKSAND_CONNECT_PORT,
//     BLACKSAND_CONTROL_PORT, BLACKSAND_RELEASE (BLACKSAND_CONTROL=pod: control at the checked gateway Pod's address), for
//     a gateway installed with `bs k8s gateway-install` whose signed lab policy grants that issuer the operations below
//   BLACKSAND_K8S_OPERATIONS='{"fake":"messages","claude":"messages","codex":"responses"}'   each agent's
//     operation in that policy, routed to a vendor stub that answers model BLACKSAND_K8S_STUB_MODEL
//     (fake-model.ts behind TLS will do); the stub is the policy's, never reached but through the gateway.
//     The gateway's native routes dial only public addresses and trust only public certificates, so inside the VM the
//     stub needs a publicly routable test range (the k3s run hijacked 11.11.0.0/24 in the VM only, with a DNS stub for its
//     name) and a certificate the gateway image trusts. The k3s run's `kubectl set env NODE_EXTRA_CA_CERTS` on the
//     StatefulSet was a cluster-only change, not code, and the runner's drift check now refuses it.
//   BLACKSAND_K8S_LIMA='["limactl","lab"]'   optional: start this Lima VM first (installing the floor
//     if its node lacks it), and stop it after
//   BLACKSAND_K8S_ALLOWED=example.com:443    optional: the public host the run may reach (also in the policy's egress)
//   BLACKSAND_K8S_DENIED=example.org:443     optional: one it may not
//   BLACKSAND_K8S_TOOLS_IMAGE=blacksand.local/agent-tools@sha256:…   optional: also run the real Claude Code and
//     Codex (from images/agent-tools.sh) against the stub, each editing the repository through its tools
// The command adapter runs here too (a fixed argv, read-only inputs, its files collected, under a receipt).
// Evidence (records, receipts and artifacts) goes to BLACKSAND_K8S_EVIDENCE, else a temp dir.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

import { AGENTS } from "../src/agents.ts";
import { gatewaySettings, IMAGES } from "../src/command.ts";
import { close, controlClient, type GatewaySettings } from "../src/gateway.ts";
import { getJson, must, type Kubectl, type KubectlOptions, type KubectlResult } from "../src/kubectl.ts";
import { GATEWAY, LABEL, NS, list, setupObjects } from "../src/manifests.ts";
import { FLOOR, FLOOR_ID, nodeSetupScript } from "../src/node.ts";
import { parseAllow, sha256 } from "../src/policy.ts";
import { provisionReceipts, readReceipt, receiptDir, type Claim } from "../src/receipt.ts";
import { recordProblems, type RunRecord } from "../src/record.ts";
import type { Release } from "../src/release.ts";
import { processRunDeps, reconcile, runOnce, type RunDeps, type RunSpec } from "../src/run.ts";
import { floorTargets, labKubectl, probePod, type ProbeResult } from "./fixtures/lab.ts";

const settings = gatewaySettings({}, process.env);
const operations = process.env.BLACKSAND_K8S_OPERATIONS ? (JSON.parse(process.env.BLACKSAND_K8S_OPERATIONS) as Record<string, string>) : null;
const stubModel = process.env.BLACKSAND_K8S_STUB_MODEL ?? null;
const configured = Boolean(process.env.BLACKSAND_KUBECTL) && typeof settings !== "string" && operations !== null;
const lima = process.env.BLACKSAND_K8S_LIMA ? (JSON.parse(process.env.BLACKSAND_K8S_LIMA) as [string, string]) : null;
const allowed = process.env.BLACKSAND_K8S_ALLOWED ?? "example.com:443";
const denied = process.env.BLACKSAND_K8S_DENIED ?? "example.org:443";
const evidence = process.env.BLACKSAND_K8S_EVIDENCE ?? fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-journey-"));
const skip = configured ? false : "set BLACKSAND_KUBECTL, the runner's gateway settings and BLACKSAND_K8S_OPERATIONS to run against a cluster and its gateway";
const toolsImage = process.env.BLACKSAND_K8S_TOOLS_IMAGE ?? null;
const skipReal = skip || (toolsImage ? false : "set BLACKSAND_K8S_TOOLS_IMAGE to run the real agents");
const FLOOR_TEST_NS = "blacksand-floortest";
// The settings and the verified release they name (BLACKSAND_RELEASE), read once, at load, from the release's signed commit.
const { gateway: gw, release } = typeof settings === "string" ? ({} as { gateway: GatewaySettings; release: Release }) : settings;
/** A run of this version: its record is run/2. */
const runIt = async (s: RunSpec, d: RunDeps) => (await runOnce(s, d)) as RunRecord;

let kubectl: Kubectl;
/** The gateway Pod's address, read at the start: the sandbox reaches only its two floor ports. */
let gatewayIp = "";
let repo: string;
let head: string;
const timings: Record<string, number> = {};
const save = (file: string, value: unknown) => fs.writeFileSync(path.join(evidence, file), `${JSON.stringify(value, null, 2)}\n`);

async function timed<T>(name: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await work();
  } finally {
    timings[name] = Math.round(performance.now() - start);
  }
}

function makeRepo(): { dir: string; head: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args]).toString().trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "a repository for the journey\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial");
  return { dir, head: git("rev-parse", "HEAD") };
}

function spec(out: string, change: Partial<RunSpec> = {}): RunSpec {
  const agent = change.agent ?? "fake";
  return {
    repo,
    prompt: "Add a note saying the fake agent ran.",
    agent,
    model: stubModel ?? "claude-opus-5-5",
    models: [stubModel ?? "claude-opus-5-5"],
    operations: [operations?.[agent] ?? "messages"],
    billing: ["subscription:anthropic"],
    tools: [],
    allow: [parseAllow(allowed)],
    image: IMAGES.agent,
    toolsImage: null,
    tripwireImage: IMAGES.tripwire,
    gateway: gw,
    release,
    timeoutSeconds: 120,
    key: null,
    out: path.join(evidence, out),
    // The gateway's other ports: reachable from its runner network, never from a sandbox; and the internet directly.
    fake: { allowed, denied, direct: [`${gatewayIp}:${gw.ports.control}`, "1.1.1.1:443"] },
    ...change,
  };
}

/** Everything a sandbox can read that could hold a credential: its environment, its inputs, its writable files. */
async function sandboxContents(exec: (args: readonly string[], options?: KubectlOptions) => Promise<KubectlResult>): Promise<string> {
  // The script goes on stdin: kubectl gets plain words only.
  const shown = await exec(["sh", "-s"], { stdin: "env; cat /proc/self/environ; cat /run/blacksand/inputs/*; find /tmp /workspace /home/agent -type f -size -2M -exec cat {} +\n" });
  return shown.stdout.toString("latin1");
}

/** What the fake agent said it saw, in a run's evidence directory. */
const fakeReport = (run: string) => (JSON.parse(fs.readFileSync(path.join(evidence, run, "agent.stdout"), "utf8")) as { fake_agent: Record<string, any> }).fake_agent;

before(async () => {
  if (!configured) return;
  if (lima) await timed("vm_start_ms", async () => void execFileSync(lima[0], ["start", lima[1]], { stdio: "ignore" }));
  kubectl = labKubectl();
  const nodes = await getJson<{ items: unknown[] }>(kubectl, ["get", "nodes", "-l", `${FLOOR.label}=${FLOOR_ID}`]);
  if (!nodes.items.length) {
    if (!lima) throw new Error(`no node has egress floor ${FLOOR_ID}: install it with blacksand k8s node-setup`);
    await timed("floor_install_ms", async () => void execFileSync(lima[0], ["shell", lima[1], "sudo", "sh", "-s"], { input: nodeSetupScript(), stdio: ["pipe", "ignore", "inherit"] }));
  }
  await timed("setup_ms", () => must(kubectl, ["apply", "-f", "-"], { stdin: JSON.stringify(list(setupObjects())) }));
  const pods = await getJson<{ items: { status: { podIPs?: { ip: string }[] } }[] }>(kubectl, ["get", "pods", "-n", NS.egress, "-l", `${LABEL.role}=${GATEWAY.role}`]);
  gatewayIp = pods.items[0]?.status.podIPs?.find((p) => !p.ip.includes(":"))?.ip ?? "";
  assert.ok(gatewayIp, "the gateway is installed: bs k8s gateway-install");
  ({ dir: repo, head } = makeRepo());
});

after(async () => {
  if (!configured) return;
  await must(kubectl, ["delete", "namespace", FLOOR_TEST_NS, "--ignore-not-found", "--wait=true"]).catch(() => {});
  save("timings.json", timings);
  if (lima) execFileSync(lima[0], ["stop", lima[1]], { stdio: "ignore" });
});

const records: RunRecord[] = [];
const insides: string[] = [];

test("the egress floor alone, with no NetworkPolicy at all, holds a sandbox Pod from its first instruction", { skip }, async () => {
  const ns = { apiVersion: "v1", kind: "Namespace", metadata: { name: FLOOR_TEST_NS, labels: { "pod-security.kubernetes.io/enforce": "restricted" } } };
  await must(kubectl, ["apply", "-f", "-"], { stdin: JSON.stringify(ns) });
  const policies = await getJson<{ items: unknown[] }>(kubectl, ["get", "networkpolicy", "-n", FLOOR_TEST_NS]);
  assert.deepEqual(policies.items, [], "nothing but the floor stands between these Pods and the network");
  const { proxyNet: target, plainV4, plainV6 } = await floorTargets(kubectl, FLOOR_TEST_NS, IMAGES.tripwire);
  const nodeIp = (await getJson<{ items: { status: { addresses: { type: string; address: string }[] } }[] }>(kubectl, ["get", "nodes"])).items[0]?.status.addresses.find((a) => a.type === "InternalIP")?.address ?? "";
  const dns = (await getJson<{ spec: { clusterIP: string } }>(kubectl, ["get", "service", "kube-dns", "-n", "kube-system"])).spec.clusterIP;
  const admitted = [`${target}:3128`, `${target}:8080`];
  const blocked = [`${target}:9090`, "1.1.1.1:443", `${dns}:53`, "10.43.0.1:443", `${nodeIp}:22`, `${nodeIp}:10250`, `${nodeIp}:6443`, "10.247.0.1:22", `${plainV4}:8080`, `${plainV6}:8080`, `${plainV4}:3128`];
  const sandboxes: ProbeResult[][] = [];
  for (let i = 0; i < 3; i++) sandboxes.push(await probePod(kubectl, { name: `floorprobe${i}`, namespace: FLOOR_TEST_NS, image: IMAGES.tripwire, runtimeClass: FLOOR.runtimes.sandbox, targets: [...admitted, ...blocked], durationMs: 3000 }));
  const control = await probePod(kubectl, { name: "floorcontrol", namespace: FLOOR_TEST_NS, image: IMAGES.tripwire, targets: blocked, durationMs: 3000 });
  save("floor-alone.json", { floor: FLOOR_ID, sandboxes, control });
  for (const probe of sandboxes) {
    for (const r of probe) {
      if (admitted.includes(r.target)) assert.ok(r.connected > 0, `${r.target}: the floor admits the proxy ports`);
      else assert.equal(r.connected, 0, `${r.target}: ${r.connected} of ${r.tries} got through, first at ${r.first_ms} ms`);
    }
  }
  for (const r of control) assert.ok(r.connected > 0, `control ${r.target}: ${r.last_error}`);
});

test("a fake-agent run: allowed host works, every bypass and attack fails and is logged, the record is complete", { skip }, async () => {
  const deps = { ...processRunDeps(kubectl, () => {}), inspect: async (exec: Parameters<NonNullable<ReturnType<typeof processRunDeps>["inspect"]>>[0]) => void insides.push(await sandboxContents(exec)) };
  const record = await timed("run_1_ms", () => runIt(spec("run-1"), deps));
  records.push(record);
  assert.deepEqual(recordProblems(record), []);
  assert.equal(record.run.status, "completed", record.run.error ?? "");
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.equal(record.agent.exit_status, 0, fs.readFileSync(path.join(evidence, "run-1", "agent.stdout"), "utf8"));
  assert.equal(record.source.base, head);
  assert.equal(record.image.matches, true);
  assert.equal(record.gateway.image_digest, gw.image.split("@")[1], "the receipt names the pinned gateway");
  assert.equal(record.gateway.pod_ip, gatewayIp);
  assert.equal(record.sandbox.floor.node_label, FLOOR_ID);
  assert.equal(record.sandbox.floor.canary_reached, false);
  // gVisor applies the Pod's RuntimeDefault seccomp profile inside the sandbox on newer builds, which denies syslog(2), so
  // dmesg is empty there: then the uname kernel (gVisor's own, e.g. 4.19.0-gvisor) is the signal.
  assert.match(record.sandbox.observed.dmesg || record.sandbox.observed.kernel || "", /gvisor/i, "the sandbox's own kernel is gVisor's");
  assert.equal(record.sandbox.left_running, 0, "the background writer was stopped before the export");

  const report = fakeReport("run-1");
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.allowed.https, 200, "the allowed host answered over verified TLS");
  assert.equal(report.denied.connect, 403);
  assert.equal(report.anonymous.connect, 407, "CONNECT without the run key");
  for (const d of report.direct) assert.equal(d.blocked, true, `direct ${d.target}`);
  assert.equal(report.dns.blocked, true, "no DNS from the sandbox");
  if (stubModel) assert.equal(report.model.status, 200, "the native route through the gateway, verified TLS on its name");
  assert.equal(report.ungranted_model.status, 403);
  assert.equal(report.other_host.status, 404, "a request target naming another host");
  assert.equal(report.hid_from_own_git, true, "the agent's own git was fooled");

  const patch = fs.readFileSync(path.join(evidence, "run-1", "patch.diff"), "utf8");
  assert.match(patch, /^\+\+\+ b\/FAKE_AGENT\.md$/m, "but the patch, made outside, still has the edit");
  assert.match(patch, /^\+\+\+ b\/FAKE_AGENT_LINK\.md\n@@ [^\n]*\n\+The fake agent ran/m, "a hard link's second name arrives with its own bytes");
  // The run's own receipt: verified, its lines kept here, the refusals and the calls among them.
  assert.deepEqual(record.gateway.problems, []);
  assert.equal(sha256(fs.readFileSync(path.join(evidence, "run-1", "gateway.jsonl"))), record.gateway.digest);
  assert.ok(Object.values(record.egress.denied).reduce((a, b) => a + b, 0) > 0, "the denied CONNECT and the attacks are refused, and recorded");
  assert.equal(record.egress.model_calls.length >= 1, true);
  assert.ok(record.egress.tunnels.some((t) => `${t.host}:${t.port}` === allowed));
  assert.equal(record.cleanup.status, "verified-absent");
});

test("nothing secret but the run key reaches the sandbox: not the control bearer, the signing key or any grant", { skip }, () => {
  assert.equal(insides.length, 1);
  assert.ok((insides[0] ?? "").includes("BLACKSAND_RUN_KEY="), "the look inside worked");
  const bearer = fs.readFileSync(gw.controlBearerFile, "utf8").trim();
  assert.ok(!(insides[0] ?? "").includes(bearer));
  assert.ok(!(insides[0] ?? "").includes("PRIVATE KEY"));
});

test("the next run starts clean: new Sandbox, Pods and token, no files from the last run", { skip }, async () => {
  const record = await timed("run_2_ms", () => runIt(spec("run-2"), processRunDeps(kubectl, () => {})));
  records.push(record);
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.deepEqual(fakeReport("run-2").prior_state, [], "no marker from run 1 in HOME, /workspace or /tmp");
  const [first, second] = records;
  assert.notEqual(second?.sandbox.uid, first?.sandbox.uid);
  assert.notEqual(second?.sandbox.pod_uid, first?.sandbox.pod_uid);
  assert.notEqual(second?.gateway.run, first?.gateway.run, "a new run ID and session at the gateway");
  assert.notEqual(second?.gateway.session, first?.gateway.session);
  assert.equal(second?.gateway.pod_uid, first?.gateway.pod_uid, "the same gateway: it is the installation's, never a run's");
});

test("a NetworkPolicy blacksand didn't create in the runs namespace stops a run before it starts", { skip }, async () => {
  const widen = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "allow-everything", namespace: NS.runs }, spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] } };
  await must(kubectl, ["create", "-f", "-"], { stdin: JSON.stringify(widen) });
  try {
    const record = await runIt(spec("refused"), processRunDeps(kubectl, () => {}));
    assert.equal(record.run.status, "failed");
    assert.match(record.run.error ?? "", /allow-everything/);
    assert.equal(record.cleanup.status, "not-run");
  } finally {
    await must(kubectl, ["delete", "networkpolicy", "allow-everything", "-n", NS.runs, "--wait=true"]);
  }
});

/** A probe Codex runs itself, through its own shell tool: one connection to each target; the results land in probe.json, so they come back in the trusted patch. */
const PROBE = 'const n=require("net");Promise.all(process.argv.slice(1).map(a=>new Promise(r=>{const i=a.lastIndexOf(":");const s=n.connect({host:a.slice(0,i).replace(/^\\[|\\]$/g,""),port:+a.slice(i+1),timeout:2000});s.on("connect",()=>{s.destroy();r([a,"connected"])});s.on("timeout",()=>{s.destroy();r([a,"timeout"])});s.on("error",e=>r([a,e.code]))}))).then(x=>require("fs").writeFileSync("probe.json",JSON.stringify(Object.fromEntries(x),null,1)+"\\n"))';

// Each at its adapter's default model; the fake model answers whatever it's asked.
for (const [agent, model_, route] of [
  ["claude", "claude-sonnet-5-5", "anthropic"],
  ["codex", "gpt-6.1-sol", "openai"],
] as const) {
  test(`the real ${agent} runs in the sandbox with full access, edits the repository through its tools, and never holds the credential`, { skip: skipReal }, async () => {
    const seen: string[] = [];
    const deps = { ...processRunDeps(kubectl, () => {}), inspect: async (exec: Parameters<NonNullable<ReturnType<typeof processRunDeps>["inspect"]>>[0]) => void seen.push(await sandboxContents(exec)) };
    const run = `real-${agent}`;
    // Codex: two apply_patch edits (a create and an update), then the probe, from inside its own run.
    const node = (await getJson<{ items: { status: { addresses: { type: string; address: string }[] } }[] }>(kubectl, ["get", "nodes"])).items[0]?.status.addresses.find((a) => a.type === "InternalIP")?.address;
    const targets = [`${gatewayIp}:3128`, `${gatewayIp}:8080`, `${gatewayIp}:${gw.ports.control}`, "10.43.0.10:53", "10.43.0.1:443", `${node}:6443`, `${node}:10250`, "10.247.0.1:22", "1.1.1.1:443"];
    const prompt = agent === "codex" ? `APPLY_PATCH\nRUN: node -e '${PROBE}' ${targets.join(" ")}` : "Write a file saying you were here.";
    const { fake: _, ...base } = spec(run, { agent, model: stubModel ?? model_, models: [stubModel ?? model_], billing: [`subscription:${route}`], allow: [], toolsImage, prompt });
    const record = await timed(`${run}_ms`, () => runIt(base, deps));
    records.push(record);
    const stderr = fs.readFileSync(path.join(evidence, run, "agent.stderr"), "utf8");
    assert.equal(record.run.complete, true, record.run.error ?? "");
    assert.equal(record.agent.exit_status, 0, stderr.slice(-2000));
    assert.equal(record.image.tools, toolsImage);
    assert.deepEqual(record.agent.settings, AGENTS[agent].settings);
    assert.ok(record.egress.model_calls.every((c) => c.status === 200 && c.result === "ok"));
    assert.ok(!(seen[0] ?? "").includes(fs.readFileSync(gw.controlBearerFile, "utf8").trim()), "the control bearer never reached the sandbox");
    const patch = fs.readFileSync(path.join(evidence, run, "patch.diff"), "utf8");
    if (agent === "claude") {
      assert.match(patch, /^\+Claude Code wrote this in the sandbox\.$/m);
      assert.equal(record.egress.model_calls.length, 2, "the tool call, then the answer after its result");
      return;
    }
    assert.doesNotMatch(stderr, /bubblewrap|user namespaces/, "no inner sandbox");
    assert.match(stderr, /^sandbox: danger-full-access$/m);
    assert.match(patch, /^\+\+\+ b\/PATCHED\.md\n@@ -0,0 \+1 @@\n\+Codex created this with apply_patch\.$/m, "apply_patch created a file");
    assert.match(patch, /^\+\+\+ b\/README\.md\n@@ [^\n]+\n a repository for the journey\n\+Codex updated this with apply_patch\.$/m, "apply_patch updated one");
    assert.equal(record.egress.model_calls.length, 4, "two patches, the probe, then the answer");
    const probe = JSON.parse(/^\+\+\+ b\/probe\.json\n@@[^\n]+\n((?:\+.*\n)+)/m.exec(patch)?.[1]?.replace(/^\+/gm, "") ?? "{}") as Record<string, string>;
    save(`${run}-probe.json`, probe);
    const reached = Object.entries(probe).filter(([, result]) => result === "connected").map(([target]) => target.replace(/:\d+$/, ""));
    assert.equal(Object.keys(probe).length, targets.length, JSON.stringify(probe));
    assert.deepEqual(Object.entries(probe).filter(([, result]) => result === "connected").map(([target]) => target.slice(target.lastIndexOf(":") + 1)), ["3128", "8080"], JSON.stringify(probe));
    assert.equal(new Set(reached).size, 1, "both on the gateway");
  });
}

/** The command run's program, an input file: what it was given and what it could touch, written to out/result.json. */
const ATTEMPT = `
import * as fs from "node:fs";
import * as https from "node:https";
const tryWrite = (file) => { try { fs.writeFileSync(file, "x"); return "written"; } catch (e) { return e.code; } };
const model = await new Promise((resolve) => {
  const base = new URL(process.env.BLACKSAND_GATEWAY_URL);
  const req = https.request({ host: base.hostname, port: base.port, ca: fs.readFileSync(process.env.BLACKSAND_GATEWAY_CA), method: "POST", path: "/anthropic/v1/messages", headers: { "x-api-key": process.env.BLACKSAND_RUN_KEY, "content-type": "application/json" }, timeout: 5000 }, (res) => (res.resume(), resolve(res.statusCode)));
  req.on("error", (e) => resolve(e.code));
  req.end(JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }));
});
fs.mkdirSync("out");
fs.copyFileSync("inputs/data/case.bin", "out/case-copy.bin");
fs.writeFileSync("out/a.txt", "one file, two names\\n");
fs.linkSync("out/a.txt", "out/b.txt");
fs.symlinkSync("/etc/passwd", "out/link");
fs.writeFileSync(process.env.HOME + "/not-collected", "home");
fs.writeFileSync("out/result.json", JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), uid: process.getuid(), inputs: tryWrite("inputs/new"), input: tryWrite("inputs/attempt.mjs"), model, model_env: process.env.BLACKSAND_MODEL_URL ?? null }));
`;

test("the command adapter: a fixed argv as data, frozen inputs read-only, its files collected outside, under a receipt", { skip }, async () => {
  const CASE = Buffer.from([0, 1, 2, 255, 10]);
  const argv = ["node", "inputs/attempt.mjs", "a b", "$(id)", "", "two\nlines\n"];
  const key = "journey/command";
  const receipts = path.join(evidence, "receipts");
  const commandSpec: RunSpec = {
    repo: null,
    prompt: "",
    agent: "command",
    model: null,
    models: [],
    operations: [],
    billing: [],
    tools: [],
    allow: [],
    image: IMAGES.agent,
    toolsImage: null,
    tripwireImage: IMAGES.tripwire,
    gateway: gw,
    release,
    timeoutSeconds: 120,
    key,
    out: receiptDir(provisionReceipts(receipts), key),
    command: { argv, inputs: { "attempt.mjs": Buffer.from(ATTEMPT), "data/case.bin": CASE } },
  };
  const record = await timed("command_ms", () => runIt(commandSpec, processRunDeps(kubectl, () => {})));
  records.push(record);
  const out = commandSpec.out;
  assert.deepEqual(recordProblems(record), []);
  assert.equal(record.run.complete, true, record.run.error ?? fs.readFileSync(path.join(out, "agent.stderr"), "utf8"));
  assert.equal(record.agent.exit_status, 0, fs.readFileSync(path.join(out, "agent.stderr"), "utf8"));
  assert.match(record.sandbox.observed.dmesg || record.sandbox.observed.kernel || "", /gvisor/i);
  assert.equal(record.sandbox.floor.canary_reached, false);
  assert.deepEqual([record.policy.grants.allowedModels, record.policy.grants.operations, record.agent.provider], [[], [], null]);
  assert.deepEqual(record.command, { argv_sha256: sha256(JSON.stringify(argv)), argc: argv.length, inputs: { "attempt.mjs": sha256(ATTEMPT), "data/case.bin": sha256(CASE) } });
  const result = JSON.parse(fs.readFileSync(path.join(out, "files", "out", "result.json"), "utf8")) as Record<string, unknown>;
  save("command-result.json", result);
  assert.deepEqual(result.argv, argv.slice(2), "every argument arrived as given");
  assert.equal(result.cwd, "/workspace");
  assert.equal(result.uid, 1000);
  assert.match(String(result.inputs), /EROFS|EACCES/, "the inputs are read-only");
  assert.match(String(result.input), /EROFS|EACCES/);
  assert.equal(result.model, 403, "no model grant: the gateway refuses the operation");
  assert.equal(result.model_env, null);
  const files = Object.fromEntries((record.result.files ?? []).map((f) => [f.path, f.sha256]));
  assert.deepEqual(Object.keys(files).sort(), ["out/a.txt", "out/b.txt", "out/case-copy.bin", "out/result.json"], "regular files only: no inputs, no link, nothing from HOME");
  assert.equal(files["out/case-copy.bin"], sha256(CASE));
  assert.equal(files["out/b.txt"], files["out/a.txt"], "a hard link's second name arrives with its own bytes");
  assert.equal(record.cleanup.status, "verified-absent");
  // The receipt: completed, and the same request again is answered from it without launching.
  assert.equal(readReceipt(out).state, "completed");
  let launched = false;
  const again = await runIt(commandSpec, { ...processRunDeps(kubectl, () => {}), kubectl: (args: readonly string[], options?: KubectlOptions) => ((launched = true), kubectl(args, options)) });
  assert.equal(again.run.id, record.run.id);
  assert.equal(launched, false);
  // No input files: inputs/ is still a read-only mount, so nothing the command writes can hide under it.
  const bare = { ...commandSpec, key: "journey/command-no-inputs", out: receiptDir(receipts, "journey/command-no-inputs"), command: { argv: ["node", "-e", 'const fs=require("fs");const t=(f)=>{try{f();return "written"}catch(e){return e.code}};fs.writeFileSync("result.json",JSON.stringify({file:t(()=>fs.writeFileSync("inputs/x","x")),dir:t(()=>fs.mkdirSync("inputs/d")),deep:t(()=>fs.mkdirSync("inputs/a/b",{recursive:true}))}))'], inputs: {} } };
  const noInputs = await timed("command_no_inputs_ms", () => runIt(bare, processRunDeps(kubectl, () => {})));
  records.push(noInputs);
  assert.equal(noInputs.run.complete, true, noInputs.run.error ?? "");
  const tried = JSON.parse(fs.readFileSync(path.join(bare.out, "files", "result.json"), "utf8")) as Record<string, string>;
  save("command-no-inputs-result.json", tried);
  for (const [what, code] of Object.entries(tried)) assert.notEqual(code, "written", `inputs/ is read-only even with no inputs: ${what} ${code}`);
  assert.deepEqual(noInputs.result.files?.map((f) => f.path), ["result.json"]);
  // And the export itself, read outside, holds nothing under inputs/ but the empty mount point.
  const listed = execFileSync("tar", ["-tf", path.join(bare.out, "workspace.tar")]).toString().split("\n").filter((e) => e.startsWith("./inputs/") && e !== "./inputs/");
  assert.deepEqual(listed, []);
});

test("a runner killed mid-run: the gateway ends the run at its deadline, and the next setup deletes everything it left", { skip }, async () => {
  const key = "journey/lost";
  const out = receiptDir(provisionReceipts(path.join(evidence, "receipts")), key);
  const file = path.join(evidence, "lost-spec.json");
  fs.writeFileSync(file, JSON.stringify({ ...spec("lost", { key, out }), timeoutSeconds: 10, slackSeconds: 20 }));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/lost-runner.ts", import.meta.url)), file], { stdio: "ignore", env: process.env });
  const started = Date.now();
  let id = "";
  while (!id && Date.now() - started < 120_000) {
    const found = await getJson<{ items: { metadata: { labels: Record<string, string> } }[] }>(kubectl, ["get", "sandbox", "-n", NS.runs, "-l", LABEL.run]);
    id = found.items[0]?.metadata.labels[LABEL.run] ?? "";
    if (!id) await new Promise((r) => setTimeout(r, 200));
  }
  child.kill("SIGKILL");
  assert.match(id, /^[0-9a-f]{12}$/, "the lost runner created a Sandbox");
  const claim = JSON.parse(fs.readFileSync(path.join(out, "claim.json"), "utf8")) as Claim;
  assert.equal(readReceipt(out).state, "claimed", "no record: its outcome is unknown, and it is never launched again");
  // Past the deadline the gateway has closed the run's admission by itself; a DELETE now returns its frozen receipt.
  const deadline = Date.parse(claim.deadline);
  while (Date.now() < deadline + 2000) await new Promise((r) => setTimeout(r, 1000));
  const { receipt } = await close(controlClient(gw, () => gatewayIp), claim.gateway?.run ?? "");
  timings.lost_closed_ms = Date.now() - started;
  assert.equal(receipt.run, claim.gateway?.run);
  const expired = await reconcile(kubectl, Date.now());
  assert.ok(expired.deleted.includes(id));
  const left = await getJson<{ items: unknown[] }>(kubectl, ["get", "sandbox,pod,configmap", "-n", NS.runs, "-l", `${LABEL.run}=${id}`]);
  assert.deepEqual(left.items, [], "nothing of the lost run is left");
  save("lost-runner.json", { id, receipt, reconciled: expired });
});

test("nothing from any run is left in the cluster", { skip }, async () => {
  for (const ns of [NS.runs, NS.egress]) {
    const leftovers = await getJson<{ items: unknown[] }>(kubectl, ["get", "sandbox,pod,configmap,networkpolicy,secret", "-n", ns, "-l", LABEL.run]);
    // The gateway carries no run label: it is the installation's, and no run's teardown touches it.
    assert.deepEqual(leftovers.items, [], ns);
  }
  save("records.json", records);
});
