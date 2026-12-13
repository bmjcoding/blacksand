// The egress floor: a node's own default-drop for sandbox Pods, in place
// before any Pod starts, whatever the NetworkPolicy controller is doing.
//
// Sandbox Pods (RuntimeClass blacksand-sandbox: gVisor) and the gateway
// (blacksand-proxy: runc) each get their own network on the node, through
// containerd's per-runtime CNI config: a bridge and an address range of their
// own. Static nftables rules then let traffic from the sandbox bridge reach
// only TCP 3128 and 8080 on the gateway's range, and nothing on the node
// itself; IPv6, other Pods, Services, DNS, the API server and the internet
// are dropped. NetworkPolicy still narrows a sandbox to the gateway's Pod,
// and the run key stops a sandbox acting as any other run, but neither is
// what holds a new Pod in its first instants: the floor is.
//
// `blacksand k8s node-setup` prints the root script that installs it on a k3s
// node, labels the node with the floor's digest, and makes k3s require it at
// boot. The RuntimeClasses schedule only onto nodes with that label.
//
// Limits: single-node only for now: single-node ranges (no routing for these
// bridges between nodes) and k3s's containerd paths. The digest label is
// ordinary node metadata: root on the node sets it here, but anyone who
// administers the cluster (or acts as the node) could set it too, so it
// trusts the cluster's administrators, not only the node's root. With several
// nodes, or on EKS, use a protected node-restriction.kubernetes.io/ label
// (NodeRestriction keeps kubelets from setting those) and the node image and
// VPC CNI strict mode for the floor itself.

import { BlockList, isIPv4 } from "node:net";

import { canonical, PORTS, REGION, sha256 } from "./policy.ts";

export const FLOOR = {
  sandboxBridge: "bsbx0",
  sandboxRange: "10.247.0.0/24",
  proxyBridge: "bprx0",
  proxyRange: "10.247.1.0/24",
  label: "blacksand-egress-floor",
  runtimes: { sandbox: "blacksand-sandbox", proxy: "blacksand-proxy" },
} as const;

const conflist = (name: string, bridge: string, subnet: string, ipMasq: boolean) =>
  `${JSON.stringify({
    cniVersion: "1.0.0",
    name,
    plugins: [{ type: "bridge", bridge, isGateway: true, ipMasq, hairpinMode: false, ipam: { type: "host-local", ranges: [[{ subnet }]], routes: [{ dst: "0.0.0.0/0" }] } }],
  }, null, 2)}\n`;

const CONTAINERD = `version = 3
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.sandbox}]
  runtime_type = "io.containerd.runsc.v1"
  cni_conf_dir = "/etc/cni/blacksand/sandbox"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.sandbox}.options]
  BinaryName = "/usr/local/bin/runsc"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.sandbox}.options.RunscConfig]
  platform = "systrap"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.proxy}]
  runtime_type = "io.containerd.runc.v2"
  cni_conf_dir = "/etc/cni/blacksand/proxy"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.proxy}.options]
  SystemdCgroup = true
`;

const NFT = `# The egress floor for sandbox Pods. Replaces itself when loaded again.
table inet blacksand
delete table inet blacksand
table bridge blacksand
delete table bridge blacksand
table inet blacksand {
  chain forward {
    type filter hook forward priority -10; policy accept;
    iifname "${FLOOR.sandboxBridge}" ip daddr ${FLOOR.proxyRange} tcp dport { ${PORTS.connect}, ${PORTS.model} } accept
    iifname "${FLOOR.sandboxBridge}" counter drop
    oifname "${FLOOR.sandboxBridge}" ct state established,related accept
    oifname "${FLOOR.sandboxBridge}" counter drop
  }
  chain input {
    type filter hook input priority -10; policy accept;
    iifname "${FLOOR.sandboxBridge}" counter drop
  }
}
table bridge blacksand {
  chain forward {
    type filter hook forward priority -10; policy accept;
    meta ibrname "${FLOOR.sandboxBridge}" counter drop
  }
}
`;

const UNIT = `[Unit]
Description=blacksand egress floor for sandbox Pods
DefaultDependencies=no
Before=k3s.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/blacksand/egress-floor.nft
[Install]
WantedBy=multi-user.target
RequiredBy=k3s.service
`;

/** Every file the floor puts on a node, by path. */
export const FLOOR_FILES: Record<string, string> = {
  "/etc/cni/blacksand/sandbox/10-blacksand.conflist": conflist("blacksand-sandbox", FLOOR.sandboxBridge, FLOOR.sandboxRange, false),
  "/etc/cni/blacksand/proxy/10-blacksand.conflist": conflist("blacksand-proxy", FLOOR.proxyBridge, FLOOR.proxyRange, true),
  "/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.d/blacksand.toml": CONTAINERD,
  "/etc/blacksand/egress-floor.nft": NFT,
  "/etc/systemd/system/blacksand-egress-floor.service": UNIT,
};

/** The node label's value: a digest of exactly these files, so a node with another version of the floor gets no sandbox. */
export const FLOOR_ID = sha256(canonical(FLOOR_FILES)).slice(0, 16);

/** The root script that installs the floor on a k3s node. Its output is reviewable text; nothing here runs it. */
export function nodeSetupScript(): string {
  const files = Object.entries(FLOOR_FILES).map(([path, content]) => {
    const dir = path.slice(0, path.lastIndexOf("/"));
    return `mkdir -p '${dir}'\ncat > '${path}' <<'BLACKSAND_EOF'\n${content}BLACKSAND_EOF\n`;
  });
  return [
    "#!/bin/sh",
    `# blacksand egress floor ${FLOOR_ID}: run as root on a k3s node (blacksand k8s node-setup | sudo sh).`,
    "set -eu",
    "umask 022",
    ...files,
    "nft -c -f /etc/blacksand/egress-floor.nft",
    "systemctl daemon-reload",
    "systemctl enable blacksand-egress-floor.service",
    "systemctl restart blacksand-egress-floor.service",
    "systemctl restart k3s",
    'node=$(k3s kubectl get nodes -l "kubernetes.io/hostname=$(hostname)" -o name)',
    'k3s kubectl wait --for=condition=Ready "$node" --timeout=180s',
    `k3s kubectl label --overwrite "$node" ${FLOOR.label}=${FLOOR_ID}`,
    `echo "egress floor ${FLOOR_ID} installed on $node"`,
    "",
  ].join("\n");
}

// ---- EKS: the same floor, from a node group's own user data ----
//
// On EKS sandbox Pods stay VPC CNI Pods, so NetworkPolicy (VPC CNI strict
// mode) still covers them. The floor matches their host-side interfaces by
// the CNI's veth prefix, `eni`, and admits only TCP 3128 and 8080 into the
// proxy range. A rule can name a subnet, not "proxy Pods", so the proxies get
// a node group, and so a subnet, of their own: three groups in all.
// - system: CoreDNS and the agent-sandbox controller; untainted.
// - egress: run proxies only (tainted); its subnet is the proxy range.
// - sandbox: gVisor sandboxes only (tainted), with the floor and gVisor put
//   in place by the node's user data before its kubelet starts. The floor's
//   unit is enabled first; once it is, kubelet.service requires it and it
//   checks runsc, so a later failure keeps the kubelet down. A failure before
//   that (writing or enabling the unit) leaves a node with neither: no
//   sandbox can run there without gVisor, and each run's tripwire checks the
//   floor where it lands.
// Each group registers with an ordinary candidate label naming its digest;
// an admin then copies it to a node-restriction.kubernetes.io/ label (`eks-label`),
// which no kubelet can set or change, and the RuntimeClasses select that one.

export const EKS = {
  /** The admin-applied labels the RuntimeClasses select, and the ones each group registers with. */
  label: { floor: "node-restriction.kubernetes.io/blacksand-egress-floor", pool: "node-restriction.kubernetes.io/blacksand-egress-pool" },
  candidate: { floor: "blacksand-floor-candidate", pool: "blacksand-egress-candidate" },
  taint: { sandbox: "blacksand-sandbox", egress: "blacksand-egress" },
  /**
   * The cluster's own DaemonSets, the only Pods besides the gateway an egress node may hold, and whether each runs on the
   * node's network: the networking add-ons (cluster.yaml) on the node's own address, and the EBS CSI driver's node plugin,
   * which the state volume's ReadWriteOncePod class needs, on a Pod address in the proxy range. A run refuses one that
   * declares a floor port (3128 or 8080), which the floor admits there.
   */
  daemons: { "aws-node": { hostNetwork: true }, "kube-proxy": { hostNetwork: true }, "ebs-csi-node": { hostNetwork: false } },
  /** gVisor release-20261026.0 for arm64 (Graviton), the lab's; its published .sha512, fetched 2026-11-01. */
  gvisor: {
    url: "https://storage.googleapis.com/gvisor/releases/release/20261026.0/aarch64/gvisor.tar.zstd",
    sha512: "88d6194a71a73e3934556028e2168c7bd1051aea28fe190cfd97226ff08e2697550927bc98a56270c90f3452401e3b1081b4d75d9a1283228e86e62f60ebdf0d",
  },
} as const;

// containerd 2.x on AL2023: nodeadm merges this into its own config, which uses the same v3 paths as k3s's.
const SANDBOX_NODECONFIG = `apiVersion: node.eks.aws/v1alpha1
kind: NodeConfig
spec:
  containerd:
    config: |
      [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.sandbox}]
        runtime_type = "io.containerd.runsc.v1"
      [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.sandbox}.options]
        BinaryName = "/usr/local/bin/runsc"
      [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.sandbox}.options.RunscConfig]
        platform = "systrap"
`;

const EGRESS_NODECONFIG = `apiVersion: node.eks.aws/v1alpha1
kind: NodeConfig
spec:
  containerd:
    config: |
      [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.proxy}]
        runtime_type = "io.containerd.runc.v2"
      [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.${FLOOR.runtimes.proxy}.options]
        SystemdCgroup = true
`;

/** The egress pool's label value: a digest of its node group's NodeConfig. */
export const EGRESS_ID = sha256(canonical({ nodeConfig: EGRESS_NODECONFIG })).slice(0, 16);

const OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
/** Private address space, where VPC subnets are. */
const PRIVATE = new BlockList();
for (const [net, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
/** An IPv4 subnet as AWS makes them, /16 to /28, host bits zero: it's written into a rule and a script, so nothing else gets through. */
export function assertSubnet(cidr: string, what = "proxy range"): string {
  const m = new RegExp(`^(${OCTET})\\.(${OCTET})\\.(${OCTET})\\.(${OCTET})/(1[6-9]|2[0-8])$`).exec(cidr);
  const bits = Number(m?.[5]);
  const address = m ? m.slice(1, 5).reduce((n, o) => n * 256 + Number(o), 0) : 0;
  if (!m || address % 2 ** (32 - bits) !== 0) throw new Error(`${what} ${JSON.stringify(cidr)} isn't an IPv4 subnet from /16 to /28, as a VPC subnet is`);
  // A VPC subnet is private address space; a loopback, link-local or public range is a typo the floor would act on.
  if (!PRIVATE.check(m.slice(1, 5).join("."), "ipv4")) throw new Error(`${what} ${cidr} isn't in private address space (10/8, 172.16/12, 192.168/16, 100.64/10), as a VPC subnet is`);
  return cidr;
}

/** Whether an IPv4 address is in a proxy range. */
export function inSubnet(ip: string, cidr: string): boolean {
  const [net = "", bits = ""] = assertSubnet(cidr).split("/");
  const range = new BlockList();
  range.addSubnet(net, Number(bits), "ipv4");
  return isIPv4(ip) && range.check(ip, "ipv4");
}

export type NodeJson = { metadata: { name: string; labels?: Record<string, string> }; status: { addresses?: { type: string; address: string }[] } };
/**
 * On EKS the floor admits the proxy range whole, on the proxy ports: it can
 * hold the proxies and the egress nodes themselves, nothing else. Each node
 * that isn't an egress node (by `isEgress`) and has an address in the range,
 * or each egress node that has one outside it, is a problem: a range that's
 * the whole VPC, or another subnet, would make the floor admit far more.
 */
export function rangeProblems(nodes: readonly NodeJson[], cidr: string, isEgress: (node: NodeJson) => boolean): string[] {
  const problems: string[] = [];
  for (const node of nodes) {
    for (const { type, address } of node.status.addresses ?? []) {
      if (type !== "InternalIP" || !isIPv4(address) || inSubnet(address, cidr) === isEgress(node)) continue;
      problems.push(isEgress(node) ? `egress node ${node.metadata.name} (${address}) is outside the proxy range ${cidr}` : `node ${node.metadata.name} (${address}) isn't an egress node, but is in the proxy range ${cidr}`);
    }
  }
  return problems;
}

/** The sandbox node group's floor for this proxy range: its files, the root script its user data runs, and their digest (the label value). */
export function eksFloor(proxyCidr: string) {
  const cidr = assertSubnet(proxyCidr);
  const files: Record<string, string> = {
    "/etc/systemd/system/blacksand-egress-floor.service": `[Unit]
Description=blacksand egress floor for sandbox Pods
DefaultDependencies=no
Before=kubelet.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=/usr/local/bin/runsc --version
ExecStart=/usr/sbin/nft -f /etc/blacksand/egress-floor.nft
[Install]
WantedBy=multi-user.target
RequiredBy=kubelet.service
`,
    "/etc/blacksand/egress-floor.nft": `# The egress floor for sandbox Pods (VPC CNI host veths are eni*). Replaces itself when loaded again.
table inet blacksand
delete table inet blacksand
table inet blacksand {
  chain forward {
    type filter hook forward priority -10; policy accept;
    iifname "eni*" ip daddr ${cidr} tcp dport { ${PORTS.connect}, ${PORTS.model} } accept
    iifname "eni*" counter drop
    oifname "eni*" ct state established,related accept
    oifname "eni*" counter drop
  }
  chain input {
    type filter hook input priority -10; policy accept;
    iifname "eni*" counter drop
  }
}
`,
  };
  const [unit, nft] = Object.keys(files);
  const write = (file: string) => `mkdir -p '${file.slice(0, file.lastIndexOf("/"))}'\ncat > '${file}' <<'BLACKSAND_EOF'\n${files[file]}BLACKSAND_EOF\n`;
  const script = [
    `# blacksand egress floor and gVisor for a sandbox node (proxy range ${cidr}).`,
    "set -eu",
    "umask 022",
    // First: once these succeed, the kubelet can't start without the floor, and the floor needs runsc.
    write(unit ?? ""),
    "systemctl daemon-reload",
    "systemctl enable blacksand-egress-floor.service",
    write(nft ?? ""),
    "nft -c -f /etc/blacksand/egress-floor.nft",
    "command -v zstd >/dev/null || dnf install -y zstd",
    `curl -fsSL --proto '=https' -o /tmp/gvisor.tar.zstd '${EKS.gvisor.url}'`,
    `echo '${EKS.gvisor.sha512}  /tmp/gvisor.tar.zstd' | sha512sum -c -`,
    // runsc, its containerd shim and gvisor-bin/, which must stay beside runsc.
    "tar --zstd -xf /tmp/gvisor.tar.zstd -C /usr/local/bin",
    "rm -f /tmp/gvisor.tar.zstd",
    "systemctl start blacksand-egress-floor.service",
    "",
  ].join("\n");
  return { files, script, nodeConfig: SANDBOX_NODECONFIG, id: sha256(canonical({ script, nodeConfig: SANDBOX_NODECONFIG })).slice(0, 16) };
}

/** A YAML block scalar of `text` (which ends in one newline), its lines indented by `indent` spaces. */
const block = (text: string, indent: number) => `|\n${text.replace(/\n$/, "").split("\n").map((line) => (line ? " ".repeat(indent) + line : "")).join("\n")}\n`;

/** An EC2 subnet id. */
export const SUBNET_ID = /^subnet-[0-9a-f]{8}(?:[0-9a-f]{9})?$/;
/** An EKS cluster name that eksctl can also use in its CloudFormation stacks' names: a letter, then letters, digits and hyphens. */
export const CLUSTER = /^[A-Za-z][A-Za-z0-9-]{0,99}$/;

/** A subnet as AWS describes it: its id, its range and its Availability Zone. */
export type Subnet = { id: string; cidr: string; zone: string };

/** Every field of a subnet is written into the file, so each is checked. A zone's name is its Region's and one letter. */
function checked(subnet: Subnet, what: string, region: string): Subnet {
  if (!SUBNET_ID.test(subnet.id)) throw new Error(`${what} ${JSON.stringify(subnet.id)} isn't a subnet id (subnet-…)`);
  if (!new RegExp(`^${region}[a-z]$`).test(subnet.zone)) throw new Error(`${what} ${subnet.id}'s zone ${JSON.stringify(subnet.zone)} isn't an Availability Zone in ${region}`);
  assertSubnet(subnet.cidr, `${what} ${subnet.id}'s range`);
  return subnet;
}

/**
 * eksctl's managedNodeGroups for the three groups, as a ClusterConfig for `eksctl create nodegroup -f`, for this cluster and
 * Region, each group pinned to its subnet: the egress group to the proxy subnet, whose range (read from AWS, not typed) is
 * the floor's, and the system and sandbox groups to the node subnet. Sandbox Pods get their addresses from the node subnet,
 * so it must not be, or overlap, the proxy subnet: the floor would admit them on the proxy ports. Its output is reviewable
 * text; nothing here runs it.
 */
export function eksNodegroups(cluster: string, region: string, proxySubnet: Subnet, nodeSubnet: Subnet): string {
  if (!CLUSTER.test(cluster)) throw new Error(`cluster ${JSON.stringify(cluster)} isn't an EKS cluster name eksctl can use (a letter, then letters, digits and hyphens)`);
  if (!REGION.test(region)) throw new Error(`${JSON.stringify(region)} isn't an AWS Region's name`);
  const proxy = checked(proxySubnet, "proxy subnet", region);
  const node = checked(nodeSubnet, "node subnet", region);
  const net = (cidr: string) => cidr.slice(0, cidr.indexOf("/"));
  // Two CIDR blocks overlap only if one holds the other's first address.
  if (proxy.id === node.id || inSubnet(net(proxy.cidr), node.cidr) || inSubnet(net(node.cidr), proxy.cidr)) {
    throw new Error(`the node subnet ${node.id} (${node.cidr}) and the proxy subnet ${proxy.id} (${proxy.cidr}) must be two subnets that don't overlap: sandbox Pods get addresses from the node subnet, and the floor admits the whole proxy range`);
  }
  const floor = eksFloor(proxy.cidr);
  const group = (name: string, type: string, subnet: Subnet) =>
    [`  - name: ${name}`, "    amiFamily: AmazonLinux2023", `    instanceType: ${type}`, `    subnets: [${subnet.id}]`, "    desiredCapacity: 1", "    minSize: 1", "    maxSize: 1", "    volumeSize: 20", "    privateNetworking: true", "    disablePodIMDS: true"].join("\n");
  const taint = (key: string) => `    taints: [{ key: ${key}, value: "true", effect: NoSchedule }]`;
  return [
    `# blacksand node groups for ${cluster} in ${region}: egress floor ${floor.id}, egress pool ${EGRESS_ID}.`,
    `# egress: proxy subnet ${proxy.id} (${proxy.zone}), the proxy range ${proxy.cidr}; system and sandbox: node subnet ${node.id} (${node.zone}, ${node.cidr}).`,
    `# eksctl create nodegroup -f THIS_FILE, then blacksand k8s eks-label --proxy-cidr ${proxy.cidr}.`,
    "apiVersion: eksctl.io/v1alpha5",
    "kind: ClusterConfig",
    "metadata:",
    `  name: ${cluster}`,
    `  region: ${region}`,
    "managedNodeGroups:",
    group("system", "t4g.small", node),
    group("egress", "t4g.small", proxy),
    `    labels: { ${EKS.candidate.pool}: "${EGRESS_ID}" }`,
    taint(EKS.taint.egress),
    `    overrideBootstrapCommand: ${block(EGRESS_NODECONFIG, 6)}`.trimEnd(),
    group("sandbox", "m7g.large", node),
    `    labels: { ${EKS.candidate.floor}: "${floor.id}" }`,
    taint(EKS.taint.sandbox),
    "    preBootstrapCommands:",
    `      - ${block(floor.script, 8)}`.trimEnd(),
    `    overrideBootstrapCommand: ${block(floor.nodeConfig, 6)}`.trimEnd(),
    "",
  ].join("\n");
}
