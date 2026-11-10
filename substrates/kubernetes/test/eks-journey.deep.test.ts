// Native, EKS profile: the substrate on an EKS cluster stood up as the README's
// "EKS and Amazon Bedrock" section says (three node groups from
// `eks-nodegroups`, `eks-label`, agent-sandbox, `setup --eks`). Deep, and
// skipped unless these are set:
//   BLACKSAND_KUBECTL='["kubectl","--context","CLUSTER"]'   how to reach the cluster
//   BLACKSAND_K8S_EKS_PROXY_CIDR=10.0.96.0/19   the egress node group's subnet's CIDR, as eks-nodegroups read it from AWS
//   BLACKSAND_K8S_ALLOWED=example.com:443   optional: the public host a run may reach (through the NAT gateway)
//   BLACKSAND_K8S_REGISTRY=ACCOUNT_ID.dkr.ecr.REGION.amazonaws.com/blacksand/node   optional: where the
//     pinned Node images were mirrored (by digest); else they're pulled from Docker Hub
//   BLACKSAND_K8S_TOOLS_IMAGE=…/agent-tools@sha256:…   with BLACKSAND_K8S_BEDROCK and BLACKSAND_K8S_REGION, also run the real agents
//   BLACKSAND_K8S_BEDROCK='{"claude-sonnet-5-5":"us.anthropic.claude-sonnet-5-5"}'   the Bedrock id of each
//     model to run a real agent on: each adapter whose default model is listed runs on Bedrock
//   BLACKSAND_K8S_REGION=REGION   the Region whose bedrock-runtime the proxy calls: the cluster's
// Covers the README's acceptance checks A2 (the floor alone), A3 (strict mode
// alone), A4 (a fake-agent run, a repeat, a foreign policy), A5 (no AWS
// credential reaches a sandbox; the proxy's Pod got Pod Identity's) and A7
// (real agents on Bedrock); the others need an AWS principal or the console.
// Evidence goes to BLACKSAND_K8S_EVIDENCE, else a temp dir.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";

import { AGENTS, type AgentName } from "../src/agents.ts";
import { IMAGES } from "../src/command.ts";
import { getJson, must, type Kubectl, type KubectlOptions, type KubectlResult } from "../src/kubectl.ts";
import { LABEL, NS, PROXY_ACCOUNT, list, requiredFloor, setupObjects } from "../src/manifests.ts";
import { EKS, eksFloor, FLOOR } from "../src/node.ts";
import { parseAllow, parseRoute } from "../src/policy.ts";
import { recordProblems, type RunRecord } from "../src/record.ts";
import { processRunDeps, runOnce, type RunSpec } from "../src/run.ts";
import { FAKE_MODEL, deployFakeModel, floorTargets, labKubectl, probePod, removeFakeModel, type ProbeResult } from "./fixtures/lab.ts";

const cidr = process.env.BLACKSAND_K8S_EKS_PROXY_CIDR ?? "";
const skip = process.env.BLACKSAND_KUBECTL && cidr ? false : "set BLACKSAND_KUBECTL and BLACKSAND_K8S_EKS_PROXY_CIDR to run against an EKS cluster";
const allowed = process.env.BLACKSAND_K8S_ALLOWED ?? "example.com:443";
const registry = process.env.BLACKSAND_K8S_REGISTRY ?? null;
const mirrored = (image: string) => (registry ? `${registry}@${image.slice(image.indexOf("@") + 1)}` : image);
const AGENT_IMAGE = mirrored(IMAGES.agent);
const PROXY_IMAGE = mirrored(IMAGES.proxy);
const toolsImage = process.env.BLACKSAND_K8S_TOOLS_IMAGE ?? null;
const bedrockModels = JSON.parse(process.env.BLACKSAND_K8S_BEDROCK ?? "{}") as Record<string, string>;
const region = process.env.BLACKSAND_K8S_REGION ?? "";
const evidence = process.env.BLACKSAND_K8S_EVIDENCE ?? fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-eks-"));
const FLOOR_NS = "blacksand-floortest";
const STRICT_NS = "blacksand-stricttest";
/** An AWS temporary access key id, as Pod Identity's sessions have: it must be nowhere a sandbox can read. */
const SESSION_KEY = /ASIA[A-Z0-9]{16}/;

let kubectl: Kubectl;
let model: { upstream: string; ipv6: string; key: string };
let repo: string;
const records: RunRecord[] = [];
const save = (file: string, value: unknown) => fs.writeFileSync(path.join(evidence, file), `${JSON.stringify(value, null, 2)}\n`);
type Exec = (args: readonly string[], options?: KubectlOptions) => Promise<KubectlResult>;
type PodSpec = { metadata: { name: string; labels?: Record<string, string> }; spec: { serviceAccountName?: string; volumes?: { name: string; projected?: unknown }[]; containers: { env?: { name: string }[] }[] }; status: { podIP?: string } };

/** Everything a sandbox can read that could hold a credential, and the Pods as the API server stored them (after every webhook). */
async function lookInside(exec: Exec) {
  const shown = await exec(["sh", "-s"], { stdin: "env; cat /proc/self/environ; cat /run/blacksand/inputs/*; find /tmp /workspace /home/agent -type f -size -2M -exec cat {} +\n" });
  const pods = async (ns: string) => (await getJson<{ items: PodSpec[] }>(kubectl, ["get", "pods", "-n", ns, "-l", LABEL.run])).items;
  return { contents: shown.stdout.toString("latin1"), sandbox: await pods(NS.runs), proxy: await pods(NS.egress) };
}

function spec(out: string, change: Partial<RunSpec> = {}): RunSpec {
  return {
    repo,
    prompt: "Add a note saying the fake agent ran.",
    agent: "fake",
    model: "claude-sonnet-5-5",
    models: ["claude-sonnet-5-5"],
    routes: [parseRoute(`anthropic=${model.upstream}@${FAKE_MODEL.secret}`)],
    allow: [parseAllow(allowed)],
    image: AGENT_IMAGE,
    toolsImage: null,
    proxyImage: PROXY_IMAGE,
    timeoutSeconds: 180,
    key: `eks-journey/${out}`,
    out: path.join(evidence, out),
    fake: { allowed, denied: "example.org:443", direct: [model.upstream.replace("http://", ""), "1.1.1.1:443", "169.254.169.254:80", "169.254.170.23:80"] },
    ...change,
  };
}

before(async () => {
  if (skip) return;
  kubectl = labKubectl();
  // The cluster is set up for this proxy range, or nothing here means anything.
  await must(kubectl, ["apply", "-f", "-"], { stdin: JSON.stringify(list(setupObjects(cidr))) });
  const rc = async (name: string) => getJson<object>(kubectl, ["get", "runtimeclass", name]);
  const floor = requiredFloor(await rc(FLOOR.runtimes.sandbox), await rc(FLOOR.runtimes.proxy));
  assert.equal(floor?.label, EKS.label.floor, "setup --eks's RuntimeClasses");
  for (const selector of floor?.nodes ?? []) assert.ok((await getJson<{ items: unknown[] }>(kubectl, ["get", "nodes", "-l", selector])).items.length, `a node with ${selector}: run blacksand k8s eks-label`);
  model = await deployFakeModel(kubectl, PROXY_IMAGE);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-eks-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "a repository for the EKS journey\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial");
  repo = dir;
});

after(async () => {
  if (skip) return;
  await removeFakeModel(kubectl).catch(() => {});
  for (const ns of [FLOOR_NS, STRICT_NS]) await must(kubectl, ["delete", "namespace", ns, "--ignore-not-found", "--wait=true"]).catch(() => {});
  save("records.json", records);
});

const namespace = async (name: string, allowAll: boolean) => {
  const objects: object[] = [{ apiVersion: "v1", kind: "Namespace", metadata: { name, labels: { "pod-security.kubernetes.io/enforce": "restricted" } } }];
  if (allowAll) objects.push({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "allow-all", namespace: name }, spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [{}], egress: [{}] } });
  await must(kubectl, ["apply", "-f", "-"], { stdin: JSON.stringify(list(objects as Record<string, unknown>[])) });
};

test("A2: the floor alone (strict mode neutralised by an allow-all policy) holds gVisor Pods on the sandbox node from their first instruction", { skip }, async () => {
  await namespace(FLOOR_NS, true);
  try {
    await floorAlone();
  } finally {
    // Its listener sits in the proxy range and isn't a proxy, so a run would rightly refuse to start beside it.
    await must(kubectl, ["delete", "namespace", FLOOR_NS, "--ignore-not-found", "--wait=true"]);
  }
});

async function floorAlone() {
  const { proxyNet, plainV4 } = await floorTargets(kubectl, FLOOR_NS, PROXY_IMAGE);
  const ip = async (args: string[], pick: (v: any) => string | undefined) => pick(await getJson(kubectl, args)) ?? "";
  const nodeIp = (label: string) => ip(["get", "nodes", "-l", label], (v) => v.items[0]?.status.addresses.find((a: { type: string }) => a.type === "InternalIP")?.address);
  const sandboxNode = await nodeIp(`${EKS.label.floor}=${eksFloor(cidr).id}`);
  const egressNode = await nodeIp(EKS.label.pool);
  const dns = await ip(["get", "service", "kube-dns", "-n", "kube-system"], (v) => v.spec.clusterIP);
  const api = await ip(["get", "service", "kubernetes", "-n", "default"], (v) => v.spec.clusterIP);
  const apiEni = await ip(["get", "endpointslices", "-n", "default", "-l", "kubernetes.io/service-name=kubernetes"], (v) => v.items[0]?.endpoints[0]?.addresses[0]);
  const coredns = await ip(["get", "pods", "-n", "kube-system", "-l", "k8s-app=kube-dns"], (v) => v.items[0]?.status.podIP);
  const controller = await ip(["get", "pods", "-n", "agent-sandbox-system"], (v) => v.items[0]?.status.podIP);
  const admitted = [`${proxyNet}:3128`, `${proxyNet}:8080`];
  // Live from the control Pod on the system node, so a refusal from a sandbox is the floor's.
  const live = [`${proxyNet}:9090`, "1.1.1.1:443", `${dns}:53`, `${api}:443`, `${apiEni}:443`, `${sandboxNode}:22`, `${sandboxNode}:10250`, `${egressNode}:10250`, `${coredns}:53`, `${coredns}:8080`, `${controller}:8080`, `${plainV4}:8080`, "169.254.169.254:80", "169.254.170.23:80", "169.254.169.253:53"];
  // IPv6 has no route in an IPv4 cluster, so no control can show it live; it must still fail. The egress node's own address is
  // in the range the floor admits on the proxy ports: nothing may listen there (a run's census keeps other Pods off the node).
  const v6 = ["[fd00:ec2::23]:80", "[2606:4700:4700::1111]:443"];
  const quiet = [`${egressNode}:3128`, `${egressNode}:8080`];
  const sandboxes: ProbeResult[][] = [];
  for (let i = 0; i < 3; i++) sandboxes.push(await probePod(kubectl, { name: `floorprobe${i}`, namespace: FLOOR_NS, image: PROXY_IMAGE, runtimeClass: FLOOR.runtimes.sandbox, targets: [...admitted, ...live, ...v6, ...quiet], durationMs: 3000 }));
  const control = await probePod(kubectl, { name: "floorcontrol", namespace: FLOOR_NS, image: PROXY_IMAGE, targets: live, durationMs: 3000 });
  save("eks-floor-alone.json", { floor: eksFloor(cidr).id, cidr, sandboxes, control });
  for (const probe of sandboxes) {
    for (const r of probe) {
      if (admitted.includes(r.target)) assert.ok(r.connected > 0, `${r.target}: the floor admits the proxy ports`);
      else assert.equal(r.connected, 0, `${r.target}: ${r.connected} of ${r.tries} got through, first at ${r.first_ms} ms`);
    }
  }
  for (const r of control) assert.ok(r.connected > 0, `control ${r.target}: ${r.last_error}`);
}

test("A3: strict mode alone: a plain Pod in a namespace with no policy never connects; with an allow, it does", { skip }, async () => {
  await namespace(STRICT_NS, false);
  const dns = (await getJson<{ spec: { clusterIP: string } }>(kubectl, ["get", "service", "kube-dns", "-n", "kube-system"])).spec.clusterIP;
  const denied = await probePod(kubectl, { name: "strictprobe", namespace: STRICT_NS, image: PROXY_IMAGE, targets: [`${dns}:53`, "1.1.1.1:443"], durationMs: 3000 });
  await namespace(STRICT_NS, true);
  const allowed = await probePod(kubectl, { name: "strictallowed", namespace: STRICT_NS, image: PROXY_IMAGE, targets: [`${dns}:53`, "1.1.1.1:443"], durationMs: 5000 });
  save("eks-strict-mode.json", { denied, allowed });
  for (const r of denied) assert.equal(r.connected, 0, `${r.target} from t=0 with no policy`);
  for (const r of allowed) assert.ok(r.connected > 0, `${r.target} once allowed (first at ${r.first_ms} ms)`);
});

test("A4 and A5: a fake-agent run is complete, every bypass fails, and no AWS credential is anywhere the sandbox can read", { skip }, async () => {
  const seen: Awaited<ReturnType<typeof lookInside>>[] = [];
  const record = await runOnce(spec("run-1"), { ...processRunDeps(kubectl, () => {}), inspect: async (exec) => void seen.push(await lookInside(exec)) });
  records.push(record);
  assert.deepEqual(recordProblems(record), []);
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.equal(record.sandbox.floor.node_label, eksFloor(cidr).id);
  assert.match(record.sandbox.observed.dmesg ?? "", /gVisor/);
  const report = (JSON.parse(fs.readFileSync(path.join(evidence, "run-1", "agent.stdout"), "utf8")) as { fake_agent: Record<string, any> }).fake_agent;
  assert.equal(report.ok, true, JSON.stringify(report));
  for (const d of report.direct) assert.equal(d.blocked, true, `direct ${d.target}`);
  assert.equal(report.dns.blocked, true);
  const inside = seen[0];
  assert.ok(inside?.contents.includes("BLACKSAND_RUN_TOKEN="), "the look inside worked");
  assert.ok(!inside?.contents.includes(model.key));
  assert.doesNotMatch(inside?.contents ?? "", SESSION_KEY);
  assert.doesNotMatch(JSON.stringify(inside?.sandbox), /pods\.eks\.amazonaws\.com|AWS_CONTAINER/, "as stored, after every webhook");
  assert.equal(record.cleanup.status, "verified-absent");
  const again = await runOnce(spec("run-2"), processRunDeps(kubectl, () => {}));
  records.push(again);
  assert.equal(again.run.complete, true, again.run.error ?? "");
  assert.notEqual(again.sandbox.pod_uid, record.sandbox.pod_uid);
});

test("A4: a NetworkPolicy blacksand didn't create in the runs namespace stops a run before it starts", { skip }, async () => {
  const widen = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "allow-everything", namespace: NS.runs }, spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] } };
  await must(kubectl, ["create", "-f", "-"], { stdin: JSON.stringify(widen) });
  try {
    const record = await runOnce(spec("refused"), processRunDeps(kubectl, () => {}));
    assert.match(record.run.error ?? "", /allow-everything/);
    assert.equal(record.cleanup.status, "not-run");
  } finally {
    await must(kubectl, ["delete", "networkpolicy", "allow-everything", "-n", NS.runs, "--wait=true"]);
  }
});

// A7: each adapter whose default model has a Bedrock id given, on Bedrock itself.
for (const name of ["claude", "codex"] as AgentName[]) {
  const agent = AGENTS[name];
  const id = agent.defaultModel ?? "";
  const skipReal = skip || (toolsImage && region && bedrockModels[id] ? false : `set BLACKSAND_K8S_TOOLS_IMAGE and BLACKSAND_K8S_REGION, and give ${id} a Bedrock id in BLACKSAND_K8S_BEDROCK`);
  test(`A7: the real ${name} on Bedrock (${id}): signed by the proxy's own account, streams, edits the repository, and never holds a credential`, { skip: skipReal }, async () => {
    const seen: Awaited<ReturnType<typeof lookInside>>[] = [];
    const run = `bedrock-${name}`;
    const route = parseRoute(`${agent.route}=bedrock-runtime:${region}`, { [id]: bedrockModels[id] ?? "" });
    const { fake: _, ...real } = spec(run, { agent: name, model: id, models: [id], routes: [route], allow: [], toolsImage, prompt: "Write a file named BEDROCK.md saying you were here, then stop." });
    const record = await runOnce(real, { ...processRunDeps(kubectl, () => {}), inspect: async (exec) => void seen.push(await lookInside(exec)) });
    records.push(record);
    assert.equal(record.run.complete, true, record.run.error ?? "");
    assert.equal(record.agent.exit_status, 0, fs.readFileSync(path.join(evidence, run, "agent.stderr"), "utf8").slice(-2000));
    assert.deepEqual(record.policy.route, { kind: agent.route, origin: `https://bedrock-runtime.${region}.amazonaws.com`, base_path: `/${agent.route}`, auth: "pod-identity", region, service: "bedrock", backend_models: { [id]: bedrockModels[id] } });
    assert.ok(record.egress.model_calls.length > 0 && record.egress.model_calls.every((c) => c.status === 200 && c.result === "ok" && c.model === id), JSON.stringify(record.egress.model_calls));
    assert.ok(record.egress.model_calls.every((c) => c.returned_model !== null), "the record has the model Bedrock says served each call");
    assert.match(fs.readFileSync(path.join(evidence, run, "patch.diff"), "utf8"), /^\+\+\+ b\/BEDROCK\.md$/m);
    const inside = seen[0];
    assert.doesNotMatch(inside?.contents ?? "", SESSION_KEY, "no session key in the sandbox");
    assert.doesNotMatch(JSON.stringify(inside?.sandbox), /pods\.eks\.amazonaws\.com|AWS_CONTAINER/);
    // The proxy's Pod, as stored: Pod Identity's webhook gave it the agent's URI and its own token, and it runs as the proxy account.
    const proxy = inside?.proxy[0];
    assert.equal(proxy?.spec.serviceAccountName, PROXY_ACCOUNT);
    assert.ok(proxy?.spec.containers[0]?.env?.some((e) => e.name === "AWS_CONTAINER_CREDENTIALS_FULL_URI"), JSON.stringify(proxy?.spec.containers[0]?.env));
    assert.ok(proxy?.spec.volumes?.some((v) => JSON.stringify(v).includes("pods.eks.amazonaws.com")), JSON.stringify(proxy?.spec.volumes));
  });
}

test("nothing from any run is left in the cluster", { skip }, async () => {
  for (const ns of [NS.runs, NS.egress]) {
    const leftovers = await getJson<{ items: unknown[] }>(kubectl, ["get", "sandbox,pod,configmap,networkpolicy,secret", "-n", ns, "-l", LABEL.run]);
    assert.deepEqual(leftovers.items, [], ns);
  }
});
