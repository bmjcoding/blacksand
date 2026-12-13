// blacksand k8s: the Kubernetes substrate's commands.
//   blacksand k8s node-setup       (prints the root script that installs the egress floor on a k3s node)
//   blacksand k8s eks-nodegroups   (prints eksctl node groups whose user data installs the floor on EKS)
//   blacksand k8s eks-label        (an admin, after nodes join: the protected labels the RuntimeClasses select)
//   blacksand k8s setup            (an admin, once per cluster, on its runner, --eks for EKS; also deletes expired runs and provisions the receipts root)
//   blacksand k8s gateway-install  (an admin, once per installation: the gateway, its state volume and policies; --init on a new volume only)
//   blacksand k8s run …            (one task in a fresh Sandbox through the gateway; prints its blacksand.run/2 record with --json)
//   blacksand k8s status --key K   (the key's receipt: completed, claimed or unclaimed)

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { usageError, type Command, type Context } from "../../../src/core/command.ts";
import { EXIT, errorEnvelope } from "../../../src/core/envelope.ts";
import { agentNamed } from "./agents.ts";
import type { GatewaySettings } from "./gateway.ts";
import { getJson, kubectlPrefix, must, processKubectl, type Kubectl } from "./kubectl.ts";
import { GATEWAY, gatewayInitObjects, gatewayObjects, list, NS, requiredFloor, setupObjects, type GatewayInput, type StorageMode } from "./manifests.ts";
import { EGRESS_ID, EKS, eksFloor, eksNodegroups, FLOOR, FLOOR_ID, nodeSetupScript, rangeProblems, SUBNET_ID, type NodeJson, type Subnet } from "./node.ts";
import { parseAllow, REGION, sha256 } from "./policy.ts";
import { provisionReceipts, ReceiptError, receiptDir, receiptsRoot, receiptStatus } from "./receipt.ts";
import { installProblems, verifiedRelease, type Release } from "./release.ts";
import { MAX_MODEL_REQUESTS, processRunDeps, reconcile, runOnce, type RunSpec } from "./run.ts";

/** Images pinned by digest (multi-arch indexes). Node 24.22.2: bookworm has git for the agent; alpine is enough for the tripwire. */
export const IMAGES = {
  agent: "docker.io/library/node@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413",
  tripwire: "docker.io/library/node@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85",
} as const;

const GATEWAY_FLAGS = "--issuer ID --issuer-prefix PREFIX --audience AUD --signing-key-file FILE --control-bearer-file FILE --control pod|unix:/PATH --trusted-roots FILE --gateway-name NAME --data-port N --connect-port N --control-port N --release FILE";

const USAGE = [
  "blacksand k8s node-setup",
  "blacksand k8s eks-nodegroups --cluster NAME --region REGION --proxy-subnet SUBNET_ID --node-subnet SUBNET_ID",
  "blacksand k8s eks-label --proxy-cidr CIDR",
  "blacksand k8s setup [--eks --proxy-cidr CIDR] [--receipts DIR]",
  "blacksand k8s gateway-install --release FILE --policy FILE [--evidence DIR] --gateway-name NAME",
  "    --storage-class NAME --storage SIZE --tls-secret NAME",
  "    --runner-cidr CIDR [--resolver IP …] [--public-port N …] [--internal CIDR=PORT[,PORT…] …]",
  "    [--token-secret NAME [--mcp-token] [--hook ID …]] [--init]",
  "  --release: the release manifest, read from its clone's verified signed commit; the policy, the TLS Secret's ca.crt and",
  "    each qualified route's evidence (under --evidence) must be its pins; the Pod's ports are the policy's listeners. The state",
  "    volume's mode is chosen from the cluster: ReadWriteOncePod on a driver verified for it (required on EKS; none is yet), else",
  "    ReadWriteOnce on a single-node k3s cluster's local-path storage.",
  "blacksand k8s run --repo PATH|URL (--prompt TEXT | --prompt-file FILE) --agent fake|claude|codex|grok|muse|agy [--model ID]",
  "    --operation ID … [--billing CLASS …] [--grant-model ID …] [--tool NAME …] [--allow HOST:PORT …] [--allow-private HOST:PORT …]",
  "    (--out DIR | --key KEY) [--image IMAGE@sha256:…] [--tools-image IMAGE@sha256:…] [--tripwire-image IMAGE@sha256:…]",
  "    [--timeout SECONDS] [--max-model-requests N] [--intranet-token NAME=FILE …] [--credit-fallback] [--enable-unqualified] [--receipts DIR] [--replay-only] [--json]",
  "blacksand k8s run --agent command --argv JSON [--input PATH=FILE …] [--model ID --operation ID … --billing CLASS …]",
  "    [--allow HOST:PORT …] [--intranet-token NAME=FILE …] (--out DIR | --key KEY) [--image IMAGE@sha256:…] [--timeout SECONDS] [--json]",
  `  every run: ${GATEWAY_FLAGS}`,
  "    (or BLACKSAND_ISSUER, BLACKSAND_ISSUER_PREFIX, BLACKSAND_AUDIENCE, BLACKSAND_SIGNING_KEY_FILE, BLACKSAND_CONTROL_BEARER_FILE,",
  "    BLACKSAND_CONTROL, BLACKSAND_TRUSTED_ROOTS, BLACKSAND_GATEWAY_NAME, BLACKSAND_DATA_PORT, BLACKSAND_CONNECT_PORT,",
  "    BLACKSAND_CONTROL_PORT, BLACKSAND_RELEASE): the release pins the gateway, its policy and CA, and each client's images and profile",
  "blacksand k8s status --key KEY [--receipts DIR] [--json]",
  "  defaults: codex gpt-6.1-sol, claude claude-sonnet-5-5, both at medium effort; others need --model; --billing the agent's own subscription.",
  "  muse and agy aren't qualified: they run only with --enable-unqualified, and the record says so.",
  "  --credit-fallback: ask for the gateway's internal credit fallback in the run's grant (off unless given; the signed policy decides).",
  "  --key KEY: the output directory is KEY's receipt under --receipts (default $BLACKSAND_RECEIPTS, else",
  "    $XDG_STATE_HOME/blacksand/k8s-receipts); the same key never launches twice. One runner per cluster.",
  "  --replay-only: requires --key; read a matching completed receipt, never claim or launch a run.",
].join("\n");

const kubectl = () => processKubectl(kubectlPrefix(process.env.BLACKSAND_KUBECTL));

/** `--proxy-cidr CIDR`: on EKS, the egress node group's subnet, which the sandbox floor admits. */
const proxyCidr = (args: readonly string[]) => parseArgs({ args: [...args], options: { "proxy-cidr": { type: "string" } } }).values["proxy-cidr"];

async function setup(args: readonly string[], ctx: Context): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { eks: { type: "boolean", default: false }, "proxy-cidr": { type: "string" }, receipts: { type: "string" } } });
  const cidr = values["proxy-cidr"];
  if (values.eks !== (cidr !== undefined)) return usage(ctx);
  // The receipts root, made durably once here: a run never creates it.
  const receipts = provisionReceipts(values.receipts ?? receiptsRoot());
  const k = kubectl();
  const objects = setupObjects(cidr);
  const floor = cidr === undefined ? FLOOR_ID : eksFloor(cidr).id;
  await must(k, ["apply", "-f", "-"], { stdin: JSON.stringify(list(objects)) });
  const reconciled = await reconcile(k, Date.now());
  const applied = objects.map((o) => `${String(o.kind)}/${String((o.metadata as { name: string }).name)}`);
  const report = [
    `applied ${applied.length} objects for egress floor ${floor}; deleted ${reconciled.deleted.length} expired run(s); receipts root ${receipts}`,
    ...reconciled.undated.map((id) => `left alone, no deadline recorded: run ${id}`),
    ...reconciled.foreign.map((o) => `left alone, not created by blacksand: ${o}`),
  ];
  ctx.io.out(ctx.json ? `${JSON.stringify({ applied, floor, reconciled, receipts }, null, 2)}\n` : `${report.join("\n")}\n`);
  return EXIT.ok;
}

/**
 * Copies each EKS node group's candidate label to the protected one its
 * RuntimeClass selects, on the nodes whose candidate label names this
 * version of the floor. A kubelet can't set a node-restriction.kubernetes.io/
 * label, so only this (an admin's credentials) can make a node eligible.
 * New nodes, from scaling or replacement, need it again. Returns what kubectl said.
 * First, the range must be the egress node group's own: every egress node in
 * it, every other node outside it; otherwise nothing is labelled.
 */
export async function eksLabel(k: Kubectl, cidr: string): Promise<string[]> {
  const nodes = await getJson<{ items: NodeJson[] }>(k, ["get", "nodes"]);
  const problems = rangeProblems(nodes.items, cidr, (node) => node.metadata.labels?.[EKS.candidate.pool] === EGRESS_ID);
  if (problems.length) throw new Error(`--proxy-cidr ${cidr} isn't the egress node group's subnet: ${problems.join("; ")}`);
  const out: string[] = [];
  for (const [candidate, label, id] of [[EKS.candidate.floor, EKS.label.floor, eksFloor(cidr).id], [EKS.candidate.pool, EKS.label.pool, EGRESS_ID]] as const) {
    out.push((await must(k, ["label", "nodes", "-l", `${candidate}=${id}`, `${label}=${id}`, "--overwrite"])).toString().trim() || `no node has ${candidate}=${id}`);
  }
  return out;
}

/**
 * A subnet's CIDR and Availability Zone, read from AWS in the Region given,
 * with the operator's own AWS CLI and profile: the floor admits the proxy
 * subnet's range, so it's never typed by hand, where a wider or wrong one
 * would pass every other check. `eksNodegroups` checks what comes back.
 */
export async function describeSubnet(region: string, id: string, aws: (args: readonly string[]) => Promise<string> = awsCli): Promise<Subnet> {
  if (!REGION.test(region)) throw new Error(`--region ${JSON.stringify(region)} isn't an AWS Region's name`);
  if (!SUBNET_ID.test(id)) throw new Error(`${JSON.stringify(id)} isn't a subnet id (subnet-…)`);
  const [cidr = "", zone = ""] = (await aws(["ec2", "describe-subnets", "--region", region, "--subnet-ids", id, "--query", "Subnets[0].[CidrBlock,AvailabilityZone]", "--output", "text"])).trim().split(/\s+/);
  return { id, cidr, zone };
}

const awsCli = (args: readonly string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile("aws", [...args], { timeout: 60_000 }, (error, stdout, stderr) => (error ? reject(new Error(`aws ${args.slice(0, 2).join(" ")}: ${String(stderr).trim().slice(0, 300)}`)) : resolve(stdout))),
  );

/** k3s's bundled local-path provisioner: the only storage the k3s floor's `single-node` mode supports. */
export const LOCAL_PATH_PROVISIONER = "rancher.io/local-path";

/**
 * The CSI drivers verified to enforce ReadWriteOncePod, by driver name, each with the evidence that verified it: the
 * disposable-cluster overlap test (gateway-cluster.deep.test.ts with BLACKSAND_K8S_CSI=1) on a class of that driver.
 * Kubernetes publishes no per-driver access-mode capability, so a registered CSIDriver proves nothing on its own. Empty until a
 * driver passes there: EKS's EBS driver waits on the owner's decision about its controller's AWS identity, so EKS installs stay
 * refused.
 */
export const RWOP_VERIFIED: ReadonlyMap<string, string> = new Map();

/** One object as JSON, or null when it doesn't exist; any other failure throws, so a lookup error is never taken for absence. */
async function lookup<T>(k: Kubectl, args: readonly string[]): Promise<T | null> {
  const text = (await must(k, [...args, "-o", "json", "--ignore-not-found"])).toString("utf8").trim();
  return text ? (JSON.parse(text) as T) : null;
}

/**
 * The state volume's mode, chosen from the cluster before anything is applied (spec §1.2): `rwop` (ReadWriteOncePod, so the
 * cluster itself refuses a second writer) only when the class's provisioner is a driver in `verified` and registered here,
 * required on EKS; otherwise `single-node` (ReadWriteOnce), only on k3s's floor with its local-path provisioner and a cluster
 * of one node, where the StatefulSet's one Pod identity on that node is the fence (proven by gateway-cluster.deep.test.ts).
 * Anything else is refused, and a failed lookup is reported as one, not as a missing object.
 */
export async function storageMode(k: Kubectl, storageClass: string, verified: ReadonlyMap<string, string> = RWOP_VERIFIED): Promise<StorageMode> {
  const sandboxClass = await getJson<object>(k, ["get", "runtimeclass", FLOOR.runtimes.sandbox]);
  const floor = requiredFloor(sandboxClass, await getJson<object>(k, ["get", "runtimeclass", FLOOR.runtimes.proxy]));
  if (!floor) throw new Error(`the RuntimeClasses don't require egress floor ${FLOOR_ID}, or an EKS floor: run blacksand k8s setup first`);
  const found = await lookup<{ provisioner?: string }>(k, ["get", "storageclass", storageClass]);
  if (!found) throw new Error(`storage class ${storageClass} doesn't exist`);
  const provisioner = found.provisioner ?? "";
  const what = `storage class ${storageClass} (${provisioner || "no provisioner"})`;
  if (verified.has(provisioner)) {
    if (!(await lookup(k, ["get", "csidriver", provisioner]))) throw new Error(`${what}: its driver is verified for ReadWriteOncePod but isn't registered in this cluster`);
    return "rwop";
  }
  if (floor.id !== FLOOR_ID) throw new Error(`${what} has no verified ReadWriteOncePod driver, which EKS requires (verified: ${[...verified.keys()].join(", ") || "none yet"})`);
  if (provisioner !== LOCAL_PATH_PROVISIONER) throw new Error(`${what} is neither k3s's ${LOCAL_PATH_PROVISIONER} nor a driver verified for ReadWriteOncePod`);
  const nodes = (await getJson<{ items: unknown[] }>(k, ["get", "nodes"])).items.length;
  if (nodes !== 1) throw new Error(`${what}: local-path relies on the gateway's one Pod identity on a single node, but the cluster has ${nodes} nodes`);
  return "single-node";
}

/**
 * The installation CA as the gateway's TLS Secret holds it (`ca.crt`). The Secret is read as JSON, since a jsonpath filter
 * isn't a plain word (kubectl.ts assertPlain): the whole Secret, private key included, passes through this admin's process,
 * which can read it anyway; only `ca.crt` is kept, and nothing else of it is returned, printed or stored.
 */
async function secretCa(k: Kubectl, secret: string): Promise<Buffer> {
  const data = (await getJson<{ data?: Record<string, string> }>(k, ["get", "secret", secret, "-n", NS.egress])).data?.["ca.crt"] ?? "";
  if (!data) throw new Error(`the TLS Secret ${secret} has no ca.crt`);
  return Buffer.from(data, "base64");
}

export interface InstallOptions {
  init: boolean;
  /** The verified release (release.ts). */
  release: Release;
  /** A qualified route's evidence file by its `qualified.artifact` path, or null when it can't be read. */
  evidence(artifact: string): Buffer | null;
  sleep(ms: number): Promise<void>;
  /** The ReadWriteOncePod drivers `storageMode` accepts: RWOP_VERIFIED unless a test gives its own. */
  rwopDrivers?: ReadonlyMap<string, string>;
}

/**
 * The gateway's install, once per installation, after `setup`. First, before anything is applied, the release: the image,
 * policy bytes, TLS Secret's CA and every qualified route's evidence must be its pins, and the policy must load for that image;
 * the Pod's ports are the policy's own listeners. Then the state volume's mode is chosen from the cluster. Then its volume,
 * policy and NetworkPolicies, then, with `init` on a new volume only, the one-shot offline initialization (waited for, then
 * deleted; a failure stops here, before any gateway runs), then the StatefulSet, waited for until Ready (control and data
 * both answering). Applying again replaces the policy and set, never the volume's data.
 */
export async function installGateway(k: Kubectl, g: Omit<GatewayInput, "storageMode" | "ports">, o: InstallOptions): Promise<string[]> {
  const ca = await secretCa(k, g.tlsSecret);
  const { problems, ports } = installProblems(o.release, { policy: g.policy, ca, hooks: g.hooks, mcpToken: g.mcpToken, evidence: o.evidence });
  if (g.image !== o.release.gatewayImage) problems.unshift("the gateway image isn't the release's");
  if (problems.length || !ports) throw new Error(`not the verified release${o.release.commit ? ` (${o.release.commit.slice(0, 10)})` : ""}: ${problems.join("; ")}`);
  const mode = await storageMode(k, g.storageClass, o.rwopDrivers);
  const input: GatewayInput = { ...g, ports, storageMode: mode };
  const objects = gatewayObjects(input);
  const isSet = (o: Record<string, unknown>) => o.kind === "StatefulSet";
  const report = [`the release ${o.release.sha256.slice(0, 12)}… checked; the policy's ports: data ${ports.data}, CONNECT ${ports.connect}, control ${ports.control}; the state volume is ${mode === "rwop" ? "ReadWriteOncePod (CSI)" : "ReadWriteOnce on the single node"}`, `applied ${objects.length - 1} objects: the state volume, the policy and the network policies`];
  await must(k, ["apply", "-f", "-"], { stdin: JSON.stringify(list(objects.filter((o) => !isSet(o)))) });
  if (o.init) {
    await must(k, ["create", "-f", "-"], { stdin: JSON.stringify(list(gatewayInitObjects(input))) });
    let phase = "";
    for (let i = 0; i < 300 && phase !== "Succeeded" && phase !== "Failed"; i++) {
      phase = (await getJson<{ status?: { phase?: string } }>(k, ["get", "pod", GATEWAY.init, "-n", NS.egress])).status?.phase ?? "";
      if (phase !== "Succeeded" && phase !== "Failed") await o.sleep(1000);
    }
    const logs = (await k(["logs", GATEWAY.init, "-n", NS.egress])).stdout.toString().trim().slice(-2000);
    await must(k, ["delete", "pod", GATEWAY.init, "-n", NS.egress, "--wait=true"], { timeoutMs: 130_000 });
    if (phase !== "Succeeded") throw new Error(`the gateway's initialization didn't succeed (${phase || "no phase"}): ${logs}`);
    report.push("initialized the state volume");
  }
  await must(k, ["apply", "-f", "-"], { stdin: JSON.stringify(list(objects.filter(isSet))) });
  await must(k, ["rollout", "status", `statefulset/${GATEWAY.name}`, "-n", NS.egress, "--timeout=300s"], { timeoutMs: 310_000 });
  report.push(`the gateway is ready (policy ${sha256(g.policy).slice(0, 12)}…)`);
  return report;
}

/** `--evidence DIR`'s reader: an artifact path inside DIR, or null (outside it, missing, or no DIR given). */
export function evidenceReader(dir: string | undefined): (artifact: string) => Buffer | null {
  if (dir === undefined) return () => null;
  const root = path.resolve(dir);
  return (artifact) => {
    const file = path.resolve(root, artifact);
    if (!file.startsWith(`${root}${path.sep}`)) return null;
    try {
      return fs.readFileSync(file);
    } catch {
      return null;
    }
  };
}

async function gatewayInstall(args: readonly string[], ctx: Context): Promise<number> {
  const many = { type: "string" as const, multiple: true as const, default: [] as string[] };
  const { values } = parseArgs({
    args: [...args],
    options: {
      release: { type: "string" }, policy: { type: "string" }, evidence: { type: "string" }, "gateway-name": { type: "string" },
      "storage-class": { type: "string" }, storage: { type: "string" }, "tls-secret": { type: "string" }, "token-secret": { type: "string" },
      "mcp-token": { type: "boolean", default: false }, hook: many, "runner-cidr": { type: "string" }, resolver: many, "public-port": many, internal: many,
      init: { type: "boolean", default: false },
    },
  });
  const need = ["release", "policy", "gateway-name", "storage-class", "storage", "tls-secret", "runner-cidr"] as const;
  const missing = need.find((name) => !values[name]);
  if (missing) return usageError(ctx, `gateway-install needs --${missing}`);
  const release = verifiedRelease(values.release ?? "", Date.now());
  const policy = fs.readFileSync(values.policy ?? "");
  const port = (text: string | undefined) => (/^[0-9]{1,5}$/.test(text ?? "") ? Number(text) : NaN);
  const internal = values.internal.map((entry) => {
    const [cidr = "", ports = ""] = entry.split("=");
    return { cidr, ports: ports.split(",").map(port) };
  });
  const input: Omit<GatewayInput, "storageMode" | "ports"> = {
    name: values["gateway-name"] ?? "",
    image: release.gatewayImage,
    storageClass: values["storage-class"] ?? "",
    storage: values.storage ?? "",
    policy,
    tlsSecret: values["tls-secret"] ?? "",
    tokenSecret: values["token-secret"] ?? null,
    mcpToken: values["mcp-token"],
    hooks: values.hook,
    runnerCidr: values["runner-cidr"] ?? "",
    network: { resolvers: values.resolver, publicPorts: values["public-port"].map(port), internal },
  };
  const report = await installGateway(kubectl(), input, { init: values.init, release, evidence: evidenceReader(values.evidence), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
  ctx.io.out(ctx.json ? `${JSON.stringify({ installed: report }, null, 2)}\n` : `${report.join("\n")}\n`);
  return EXIT.ok;
}

function usage(ctx: Context): number {
  ctx.io.err(`usage:\n${USAGE}\n`);
  return EXIT.usage;
}

/** A command's argv, given as one JSON list of strings, so no argument is ever split, and none can be taken for one of blacksand's options. */
function parseArgv(text: string): string[] | null {
  try {
    const argv: unknown = JSON.parse(text);
    return Array.isArray(argv) && argv.length && argv.every((a) => typeof a === "string") ? (argv as string[]) : null;
  } catch {
    return null;
  }
}

/** `--input PATH=FILE …` as input files by path, read now. A map with no prototype, so every name (`__proto__` included) is an entry. */
function parseInputs(values: readonly string[]): Record<string, Buffer> | string {
  const inputs: Record<string, Buffer> = Object.create(null) as Record<string, Buffer>;
  for (const value of values) {
    const at = value.indexOf("=");
    const name = value.slice(0, at);
    if (at < 1 || !value.slice(at + 1)) return `--input ${JSON.stringify(value)}: needs PATH=FILE`;
    if (Object.hasOwn(inputs, name)) return `--input ${name} is given twice`;
    inputs[name] = fs.readFileSync(value.slice(at + 1));
  }
  return inputs;
}

/** The runner's gateway settings: each a flag, or else its environment variable. None has a default. */
const SETTINGS = {
  issuer: ["issuer", "BLACKSAND_ISSUER"],
  prefix: ["issuer-prefix", "BLACKSAND_ISSUER_PREFIX"],
  audience: ["audience", "BLACKSAND_AUDIENCE"],
  signingKeyFile: ["signing-key-file", "BLACKSAND_SIGNING_KEY_FILE"],
  controlBearerFile: ["control-bearer-file", "BLACKSAND_CONTROL_BEARER_FILE"],
  control: ["control", "BLACKSAND_CONTROL"],
  trustedRootsFile: ["trusted-roots", "BLACKSAND_TRUSTED_ROOTS"],
  name: ["gateway-name", "BLACKSAND_GATEWAY_NAME"],
  data: ["data-port", "BLACKSAND_DATA_PORT"],
  connect: ["connect-port", "BLACKSAND_CONNECT_PORT"],
  controlPort: ["control-port", "BLACKSAND_CONTROL_PORT"],
  release: ["release", "BLACKSAND_RELEASE"],
} as const;
const settingOptions = Object.fromEntries(Object.values(SETTINGS).map(([flag]) => [flag, { type: "string" as const }]));

/** Reads the release manifest a run names: from its clone's verified signed commit (tests pass their own). */
export type ReleaseLoader = (file: string) => Release;
const verifiedNow: ReleaseLoader = (file) => verifiedRelease(file, Date.now());

/**
 * The gateway settings from flags and environment, with the verified release they name (its gateway image and policy digest
 * become the settings' pins), or the name of the first one missing.
 */
export function gatewaySettings(values: Record<string, unknown>, env: NodeJS.ProcessEnv, load: ReleaseLoader = verifiedNow): { gateway: GatewaySettings; release: Release } | string {
  const got: Record<string, string> = {};
  for (const [key, [flag, variable]] of Object.entries(SETTINGS)) {
    const value = typeof values[flag] === "string" ? (values[flag] as string) : env[variable];
    if (!value) return `--${flag} (or ${variable})`;
    got[key] = value;
  }
  const port = (text: string) => (/^[0-9]{1,5}$/.test(text) ? Number(text) : NaN);
  const release = load(path.resolve(got.release ?? ""));
  const gateway: GatewaySettings = {
    issuer: got.issuer ?? "",
    prefix: got.prefix ?? "",
    audience: got.audience ?? "",
    signingKeyFile: path.resolve(got.signingKeyFile ?? ""),
    controlBearerFile: path.resolve(got.controlBearerFile ?? ""),
    control: got.control ?? "",
    trustedRootsFile: path.resolve(got.trustedRootsFile ?? ""),
    name: got.name ?? "",
    ports: { data: port(got.data ?? ""), connect: port(got.connect ?? ""), control: port(got.controlPort ?? "") },
    image: release.gatewayImage,
    policySha256: release.policySha256,
  };
  return { gateway, release };
}

/** `k8s run`'s arguments as a RunSpec, or the usage error to print (null: just the usage). Touches no cluster. */
export function runSpec(args: readonly string[], env: NodeJS.ProcessEnv = process.env, load: ReleaseLoader = verifiedNow): RunSpec | { error: string | null } {
  const { values } = parseArgs({
    args: [...args],
    options: {
      repo: { type: "string" },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      agent: { type: "string" },
      model: { type: "string" },
      "grant-model": { type: "string", multiple: true, default: [] },
      operation: { type: "string", multiple: true, default: [] },
      billing: { type: "string", multiple: true, default: [] },
      tool: { type: "string", multiple: true, default: [] },
      allow: { type: "string", multiple: true, default: [] },
      "allow-private": { type: "string", multiple: true, default: [] },
      out: { type: "string" },
      image: { type: "string" },
      "tools-image": { type: "string" },
      "tripwire-image": { type: "string", default: IMAGES.tripwire },
      "max-model-requests": { type: "string" },
      timeout: { type: "string", default: "1800" },
      key: { type: "string" },
      "replay-only": { type: "boolean" },
      "enable-unqualified": { type: "boolean" },
      "credit-fallback": { type: "boolean" },
      receipts: { type: "string" },
      argv: { type: "string" },
      input: { type: "string", multiple: true, default: [] },
      "intranet-token": { type: "string", multiple: true, default: [] },
      "fake-denied": { type: "string", default: "example.org:443" },
      "fake-direct": { type: "string", multiple: true, default: ["1.1.1.1:443"] },
      "fake-intranet": { type: "string" },
      ...settingOptions,
    },
  });
  const { repo, agent: agentName, key } = values;
  if (values["replay-only"] && key === undefined) return { error: "--replay-only needs --key" };
  if (values.out !== undefined && key !== undefined) return { error: "--key names the run's output directory (its receipt): give --key or --out, not both" };
  if (!agentName || (values.out === undefined && key === undefined)) return { error: null };
  if (values.receipts !== undefined && key === undefined) return { error: "--receipts needs --key" };
  const out = key !== undefined ? receiptDir(values.receipts ?? receiptsRoot(env), key) : (values.out as string);
  const agent = agentNamed(agentName);
  const isCommand = agent.name === "command";
  const argv = values.argv === undefined ? null : parseArgv(values.argv);
  if (isCommand) {
    if (repo !== undefined || values.prompt !== undefined || values["prompt-file"] !== undefined) return { error: "--agent command takes --argv and --input, not --repo or a prompt" };
    if (!argv) return { error: "--agent command needs --argv, a JSON list of one or more strings" };
    if (values.model === undefined && values["grant-model"].length) return { error: "--grant-model needs --model" };
  } else {
    if (values.argv !== undefined || values.input.length) return { error: "only --agent command takes --argv and --input" };
    if (!repo || (values.prompt === undefined) === (values["prompt-file"] === undefined)) return { error: null };
  }
  const settings = gatewaySettings(values, env, load);
  if (typeof settings === "string") return { error: `the gateway settings need ${settings}` };
  const inputs = parseInputs(values.input);
  if (typeof inputs === "string") return { error: inputs };
  const model = values.model ?? agent.defaultModel ?? null;
  if (!model && !isCommand) return { error: `--agent ${agent.name} needs --model ID` };
  const budgetText = values["max-model-requests"];
  if (budgetText !== undefined && (!/^[0-9]+$/.test(budgetText) || Number(budgetText) < 1 || Number(budgetText) > MAX_MODEL_REQUESTS)) return { error: `--max-model-requests must be a whole number from 1 to ${MAX_MODEL_REQUESTS}` };
  if (agent.name !== "fake" && !isCommand && !values.image && !values["tools-image"]) {
    throw new Error(`--agent ${agent.name} needs --tools-image (an image with bin/${agent.binary}, built by images/agent-tools.sh) or an --image that has it, pinned by digest`);
  }
  const allow = [...values.allow.map((a) => parseAllow(a)), ...values["allow-private"].map((a) => parseAllow(a, true))];
  // Each token is read once, here: FILE may be a process substitution, <(…), so no token need sit on disk. The runner checks them.
  // Neither error repeats what was given: a token passed by mistake in place of FILE would be printed back.
  const tokens = new Map<string, string>();
  for (const pair of values["intranet-token"]) {
    const [, name = "", file = ""] = /^([a-z][a-z0-9-]{0,30})=(.+)$/s.exec(pair) ?? [];
    if (!name || tokens.has(name)) return { error: "--intranet-token needs NAME=FILE, an endpoint's name and a file, once per endpoint" };
    try {
      tokens.set(name, fs.readFileSync(file, "utf8").trim());
    } catch {
      return { error: `--intranet-token ${name}: its FILE can't be read (give a file or <(command), never the token itself)` };
    }
  }
  // The agent's own subscription, unless the caller names the billing (the command adapter has none of its own).
  const billing = values.billing.length ? values.billing : model && agent.provider ? [`subscription:${agent.provider}`] : [];
  return {
    repo: repo ?? null,
    prompt: isCommand ? "" : (values.prompt ?? fs.readFileSync(values["prompt-file"] ?? "", "utf8")),
    agent: agent.name,
    model,
    models: model ? [model, ...values["grant-model"]] : [],
    operations: values.operation,
    billing,
    tools: values.tool,
    allow,
    image: values.image ?? IMAGES.agent,
    toolsImage: values["tools-image"] ?? null,
    tripwireImage: values["tripwire-image"],
    gateway: settings.gateway,
    release: settings.release,
    timeoutSeconds: Number(values.timeout),
    ...(budgetText === undefined ? {} : { maxModelRequests: Number(budgetText) }),
    key: key ?? null,
    ...(values["replay-only"] ? { replayOnly: true } : {}),
    ...(values["enable-unqualified"] ? { enableUnqualified: true } : {}),
    ...(values["credit-fallback"] ? { creditFallback: true } : {}),
    out,
    ...(tokens.size ? { intranet: tokens } : {}),
    ...(isCommand && argv ? { command: { argv, inputs } } : {}),
    ...(agent.name === "fake"
      ? { fake: { allowed: allow[0] ? `${allow[0].host}:${allow[0].port}` : "", denied: values["fake-denied"], direct: values["fake-direct"], ...(values["fake-intranet"] ? { intranet: values["fake-intranet"] } : {}) } }
      : {}),
  };
}

async function run(args: readonly string[], ctx: Context): Promise<number> {
  const spec = runSpec(args);
  if ("error" in spec) return spec.error ? usageError(ctx, spec.error) : usage(ctx);
  const { out } = spec;
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error("cancelled"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    let record;
    try {
      record = await runOnce(spec, processRunDeps(kubectl(), (text) => ctx.io.err(`${text}\n`), abort.signal));
    } catch (error) {
      // A receipt that refuses the run: claimed with no record (unknown), or claimed for another request.
      if (!(error instanceof ReceiptError)) throw error;
      if (ctx.json) ctx.io.out(`${JSON.stringify(errorEnvelope(error.code, error.message), null, 2)}\n`);
      else ctx.io.err(`blacksand: ${error.message}\n`);
      return EXIT.refused;
    }
    const passed = record.run.complete && record.agent.exit_status === 0 && record.cleanup.status === "verified-absent";
    if (ctx.json) ctx.io.out(`${JSON.stringify(record, null, 2)}\n`);
    else {
      // A run/1 record (an earlier version's receipt, answered for its key) prints its status only.
      const v2 = record.schema === "blacksand.run/2" ? record : null;
      ctx.io.out(
        [
          `run ${record.run.id}: ${record.run.status}${record.run.complete ? "" : " (incomplete)"}${record.run.error ? `: ${record.run.error}` : ""}`,
          `agent ${record.agent.name} exited ${record.agent.exit_status ?? "-"}${v2 ? `; ${v2.command ? `files: ${v2.result.files?.length ?? 0}` : `patch: ${v2.result.patch_files ?? 0} files`}` : ""}`,
          ...(v2 ? [`gateway: run ${v2.gateway.run}, ${v2.gateway.rows ?? 0} receipt lines; model calls: ${v2.egress.model_calls.length}, tunnels: ${v2.egress.tunnels.length}, refusals: ${Object.values(v2.egress.denied).reduce((a, b) => a + b, 0)}`] : []),
          `cleanup: ${record.cleanup.status}${record.cleanup.remaining.length ? ` (${record.cleanup.remaining.join(", ")})` : ""}`,
          `record: ${out}/record.json`,
          "",
        ].join("\n"),
      );
    }
    return passed ? EXIT.ok : EXIT.refused;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

async function status(args: readonly string[], ctx: Context): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { key: { type: "string" }, receipts: { type: "string" } } });
  if (values.key === undefined) return usage(ctx);
  const answer = await receiptStatus(values.receipts ?? receiptsRoot(), values.key, kubectl(), Date.now());
  if (ctx.json) ctx.io.out(`${JSON.stringify(answer, null, 2)}\n`);
  else {
    const a = answer.authority;
    ctx.io.out(
      [
        `key ${JSON.stringify(answer.key)}: ${answer.state}${answer.record ? ` (run ${answer.record.run.id}: ${answer.record.run.status})` : ""}`,
        `receipt: ${answer.receipt}`,
        ...(answer.state === "claimed" ? ["no record: the run's outcome is unknown; it won't be launched again under this key"] : []),
        ...(answer.state === "claimed" && !answer.claim ? ["no claim details: its runner stopped before writing them, before it touched the cluster"] : []),
        ...(a ? [`deadline ${a.deadline} (${a.past_deadline ? "passed" : "not yet"}); objects left: ${a.objects ? a.objects.length + (a.foreign?.length ?? 0) || "none" : `unknown (${a.error})`} (facts, not proof the run can no longer act)`] : []),
        "",
      ].join("\n"),
    );
  }
  return EXIT.ok;
}

export const k8s: Command = {
  name: "k8s",
  summary: "run coding agents in per-run Kubernetes sandboxes (agent-sandbox, gVisor, egress only through the gateway)",
  usage: USAGE,
  async run(args, ctx) {
    const [verb, ...rest] = args;
    if (verb === "node-setup") return rest.length ? usage(ctx) : (ctx.io.out(nodeSetupScript()), EXIT.ok);
    if (verb === "eks-nodegroups") {
      const { values: v } = parseArgs({ args: [...rest], options: { cluster: { type: "string" }, region: { type: "string" }, "proxy-subnet": { type: "string" }, "node-subnet": { type: "string" } } });
      if (!v.cluster || !v.region || !v["proxy-subnet"] || !v["node-subnet"]) return usage(ctx);
      const proxy = await describeSubnet(v.region, v["proxy-subnet"]);
      const node = await describeSubnet(v.region, v["node-subnet"]);
      ctx.io.out(eksNodegroups(v.cluster, v.region, proxy, node));
      return EXIT.ok;
    }
    if (verb === "eks-label") {
      const cidr = proxyCidr(rest);
      return cidr ? (ctx.io.out(`${(await eksLabel(kubectl(), cidr)).join("\n")}\n`), EXIT.ok) : usage(ctx);
    }
    if (verb === "setup") return setup(rest, ctx);
    if (verb === "gateway-install") return gatewayInstall(rest, ctx);
    if (verb === "run") return run(rest, ctx);
    if (verb === "status") return status(rest, ctx);
    ctx.io.err(`usage:\n${USAGE}\n`);
    return EXIT.usage;
  },
};
