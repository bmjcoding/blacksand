// The EKS profile without a cluster: the node groups' user data and its
// digest, the RuntimeClasses that select the admin-applied labels, how a run
// tells which floor the cluster requires, and a whole run against a scripted
// EKS cluster and loopback gateway: the egress pool holds only the gateway and
// the networking daemons, and the gateway's Pod is inside the verified range.
// Breaks if any workload regains an AWS identity, or a run starts beside a
// stray Pod in the range the floor admits.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { describeSubnet, eksLabel } from "../src/command.ts";
import type { Kubectl } from "../src/kubectl.ts";
import { GATEWAY, LABEL, NS, PROXY_CIDR, requiredFloor, setupObjects } from "../src/manifests.ts";
import { EGRESS_ID, EKS, eksFloor, eksNodegroups, FLOOR, FLOOR_ID, type Subnet } from "../src/node.ts";
import { canonical, sha256 } from "../src/policy.ts";
import type { RunRecord } from "../src/record.ts";
import { hostBundle, runOnce, type RunSpec } from "../src/run.ts";
import { AGENT_IMAGE, TRIPWIRE_IMAGE, fakeCluster, fakeRepo, gatewayPods, type Call } from "./fake-cluster.ts";
import { fakeGateway, releaseOf } from "./fixtures/fake-gateway.ts";

type Any = Record<string, any>;

const CIDR = "10.247.0.0/16";
const SUBNET = "subnet-0123456789abcdef0";
/** eks-nodegroups' inputs: a cluster, its Region, and the two subnets as AWS describes them (examples, as an operator gives them). */
const CLUSTER = "blacksand-test";
const REGION = "us-east-2";
const PROXY: Subnet = { id: SUBNET, cidr: CIDR, zone: "us-east-2b" };
const NODE: Subnet = { id: "subnet-0fedcba9876543210", cidr: "10.0.0.0/19", zone: "us-east-2a" };
/** A cluster's nodes as kubectl lists them: an egress node inside the proxy range, a sandbox node and a system node outside it. */
const NODES = [
  { metadata: { name: "egress-1", labels: { [EKS.candidate.pool]: EGRESS_ID, [EKS.label.pool]: EGRESS_ID } }, status: { addresses: [{ type: "InternalIP", address: "10.247.0.5" }] } },
  { metadata: { name: "sandbox-1", labels: {} }, status: { addresses: [{ type: "InternalIP", address: "10.0.1.5" }] } },
  { metadata: { name: "system-1", labels: {} }, status: { addresses: [{ type: "InternalIP", address: "10.0.2.5" }] } },
];
const gateway = await fakeGateway();
let unique = 0;

/** A YAML block scalar's text, from the line that opens it (`… |`) to the first line indented less than `indent`. */
function blockAfter(yaml: string, opener: string, indent: number): string {
  const lines = yaml.slice(yaml.indexOf(opener) + opener.length).split("\n").slice(1);
  const body: string[] = [];
  for (const line of lines) {
    if (line && !line.startsWith(" ".repeat(indent))) break;
    body.push(line.slice(indent));
  }
  return `${body.join("\n").replace(/\n+$/, "")}\n`;
}

test("eks-nodegroups: deterministic, and the floor's digest covers its files, the proxy range and the gVisor archive's hash", () => {
  const floor = eksFloor(CIDR);
  assert.equal(eksNodegroups(CLUSTER, REGION, PROXY, NODE), eksNodegroups(CLUSTER, REGION, PROXY, NODE));
  assert.equal(floor.id, sha256(canonical({ script: floor.script, nodeConfig: floor.nodeConfig })).slice(0, 16));
  assert.match(floor.id, /^[0-9a-f]{16}$/);
  for (const [file, content] of Object.entries(floor.files)) assert.ok(floor.script.includes(`cat > '${file}' <<'BLACKSAND_EOF'\n${content}BLACKSAND_EOF\n`), file);
  assert.ok(floor.script.includes(`echo '${EKS.gvisor.sha512}  /tmp/gvisor.tar.zstd' | sha512sum -c -`));
  assert.ok(floor.script.includes(EKS.gvisor.url));
  assert.notEqual(eksFloor("10.0.128.0/19").id, floor.id, "another proxy range is another floor");
  assert.notEqual(floor.id, FLOOR_ID);
  // What eksctl reads back out of the YAML is exactly the script and NodeConfigs digested.
  const yaml = eksNodegroups(CLUSTER, REGION, PROXY, NODE);
  assert.equal(blockAfter(yaml, "preBootstrapCommands:\n      - |", 8), floor.script);
  assert.equal(blockAfter(yaml.slice(yaml.indexOf("- name: sandbox")), "overrideBootstrapCommand: |", 6), floor.nodeConfig);
  const egress = blockAfter(yaml.slice(yaml.indexOf("- name: egress")), "overrideBootstrapCommand: |", 6);
  assert.equal(EGRESS_ID, sha256(canonical({ nodeConfig: egress })).slice(0, 16));
  assert.match(egress, /runtimes\.blacksand-proxy\]\n {8}runtime_type = "io\.containerd\.runc\.v2"/);
  assert.match(floor.nodeConfig, /runtimes\.blacksand-sandbox\]\n {8}runtime_type = "io\.containerd\.runsc\.v1"/);
  // Three groups: IMDS closed to Pods on every one; candidates and taints on the two that run blacksand's Pods.
  assert.equal(yaml.match(/^ {4}disablePodIMDS: true$/gm)?.length, 3);
  assert.equal(yaml.match(/^ {2}- name: /gm)?.length, 3);
  assert.ok(yaml.includes(`    labels: { ${EKS.candidate.floor}: "${floor.id}" }\n    taints: [{ key: ${EKS.taint.sandbox}, value: "true", effect: NoSchedule }]`));
  assert.ok(yaml.includes(`    labels: { ${EKS.candidate.pool}: "${EGRESS_ID}" }\n    taints: [{ key: ${EKS.taint.egress}, value: "true", effect: NoSchedule }]`));
});

test("eks-nodegroups: the cluster and Region are its inputs, and every group is pinned to its subnet, not to a zone", () => {
  const yaml = eksNodegroups(CLUSTER, REGION, PROXY, NODE);
  assert.ok(yaml.includes(`\nmetadata:\n  name: ${CLUSTER}\n  region: ${REGION}\nmanagedNodeGroups:\n`));
  const group = (name: string) => yaml.slice(yaml.indexOf(`  - name: ${name}\n`)).split(/\n {2}- name: /)[0] ?? "";
  // The egress group lives in the proxy subnet itself; the system and sandbox groups, whose Pods get its addresses, in the node subnet.
  for (const [name, subnet] of [["system", NODE], ["egress", PROXY], ["sandbox", NODE]] as const) assert.match(group(name), new RegExp(`\n {4}subnets: \\[${subnet.id}\\]\n`), name);
  assert.doesNotMatch(yaml, /availabilityZones/);
  assert.equal(yaml.match(/^ {4}subnets: /gm)?.length, 3);
  assert.ok(yaml.startsWith(`# blacksand node groups for ${CLUSTER} in ${REGION}: `));
  assert.ok(yaml.includes(`then blacksand k8s eks-label --proxy-cidr ${CIDR}.`));
  // Another cluster or Region is another file, but the same floor: the digest follows the proxy range alone.
  const elsewhere = eksNodegroups("another-cluster", "eu-west-1", { ...PROXY, zone: "eu-west-1a" }, { ...NODE, zone: "eu-west-1b" });
  assert.match(elsewhere, /\n {2}name: another-cluster\n {2}region: eu-west-1\n/);
  assert.ok(elsewhere.includes(`${EKS.candidate.floor}: "${eksFloor(CIDR).id}"`));
});

test("eks-nodegroups refuses a bad cluster name, Region, subnet id or zone, and a node subnet that is, or overlaps, the proxy subnet", () => {
  const refuse = (pattern: RegExp, cluster: string, region: string, proxy: Subnet, node: Subnet) => assert.throws(() => eksNodegroups(cluster, region, proxy, node), pattern, JSON.stringify({ cluster, region, proxy, node }));
  for (const bad of ["", "1cluster", "my_cluster", "a b", "c\nregion: x", "x".repeat(101)]) refuse(/isn't an EKS cluster name/, bad, REGION, PROXY, NODE);
  for (const bad of ["", "US-EAST-2", "us-east", "us-east-2a", "us-east-2\n", "us-east-2.evil.example"]) refuse(/isn't an AWS Region's name/, CLUSTER, bad, PROXY, NODE);
  refuse(/proxy subnet "subnet-xyz" isn't a subnet id/, CLUSTER, REGION, { ...PROXY, id: "subnet-xyz" }, NODE);
  refuse(/node subnet "subnet-xyz" isn't a subnet id/, CLUSTER, REGION, PROXY, { ...NODE, id: "subnet-xyz" });
  // A zone in another Region, a Local Zone, or something else in its place.
  for (const zone of ["us-west-2a", "us-east-2-lax-1a", "us-east-2", "", "use2-az1"]) refuse(/isn't an Availability Zone in us-east-2/, CLUSTER, REGION, PROXY, { ...NODE, zone });
  refuse(/node subnet subnet-0fedcba9876543210's range "None" isn't an IPv4 subnet/, CLUSTER, REGION, PROXY, { ...NODE, cidr: "None" });
  refuse(/node subnet subnet-0fedcba9876543210's range 1\.1\.0\.0\/16 isn't in private address space/, CLUSTER, REGION, PROXY, { ...NODE, cidr: "1.1.0.0/16" });
  // The same subnet, a node range inside the proxy range, one around it, and one the same: each would put sandbox Pods in the floor's range.
  const narrow = { ...PROXY, cidr: "10.247.32.0/19" };
  for (const [proxy, node] of [[PROXY, PROXY], [PROXY, { ...NODE, id: SUBNET }], [PROXY, { ...NODE, cidr: "10.247.16.0/20" }], [narrow, { ...NODE, cidr: CIDR }], [PROXY, { ...NODE, cidr: CIDR }]] as const) {
    refuse(/must be two subnets that don't overlap/, CLUSTER, REGION, proxy, node);
  }
  // Next to it is fine, on either side.
  for (const cidr of ["10.246.0.0/16", "10.248.0.0/16"]) assert.doesNotThrow(() => eksNodegroups(CLUSTER, REGION, PROXY, { ...NODE, cidr }), cidr);
});

test("eks-nodegroups reads each subnet's range and zone from AWS, in the Region given: never typed", async () => {
  const asked: (readonly string[])[] = [];
  const aws = (answer: string) => async (args: readonly string[]) => (asked.push(args), answer);
  assert.deepEqual(await describeSubnet(REGION, SUBNET, aws("10.247.0.0/19\tus-east-2b\n")), { id: SUBNET, cidr: "10.247.0.0/19", zone: "us-east-2b" });
  assert.deepEqual(asked[0], ["ec2", "describe-subnets", "--region", REGION, "--subnet-ids", SUBNET, "--query", "Subnets[0].[CidrBlock,AvailabilityZone]", "--output", "text"]);
  // What comes back is checked as the file is made: the floor acts on the range.
  const made = async (proxyAnswer: string) => eksNodegroups(CLUSTER, REGION, await describeSubnet(REGION, SUBNET, aws(proxyAnswer)), await describeSubnet(REGION, NODE.id, aws("10.0.0.0/19\tus-east-2a\n")));
  assert.match(await made("10.247.0.0/19\tus-east-2b\n"), /proxy subnet subnet-0123456789abcdef0 \(us-east-2b\), the proxy range 10\.247\.0\.0\/19;/);
  await assert.rejects(made("None\tNone\n"), /isn't an Availability Zone/, "no such subnet");
  await assert.rejects(made("1.1.0.0/16\tus-east-2b\n"), /private address space/);
  await assert.rejects(made("10.0.0.0/16\tus-east-2b\n"), /don't overlap/, "the proxy range holds the node subnet");
  // A bad id or Region never reaches the AWS CLI.
  const before = asked.length;
  await assert.rejects(describeSubnet(REGION, "subnet-0123; rm -rf /", aws("10.247.0.0/19")), /isn't a subnet id/);
  for (const region of ["", "--profile", "us-east-2 --endpoint-url https://evil.example"]) await assert.rejects(describeSubnet(region, SUBNET, aws("10.247.0.0/19")), /isn't an AWS Region's name/);
  assert.equal(asked.length, before);
});

test("the EKS floor admits only TCP 3128 and 8080 into the proxy range from pod interfaces, and the kubelet can't start without it or runsc", () => {
  const floor = eksFloor(CIDR);
  const nft = floor.files["/etc/blacksand/egress-floor.nft"] ?? "";
  const forward = nft.slice(nft.indexOf("chain forward"), nft.indexOf("chain input"));
  assert.deepEqual(forward.split("\n").map((l) => l.trim()).filter((l) => /^[io]ifname/.test(l)), [
    `iifname "eni*" ip daddr ${CIDR} tcp dport { 3128, 8080 } accept`,
    'iifname "eni*" counter drop',
    'oifname "eni*" ct state established,related accept',
    'oifname "eni*" counter drop',
  ]);
  assert.match(nft, /chain input \{[^}]*iifname "eni\*" counter drop/, "nothing on the node: IMDS, the Pod Identity agent, the kubelet");
  const unit = floor.files["/etc/systemd/system/blacksand-egress-floor.service"] ?? "";
  for (const line of ["Before=kubelet.service", "RequiredBy=kubelet.service", "ExecStartPre=/usr/local/bin/runsc --version", "ExecStart=/usr/sbin/nft -f /etc/blacksand/egress-floor.nft"]) assert.ok(unit.split("\n").includes(line), line);
  // The unit is enabled before any step that can fail, so a failed download or extract leaves a node that never joins.
  const at = (text: string) => floor.script.indexOf(text);
  assert.ok(at("systemctl enable blacksand-egress-floor.service") > 0);
  for (const step of ["nft -c", "dnf install", "curl ", "sha512sum", "tar "]) assert.ok(at("systemctl enable") < at(step), step);
  assert.ok(floor.script.startsWith("# blacksand") && floor.script.includes("\nset -eu\n"));
  assert.match(floor.script, /curl -fsSL --proto '=https'/);
});

test("the proxy range is checked: a private IPv4 subnet from /16 to /28, so nothing else can reach a rule or a script", () => {
  const typos = ["127.0.0.0/16", "169.254.0.0/16", "1.1.0.0/16", "172.32.0.0/16"]; // loopback, link-local, public, just outside 172.16/12
  for (const bad of ["0.0.0.0/0", "10.0.0.0/8", "10.0.96.1/19", "10.0.96.0/29", "10.0.96.0/19 tcp dport 22 accept", "10.0.96.0/19'\nrm -rf /'", "256.0.0.0/16", "fd00::/64", "10.0.96.0", ...typos]) {
    assert.throws(() => eksFloor(bad), /proxy range/, bad);
    assert.throws(() => setupObjects(bad), /proxy range/, bad);
  }
  for (const good of ["10.0.96.0/19", "192.168.0.0/16", "10.1.2.16/28", "172.31.32.0/20", "100.64.0.0/16"]) assert.doesNotThrow(() => eksFloor(good), good);
});

test("setup --eks: RuntimeClasses select the protected labels and tolerate their taints; no ServiceAccount; strict mode gets only the system namespaces' allows", () => {
  const objects = setupObjects(CIDR) as Any[];
  const classes = objects.filter((o) => o.kind === "RuntimeClass");
  assert.deepEqual(classes.map((c) => [c.metadata.name, c.handler, c.scheduling]), [
    [FLOOR.runtimes.sandbox, FLOOR.runtimes.sandbox, { nodeSelector: { [EKS.label.floor]: eksFloor(CIDR).id }, tolerations: [{ key: EKS.taint.sandbox, operator: "Equal", value: "true", effect: "NoSchedule" }] }],
    [FLOOR.runtimes.proxy, FLOOR.runtimes.proxy, { nodeSelector: { [EKS.label.pool]: EGRESS_ID }, tolerations: [{ key: EKS.taint.egress, operator: "Equal", value: "true", effect: "NoSchedule" }] }],
  ]);
  assert.match(EKS.label.floor, /^node-restriction\.kubernetes\.io\//, "a label no kubelet can set");
  assert.equal(classes[0]?.metadata.annotations[PROXY_CIDR], CIDR);
  assert.ok(!objects.some((o) => o.kind === "ServiceAccount"), "no workload has an AWS identity");
  const policies = objects.filter((o) => o.kind === "NetworkPolicy").map((p) => [p.metadata.namespace, p.metadata.name, p.spec]);
  assert.deepEqual(policies, [
    [NS.runs, "default-deny", { podSelector: {}, policyTypes: ["Ingress", "Egress"] }],
    [NS.egress, "default-deny", { podSelector: {}, policyTypes: ["Ingress", "Egress"] }],
    ["kube-system", "blacksand-allow-all", { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [{}], egress: [{}] }],
    ["agent-sandbox-system", "blacksand-allow-all", { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [{}], egress: [{}] }],
  ]);
  assert.ok(!policies.some(([ns]) => ns === NS.runs && policies.filter(([n]) => n === NS.runs).length > 1), "nothing new in the runs namespace");
  // k3s's setup is what it was.
  assert.deepEqual((setupObjects() as Any[]).map((o) => o.kind), ["Namespace", "Namespace", "RuntimeClass", "RuntimeClass", "NetworkPolicy", "NetworkPolicy"]);
});

test("a run tells the floor from the RuntimeClasses: exactly k3s's, or exactly EKS's for the range the sandbox class records", () => {
  const classes = (cidr?: string) => (setupObjects(cidr) as Any[]).filter((o) => o.kind === "RuntimeClass") as [Any, Any];
  const [k3sSandbox, k3sProxy] = classes();
  const [eksSandbox, eksProxy] = classes(CIDR);
  assert.deepEqual(requiredFloor(k3sSandbox, k3sProxy), { label: FLOOR.label, id: FLOOR_ID, nodes: [`${FLOOR.label}=${FLOOR_ID}`] });
  assert.deepEqual(requiredFloor(eksSandbox, eksProxy), { label: EKS.label.floor, id: eksFloor(CIDR).id, nodes: [`${EKS.label.floor}=${eksFloor(CIDR).id}`, `${EKS.label.pool}=${EGRESS_ID}`] });
  const recorded = (rc: Any, cidr: string) => ({ ...rc, metadata: { ...rc.metadata, annotations: { [PROXY_CIDR]: cidr } } });
  const selecting = (rc: Any, nodeSelector: Record<string, string>) => ({ ...rc, scheduling: { ...rc.scheduling, nodeSelector } });
  for (const [sandbox, proxy, why] of [
    [recorded(eksSandbox, "10.0.128.0/19"), eksProxy, "a range its selector's digest wasn't made for"],
    [recorded(eksSandbox, "0.0.0.0/0"), eksProxy, "a range that isn't a subnet"],
    [selecting(eksSandbox, { [EKS.candidate.floor]: eksFloor(CIDR).id }), eksProxy, "the candidate label a kubelet sets itself"],
    [eksSandbox, selecting(eksProxy, {}), "a proxy class that selects no pool"],
    [eksSandbox, k3sProxy, "the profiles mixed"],
    [{ handler: FLOOR.runtimes.sandbox }, k3sProxy, "no scheduling at all"],
    [{ ...k3sSandbox, handler: "runc" }, k3sProxy, "another handler"],
  ] as [Any, Any, string][]) assert.equal(requiredFloor(sandbox, proxy), null, why);
});

test("eks-label copies each candidate label to its protected label, only on nodes naming this version of the floor", async () => {
  const calls: string[][] = [];
  const listing = (nodes: unknown[]): Kubectl => async (args) => (calls.push([...args]), { status: 0, stdout: Buffer.from(args[0] === "get" ? JSON.stringify({ items: nodes }) : `node/ip-10-0-1-1.ec2.internal labeled\n`), stderr: "" });
  const k = listing(NODES);
  assert.deepEqual(await eksLabel(k, CIDR), ["node/ip-10-0-1-1.ec2.internal labeled", "node/ip-10-0-1-1.ec2.internal labeled"]);
  const id = eksFloor(CIDR).id;
  assert.deepEqual(calls.slice(1), [
    ["label", "nodes", "-l", `${EKS.candidate.floor}=${id}`, `${EKS.label.floor}=${id}`, "--overwrite"],
    ["label", "nodes", "-l", `${EKS.candidate.pool}=${EGRESS_ID}`, `${EKS.label.pool}=${EGRESS_ID}`, "--overwrite"],
  ]);
  const none: Kubectl = async (args) => ({ status: 0, stdout: Buffer.from(args[0] === "get" ? '{"items":[]}' : ""), stderr: "" });
  assert.match((await eksLabel(none, CIDR))[0] ?? "", /no node has blacksand-floor-candidate=/);
});

test("eks-label labels nothing unless the range is the egress node group's own: not the whole VPC, not another subnet", async () => {
  for (const [cidr, problem] of [["10.0.0.0/16", /sandbox-1 \(10\.0\.1\.5\) isn't an egress node, but is in the proxy range/], ["10.248.0.0/16", /egress node egress-1 \(10\.247\.0\.5\) is outside the proxy range/]] as const) {
    const calls: string[][] = [];
    const k: Kubectl = async (args) => (calls.push([...args]), { status: 0, stdout: Buffer.from(JSON.stringify({ items: NODES })), stderr: "" });
    await assert.rejects(eksLabel(k, cidr), problem);
    assert.ok(!calls.some((c) => c[0] === "label"), `${cidr}: nothing labelled`);
  }
});

/** Pods in the cluster: the gateway, with its own address in the proxy range, a host-network daemon on the egress node, a sandbox outside it. */
const PODS = [
  { metadata: { namespace: NS.egress, name: "gateway-0", labels: { [LABEL.role]: GATEWAY.role } }, spec: {}, status: { podIPs: [{ ip: "10.247.1.9" }] } },
  { metadata: { namespace: "kube-system", name: "aws-node-x", ownerReferences: [{ kind: "DaemonSet", name: "aws-node" }] }, spec: { nodeName: "egress-1", hostNetwork: true }, status: { podIPs: [{ ip: "10.247.0.5" }] } },
  { metadata: { namespace: NS.runs, name: "s0123456789ab" }, spec: {}, status: { podIPs: [{ ip: "10.0.1.20" }] } },
];

/** A whole run against a scripted EKS cluster: its RuntimeClasses are setup --eks's, and its node carries the protected label. */
function eksRun(change: Partial<RunSpec> = {}, nodes: unknown[] = NODES, pods: unknown[] = PODS, cidr = CIDR) {
  const repo = fakeRepo();
  const [sandboxClass, proxyClass] = (setupObjects(cidr) as Any[]).filter((o) => o.kind === "RuntimeClass") as [Any, Any];
  const json = (v: unknown) => ({ stdout: Buffer.from(JSON.stringify(v)) });
  const cluster = fakeCluster(repo.head, repo.exportTar, {
    "get runtimeclass": (call: Call) => json(call.args[2] === FLOOR.runtimes.sandbox ? sandboxClass : proxyClass),
    "get node": json({ metadata: { labels: { [EKS.label.floor]: eksFloor(cidr).id } }, status: { nodeInfo: { osImage: "Amazon Linux 2023", kernelVersion: "6.18.0", containerRuntimeVersion: "containerd://2.3.7", architecture: "arm64" } } }),
    "get nodes": (call: Call) => json({ items: call.args.includes("-l") ? [{ metadata: { name: "node-a" } }] : nodes }),
    // The gateway by its selector; every Pod, for the egress pool's census.
    "get pods": (call: Call) => json(call.args.includes("-l") ? gatewayPods() : { items: pods }),
  });
  let hex = 0;
  const base: Omit<RunSpec, "release"> = {
    repo: repo.repo,
    prompt: "p",
    agent: "fake",
    model: "claude-sonnet-5-5",
    models: ["claude-sonnet-5-5"],
    operations: ["messages"],
    billing: ["subscription:anthropic"],
    tools: [],
    allow: [],
    image: AGENT_IMAGE,
    toolsImage: null,
    tripwireImage: TRIPWIRE_IMAGE,
    gateway: gateway.settings,
    timeoutSeconds: 60,
    key: null,
    out: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-eks-")), "out"),
    ...((change.agent ?? "fake") === "fake" ? { fake: { allowed: "", denied: "example.org:443", direct: [] } } : {}),
    ...change,
  };
  const spec: RunSpec = { release: releaseOf(base), ...base };
  const deps = { kubectl: cluster.kubectl, now: () => Date.parse("2026-11-01T00:00:00Z") + hex * 1000, randomHex: (bytes: number) => (hex++ ? String(++unique).padStart(bytes * 2, "f") : "abcdef012345"), bundle: hostBundle, progress: () => {}, sleep: async () => {} };
  return { cluster, spec, run: async () => (await runOnce(spec, deps)) as RunRecord };
}

test("a run on EKS: the protected floor checked on both pools, the gateway's Pod inside the verified range, no AWS identity anywhere", async () => {
  const { cluster, run } = eksRun();
  const record = await run();
  assert.equal(record.run.complete, true, `${record.run.error} ${record.gateway.problems.join("; ")}`);
  assert.equal(record.sandbox.floor.node_label, eksFloor(CIDR).id);
  assert.equal(record.gateway.pod_ip, "10.247.1.9");
  const selectors = cluster.calls.filter((c) => c.args[0] === "get" && c.args[1] === "nodes" && c.args[2] === "-l").map((c) => c.args[3]);
  assert.deepEqual(selectors, [`${EKS.label.floor}=${eksFloor(CIDR).id}`, `${EKS.label.pool}=${EGRESS_ID}`]);
  const created = cluster.calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items);
  assert.deepEqual(created.map((o) => o.kind).sort(), ["ConfigMap", "Sandbox"], "the run's own objects only: the gateway is installed once");
  assert.doesNotMatch(JSON.stringify(created), /serviceAccountName|AWS_|eks-pod-identity|secretKeyRef/);
});

test("a run on EKS stops before anything is created if the proxy range holds anything but egress nodes and the gateway", async () => {
  const stray = { metadata: { namespace: "tools", name: "web" }, spec: {}, status: { podIPs: [{ ip: "10.247.9.9" }] } };
  // A host-network Pod uses the egress node's own address, where the floor admits the proxy ports; one still starting has no address yet.
  const listener = { metadata: { namespace: "kube-system", name: "node-diagnostics", ownerReferences: [{ kind: "DaemonSet", name: "node-diagnostics" }] }, spec: { nodeName: "egress-1", hostNetwork: true }, status: { podIPs: [{ ip: "10.247.0.5" }] } };
  const starting = { metadata: { namespace: "tools", name: "web-starting" }, spec: { nodeName: "egress-1" }, status: {} };
  const misplaced = { metadata: { name: "system-2", labels: {} }, status: { addresses: [{ type: "InternalIP", address: "10.247.0.7" }] } };
  for (const [nodes, pods, problem] of [
    [NODES, [...PODS, stray], /Pod tools\/web is on an egress node or in the proxy range, and is neither the gateway nor one of the cluster's own daemons on their own ports/],
    [NODES, [...PODS, listener], /Pod kube-system\/node-diagnostics is on an egress node/],
    [NODES, [...PODS, starting], /Pod tools\/web-starting is on an egress node/],
    [[...NODES, misplaced], PODS, /node system-2 \(10\.247\.0\.7\) isn't an egress node, but is in the proxy range/],
  ] as const) {
    const { cluster, run } = eksRun({}, [...nodes], [...pods]);
    const record = await run();
    assert.equal(record.run.complete, false);
    assert.match(record.run.error ?? "", problem);
    assert.ok(!cluster.calls.some((c) => c.args[0] === "create"), "nothing created");
  }
  // An older version's per-run proxy is no longer a Pod the egress pool may hold.
  const legacy = { metadata: { namespace: NS.egress, name: "p0123456789ab", labels: { [LABEL.role]: "proxy" } }, spec: {}, status: { podIPs: [{ ip: "10.247.3.3" }] } };
  assert.match((await eksRun({}, NODES, [...PODS, legacy]).run()).run.error ?? "", /Pod blacksand-egress\/p0123456789ab is on an egress node/);
});

// Item 30 (EKS half): the census admitted only the two networking DaemonSets, so the EBS CSI node plugin the state volume's
// ReadWriteOncePod class needs (a Pod address in the proxy range, not host network) stopped every run. It's admitted now, as
// each daemon is, only with its expected network mode and no declared floor port. Breaks if the CSI node plugin is refused,
// or if any daemon declaring 3128 or 8080, or on the wrong network, is let through.
test("on EKS the CSI node plugin may share the egress nodes; no daemon there may declare a floor port or change its network", async () => {
  const csi = (change: Record<string, any> = {}) => ({
    metadata: { namespace: "kube-system", name: "ebs-csi-node-x", ownerReferences: [{ kind: "DaemonSet", name: "ebs-csi-node" }] },
    spec: { nodeName: "egress-1", containers: [{ name: "ebs-plugin", ports: [{ name: "healthz", containerPort: 9808 }] }, { name: "node-driver-registrar" }], ...change },
    status: { podIPs: [{ ip: "10.247.0.33" }] },
  });
  const ok = await eksRun({}, NODES, [...PODS, csi()]).run();
  assert.equal(ok.run.complete, true, `${ok.run.error} ${ok.gateway.problems.join("; ")}`);
  const awsNode = PODS[1] as Record<string, any>;
  for (const [pod, why] of [
    [csi({ containers: [{ name: "ebs-plugin", ports: [{ containerPort: 8080 }] }] }), "a CSI plugin declaring the data port"],
    [csi({ initContainers: [{ name: "init", ports: [{ containerPort: 3128 }] }] }), "an init container declaring the CONNECT port"],
    [csi({ hostNetwork: true }), "the CSI plugin on the node's network"],
    [{ ...awsNode, metadata: { ...awsNode.metadata, name: "aws-node-y" }, spec: { ...awsNode.spec, hostNetwork: false } }, "a networking daemon off the node's network"],
    [{ ...awsNode, metadata: { ...awsNode.metadata, name: "aws-node-z" }, spec: { ...awsNode.spec, containers: [{ name: "aws-node", ports: [{ containerPort: 61678, hostPort: 3128 }] }] } }, "a host port on the floor's"],
  ] as const) {
    const { cluster, run } = eksRun({}, NODES, [...PODS, pod]);
    const record = await run();
    assert.match(record.run.error ?? "", new RegExp(`Pod kube-system/${(pod as { metadata: { name: string } }).metadata.name} is on an egress node`), why);
    assert.ok(!cluster.calls.some((c) => c.args[0] === "create"), `${why}: nothing created`);
  }
});

test("a run on EKS whose gateway is outside the proxy range stops before it is admitted or a sandbox is created", async () => {
  // The scripted gateway Pod is at 10.247.1.9; here the egress node group's subnet is 10.247.2.0/24.
  const egress = { metadata: { name: "egress-1", labels: { [EKS.label.pool]: EGRESS_ID } }, status: { addresses: [{ type: "InternalIP", address: "10.247.2.5" }] } };
  const { cluster, run } = eksRun({}, [egress, ...NODES.slice(1)], PODS.slice(2), "10.247.2.0/24");
  const record = await run();
  assert.match(record.run.error ?? "", /the gateway Pod's address 10\.247\.1\.9 isn't in 10\.247\.2\.0\/24/);
  assert.ok(!cluster.calls.some((c) => c.args[0] === "create"), "no sandbox");
  assert.equal(record.gateway.problems.at(-1), "the run was never admitted");
});

/** A command run for eksRun: no repository, prompt or agent, and no model unless a test adds one. */
const COMMAND: Partial<RunSpec> = { repo: null, prompt: "", agent: "command", model: null, models: [], operations: [], billing: [], command: { argv: ["python3", "-I", "inputs/attempt.py"], inputs: { "attempt.py": Buffer.from("print(1)\n") } } };

test("on EKS a command run gets the same checks before anything is created, and runs with no AWS identity", async () => {
  const stray = { metadata: { namespace: "tools", name: "web" }, spec: {}, status: { podIPs: [{ ip: "10.247.9.9" }] } };
  const { cluster, run } = eksRun(COMMAND, NODES, [...PODS, stray]);
  const record = await run();
  assert.equal(record.run.complete, false);
  assert.match(record.run.error ?? "", /Pod tools\/web is on an egress node or in the proxy range/);
  assert.ok(!cluster.calls.some((c) => c.args[0] === "create"), "nothing created");
  const ok = eksRun(COMMAND);
  const done = await ok.run();
  assert.equal(done.run.complete, true, done.run.error ?? "");
  assert.deepEqual([done.agent.provider, done.policy.grants.allowedModels], [null, []]);
});

test("the cluster file is a template: every environment value a placeholder its header explains, and no AWS identity for any Pod", () => {
  const yaml = fs.readFileSync(new URL("../eks/cluster.yaml", import.meta.url), "utf8");
  assert.ok(yaml.includes(`metadata: { name: <CLUSTER>, region: <REGION>, version: "1.37" }`));
  assert.ok(yaml.includes(`availabilityZones: [<ZONE_A>, <ZONE_B>]`));
  assert.doesNotMatch(yaml, /podIdentityAssociations|eks-pod-identity-agent|serviceAccountName|bedrock/i);
  assert.match(yaml, /NETWORK_POLICY_ENFORCING_MODE":"strict"/);
  // Each placeholder below the header is one the header says how to fill in.
  const header = yaml.slice(0, yaml.indexOf("\napiVersion:"));
  const body = yaml.slice(header.length);
  const placeholders = new Set(body.match(/<[A-Z_]+>/g));
  assert.deepEqual([...placeholders].sort(), ["<CLUSTER>", "<REGION>", "<ZONE_A>", "<ZONE_B>"]);
  for (const p of placeholders) assert.match(header, new RegExp(`^#   (?:<[A-Z_]+>, )?${p}`, "m"), p);
});
