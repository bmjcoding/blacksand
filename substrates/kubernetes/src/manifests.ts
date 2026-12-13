// The Kubernetes objects for the substrate, its one gateway and each run, as
// plain data. Nothing here talks to a cluster, so the tests compare these
// objects directly.
//
// Once per installation, in the egress namespace: the gateway (one
// single-replica StatefulSet on the proxy RuntimeClass), its retained state
// volume (ReadWriteOncePod, or ReadWriteOnce on one node), its signed policy as a ConfigMap, and the
// NetworkPolicies: sandboxes reach only the gateway's data and CONNECT ports,
// the runner only its control port, nothing reaches admin (it binds
// 127.0.0.1 in the Pod), and the gateway itself reaches only its resolvers,
// public HTTPS and the approved internal ranges. Policy can't check host
// names: the gateway's own transport does that.
//
// Per run, with id `<hex>` (hyphen-free names: EKS's policy agent groups Pods
// by name up to the last hyphen), in the runs namespace: ConfigMap `s<hex>`
// (the run's inputs, read-only, and a command's input files) and Sandbox
// `s<hex>`, which maps the gateway's fixed name to its checked Pod IP with
// hostAliases (sandboxes have no DNS). Every one carries the run label and
// its deadline, so `setup` and `run` can delete whatever a lost runner left
// behind.

import { EGRESS_ID, EKS, eksFloor, FLOOR, FLOOR_ID } from "./node.ts";
import { canonical, PORTS, sha256 } from "./policy.ts";

export const NS = { runs: "blacksand-runs", egress: "blacksand-egress" } as const;
export const LABEL = { run: "blacksand-run", role: "blacksand-role" } as const;
/** Annotation on every run object: when it's past its life (seconds since the epoch). */
export const DEADLINE = "blacksand-deadline";
export const SANDBOX_API = "agents.x-k8s.io/v1beta1";
export const UID = 1000;
/** The gateway's own user and group: no sandbox runs as it. */
export const GATEWAY_UID = 10001;
/** Annotation on the EKS sandbox RuntimeClass: the proxy range its floor admits, so a run can recompute the floor's digest. */
export const PROXY_CIDR = "blacksand-proxy-cidr";
/** The gateway's stable selector, its objects' names, and the in-Pod paths of its mounts. */
export const GATEWAY = {
  role: "gateway",
  initRole: "gateway-init",
  name: "gateway",
  init: "gateway-init",
  volume: "gateway-state",
  policy: "gateway-policy",
  mount: { state: "/var/lib/blacksand", policy: "/etc/blacksand/policy", tls: "/etc/blacksand/tls" },
} as const;
/** The NetworkPolicies the gateway's install adds, by namespace: a run refuses any other beside them. */
export const POLICY_NAMES = { runs: ["default-deny", "sandbox-egress"], egress: ["default-deny", "gateway-ingress", "gateway-egress"] } as const;

type Obj = Record<string, unknown>;

const policy = (name: string, ns: string, spec: Obj): Obj => ({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, namespace: ns }, spec });
const inNamespace = (ns: string, role: string) => ({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": ns } }, podSelector: { matchLabels: { [LABEL.role]: role } } });
const tcp = (...ports: number[]) => ports.map((port) => ({ protocol: "TCP", port }));

const DIGEST_PINNED = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;

export class ManifestError extends Error {}

export function assertPinned(image: string): string {
  if (!DIGEST_PINNED.test(image)) throw new ManifestError(`image ${JSON.stringify(image)} isn't pinned by digest (registry/name@sha256:…)`);
  return image;
}

export interface RunNames {
  id: string;
  sandbox: string;
}

export function runNames(id: string): RunNames {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new ManifestError(`run id ${JSON.stringify(id)} isn't 12 hex digits`);
  return { id, sandbox: `s${id}` };
}

const labels = (id: string, role: string) => ({ [LABEL.run]: id, [LABEL.role]: role });

/** Every container runs like this: non-root, nothing to escalate to, no writes outside its volumes. */
const security = (uid: number) => ({
  runAsNonRoot: true,
  runAsUser: uid,
  runAsGroup: uid,
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
});
const containerSecurity = security(UID);

const podBasics = (uid: number) => ({
  automountServiceAccountToken: false,
  enableServiceLinks: false,
  restartPolicy: "Never",
  terminationGracePeriodSeconds: 1,
  securityContext: { runAsNonRoot: true, runAsUser: uid, runAsGroup: uid, fsGroup: uid, seccompProfile: { type: "RuntimeDefault" } },
});

/**
 * Cluster setup, applied once by an admin: the two namespaces under the
 * `restricted` Pod Security level (the API server itself refuses a Pod that
 * could run as root or escalate), default-deny both ways in both namespaces
 * (the gateway's install adds what it allows), and the two RuntimeClasses,
 * which schedule only onto nodes carrying this egress floor.
 *
 * With `proxyCidr`, the EKS profile: the RuntimeClasses select the protected
 * labels an admin copies onto each node group (the sandbox floor's digest
 * covers this proxy range) and tolerate its taint; and, since VPC CNI strict
 * mode denies what no policy allows, allow-all in the two system namespaces
 * (CoreDNS, the agent-sandbox controller). Sandboxes gain nothing from these.
 */
export function setupObjects(proxyCidr?: string): Obj[] {
  const namespace = (name: string): Obj => ({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name, labels: { "pod-security.kubernetes.io/enforce": "restricted", "pod-security.kubernetes.io/enforce-version": "latest" } },
  });
  const deny = (ns: string, types: string[]): Obj => policy("default-deny", ns, { podSelector: {}, policyTypes: types });
  const runtime = (name: string, nodeSelector: Record<string, string>, taint?: string, annotations?: Record<string, string>): Obj => ({
    apiVersion: "node.k8s.io/v1",
    kind: "RuntimeClass",
    metadata: { name, ...(annotations ? { annotations } : {}) },
    handler: name,
    scheduling: { nodeSelector, ...(taint ? { tolerations: [{ key: taint, operator: "Equal", value: "true", effect: "NoSchedule" }] } : {}) },
  });
  const base = [namespace(NS.runs), namespace(NS.egress)];
  const denies = [deny(NS.runs, ["Ingress", "Egress"]), deny(NS.egress, ["Ingress", "Egress"])];
  if (proxyCidr === undefined) return [...base, runtime(FLOOR.runtimes.sandbox, { [FLOOR.label]: FLOOR_ID }), runtime(FLOOR.runtimes.proxy, { [FLOOR.label]: FLOOR_ID }), ...denies];
  const allowAll = (ns: string) => policy("blacksand-allow-all", ns, { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [{}], egress: [{}] });
  return [
    ...base,
    runtime(FLOOR.runtimes.sandbox, { [EKS.label.floor]: eksFloor(proxyCidr).id }, EKS.taint.sandbox, { [PROXY_CIDR]: proxyCidr }),
    runtime(FLOOR.runtimes.proxy, { [EKS.label.pool]: EGRESS_ID }, EKS.taint.egress),
    ...denies,
    allowAll("kube-system"),
    allowAll("agent-sandbox-system"),
  ];
}

type RuntimeClassState = { handler?: string; metadata?: { annotations?: Record<string, string> }; scheduling?: { nodeSelector?: Record<string, string> } };

/**
 * The floor the cluster's RuntimeClasses require, if they select exactly the
 * nodes `setup` makes them select: k3s's floor, or EKS's for the proxy range
 * the sandbox class records (its digest recomputed here, so a node group
 * from another version of the floor gets no sandbox). `label` and `id` are
 * what a sandbox's node must carry; `nodes`, a selector for each class, each
 * of which must match a node. Null when they're neither.
 */
export function requiredFloor(sandbox: RuntimeClassState, proxy: RuntimeClassState): { label: string; id: string; nodes: string[] } | null {
  let expected: RuntimeClassState[];
  try {
    expected = setupObjects(sandbox.metadata?.annotations?.[PROXY_CIDR]).filter((o) => o.kind === "RuntimeClass") as RuntimeClassState[];
  } catch {
    return null;
  }
  const selectors = expected.map((rc) => rc.scheduling?.nodeSelector ?? {});
  const same = [sandbox, proxy].every((rc, i) => rc.handler === expected[i]?.handler && canonical(rc.scheduling?.nodeSelector ?? null) === canonical(selectors[i]));
  const [label = "", id = ""] = Object.entries(selectors[0] ?? {})[0] ?? [];
  return same ? { label, id, nodes: [...new Set(selectors.map((s) => Object.entries(s).map(([k, v]) => `${k}=${v}`).join(",")))] } : null;
}

/** The gateway's listener ports. Data and CONNECT are the floor's own pair; control and admin are outside it. */
/** The Pod's ports, as the installer reads them from the policy's listeners (release.ts). Admin stays on loopback or a socket. */
export interface GatewayPorts {
  data: number;
  connect: number;
  control: number;
}

/**
 * The state volume's two supported modes (spec §1.2): `rwop`, a CSI class with ReadWriteOncePod, so the cluster refuses a
 * second writer even across a manual Pod deletion (EKS); `single-node`, ReadWriteOnce on a one-node k3s cluster's local
 * storage, where the StatefulSet's one Pod identity on that node is the fence.
 */
export type StorageMode = "rwop" | "single-node";
const ACCESS: Record<StorageMode, string> = { rwop: "ReadWriteOncePod", "single-node": "ReadWriteOnce" };

/** Everything the gateway's objects are rendered from: all inputs, none defaulted. */
export interface GatewayInput {
  /** The installation's fixed gateway name, on its certificate (the readiness probe checks it). */
  name: string;
  image: string;
  ports: GatewayPorts;
  /** The state volume's storage class (on EKS a CSI class that supports ReadWriteOncePod) and size, e.g. `10Gi`. */
  storageClass: string;
  storage: string;
  /** How the volume fences its one writer, as the installer chose it from the cluster (command.ts `storageMode`). */
  storageMode: StorageMode;
  /** The signed policy's exact bytes, from the verified release. */
  policy: Buffer;
  /** Secret holding `tls.crt`, `tls.key` and `ca.crt` (the installation CA). */
  tlsSecret: string;
  /** Secret holding `mcp-token` and one `hook-<id>` per hook, when either is configured. */
  tokenSecret: string | null;
  mcpToken: boolean;
  /** Hook IDs from the policy, each given its BLACKSAND_HOOK_<ID>_TOKEN. */
  hooks: string[];
  /** Where the runner reaches the control port from (a CIDR). */
  runnerCidr: string;
  /** What the gateway may reach: its resolvers (port 53), public addresses on these ports, and approved internal ranges. */
  network: { resolvers: string[]; publicPorts: number[]; internal: { cidr: string; ports: number[] }[] };
}

const CIDR4 = /^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\/(?:[0-9]|[12][0-9]|3[0-2])$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])$/;
/** Never public: private, shared, loopback, link-local (metadata included) and other special-use IPv4 ranges. */
const NOT_PUBLIC = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3"];
const HOOK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

/** A hook's token variable: its ID upper-cased, every other character an underscore (spec §3.1). */
export const hookEnv = (id: string) => `BLACKSAND_HOOK_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`;

function checkGateway(g: GatewayInput): void {
  const ports = [g.ports.data, g.ports.connect, g.ports.control];
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535) || new Set(ports).size !== 3) throw new ManifestError("the gateway's three ports must be distinct, 1-65535");
  if (g.ports.data !== PORTS.model || g.ports.connect !== PORTS.connect) throw new ManifestError(`the gateway's data and CONNECT ports must be the floor's, ${PORTS.model} and ${PORTS.connect}`);
  if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(g.name)) throw new ManifestError("the gateway name isn't a DNS name");
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(g.storageClass) || !/^[1-9][0-9]*(?:Mi|Gi|Ti)$/.test(g.storage)) throw new ManifestError("the storage class or size is malformed");
  if (!Object.hasOwn(ACCESS, g.storageMode)) throw new ManifestError("the storage mode is rwop or single-node");
  if (!CIDR4.test(g.runnerCidr) || !g.network.internal.every((i) => CIDR4.test(i.cidr)) || !g.network.resolvers.every((r) => IPV4.test(r))) throw new ManifestError("a network range or resolver is malformed (IPv4 CIDRs and addresses)");
  const named = new Set(g.hooks.map(hookEnv));
  if (!g.hooks.every((h) => HOOK_ID.test(h)) || named.size !== g.hooks.length) throw new ManifestError("hook IDs must be IDs whose token variables don't collide");
  if ((g.mcpToken || g.hooks.length > 0) !== (g.tokenSecret !== null)) throw new ManifestError("a token Secret is needed exactly when an MCP token or hooks are configured");
}

/**
 * The readiness probe, run inside the Pod against loopback, every connection over TLS verified for the gateway's name against
 * the installation CA: control answers a handshake (no request is sent, so no refusal is counted), then data's `/healthz`
 * answers 200 with status `ok` or `degraded` (the local low-space warning, which still serves). `unavailable` (503), any other
 * reply, a wrong certificate or no answer in 2 s each is not ready. Where it ends: it proves both listeners serve with the
 * installation's certificate, not that the runner's network path to control is open (the NetworkPolicy is).
 */
export const readinessScript = (name: string, ports: Pick<GatewayPorts, "data" | "control">, caFile: string) =>
  [
    'const https = require("node:https"), tls = require("node:tls"), fs = require("node:fs");',
    `const name = ${JSON.stringify(name)}, ca = fs.readFileSync(${JSON.stringify(caFile)}), done = (ok) => process.exit(ok ? 0 : 1);`,
    `const control = tls.connect({ host: "127.0.0.1", port: ${ports.control}, servername: name, ca, timeout: 2000 }, () => { control.destroy(); health(); });`,
    'control.on("timeout", () => done(false)); control.on("error", () => done(false));',
    "function health() {",
    `  const req = https.get({ host: "127.0.0.1", port: ${ports.data}, path: "/healthz", servername: name, ca, timeout: 2000 }, (res) => {`,
    '    let body = ""; res.setEncoding("utf8"); res.on("data", (c) => (body += c));',
    '    res.on("end", () => { let s = null; try { s = JSON.parse(body).status; } catch {} done(res.statusCode === 200 && (s === "ok" || s === "degraded")); });',
    "  });",
    '  req.on("timeout", () => req.destroy()); req.on("error", () => done(false));',
    "}",
  ].join("\n");

const gatewayLabels = (role: string) => ({ [LABEL.role]: role });

/** What the gateway's environment is rendered from: the release's image and policy digest, and the installer's token references. */
type EnvInput = Pick<GatewayInput, "image" | "tokenSecret" | "mcpToken" | "hooks"> & { policySha256: string };

/** The environment the gateway reads (spec §3.1), and nothing else: the tokens by reference to their Secret, never by value. */
function gatewayEnv(g: EnvInput, withTokens: boolean): Obj[] {
  const digest = /@(sha256:[0-9a-f]{64})$/.exec(g.image)?.[1] ?? "";
  const secret = (name: string, key: string) => ({ name, valueFrom: { secretKeyRef: { name: g.tokenSecret, key } } });
  return [
    { name: "BLACKSAND_POLICY_FILE", value: `${GATEWAY.mount.policy}/policy.json` },
    { name: "BLACKSAND_POLICY_SHA256", value: g.policySha256 },
    // A directory under the volume's root, which a fresh filesystem may already use (lost+found): init makes it, 0700.
    { name: "BLACKSAND_STATE_DIR", value: `${GATEWAY.mount.state}/state` },
    { name: "BLACKSAND_IMAGE_DIGEST", value: digest },
    ...(withTokens
      ? [
          { name: "BLACKSAND_TLS_CERT_FILE", value: `${GATEWAY.mount.tls}/tls.crt` },
          { name: "BLACKSAND_TLS_KEY_FILE", value: `${GATEWAY.mount.tls}/tls.key` },
          ...(g.mcpToken ? [secret("BLACKSAND_UPSTREAM_MCP_TOKEN", "mcp-token")] : []),
          ...g.hooks.map((id) => secret(hookEnv(id), `hook-${id}`)),
        ]
      : []),
  ];
}

/** The gateway's Pod spec: its own UID, read-only root, no API token, read-only policy and keys, the state volume writable. */
function gatewayPod(g: GatewayInput, args: string[], serving: boolean): Obj {
  const basics = podBasics(GATEWAY_UID);
  return {
    ...basics,
    // fsGroup is applied to the volume once, while its root doesn't match (the init Pod's first mount, before init writes).
    // Without this the kubelet re-applies group rwX and setgid to every file at each mount, so the serving Pod finds its
    // 0700 state directory 2770 and its 0600 files 0660, and the gateway refuses to start (k3s run F2; also on EBS). Where it
    // ends: a volume root changed by hand makes the next mount re-apply it all, and the gateway then refuses its state.
    securityContext: { ...basics.securityContext, fsGroupChangePolicy: "OnRootMismatch" },
    restartPolicy: serving ? "Always" : "Never",
    terminationGracePeriodSeconds: 30,
    runtimeClassName: FLOOR.runtimes.proxy,
    containers: [
      {
        name: "gateway",
        image: assertPinned(g.image),
        // The image's own entrypoint (`node src/main.ts`) serves by default; init is its one argument.
        ...(args.length ? { args } : {}),
        env: gatewayEnv({ ...g, policySha256: sha256(g.policy) }, serving),
        securityContext: security(GATEWAY_UID),
        resources: { requests: { cpu: "250m", memory: "256Mi" }, limits: { cpu: "2", memory: "1Gi", "ephemeral-storage": "64Mi" } },
        ...(serving ? { readinessProbe: { exec: { command: ["node", "-e", readinessScript(g.name, g.ports, `${GATEWAY.mount.tls}/ca.crt`)] }, periodSeconds: 5, timeoutSeconds: 5 } } : {}),
        volumeMounts: [
          { name: "state", mountPath: GATEWAY.mount.state },
          { name: "policy", mountPath: GATEWAY.mount.policy, readOnly: true },
          ...(serving ? [{ name: "tls", mountPath: GATEWAY.mount.tls, readOnly: true }] : []),
        ],
      },
    ],
    volumes: [
      { name: "state", persistentVolumeClaim: { claimName: GATEWAY.volume } },
      { name: "policy", configMap: { name: GATEWAY.policy, defaultMode: 0o444, items: [{ key: "policy.json", path: "policy.json" }] } },
      ...(serving ? [{ name: "tls", secret: { secretName: g.tlsSecret, defaultMode: 0o400, items: ["tls.crt", "tls.key", "ca.crt"].map((key) => ({ key, path: key })) } }] : []),
    ],
  };
}

/** The NetworkPolicy that lets sandboxes reach the gateway's data and CONNECT ports and nothing else: no DNS, no other Pod. */
export const sandboxPolicy = (ports: Pick<GatewayPorts, "data" | "connect">): Obj =>
  policy("sandbox-egress", NS.runs, {
    podSelector: { matchLabels: { [LABEL.role]: "sandbox" } },
    policyTypes: ["Egress"],
    egress: [{ to: [inNamespace(NS.egress, GATEWAY.role)], ports: tcp(ports.connect, ports.data) }],
  });

/**
 * The gateway, once per installation, from the same inputs throughout: its state volume (retained, in the installer's chosen
 * mode: ReadWriteOncePod on CSI storage, or ReadWriteOnce on a single node), its policy, the StatefulSet, and the policies on
 * both sides of it. No Service: sandboxes reach
 * the checked Pod IP by name through hostAliases, never a Service IP outside the floor's range.
 */
export function gatewayObjects(g: GatewayInput): Obj[] {
  checkGateway(g);
  const meta = (name: string) => ({ name, namespace: NS.egress, labels: gatewayLabels(GATEWAY.role) });
  const ports = (list: number[]) => list.flatMap((port) => tcp(port));
  return [
    {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: meta(GATEWAY.volume),
      spec: { accessModes: [ACCESS[g.storageMode]], storageClassName: g.storageClass, resources: { requests: { storage: g.storage } } },
    },
    // Exact bytes, so the digest the gateway checks is the release's.
    { apiVersion: "v1", kind: "ConfigMap", metadata: meta(GATEWAY.policy), binaryData: { "policy.json": g.policy.toString("base64") } },
    {
      apiVersion: "apps/v1",
      kind: "StatefulSet",
      metadata: meta(GATEWAY.name),
      spec: {
        replicas: 1,
        serviceName: GATEWAY.name,
        selector: { matchLabels: gatewayLabels(GATEWAY.role) },
        // The state volume is its own claim, never a template's: deleting or scaling the set never deletes it.
        persistentVolumeClaimRetentionPolicy: { whenDeleted: "Retain", whenScaled: "Retain" },
        template: { metadata: { labels: gatewayLabels(GATEWAY.role) }, spec: gatewayPod(g, [], true) },
      },
    },
    policy("gateway-ingress", NS.egress, {
      podSelector: { matchLabels: gatewayLabels(GATEWAY.role) },
      policyTypes: ["Ingress"],
      ingress: [
        { from: [inNamespace(NS.runs, "sandbox")], ports: tcp(g.ports.connect, g.ports.data) },
        { from: [{ ipBlock: { cidr: g.runnerCidr } }], ports: tcp(g.ports.control) },
      ],
    }),
    policy("gateway-egress", NS.egress, {
      podSelector: { matchLabels: gatewayLabels(GATEWAY.role) },
      policyTypes: ["Egress"],
      egress: [
        ...(g.network.resolvers.length ? [{ to: g.network.resolvers.map((ip) => ({ ipBlock: { cidr: `${ip}/32` } })), ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] }] : []),
        ...(g.network.publicPorts.length ? [{ to: [{ ipBlock: { cidr: "0.0.0.0/0", except: NOT_PUBLIC } }], ports: ports(g.network.publicPorts) }] : []),
        ...g.network.internal.map((i) => ({ to: [{ ipBlock: { cidr: i.cidr } }], ports: ports(i.ports) })),
      ],
    }),
    sandboxPolicy(g.ports),
  ];
}

type LiveEnv = { name?: string; value?: string; valueFrom?: { secretKeyRef?: { name?: string; key?: string } } };
type LiveContainer = { image?: string; command?: unknown; args?: unknown; env?: LiveEnv[]; envFrom?: unknown };
/** A StatefulSet as the API returns it, as far as the drift check reads it. */
export type LiveGatewaySet = { spec?: { template?: { spec?: { containers?: LiveContainer[]; initContainers?: unknown[] } } } };

/**
 * What differs between the live gateway StatefulSet's container and the one gateway-install renders for the release's image
 * and policy digest: its image, command, args and environment, and any container beside it. Empty: the same. `kubectl apply`
 * keeps what was added outside the installer (an env var set by hand survived every re-install in the k3s run), so the runner
 * checks this at each run's start. The token references (--token-secret, --mcp-token, --hook) aren't the runner's to know:
 * they're read from the live set and must be exactly the installer's form, by reference, never a value. Values are never
 * quoted back. Where it ends: the set's spec at the run's start, not what a webhook or a later edit does to a Pod.
 */
export function gatewayDrift(live: LiveGatewaySet, pins: { image: string; policySha256: string }): string[] {
  const spec = live.spec?.template?.spec;
  const [c, ...others] = spec?.containers ?? [];
  if (!c) return ["it has no container"];
  const problems: string[] = [];
  if (others.length || spec?.initContainers?.length) problems.push("it has another container");
  if (c.image !== pins.image) problems.push("its image isn't the release's");
  if (c.command !== undefined || c.args !== undefined) problems.push("its command or args are set");
  if (c.envFrom !== undefined) problems.push("it takes environment from a whole ConfigMap or Secret");
  const env = c.env ?? [];
  const refs = env.map((e) => e.valueFrom?.secretKeyRef).filter((r) => r !== undefined);
  const tokens = {
    tokenSecret: refs[0]?.name ?? null,
    mcpToken: env.some((e) => e.name === "BLACKSAND_UPSTREAM_MCP_TOKEN"),
    hooks: refs.map((r) => r.key ?? "").filter((key) => key.startsWith("hook-")).map((key) => key.slice("hook-".length)),
  };
  const want = new Map(gatewayEnv({ image: pins.image, policySha256: pins.policySha256, ...tokens }, true).map((e) => [e.name as string, canonical(e)]));
  const seen = new Set<string>();
  for (const e of env) {
    const name = e.name ?? "";
    if (seen.has(name)) problems.push(`env ${name} is set twice`);
    seen.add(name);
    const expected = want.get(name);
    if (expected === undefined) problems.push(`env ${name} isn't the installer's`);
    else if (expected !== canonical(e)) problems.push(`env ${name} differs`);
  }
  for (const name of want.keys()) if (!seen.has(name)) problems.push(`env ${name} is missing`);
  return problems;
}

/**
 * The gateway's explicit offline initialization: a one-shot Pod on the state volume running the image's `init`, which refuses a non-empty
 * directory. The installer runs it once on a new volume, waits for it, deletes it, and only then creates the StatefulSet.
 * Never an initContainer: a lost volume must stop the gateway, not be silently made new.
 */
export function gatewayInitObjects(g: GatewayInput): Obj[] {
  checkGateway(g);
  return [{ apiVersion: "v1", kind: "Pod", metadata: { name: GATEWAY.init, namespace: NS.egress, labels: gatewayLabels(GATEWAY.initRole) }, spec: gatewayPod(g, ["init"], false) }];
}

/**
 * The egress tripwire: the sandbox Pod's init container tries one direct
 * connection to the canary (cluster DNS over TCP, reachable from any Pod the
 * floor doesn't hold) and reports what happened. It always exits 0 and
 * authorises nothing: a refused or timed-out canary proves nothing, but a
 * canary it *reaches* proves the floor isn't in effect, and the run stops.
 */
export const TRIPWIRE_SCRIPT = [
  'const net = require("node:net");',
  "const [host, port] = [process.env.CANARY_HOST, Number(process.env.CANARY_PORT)];",
  "const report = (reached, error) => { console.log(JSON.stringify({ canary: `${host}:${port}`, reached, error })); process.exit(0); };",
  "const s = net.connect({ host, port, timeout: 2000 });",
  's.on("connect", () => (s.destroy(), report(true, null)));',
  's.on("timeout", () => (s.destroy(), report(false, "timeout")));',
  's.on("error", (e) => report(false, e.code ?? "error"));',
].join("\n");

export const TOOLS_MOUNT = "/opt/agent-tools";
/** Where a command's input files are mounted, read-only, inside its workspace (/workspace, the command's working directory). */
export const COMMAND_INPUTS = "/workspace/inputs";
/** The agent's HOME: its own empty volume, like /tmp and the workspace. */
export const HOME_MOUNT = "/home/agent";

export interface SandboxInput {
  names: RunNames;
  image: string;
  /** An image holding the agent's binaries, mounted read-only at TOOLS_MOUNT; null for none. */
  toolsImage: string | null;
  /** The tripwire's image (node) and its canary. */
  tripwire: { image: string; canary: { host: string; port: number } };
  /** The gateway's fixed name and the Pod IP the runner checked: the sandbox's only name resolution. */
  gateway: { name: string; ip: string };
  /** Files under /run/blacksand/inputs, read-only to the agent. */
  inputs: Record<string, string>;
  /** A command's input files by relative path, mounted read-only at COMMAND_INPUTS (an empty read-only volume when there are none); undefined for an agent. */
  files?: Record<string, Buffer>;
  env: Record<string, string>;
  /** The Pod's own deadline, enforced by the kubelet even if the runner is gone. */
  deadlineSeconds: number;
  /** When the controller deletes the Sandbox, a backstop for the runner's own teardown. */
  shutdownTime: string;
  /** Seconds since the epoch, for reconciliation. */
  deadline: number;
}

export function sandboxObjects({ names, image, toolsImage, tripwire, gateway, inputs, files, env, deadlineSeconds, shutdownTime, deadline }: SandboxInput): Obj[] {
  const meta = { name: names.sandbox, namespace: NS.runs, labels: labels(names.id, "sandbox"), annotations: { [DEADLINE]: String(deadline) } };
  // Input files ride in the same ConfigMap as binaryData (exact bytes), under keys of their own, each projected to its path.
  const paths = Object.keys(files ?? {}).sort();
  const binaryData = Object.fromEntries(paths.map((p, i) => [`file.${i}`, (files?.[p] as Buffer).toString("base64")]));
  // A command always has its inputs mount, so inputs/ is never its own writable output (which collection leaves out).
  const filesVolume = !files ? null : paths.length ? { configMap: { name: names.sandbox, defaultMode: 0o444, items: paths.map((path, i) => ({ key: `file.${i}`, path })) } } : { emptyDir: { sizeLimit: "1Mi" } };
  if (!/^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])$/.test(gateway.ip)) throw new ManifestError(`the gateway's address ${JSON.stringify(gateway.ip)} isn't an IPv4 address`);
  return [
    { apiVersion: "v1", kind: "ConfigMap", metadata: meta, data: inputs, ...(paths.length ? { binaryData } : {}) },
    {
      apiVersion: SANDBOX_API,
      kind: "Sandbox",
      metadata: meta,
      spec: {
        shutdownTime,
        shutdownPolicy: "Delete",
        failedPodPolicy: "Retain",
        podTemplate: {
          // The Pod the controller makes carries the run's deadline too, so it reads as alive for as long as the Sandbox does.
          metadata: { labels: labels(names.id, "sandbox"), annotations: { [DEADLINE]: String(deadline) } },
          spec: {
            ...podBasics(UID),
            runtimeClassName: FLOOR.runtimes.sandbox,
            // No DNS: the gateway's name is this one entry, so a client verifies the gateway's certificate for that name.
            hostAliases: [{ ip: gateway.ip, hostnames: [gateway.name] }],
            activeDeadlineSeconds: deadlineSeconds,
            initContainers: [
              {
                name: "tripwire",
                image: assertPinned(tripwire.image),
                command: ["node", "-e", TRIPWIRE_SCRIPT],
                env: [{ name: "CANARY_HOST", value: tripwire.canary.host }, { name: "CANARY_PORT", value: String(tripwire.canary.port) }],
                securityContext: containerSecurity,
                resources: { requests: { cpu: "50m", memory: "32Mi" }, limits: { cpu: "500m", memory: "128Mi" } },
              },
            ],
            containers: [
              {
                name: "agent",
                image: assertPinned(image),
                command: ["sleep", "infinity"],
                workingDir: "/workspace",
                env: Object.entries(env).map(([name, value]) => ({ name, value })),
                securityContext: containerSecurity,
                resources: { requests: { cpu: "500m", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi", "ephemeral-storage": "6Gi" } },
                volumeMounts: [
                  { name: "workspace", mountPath: "/workspace" },
                  { name: "scratch", mountPath: "/tmp" },
                  { name: "home", mountPath: HOME_MOUNT },
                  { name: "inputs", mountPath: "/run/blacksand/inputs", readOnly: true },
                  ...(filesVolume ? [{ name: "files", mountPath: COMMAND_INPUTS, readOnly: true }] : []),
                  ...(toolsImage ? [{ name: "tools", mountPath: TOOLS_MOUNT, readOnly: true }] : []),
                ],
              },
            ],
            volumes: [
              { name: "workspace", emptyDir: { sizeLimit: "4Gi" } },
              { name: "scratch", emptyDir: { sizeLimit: "2Gi" } },
              { name: "home", emptyDir: { sizeLimit: "1Gi" } },
              { name: "inputs", configMap: { name: names.sandbox, defaultMode: 0o444, items: Object.keys(inputs).sort().map((key) => ({ key, path: key })) } },
              ...(filesVolume ? [{ name: "files", ...filesVolume }] : []),
              ...(toolsImage ? [{ name: "tools", image: { reference: assertPinned(toolsImage), pullPolicy: "IfNotPresent" } }] : []),
            ],
          },
        },
      },
    },
  ];
}

/** A List kubectl can create in one call. */
export const list = (items: Obj[]): Obj => ({ apiVersion: "v1", kind: "List", items });
