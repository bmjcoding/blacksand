// A scripted stand-in for kubectl: answers the calls a run makes, records
// every argv and stdin, and lets a test change any answer. The repository,
// its bundle and the workspace export are real, so the patch is made by the
// real collector. The cluster has the gateway's install in place: its one
// Pod, Ready, in the floor's range, on its pinned image, and its policies.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { GatewaySettings } from "../src/gateway.ts";
import type { Kubectl, KubectlOptions, KubectlResult } from "../src/kubectl.ts";
import { DEADLINE, LABEL, NS, POLICY_NAMES, sandboxPolicy } from "../src/manifests.ts";
import { FLOOR, FLOOR_ID } from "../src/node.ts";
import { PORTS } from "../src/policy.ts";
import type { RunSpec } from "../src/run.ts";
import { GATEWAY_IMAGE, POLICY_SHA256, releaseOf } from "./fixtures/fake-gateway.ts";

export { GATEWAY_IMAGE };
export const AGENT_IMAGE = "docker.io/library/node@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413";
export const TRIPWIRE_IMAGE = "docker.io/library/node@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85";
export const GATEWAY_IP = "10.247.1.9";

/** The gateway's one Pod as the API lists it, by its stable selector. */
export const gatewayPods = (ip = GATEWAY_IP, image = GATEWAY_IMAGE, ready = true, uid = "gateway-pod-uid") => ({
  items: [{ metadata: { uid }, spec: { nodeName: "node-a" }, status: { podIPs: [{ ip }], containerStatuses: [{ imageID: image }], conditions: [{ type: "Ready", status: ready ? "True" : "False" }] } }],
});

/**
 * The gateway's StatefulSet as gateway-install renders it for the fake gateway's release (written out here, not rendered by
 * the code under test), with `change` applied to its container.
 */
export const gatewaySet = (change: (container: Obj) => void = () => {}) => {
  const container: Obj = {
    name: "gateway",
    image: GATEWAY_IMAGE,
    env: [
      { name: "BLACKSAND_POLICY_FILE", value: "/etc/blacksand/policy/policy.json" },
      { name: "BLACKSAND_POLICY_SHA256", value: POLICY_SHA256 },
      { name: "BLACKSAND_STATE_DIR", value: "/var/lib/blacksand/state" },
      { name: "BLACKSAND_IMAGE_DIGEST", value: GATEWAY_IMAGE.split("@")[1] },
      { name: "BLACKSAND_TLS_CERT_FILE", value: "/etc/blacksand/tls/tls.crt" },
      { name: "BLACKSAND_TLS_KEY_FILE", value: "/etc/blacksand/tls/tls.key" },
    ],
    imagePullPolicy: "IfNotPresent",
    terminationMessagePath: "/dev/termination-log",
  };
  change(container);
  return { kind: "StatefulSet", metadata: { name: "gateway", namespace: NS.egress }, spec: { template: { spec: { containers: [container] } } } };
};

export interface Call {
  args: string[];
  stdin: string;
}

type Answer = Partial<KubectlResult> | ((call: Call, options: KubectlOptions) => Partial<KubectlResult> | Promise<Partial<KubectlResult>>);

const json = (value: unknown): Partial<KubectlResult> => ({ stdout: Buffer.from(JSON.stringify(value)) });
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", COPYFILE_DISABLE: "1" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { env: gitEnv }).toString().trim();

/** A real repository with one commit, and the workspace an agent left: one new file. */
export function fakeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-fake-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const head = git(repo, "rev-parse", "HEAD");
  const ws = path.join(root, "ws");
  git(root, "clone", "-q", repo, ws);
  fs.writeFileSync(path.join(ws, "FAKE_AGENT.md"), "the fake agent ran\n");
  const exportTar = path.join(root, "export.tar");
  execFileSync("tar", ["-C", ws, "--format", "pax", "--exclude", ".git", "-cf", exportTar, "."], { env: gitEnv });
  return { root, repo, head, exportTar };
}

type Obj = Record<string, any>;
let uids = 0;

/** As the API server stores it: a UID, and for a Sandbox, the Pod its controller makes from the template (owner reference included). */
export function stored(object: Obj): Obj[] {
  const metadata = { ...object.metadata, uid: object.metadata.uid ?? `uid-${++uids}` };
  const kept = { ...object, metadata };
  if (object.kind !== "Sandbox") return [kept];
  const template = object.spec.podTemplate.metadata;
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: metadata.name,
      namespace: metadata.namespace,
      uid: `uid-${++uids}`,
      labels: { ...template.labels, "agents.x-k8s.io/sandbox-name-hash": "f41f7908" },
      annotations: { ...template.annotations, "agents.x-k8s.io/propagated-labels": "" },
      ownerReferences: [{ apiVersion: "agents.x-k8s.io/v1beta1", kind: "Sandbox", name: metadata.name, uid: metadata.uid, controller: true }],
    },
  };
  return [kept, pod];
}

export function fakeCluster(head: string, exportTar: string, overrides: Record<string, Answer> = {}, existing: Obj[] = []) {
  const calls: Call[] = [];
  /** Everything in the cluster, as the API server would list it. */
  const objects: Obj[] = existing.flatMap(stored);
  const PATH = /^\/apis?\/[^/]+(?:\/[^/]+)?\/namespaces\/([^/]+)\/(sandboxes|pods|configmaps|networkpolicies|secrets)\/([^/]+)$/;
  const KINDS: Record<string, string> = { sandboxes: "Sandbox", pods: "Pod", configmaps: "ConfigMap", networkpolicies: "NetworkPolicy", secrets: "Secret" };
  const answers: Record<string, Answer> = {
    version: json({ serverVersion: { gitVersion: "v1.37.1+k3s1" } }),
    "get runtimeclass": (call) => json({ handler: call.args[2], scheduling: { nodeSelector: { [FLOOR.label]: FLOOR_ID } } }),
    "get nodes": json({ items: [{ metadata: { name: "node-a" } }] }),
    "get deployment": { status: 1, stderr: "not found" },
    "get networkpolicy": (call) => {
      const ns = call.args[call.args.indexOf("-n") + 1];
      const installed = (ns === NS.runs ? POLICY_NAMES.runs : POLICY_NAMES.egress).map((name) => (name === "sandbox-egress" ? sandboxPolicy({ data: PORTS.model, connect: PORTS.connect }) : { metadata: { name }, spec: { podSelector: {} } }));
      return json({ items: [...installed, ...objects.filter((o) => o.kind === "NetworkPolicy" && o.metadata.namespace === ns)] });
    },
    "get pods": json(gatewayPods()),
    "get statefulset": json(gatewaySet()),
    "get service": json({ spec: { clusterIP: "10.43.0.10" } }),
    create: (call) => {
      const items = (JSON.parse(call.stdin) as { items: Obj[] }).items;
      objects.push(...items.flatMap(stored));
      return {};
    },
    "get configmap": (call) => json(objects.find((o) => o.kind === "ConfigMap" && o.metadata.name === call.args[2]) ?? { metadata: { uid: "configmap-uid" } }),
    wait: {},
    "get pod": (call) => {
      const sandbox = objects.find((o) => o.kind === "Sandbox" && o.metadata.name === call.args[2]);
      return json({
        metadata: { uid: "sandbox-pod-uid", ownerReferences: [{ kind: "Sandbox", uid: sandbox?.metadata.uid ?? "sandbox-uid" }] },
        spec: { nodeName: "node-a" },
        status: { podIPs: [{ ip: "10.247.0.9" }], containerStatuses: [{ imageID: AGENT_IMAGE }] },
      });
    },
    "get sandbox": (call) => json({ metadata: { uid: objects.find((o) => o.kind === "Sandbox" && o.metadata.name === call.args[2])?.metadata.uid ?? "sandbox-uid" } }),
    "get node": json({ metadata: { labels: { [FLOOR.label]: FLOOR_ID } }, status: { nodeInfo: { osImage: "Ubuntu 24.04", kernelVersion: "6.8.0", containerRuntimeVersion: "containerd://2.3", architecture: "arm64" } } }),
    "logs tripwire": { stdout: Buffer.from('{"canary":"10.43.0.10:53","reached":false,"error":"timeout"}\n') },
    "exec receive": {},
    "exec prepare": { stdout: Buffer.from(`base=${head}\nuid=1000\nkernel=4.19.0-gvisor\ndmesg=[   0.000000] Starting gVisor...\n`) },
    "exec agent": { stdout: Buffer.from('{"done":true}\n'), stderr: "working\n" },
    "exec observe": { stdout: Buffer.from("uid=1000\nkernel=4.19.0-gvisor\ndmesg=[   0.000000] Starting gVisor...\n") },
    "exec run": { stdout: Buffer.from("ran\n") },
    "exec freeze": {},
    "exec export": (_call, options) => {
      if (options.stdoutFile) fs.copyFileSync(exportTar, options.stdoutFile);
      return {};
    },
    "exec export-workspace": (_call, options) => {
      if (options.stdoutFile) fs.copyFileSync(exportTar, options.stdoutFile);
      return {};
    },
    "list runs": (call) => {
      const ns = call.args[call.args.indexOf("-n") + 1];
      const [key, value] = (call.args[call.args.indexOf("-l") + 1] ?? "").split("=");
      return json({ items: objects.filter((o) => o.metadata.namespace === ns && key && o.metadata.labels?.[key] !== undefined && (value === undefined || o.metadata.labels[key] === value)) });
    },
    delete: (call) => {
      // Only `delete --raw PATH -f -` with a UID precondition, as the runner sends it.
      const m = PATH.exec(call.args[call.args.indexOf("--raw") + 1] ?? "");
      if (!m) return { status: 1, stderr: "unscripted delete" };
      const [, ns, plural, name] = m;
      const at = objects.findIndex((o) => o.metadata.namespace === ns && o.kind === KINDS[plural ?? ""] && o.metadata.name === name);
      if (at < 0) return { status: 1, stderr: `Error from server (NotFound): ${plural} "${name}" not found` };
      const precondition = (JSON.parse(call.stdin) as { preconditions?: { uid?: string } }).preconditions?.uid;
      if (precondition !== objects[at]?.metadata.uid) return { status: 1, stderr: "Error from server (Conflict): the UID in the precondition does not match" };
      objects.splice(at, 1);
      return {};
    },
    ...overrides,
  };
  const keyOf = (args: string[]) => {
    if (args[0] === "exec") {
      const after = args.slice(args.indexOf("--") + 1);
      return after[0] === "sh" ? `exec ${after[2]}` : `exec ${after[0]}`;
    }
    if (args[0] === "logs") return `logs ${args[args.indexOf("-c") + 1]}`;
    if (args[0] === "get" && args[1] === "sandbox,pod,configmap,networkpolicy,secret") return "list runs";
    if (args[0] === "get") return `get ${args[1]}`;
    return args[0] ?? "";
  };
  const kubectl: Kubectl = async (args, options = {}) => {
    const call = { args: [...args], stdin: options.stdin?.toString() ?? "" };
    calls.push(call);
    if (options.signal?.aborted) throw options.signal.reason;
    const answer = answers[keyOf(call.args)];
    if (answer === undefined) return { status: 1, stdout: Buffer.alloc(0), stderr: `unscripted: ${args.join(" ")}` };
    const result = typeof answer === "function" ? await answer(call, options) : answer;
    return { status: 0, stdout: Buffer.alloc(0), stderr: "", ...result };
  };
  return { kubectl, calls, objects };
}

/** A labelled object as a test puts it in the cluster: one of a run's, or a foreign one. */
export const labelled = (kind: string, namespace: string, name: string, labels: Record<string, string>, deadline: number | null): Obj => ({
  apiVersion: "v1",
  kind,
  metadata: { name, namespace, labels, annotations: deadline === null ? {} : { [DEADLINE]: String(deadline) } },
  ...(kind === "Sandbox" ? { spec: { podTemplate: { metadata: { labels, annotations: deadline === null ? {} : { [DEADLINE]: String(deadline) } } } } } : {}),
});

/** A workspace export as the sandbox's export-workspace step sends it: `files` by path, plus anything `extra` adds to the tree first. */
export function workspaceTar(files: Record<string, string>, extra: (dir: string) => void = () => {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-ws-"));
  const ws = path.join(root, "workspace");
  for (const [name, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
    fs.writeFileSync(path.join(ws, name), data);
  }
  fs.mkdirSync(ws, { recursive: true });
  extra(ws);
  const tar = path.join(root, "export.tar");
  execFileSync("tar", ["-C", ws, "--format", "pax", "-cf", tar, "."], { env: gitEnv });
  return tar;
}

export const ATTEMPT = Buffer.from("print('attempt')\n");
export const CASE = Buffer.from([0, 1, 2, 255]);

/** A command run with frozen inputs: a staged program and a binary input, no model grant. */
export function commandSpec(out: string, gateway: GatewaySettings, change: Partial<RunSpec> = {}): RunSpec {
  const spec: Omit<RunSpec, "release"> = {
    repo: null,
    prompt: "",
    agent: "command",
    model: null,
    models: [],
    operations: [],
    billing: [],
    tools: [],
    allow: [],
    image: AGENT_IMAGE,
    toolsImage: null,
    tripwireImage: TRIPWIRE_IMAGE,
    gateway,
    timeoutSeconds: 60,
    key: null,
    out,
    command: { argv: ["python3", "-I", "inputs/refunds/attempt.py"], inputs: { "refunds/attempt.py": ATTEMPT, "case.bin": CASE } },
    ...change,
  };
  return { release: releaseOf(spec), ...spec };
}
