// The Kubernetes objects for the substrate and for each run, as plain data.
// Nothing here talks to a cluster, so the tests compare these objects directly.
//
// Per run, with id `<hex>` (hyphen-free names: EKS's policy agent groups Pods
// by name up to the last hyphen):
//   egress namespace: ConfigMap and Pod `p<hex>` (the proxy, holding the route
//     credential, if the run has a model route; the Pod is owned by the ConfigMap, since EKS's policy agent
//     may not enforce policy reliably on a Pod with no owner), a
//     NetworkPolicy letting only this run's sandbox in, and, when the run
//     calls intranet endpoints, Secret `p<hex>` holding the user's token for
//     each, mounted into the proxy's Pod and nothing else. On a Bedrock route
//     the credential is no Secret: the Pod runs as ServiceAccount
//     blacksand-proxy, which EKS Pod Identity gives a role.
//   runs namespace: NetworkPolicy `s<hex>` letting the sandbox reach only its
//     proxy, ConfigMap `s<hex>` (the run's inputs, read-only, and a command's
//     input files), Sandbox `s<hex>`.
// Every one carries the run label and its deadline, so `setup` and `run` can
// delete whatever a lost runner left behind.

import { EGRESS_ID, EKS, eksFloor, FLOOR, FLOOR_ID } from "./node.ts";
import { canonical, PORTS, secretMount, TOKENS_MOUNT, type RouteSpec } from "./policy.ts";

export const NS = { runs: "blacksand-runs", egress: "blacksand-egress" } as const;
export const LABEL = { run: "blacksand-run", role: "blacksand-role" } as const;
/** Annotation on every run object: when it's past its life (seconds since the epoch). */
export const DEADLINE = "blacksand-deadline";
export const SANDBOX_API = "agents.x-k8s.io/v1beta1";
export const UID = 1000;
/** The ServiceAccount a Bedrock route's proxy runs as: the one EKS Pod Identity associates with the proxy's role. Nothing else uses it. */
export const PROXY_ACCOUNT = "blacksand-proxy";
/** Annotation on the EKS sandbox RuntimeClass: the proxy range its floor admits, so a run can recompute the floor's digest. */
export const PROXY_CIDR = "blacksand-proxy-cidr";

type Obj = Record<string, unknown>;

const DIGEST_PINNED = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;

export class ManifestError extends Error {}

export function assertPinned(image: string): string {
  if (!DIGEST_PINNED.test(image)) throw new ManifestError(`image ${JSON.stringify(image)} isn't pinned by digest (registry/name@sha256:…)`);
  return image;
}

export interface RunNames {
  id: string;
  sandbox: string;
  proxy: string;
}

export function runNames(id: string): RunNames {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new ManifestError(`run id ${JSON.stringify(id)} isn't 12 hex digits`);
  return { id, sandbox: `s${id}`, proxy: `p${id}` };
}

const labels = (id: string, role: string) => ({ [LABEL.run]: id, [LABEL.role]: role });

/** Every container runs like this: non-root, nothing to escalate to, no writes outside its volumes. */
const containerSecurity = {
  runAsNonRoot: true,
  runAsUser: UID,
  runAsGroup: UID,
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
};

const podBasics = {
  automountServiceAccountToken: false,
  enableServiceLinks: false,
  restartPolicy: "Never",
  terminationGracePeriodSeconds: 1,
  securityContext: { runAsNonRoot: true, runAsUser: UID, runAsGroup: UID, fsGroup: UID, seccompProfile: { type: "RuntimeDefault" } },
};

/**
 * Cluster setup, applied once by an admin: the two namespaces under the
 * `restricted` Pod Security level (the API server itself refuses a Pod that
 * could run as root or escalate), default-deny in the runs namespace, no
 * ingress to the egress namespace except what a run allows, and the two
 * RuntimeClasses, which schedule only onto nodes carrying this egress floor.
 *
 * With `proxyCidr`, the EKS profile: the RuntimeClasses select the protected
 * labels an admin copies onto each node group (the sandbox floor's digest
 * covers this proxy range) and tolerate its taint; the proxies' ServiceAccount,
 * with no API token; and, since VPC CNI strict mode denies what no policy
 * allows, allow-all in the two system namespaces (CoreDNS, the agent-sandbox
 * controller) and egress for proxies, which reach DNS, their allowlist and
 * the model backend themselves. Sandboxes gain nothing from these.
 */
export function setupObjects(proxyCidr?: string): Obj[] {
  const namespace = (name: string): Obj => ({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name, labels: { "pod-security.kubernetes.io/enforce": "restricted", "pod-security.kubernetes.io/enforce-version": "latest" } },
  });
  const policy = (name: string, ns: string, spec: Obj): Obj => ({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, namespace: ns }, spec });
  const deny = (ns: string, types: string[]): Obj => policy("default-deny", ns, { podSelector: {}, policyTypes: types });
  const runtime = (name: string, nodeSelector: Record<string, string>, taint?: string, annotations?: Record<string, string>): Obj => ({
    apiVersion: "node.k8s.io/v1",
    kind: "RuntimeClass",
    metadata: { name, ...(annotations ? { annotations } : {}) },
    handler: name,
    scheduling: { nodeSelector, ...(taint ? { tolerations: [{ key: taint, operator: "Equal", value: "true", effect: "NoSchedule" }] } : {}) },
  });
  const base = [namespace(NS.runs), namespace(NS.egress)];
  const denies = [deny(NS.runs, ["Ingress", "Egress"]), deny(NS.egress, ["Ingress"])];
  if (proxyCidr === undefined) return [...base, runtime(FLOOR.runtimes.sandbox, { [FLOOR.label]: FLOOR_ID }), runtime(FLOOR.runtimes.proxy, { [FLOOR.label]: FLOOR_ID }), ...denies];
  const allowAll = (ns: string) => policy("blacksand-allow-all", ns, { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [{}], egress: [{}] });
  return [
    ...base,
    runtime(FLOOR.runtimes.sandbox, { [EKS.label.floor]: eksFloor(proxyCidr).id }, EKS.taint.sandbox, { [PROXY_CIDR]: proxyCidr }),
    runtime(FLOOR.runtimes.proxy, { [EKS.label.pool]: EGRESS_ID }, EKS.taint.egress),
    { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: PROXY_ACCOUNT, namespace: NS.egress }, automountServiceAccountToken: false },
    ...denies,
    policy("proxy-egress", NS.egress, { podSelector: { matchLabels: { [LABEL.role]: "proxy" } }, policyTypes: ["Egress"], egress: [{}] }),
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

export interface ProxyInput {
  names: RunNames;
  image: string;
  /** The proxy's source, its config and any intranet CAs, as files. */
  files: { "proxy.ts": string; "config.json": string } & Record<string, string>;
  /** Null: no model route, so no model credential: no key Secret, and not the ServiceAccount Pod Identity gives a role. */
  route: RouteSpec | null;
  /** The user's token for each intranet endpoint, by endpoint name; none when the run calls none. */
  tokens?: Record<string, string>;
  /** The Pod's own lifetime, enforced by the kubelet whatever happens to the runner. */
  deadlineSeconds: number;
  /** Seconds since the epoch, for reconciliation. */
  deadline: number;
  /** The UID of the proxy's ConfigMap, once created: the Pod's owner. */
  owner?: string;
}

export function proxyObjects({ names, image, files, route, tokens = {}, deadlineSeconds, deadline, owner }: ProxyInput): Obj[] {
  const meta = (name: string) => ({ name, namespace: NS.egress, labels: labels(names.id, "proxy"), annotations: { [DEADLINE]: String(deadline) } });
  // A key route mounts its Secret. A Bedrock route has none: its Pod runs as the ServiceAccount Pod Identity gives a role.
  // No route: neither, so the Pod runs as its namespace's default ServiceAccount, which no Pod Identity association names.
  const secret = route && "secret" in route ? { name: `secret-${route.kind}`, mount: secretMount(route.kind), secretName: route.secret } : null;
  const podIdentity = route !== null && "bedrock" in route;
  const delegated = Object.keys(tokens).length > 0;
  return [
    { apiVersion: "v1", kind: "ConfigMap", metadata: meta(names.proxy), data: files },
    ...(delegated ? [{ apiVersion: "v1", kind: "Secret", metadata: meta(names.proxy), type: "Opaque", stringData: tokens }] : []),
    {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { ...meta(names.proxy), ...(owner ? { ownerReferences: [{ apiVersion: "v1", kind: "ConfigMap", name: names.proxy, uid: owner }] } : {}) },
      spec: {
        ...podBasics,
        ...(podIdentity ? { serviceAccountName: PROXY_ACCOUNT } : {}),
        runtimeClassName: FLOOR.runtimes.proxy,
        activeDeadlineSeconds: deadlineSeconds,
        terminationGracePeriodSeconds: 5,
        containers: [
          {
            name: "proxy",
            image: assertPinned(image),
            command: ["node", "/proxy/proxy.ts", "/proxy/config.json"],
            securityContext: containerSecurity,
            resources: { requests: { cpu: "100m", memory: "64Mi", "ephemeral-storage": "16Mi" }, limits: { cpu: "1", memory: "256Mi", "ephemeral-storage": "64Mi" } },
            readinessProbe: { tcpSocket: { port: PORTS.model }, periodSeconds: 1 },
            volumeMounts: [
              { name: "proxy", mountPath: "/proxy", readOnly: true },
              ...(secret ? [{ name: secret.name, mountPath: secret.mount, readOnly: true }] : []),
              ...(delegated ? [{ name: "tokens", mountPath: TOKENS_MOUNT, readOnly: true }] : []),
            ],
          },
        ],
        volumes: [
          { name: "proxy", configMap: { name: names.proxy, defaultMode: 0o444 } },
          ...(secret ? [{ name: secret.name, secret: { secretName: secret.secretName, defaultMode: 0o400, items: [{ key: "key", path: "key" }] } }] : []),
          ...(delegated ? [{ name: "tokens", secret: { secretName: names.proxy, defaultMode: 0o400 } }] : []),
        ],
      },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(names.proxy),
      spec: {
        podSelector: { matchLabels: labels(names.id, "proxy") },
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": NS.runs } }, podSelector: { matchLabels: labels(names.id, "sandbox") } }],
            ports: [{ protocol: "TCP", port: PORTS.connect }, { protocol: "TCP", port: PORTS.model }],
          },
        ],
      },
    },
  ];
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

export function sandboxObjects({ names, image, toolsImage, tripwire, inputs, files, env, deadlineSeconds, shutdownTime, deadline }: SandboxInput): Obj[] {
  const meta = { name: names.sandbox, namespace: NS.runs, labels: labels(names.id, "sandbox"), annotations: { [DEADLINE]: String(deadline) } };
  // Input files ride in the same ConfigMap as binaryData (exact bytes), under keys of their own, each projected to its path.
  const paths = Object.keys(files ?? {}).sort();
  const binaryData = Object.fromEntries(paths.map((p, i) => [`file.${i}`, (files?.[p] as Buffer).toString("base64")]));
  // A command always has its inputs mount, so inputs/ is never its own writable output (which collection leaves out).
  const filesVolume = !files ? null : paths.length ? { configMap: { name: names.sandbox, defaultMode: 0o444, items: paths.map((path, i) => ({ key: `file.${i}`, path })) } } : { emptyDir: { sizeLimit: "1Mi" } };
  return [
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta,
      spec: {
        podSelector: { matchLabels: labels(names.id, "sandbox") },
        policyTypes: ["Egress"],
        egress: [
          {
            to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": NS.egress } }, podSelector: { matchLabels: labels(names.id, "proxy") } }],
            ports: [{ protocol: "TCP", port: PORTS.connect }, { protocol: "TCP", port: PORTS.model }],
          },
        ],
      },
    },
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
            ...podBasics,
            runtimeClassName: FLOOR.runtimes.sandbox,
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
