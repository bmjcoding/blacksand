// The EKS profile without a cluster: the node groups' user data and its
// digest, the RuntimeClasses that select the admin-applied labels, how a run
// tells which floor the cluster requires, the Bedrock route's proxy Pod, and
// a whole run against a scripted EKS cluster.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { describeSubnet, eksLabel, runSpec } from "../src/command.ts";
import type { Kubectl } from "../src/kubectl.ts";
import { LABEL, NS, PROXY_ACCOUNT, PROXY_CIDR, proxyObjects, requiredFloor, runNames, setupObjects } from "../src/manifests.ts";
import { EGRESS_ID, EKS, eksFloor, eksNodegroups, FLOOR, FLOOR_ID, type Subnet } from "../src/node.ts";
import { canonical, parseIntranet, parseRoute, proxyConfig, sha256 } from "../src/policy.ts";
import { hostBundle, runOnce, type RunSpec } from "../src/run.ts";
import { AGENT_IMAGE, PROXY_IMAGE, fakeCluster, fakeRepo, type Call } from "./fake-cluster.ts";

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
const BEDROCK = "anthropic=bedrock-runtime:us-east-1";
const SONNET = { "claude-sonnet-5-5": "us.anthropic.claude-sonnet-5-5" };
const names = runNames("abcdef012345");
const byKind = (objects: Any[], kind: string) => objects.find((o) => o.kind === kind) as Any;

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

test("a Bedrock route names its endpoint and Region; host and signing service follow from the name, so they can't disagree", () => {
  assert.deepEqual(parseRoute(BEDROCK, SONNET), { kind: "anthropic", origin: "https://bedrock-runtime.us-east-1.amazonaws.com", basePath: "/anthropic", bedrock: { region: "us-east-1", service: "bedrock", models: SONNET } });
  assert.deepEqual(parseRoute("openai=bedrock-mantle:us-west-2"), { kind: "openai", origin: "https://bedrock-mantle.us-west-2.api.aws", basePath: "/openai", bedrock: { region: "us-west-2", service: "bedrock-mantle", models: {} } });
  for (const bad of ["anthropic=bedrock-runtime:us-east-1.evil.example", "anthropic=bedrock-runtime:", "anthropic=bedrock-runtime:US-EAST-1", "anthropic=bedrock-agent:us-east-1", "bedrock=bedrock-runtime:us-east-1"]) assert.throws(() => parseRoute(bad), /route/, bad);
  assert.throws(() => parseRoute(BEDROCK, { "claude-sonnet-5-5": "us.anthropic.claude; rm -rf /" }), /model id/);
});

test("the proxy config of a Bedrock route has the Region, service and each granted model's Bedrock id, and no key", () => {
  const config = proxyConfig({ run: "abcdef012345", allow: [], route: parseRoute(BEDROCK, { ...SONNET, "claude-opus-5-5": "us.anthropic.claude-opus-5-5" }), models: ["claude-sonnet-5-5"], tokenSha256: "0".repeat(64), expiresAt: 5 });
  assert.deepEqual(config.model.routes, [{ name: "anthropic", origin: "https://bedrock-runtime.us-east-1.amazonaws.com", base_path: "/anthropic", models: ["claude-sonnet-5-5"], auth: "sigv4", region: "us-east-1", service: "bedrock", backend_models: SONNET }]);
  // The grant is the run's; a granted model the route can't name is an error, not a guess.
  assert.throws(() => proxyConfig({ run: "abcdef012345", allow: [], route: parseRoute(BEDROCK, SONNET), models: ["claude-opus-5-5"], tokenSha256: "0".repeat(64), expiresAt: 5 }), /claude-opus-5-5 has no Bedrock id: give --backend-model/);
});

test("--backend-model maps a model to its Bedrock id, once per model", () => {
  const base = ["--repo", "/repo", "--prompt", "p", "--agent", "claude", "--route", BEDROCK, "--tools-image", `blacksand.local/agent-tools@sha256:${"c".repeat(64)}`, "--out", "/tmp/never-made"];
  const parsed = runSpec([...base, "--backend-model", "claude-sonnet-5-5=us.anthropic.claude-sonnet-5-5"]) as RunSpec;
  assert.deepEqual(parsed.routes[0], parseRoute(BEDROCK, SONNET));
  assert.equal(parsed.model, "claude-sonnet-5-5", "the grant stays in first-party ids");
  for (const bad of [["--backend-model", "claude-sonnet-5-5"], ["--backend-model", "a=x", "--backend-model", "a=y"]]) assert.match(String((runSpec([...base, ...bad]) as { error: string }).error), /--backend-model needs ID=BEDROCK_ID/);
});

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

test("setup --eks: RuntimeClasses select the protected labels and tolerate their taints; the proxy account has no token; strict mode gets the allows it needs", () => {
  const objects = setupObjects(CIDR) as Any[];
  const classes = objects.filter((o) => o.kind === "RuntimeClass");
  assert.deepEqual(classes.map((c) => [c.metadata.name, c.handler, c.scheduling]), [
    [FLOOR.runtimes.sandbox, FLOOR.runtimes.sandbox, { nodeSelector: { [EKS.label.floor]: eksFloor(CIDR).id }, tolerations: [{ key: EKS.taint.sandbox, operator: "Equal", value: "true", effect: "NoSchedule" }] }],
    [FLOOR.runtimes.proxy, FLOOR.runtimes.proxy, { nodeSelector: { [EKS.label.pool]: EGRESS_ID }, tolerations: [{ key: EKS.taint.egress, operator: "Equal", value: "true", effect: "NoSchedule" }] }],
  ]);
  assert.match(EKS.label.floor, /^node-restriction\.kubernetes\.io\//, "a label no kubelet can set");
  assert.equal(classes[0]?.metadata.annotations[PROXY_CIDR], CIDR);
  assert.deepEqual(byKind(objects, "ServiceAccount"), { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: PROXY_ACCOUNT, namespace: NS.egress }, automountServiceAccountToken: false });
  const policies = objects.filter((o) => o.kind === "NetworkPolicy").map((p) => [p.metadata.namespace, p.metadata.name, p.spec]);
  assert.deepEqual(policies, [
    [NS.runs, "default-deny", { podSelector: {}, policyTypes: ["Ingress", "Egress"] }],
    [NS.egress, "default-deny", { podSelector: {}, policyTypes: ["Ingress"] }],
    [NS.egress, "proxy-egress", { podSelector: { matchLabels: { [LABEL.role]: "proxy" } }, policyTypes: ["Egress"], egress: [{}] }],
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

test("a Bedrock route's proxy Pod runs as the proxy account with no key Secret, and is owned by its ConfigMap", () => {
  const files = { "proxy.ts": "", "config.json": "{}" };
  const bedrock = proxyObjects({ names, image: AGENT_IMAGE, files, route: parseRoute(BEDROCK, SONNET), deadlineSeconds: 900, deadline: 1793500000, owner: "cm-uid" }) as Any[];
  const pod = byKind(bedrock, "Pod");
  assert.equal(pod.spec.serviceAccountName, PROXY_ACCOUNT);
  assert.equal(pod.spec.automountServiceAccountToken, false, "Pod Identity adds its own token; the API's isn't mounted");
  assert.deepEqual(pod.spec.volumes, [{ name: "proxy", configMap: { name: names.proxy, defaultMode: 0o444 } }]);
  assert.deepEqual(pod.spec.containers[0].volumeMounts, [{ name: "proxy", mountPath: "/proxy", readOnly: true }]);
  assert.ok(!bedrock.some((o) => o.kind === "Secret"));
  assert.deepEqual(pod.metadata.ownerReferences, [{ apiVersion: "v1", kind: "ConfigMap", name: names.proxy, uid: "cm-uid" }]);
  const key = byKind(proxyObjects({ names, image: AGENT_IMAGE, files, route: parseRoute("anthropic=https://api.anthropic.com@anthropic-key"), deadlineSeconds: 900, deadline: 1793500000 }) as Any[], "Pod");
  assert.equal(key.spec.serviceAccountName, undefined, "a key route's proxy has no AWS identity");
  assert.equal(key.metadata.ownerReferences, undefined, "and no owner until it's known");
  // No route (a command given none): no key and no AWS identity, so its proxy holds no model credential at all.
  const none = proxyObjects({ names, image: AGENT_IMAGE, files, route: null, deadlineSeconds: 900, deadline: 1793500000 }) as Any[];
  assert.equal(byKind(none, "Pod").spec.serviceAccountName, undefined, "the namespace's default account, which no Pod Identity association names");
  assert.deepEqual(byKind(none, "Pod").spec.volumes, [{ name: "proxy", configMap: { name: names.proxy, defaultMode: 0o444 } }]);
  assert.ok(!none.some((o) => o.kind === "Secret"));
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

/** Pods in the cluster: one with its own address in the proxy range that's another run's proxy, a host-network daemon on the egress node, a sandbox outside it. */
const PODS = [
  { metadata: { namespace: NS.egress, name: "p0123456789ab", labels: { [LABEL.role]: "proxy" } }, spec: {}, status: { podIPs: [{ ip: "10.247.3.3" }] } },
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
    "get pods": json({ items: pods }),
  });
  let hex = 0;
  const spec: RunSpec = {
    repo: repo.repo,
    prompt: "p",
    agent: "fake",
    model: "claude-sonnet-5-5",
    models: ["claude-sonnet-5-5"],
    routes: [parseRoute(BEDROCK, SONNET)],
    allow: [],
    image: AGENT_IMAGE,
    toolsImage: null,
    proxyImage: PROXY_IMAGE,
    timeoutSeconds: 60,
    key: null,
    out: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-eks-")), "out"),
    ...((change.agent ?? "fake") === "fake" ? { fake: { allowed: "", denied: "example.org:443", direct: [] } } : {}),
    ...change,
  };
  const deps = { kubectl: cluster.kubectl, now: () => Date.parse("2026-11-01T00:00:00Z") + hex * 1000, randomHex: (bytes: number) => (hex++ ? "f".repeat(bytes * 2) : "abcdef012345"), bundle: hostBundle, progress: () => {}, sleep: async () => {} };
  return { cluster, spec, run: () => runOnce(spec, deps) };
}

test("a run on EKS with a Bedrock route: the protected floor checked on both pools, the proxy signs as its own account, the record says so", async () => {
  const { cluster, run } = eksRun();
  const record = await run();
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.equal(record.sandbox.floor.node_label, eksFloor(CIDR).id);
  assert.deepEqual(record.policy.route, { kind: "anthropic", origin: "https://bedrock-runtime.us-east-1.amazonaws.com", base_path: "/anthropic", auth: "pod-identity", region: "us-east-1", service: "bedrock", backend_models: SONNET });
  const selectors = cluster.calls.filter((c) => c.args[0] === "get" && c.args[1] === "nodes" && c.args[2] === "-l").map((c) => c.args[3]);
  assert.deepEqual(selectors, [`${EKS.label.floor}=${eksFloor(CIDR).id}`, `${EKS.label.pool}=${EGRESS_ID}`]);
  const created = cluster.calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items);
  const configMap = created.find((o) => o.kind === "ConfigMap" && o.metadata.namespace === NS.egress);
  const pod = created.find((o) => o.kind === "Pod");
  assert.equal(pod?.spec.serviceAccountName, PROXY_ACCOUNT);
  // Its owner is the very ConfigMap the teardown then deleted, by that UID.
  const deletedAs = cluster.calls.find((c) => c.args[0] === "delete" && c.args.includes(`/api/v1/namespaces/${NS.egress}/configmaps/${names.proxy}`));
  assert.deepEqual(pod?.metadata.ownerReferences, [{ apiVersion: "v1", kind: "ConfigMap", name: names.proxy, uid: JSON.parse(deletedAs?.stdin ?? "{}").preconditions?.uid }]);
  assert.match(String(pod?.metadata.ownerReferences[0].uid), /^uid-\d+$/);
  assert.ok(!created.some((o) => o.kind === "Secret"), "no key, and no user tokens in this run");
  assert.equal(JSON.parse(configMap?.data["config.json"]).model.routes[0].auth, "sigv4");
});

test("a run on EKS stops before anything is created if the proxy range holds anything but egress nodes and blacksand's proxies", async () => {
  const stray = { metadata: { namespace: "tools", name: "web" }, spec: {}, status: { podIPs: [{ ip: "10.247.9.9" }] } };
  // A host-network Pod uses the egress node's own address, where the floor admits the proxy ports; one still starting has no address yet.
  const listener = { metadata: { namespace: "kube-system", name: "node-diagnostics", ownerReferences: [{ kind: "DaemonSet", name: "node-diagnostics" }] }, spec: { nodeName: "egress-1", hostNetwork: true }, status: { podIPs: [{ ip: "10.247.0.5" }] } };
  const starting = { metadata: { namespace: "tools", name: "web-starting" }, spec: { nodeName: "egress-1" }, status: {} };
  const misplaced = { metadata: { name: "system-2", labels: {} }, status: { addresses: [{ type: "InternalIP", address: "10.247.0.7" }] } };
  for (const [nodes, pods, problem] of [
    [NODES, [...PODS, stray], /Pod tools\/web is on an egress node or in the proxy range, and is neither a blacksand proxy nor one of the cluster's networking daemons/],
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
});

test("a run on EKS whose proxy came up outside the proxy range stops before the sandbox is created", async () => {
  // The scripted cluster gives every Pod 10.247.1.9; here the egress node group's subnet is 10.247.2.0/24.
  const egress = { metadata: { name: "egress-1", labels: { [EKS.label.pool]: EGRESS_ID } }, status: { addresses: [{ type: "InternalIP", address: "10.247.2.5" }] } };
  const { cluster, run } = eksRun({}, [egress, ...NODES.slice(1)], PODS.slice(2), "10.247.2.0/24");
  const record = await run();
  assert.match(record.run.error ?? "", /the proxy Pod's address 10\.247\.1\.9 isn't in the proxy range 10\.247\.2\.0\/24/);
  assert.ok(!cluster.calls.some((c) => c.args[0] === "create" && c.stdin.includes('"kind":"Sandbox"')), "no sandbox");
});

test("a run whose grant names a model with no Bedrock id is refused before the cluster is touched", async () => {
  const { cluster, run } = eksRun({ model: "claude-opus-5-5", models: ["claude-opus-5-5"] });
  await assert.rejects(run(), /claude-opus-5-5 has no Bedrock id/);
  assert.equal(cluster.calls.length, 0);
});

test("on EKS a key route still runs (the in-cluster fake model), and its proxy gets no AWS identity", async () => {
  const { cluster, run } = eksRun({ routes: [parseRoute("anthropic=https://model.test@model-key")] });
  const record = await run();
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.deepEqual(record.policy.route, { kind: "anthropic", origin: "https://model.test", base_path: "", secret: "model-key" });
  const pod = cluster.calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items).find((o) => o.kind === "Pod");
  assert.equal(pod?.spec.serviceAccountName, undefined);
  assert.ok(JSON.stringify(pod).includes('"secretName":"model-key"'));
});

/** A command run for eksRun: no repository, prompt or agent, and no model route unless a test adds one. */
const COMMAND: Partial<RunSpec> = { repo: null, prompt: "", agent: "command", model: null, models: [], routes: [], command: { argv: ["python3", "-I", "inputs/attempt.py"], inputs: { "attempt.py": Buffer.from("print(1)\n") } } };
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const USER_TOKEN = `${b64({ alg: "RS256" })}.${b64({ aud: "api://wiki", exp: Date.parse("2026-11-01T01:00:00Z") / 1000, jti: "j-1" })}.dXNlci10b2tlbg`;
const AS_USER = {
  endpoints: parseIntranet(JSON.stringify({ endpoints: [{ name: "wiki", url: "https://wiki.example.internal", audience: "api://wiki", operations: [{ id: "page.get", method: "GET", path: "/pages/*" }] }] }), () => ""),
  tokens: new Map([["wiki", USER_TOKEN]]),
};
const createdBy = (calls: Call[]) => calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items);

test("on EKS a command run gets the same checks before anything is created: the proxy range, then its proxy's own address", async () => {
  const stray = { metadata: { namespace: "tools", name: "web" }, spec: {}, status: { podIPs: [{ ip: "10.247.9.9" }] } };
  for (const change of [COMMAND, { ...COMMAND, intranet: AS_USER }]) {
    const { cluster, run } = eksRun(change, NODES, [...PODS, stray]);
    const record = await run();
    assert.equal(record.run.complete, false);
    assert.match(record.run.error ?? "", /Pod tools\/web is on an egress node or in the proxy range, and is neither a blacksand proxy nor one of the cluster's networking daemons/);
    assert.ok(!cluster.calls.some((c) => c.args[0] === "create"), "nothing created, the user's Secret included");
  }
  const egress = { metadata: { name: "egress-1", labels: { [EKS.label.pool]: EGRESS_ID } }, status: { addresses: [{ type: "InternalIP", address: "10.247.2.5" }] } };
  const { cluster, run } = eksRun(COMMAND, [egress, ...NODES.slice(1)], PODS.slice(2), "10.247.2.0/24");
  assert.match((await run()).run.error ?? "", /the proxy Pod's address 10\.247\.1\.9 isn't in the proxy range 10\.247\.2\.0\/24/);
  assert.ok(!cluster.calls.some((c) => c.args[0] === "create" && c.stdin.includes('"kind":"Sandbox"')), "no sandbox");
});

test("on EKS a command with no model route: its proxy runs as no account Pod Identity names, so it holds no AWS credential, and mounts no key", async () => {
  for (const change of [COMMAND, { ...COMMAND, intranet: AS_USER }]) {
    const { cluster, run } = eksRun(change);
    const record = await run();
    assert.equal(record.run.complete, true, record.run.error ?? "");
    assert.deepEqual([record.policy.route, record.agent.route, record.policy.models], [null, null, []]);
    const created = createdBy(cluster.calls);
    const pod = created.find((o) => o.kind === "Pod" && o.metadata.namespace === NS.egress);
    assert.equal(pod?.spec.serviceAccountName, undefined, "the namespace's default account, which no Pod Identity association names");
    assert.equal(pod?.spec.automountServiceAccountToken, false);
    assert.ok(!created.some((o) => JSON.stringify(o).includes(`"serviceAccountName":"${PROXY_ACCOUNT}"`)), "nothing runs as the proxy account");
    // The user's tokens, if it acts as the user, and nothing else.
    assert.deepEqual(pod?.spec.volumes.map((v: Any) => v.name), change.intranet ? ["proxy", "tokens"] : ["proxy"]);
    const config = JSON.parse(created.find((o) => o.kind === "ConfigMap" && o.metadata.namespace === NS.egress)?.data["config.json"]);
    assert.deepEqual(config.model.routes, []);
  }
  // Given a Bedrock route, a command's proxy signs as the proxy account, like an agent's.
  const { cluster, run } = eksRun({ ...COMMAND, model: "claude-sonnet-5-5", models: ["claude-sonnet-5-5"], routes: [parseRoute(BEDROCK, SONNET)] });
  const record = await run();
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.equal(createdBy(cluster.calls).find((o) => o.kind === "Pod" && o.metadata.namespace === NS.egress)?.spec.serviceAccountName, PROXY_ACCOUNT);
});

test("the cluster file is a template: every environment value a placeholder its header explains, and Pod Identity for the proxy's account alone", () => {
  const yaml = fs.readFileSync(new URL("../eks/cluster.yaml", import.meta.url), "utf8");
  assert.ok(yaml.includes(`metadata: { name: <CLUSTER>, region: <REGION>, version: "1.37" }`));
  assert.ok(yaml.includes(`availabilityZones: [<ZONE_A>, <ZONE_B>]`));
  assert.ok(yaml.includes(`    - namespace: ${NS.egress}\n      serviceAccountName: ${PROXY_ACCOUNT}\n      roleName: <CLUSTER>-proxy-bedrock\n`));
  assert.equal(yaml.match(/serviceAccountName:/g)?.length, 1, "one association");
  assert.ok(yaml.includes(`"aws:PrincipalTag/eks-cluster-name": <CLUSTER>\n`));
  assert.ok(yaml.includes(`"aws:PrincipalTag/kubernetes-service-account": ${PROXY_ACCOUNT}`));
  // The profile, pinned twice (what may be invoked, and what the models may be reached through), and its destination models.
  assert.equal(yaml.split(`"arn:aws:bedrock:<REGION>:<ACCOUNT_ID>:inference-profile/<INFERENCE_PROFILE_ID>"`).length - 1, 2);
  assert.match(yaml, /\n {12}Resource: <DESTINATION_MODEL_ARNS>\n {12}Condition:\n {14}StringLike:\n {16}"bedrock:InferenceProfileArn": /);
  assert.match(yaml, /NETWORK_POLICY_ENFORCING_MODE":"strict"/);
  assert.match(yaml, /Effect: Deny\n {12}Action: \["bedrock:CallWithBearerToken", "bedrock-mantle:CallWithBearerToken"\]/);
  // Each placeholder below the header is one the header says how to fill in.
  const header = yaml.slice(0, yaml.indexOf("\napiVersion:"));
  const body = yaml.slice(header.length);
  const placeholders = new Set(body.match(/<[A-Z_]+>/g));
  assert.deepEqual([...placeholders].sort(), ["<ACCOUNT_ID>", "<CLUSTER>", "<DESTINATION_MODEL_ARNS>", "<INFERENCE_PROFILE_ID>", "<REGION>", "<ZONE_A>", "<ZONE_B>"]);
  for (const p of placeholders) assert.match(header, new RegExp(`^#   (?:<[A-Z_]+>, )?${p}`, "m"), p);
});
