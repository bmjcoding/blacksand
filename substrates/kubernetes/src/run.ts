// Per-run mode: one task in a fresh Sandbox, start to finish, through the
// installation's one gateway.
//
//   [claim] -> preflight (reconcile, floor, policies, the gateway Pod: ready,
//   in range, its pinned image; its StatefulSet as the installer renders it)
//   -> bundle (outside) -> PUT (admit) -> renewal
//   loop -> Sandbox (tripwire) -> clone -> agent -> freeze -> export
//   -> stop renewal -> DELETE (close) -> the frozen receipt, all its pages,
//   verified -> teardown (always) -> patch (outside) -> record
//
// Control is reached at the gateway Pod's own address (settings `pod`): the
// one the preflight checked, and for the close and the receipt the one Ready
// Pod then, so a replacement mid-run still closes the run and returns its
// receipt. The certificate, verified for the fixed name, says who answered.
//
// The command adapter runs the same way without a repository: no bundle or
// clone, its argv run in /workspace with its input files read-only there, and
// the files it wrote collected outside instead of a patch. Under a caller's key,
// the output directory is the key's durable receipt (receipt.ts).
//
// The sandbox holds one random run key and nothing else secret. The runner
// signs the run's authority (a short-lived Ed25519 JWT naming its grants) and
// gives it to the gateway over the private control plane, with the key's
// digest; the gateway holds the owner's grants and acts only for an admitted
// run. The runner never signals the gateway to seal one run, and the gateway is
// never a run's object: teardown deletes only what the run created, by UID.
//
// Every object a run creates carries its run label and deadline, so a run
// whose runner was lost is deleted by the next `setup` or `run`. Teardown runs
// whatever happened before it, cancellation included, and its result is
// recorded separately from the run's.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAsset, isSea } from "node:sea";

import { blacksandInfo } from "../../../src/core/envelope.ts";
import { createEd25519Authority, runIdDeadline, runKeySha256, type RunGrants, type RunLimits } from "../../../services/gateway/src/ed25519-jwt.ts";
import { profileSha256 } from "../../../services/gateway/src/qualify.ts";
import { agentEnv, agentNamed, gatewayBase, intranetUrl, launchProfile, type AgentName, type GatewayAddress } from "./agents.ts";
import { collectFiles, collectPatch } from "./collect.ts";
import { close, controlClient as httpsControl, pinDigest, readPrivate, receiptLines, receiptProblems, renewLoop, settingsProblems, summarize, type ControlClient, type GatewayReceipt, type GatewaySettings, type Renewal } from "./gateway.ts";
import { admitRetrying, runSession } from "../../../services/gateway/src/run-client.ts";
import { getJson, must, type Kubectl, type KubectlOptions, type KubectlResult } from "./kubectl.ts";
import { census, deleteObjects, reconcile } from "./lifecycle.ts";
import { COMMAND_INPUTS, GATEWAY, LABEL, NS, POLICY_NAMES, PROXY_CIDR, assertPinned, gatewayDrift, list, requiredFloor, runNames, sandboxObjects, sandboxPolicy, type LiveGatewaySet } from "./manifests.ts";
import { EGRESS_ID, EKS, FLOOR, FLOOR_ID, inSubnet, rangeProblems, type NodeJson } from "./node.ts";
import { assertModel, canonical, checkToken, jwtClaims, PORTS, sha256, type EgressGrant } from "./policy.ts";
import { answerFromReceipt, CLAIM_SCHEMA, publishDurable, replayReceipt, takeClaim, writeDurable } from "./receipt.ts";
import { recordProblems, RUN_SCHEMA, type Artifact, type RunRecord, type StoredRecord } from "./record.ts";
import { launchProblems, type Release } from "./release.ts";

const SANDBOX_DIR = new URL("../sandbox/", import.meta.url);
/** A file from sandbox/: on disk beside this module, or, in a single binary, the copy scripts/build-sea.ts embedded as `sandbox/NAME`. */
export const sandboxFile = (name: string) => (isSea() ? getAsset(`sandbox/${name}`, "utf8") : fs.readFileSync(new URL(name, SANDBOX_DIR), "utf8"));

/** What the command adapter runs: an argument list (never a shell line) and its input files by relative path. */
export interface CommandSpec {
  argv: string[];
  inputs: Record<string, Buffer>;
}

export interface RunSpec {
  /** A local git repository (its committed HEAD) or an https URL, cloned here, outside the sandbox; null for a command. */
  repo: string | null;
  /** The agent's prompt; "" for a command. */
  prompt: string;
  agent: AgentName;
  /** Null only for a command with no model grant. */
  model: string | null;
  /** The models the run may name (the grant's allowedModels); the agent's model is always among them. */
  models: string[];
  /** The gateway policy's operation (route) IDs the run may call; needed with any model. */
  operations: string[];
  /** The billing class per provider, `subscription:<provider>` or `credit:anthropic`. */
  billing: string[];
  /** MCP tools the run may call, by the gateway policy's names. */
  tools: string[];
  /** CONNECT destinations: exact host and port. */
  allow: EgressGrant[];
  image: string;
  /** An image holding the agent's binaries, mounted read-only; null when the agent image has them. */
  toolsImage: string | null;
  /** The tripwire's image (node), pinned: it runs before the agent, with no grant. */
  tripwireImage: string;
  gateway: GatewaySettings;
  /** The verified release (release.ts): the gateway's pins, the installation CA, and each model client's images and launch profile. */
  release: Release;
  timeoutSeconds: number;
  /** A lower model-call limit for the run (the token's `limits.modelCalls`); the issuer's ceiling when not given. */
  maxModelRequests?: number;
  /** Time the run may take beyond the agent's own (start, clone, collect) before everything of it expires. */
  slackSeconds?: number;
  /** The caller's own id for the run, recorded as given. With a key, `out` is its receipt (receiptDir): claimed with one mkdir, and a claim already there is answered from, never run again. */
  key: string | null;
  /** Execution control only: read a matching receipt without claiming or touching the cluster. */
  replayOnly?: boolean;
  /** Execution control only: run an adapter the owner's qualification hasn't proven (muse, agy). The record names it. */
  enableUnqualified?: boolean;
  /** Directory for the record and artifacts: with a key, receiptDir(root, key); without one, a directory that doesn't exist yet. */
  out: string;
  /** For the command adapter. */
  command?: CommandSpec;
  /**
   * Ask for the gateway's internal credit fallback (the token's `creditFallback`): off unless given. The gateway still uses it
   * only where its signed policy enables it, for owner qualification (§9) first.
   */
  creditFallback?: boolean;
  /** The user's token for each intranet endpoint the run may call as the user, by the gateway policy's endpoint name. Sent only to the gateway. */
  intranet?: Map<string, string>;
  /** For the fake agent: where its allowed, denied and direct calls go, and an intranet `endpoint/path` the gateway's table allows. */
  fake?: { allowed: string; denied: string; direct: string[]; intranet?: string };
}

export interface RunDeps {
  kubectl: Kubectl;
  now(): number;
  randomHex(bytes: number): string;
  /** The repository's HEAD as a git bundle. */
  bundle(repo: string): Promise<{ data: Buffer; head: string }>;
  progress(text: string): void;
  /** Waits between polls (tests pass one that doesn't). */
  sleep(ms: number): Promise<void>;
  signal?: AbortSignal;
  /** Called after the agent's step and before the freeze, with an exec into the sandbox (tests look around). */
  inspect?(exec: (args: readonly string[], options?: KubectlOptions) => Promise<KubectlResult>): Promise<void>;
  /** The control client over the gateway Pod's current address (gateway.ts controlClient; tests route it to a fake gateway). */
  control?(settings: GatewaySettings, address: () => string | null): ControlClient;
}

export const processRunDeps = (kubectl: Kubectl, progress: (text: string) => void, signal?: AbortSignal): RunDeps => ({
  kubectl,
  now: () => Date.now(),
  randomHex: (bytes) => randomBytes(bytes).toString("hex"),
  bundle: hostBundle,
  progress,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ...(signal ? { signal } : {}),
});

const isUrl = (repo: string) => /^https:\/\//.test(repo);

function git(args: string[]): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("error", reject);
    child.on("close", (status) => (status === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git: ${err.trim().slice(0, 300)}`))));
  });
}

/** The repository's HEAD as a bundle, and the commit it holds. A URL is cloned bare first (no checkout, so no filters or hooks run). */
export async function hostBundle(repo: string): Promise<{ data: Buffer; head: string }> {
  let dir = repo;
  let tmp: string | null = null;
  try {
    if (isUrl(repo)) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-clone-"));
      dir = path.join(tmp, "repo.git");
      await git(["clone", "--quiet", "--bare", "--no-tags", "--", repo, dir]);
    }
    const head = (await git(["-C", dir, "rev-parse", "--verify", "HEAD^{commit}"])).toString().trim();
    return { data: await git(["-C", dir, "bundle", "create", "--quiet", "-", "HEAD"]), head };
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

function hashFile(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    for (let n; (n = fs.readSync(fd, chunk)) > 0; ) hash.update(chunk.subarray(0, n));
    fs.fsyncSync(fd); // on disk before the record that names it
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}
const STEPS = "/run/blacksand/inputs/steps.sh";
/** A command's limits: what fits in its inputs ConfigMap (1 MiB in all) with room for the rest. */
const MAX_ARGV_BYTES = 64 * 1024;
const MAX_INPUT_BYTES = 768 * 1024;
const MAX_INPUT_FILES = 1000;
/** An input path: relative, plain segments, none starting with a dot. */
const INPUT_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/;
const READY_TIMEOUT_S = 300;
const EXPORT_MAX = 1024 * 1024 * 1024;

interface PodJson {
  metadata: { uid: string; ownerReferences?: { uid: string; kind: string }[] };
  spec: { nodeName?: string };
  status: { podIPs?: { ip: string }[]; containerStatuses?: { imageID?: string; state?: { terminated?: unknown } }[]; conditions?: { type: string; status: string }[] };
}

const resolvedImage = (pod: PodJson) => pod.status.containerStatuses?.[0]?.imageID ?? null;
const digestOf = (image: string | null) => /@(sha256:[0-9a-f]{64})$/.exec(image ?? "")?.[1] ?? null;
const sameDigest = (resolved: string | null, pinned: string) => digestOf(resolved) !== null && digestOf(resolved) === digestOf(pinned);
const ipv4 = (pod: PodJson) => pod.status.podIPs?.map((p) => p.ip).find((ip) => !ip.includes(":")) ?? null;
const isReady = (pod: PodJson) => !!pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True");
const listGateway = async (kubectl: Kubectl) => (await getJson<{ items: PodJson[] }>(kubectl, ["get", "pods", "-n", NS.egress, "-l", `${LABEL.role}=${GATEWAY.role}`])).items;

/**
 * After the run, where to close it: the one Ready gateway Pod (its IPv4 and UID), waited for (as long as a sandbox may take to
 * be Ready) while a replacement starts, or null. A lookup that fails is retried; it never throws.
 */
async function currentGatewayPod(kubectl: Kubectl, sleep: (ms: number) => Promise<void>): Promise<{ ip: string; uid: string } | null> {
  for (let i = 0; i < READY_TIMEOUT_S; i++) {
    const [pod, other] = await listGateway(kubectl).catch(() => []);
    const ip = pod && !other && isReady(pod) ? ipv4(pod) : null;
    if (ip) return { ip, uid: pod!.metadata.uid };
    await sleep(1000);
  }
  return null;
}

/** The highest model-call limit a run may ask for. */
export const MAX_MODEL_REQUESTS = 100_000;
/** The gateway refuses a PUT body over 64 KiB: this leaves room for the token (≤ 8 KiB) and the fields around it. */
const MAX_DELEGATION_BYTES = 48 * 1024;

function checkCommand(spec: RunSpec): void {
  const command = spec.command;
  if (!command || spec.repo !== null || spec.prompt !== "") throw new Error("the command adapter takes an argv and input files, not a repository or a prompt");
  if (!command.argv.length || command.argv.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("a command needs an argv: one or more arguments, none with a NUL");
  if (Buffer.byteLength(command.argv.join("")) > MAX_ARGV_BYTES) throw new Error(`a command's argv is over ${MAX_ARGV_BYTES} bytes`);
  const names = Object.keys(command.inputs);
  if (names.length > MAX_INPUT_FILES) throw new Error(`a command takes at most ${MAX_INPUT_FILES} input files`);
  if (Object.values(command.inputs).reduce((n, data) => n + data.length, 0) > MAX_INPUT_BYTES) throw new Error(`a command's input files are over ${MAX_INPUT_BYTES} bytes in all`);
  for (const name of names) {
    if (name.length > 255 || !name.split("/").every((part) => INPUT_SEGMENT.test(part))) throw new Error(`input ${JSON.stringify(name)}: a relative path of plain segments, none starting with a dot`);
    if (names.some((other) => other.startsWith(`${name}/`))) throw new Error(`input ${JSON.stringify(name)} is both a file and a directory`);
  }
}

/** Checks a spec before anything is created; throws saying what's wrong. */
/**
 * The operations a run's grant names: the ones it asks for plus every operation the release qualified for its agent, so a
 * client's side calls (Codex's models list, Grok's, Muse's and agy's) are granted with its model call. The gateway still
 * narrows the grant to the issuer's ceiling at admission.
 */
export function grantedOperations(spec: RunSpec): string[] {
  const mapped = Object.entries(spec.release?.operations ?? {}).filter(([, agent]) => agent === spec.agent).map(([op]) => op);
  return [...new Set([...spec.operations, ...mapped])].sort();
}

export function checkSpec(spec: RunSpec): void {
  const agent = agentNamed(spec.agent);
  if (!agent.qualified && !spec.enableUnqualified) throw new Error(`agent ${agent.name} isn't qualified for use: it's disabled unless the run enables unqualified adapters explicitly`);
  if (agent.name === "command") checkCommand(spec);
  else if (spec.command || spec.repo === null) throw new Error(`agent ${agent.name} takes a repository and a prompt, not a command`);
  const problems = settingsProblems(spec.gateway);
  if (problems.length) throw new Error(`the gateway settings: ${problems.join("; ")}`);
  spec.models.forEach(assertModel);
  if (agent.provider || spec.models.length) {
    if (spec.model === null) throw new Error(`agent ${agent.name} needs a model`);
    assertModel(spec.model);
    if (!spec.models.includes(spec.model)) throw new Error(`the agent's model ${spec.model} must be among the granted models`);
    if (!grantedOperations(spec).length || !spec.billing.length) throw new Error(`a run with a model needs the gateway operations it calls and a billing class (--operation, --billing)`);
  } else if (spec.model !== null) throw new Error("a command with no granted model can't name one");
  for (const id of [...spec.operations, ...spec.tools]) if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(id)) throw new Error(`${JSON.stringify(id)} isn't an operation or tool name`);
  for (const b of spec.billing) if (!/^(subscription:(anthropic|openai|grok|meta|antigravity)|credit:anthropic)$/.test(b)) throw new Error(`billing ${JSON.stringify(b)} isn't subscription:<provider> or credit:anthropic`);
  assertPinned(spec.image);
  assertPinned(spec.tripwireImage);
  if (spec.toolsImage) assertPinned(spec.toolsImage);
  if (!Number.isInteger(spec.timeoutSeconds) || spec.timeoutSeconds < 10 || spec.timeoutSeconds > 24 * 3600) throw new Error("timeout must be 10 s to 24 h");
  const budget = spec.maxModelRequests;
  if (budget !== undefined && (!Number.isInteger(budget) || budget < 1 || budget > MAX_MODEL_REQUESTS)) throw new Error(`the model request budget must be 1 to ${MAX_MODEL_REQUESTS}`);
  if (spec.key !== null && path.basename(spec.out) !== sha256(spec.key)) throw new Error("with a key, the output directory is the key's receipt: receiptDir(root, key)");
  if (spec.key === null && fs.existsSync(spec.out)) throw new Error(`${spec.out} already exists: give each run a new --out`);
  const delegations = [...(spec.intranet ?? new Map<string, string>())].reduce((n, [name, token]) => n + name.length + token.length + 8, 0);
  if (delegations > MAX_DELEGATION_BYTES) throw new Error(`the intranet tokens are over ${MAX_DELEGATION_BYTES} bytes in all, more than the gateway takes in one admission`);
  if (spec.repo === null) return;
  if (isUrl(spec.repo)) {
    const url = new URL(spec.repo);
    if (url.username || url.password) throw new Error("the repository URL can't carry credentials");
  } else if (!fs.existsSync(spec.repo)) throw new Error(`no repository at ${spec.repo}`);
}

/**
 * The digest of everything that decides what a run does: the whole spec but its output directory, key and execution
 * controls, with the prompt and input files by digest, the gateway it uses by identity, pin and policy (never its key or
 * bearer files), the agent's launch profile (its script and settings) and the grants it asks for. (A local repository counts
 * by its path: the record's source.base says which commit it was.) Intranet tokens count by their user, issuer and subject:
 * fresh tokens for the same user match, and no token byte counts.
 */
export function requestDigest(spec: RunSpec): string {
  const { out: _out, key: _key, replayOnly: _replayOnly, enableUnqualified: _enable, release: _release, prompt, command, intranet, gateway, ...rest } = spec;
  const agent = agentNamed(spec.agent);
  const endpoints = [...(intranet ?? new Map<string, string>())].sort(([a], [b]) => a.localeCompare(b)).map(([name, token]) => {
    const principal = jwtClaims(token);
    if (spec.key !== null && (!principal || typeof principal.iss !== "string" || !principal.iss || typeof principal.sub !== "string" || !principal.sub)) {
      throw new Error(`intranet endpoint ${name} needs non-empty JWT iss and sub strings for a keyed run`);
    }
    // Identity strings are opaque: the record's printable-ASCII filter must not collapse distinct users here.
    return { name, principal: { iss: principal?.iss, sub: principal?.sub } };
  });
  const request = {
    ...rest,
    // What the grant names, the release's operations for this agent included (the release itself counts by its pins below).
    operations: grantedOperations(spec),
    gateway: { issuer: gateway.issuer, prefix: gateway.prefix, audience: gateway.audience, name: gateway.name, ports: gateway.ports, image: gateway.image, policySha256: gateway.policySha256 },
    // The launch profile as the gateway's qualification evidence names it: the adapter's env and files, as a template.
    profile_sha256: profileSha256(launchProfile(agent)),
    maxModelRequests: spec.maxModelRequests ?? null,
    slackSeconds: spec.slackSeconds ?? 300,
    prompt_sha256: sha256(prompt),
    command: command ? { argv: command.argv, inputs: Object.fromEntries(Object.entries(command.inputs).map(([name, data]) => [name, sha256(data)])) } : null,
    intranet: endpoints,
  };
  return sha256(canonical(JSON.parse(JSON.stringify(request))));
}

type Listed = { items: { metadata: { name: string; labels?: Record<string, string> }; spec?: unknown }[] };

export { reconcile };

/** The grant a run asks for, as the token carries it: every list sorted, so equal requests sign equal grants. */
export function runGrants(spec: RunSpec): RunGrants {
  const sorted = (items: readonly string[]) => [...new Set(items)].sort();
  return {
    allowedTools: sorted(spec.tools),
    allowedModels: sorted(spec.models),
    billing: sorted(spec.billing),
    operations: grantedOperations(spec),
    egress: [...spec.allow].sort((a, b) => `${a.host}:${a.port}`.localeCompare(`${b.host}:${b.port}`)),
    intranet: sorted([...(spec.intranet?.keys() ?? [])]),
    creditFallback: spec.creditFallback === true,
    // No Git repositories until the run spec names them (addendum §4 Git): an empty map grants none.
    repos: {},
  };
}

export async function runOnce(spec: RunSpec, deps: RunDeps): Promise<StoredRecord> {
  checkSpec(spec);
  if (spec.replayOnly) {
    if (spec.key === null) throw new Error("replay-only needs a run key");
    return replayReceipt(spec.out, spec.key, requestDigest(spec));
  }
  const agent = agentNamed(spec.agent);
  const command = spec.command ?? null;
  const settings = spec.gateway;
  const names = runNames(deps.randomHex(6));
  // The sandbox's one secret: 32 random bytes as 64 hex digits. The gateway is told only its digest.
  const runKey = deps.randomHex(32);
  const startedMs = deps.now();
  const lifetime = spec.timeoutSeconds + (spec.slackSeconds ?? 300);
  const deadlineMs = startedMs + lifetime * 1000;
  const deadline = Math.ceil(deadlineMs / 1000);
  // The gateway's IDs: the deadline is part of the run ID, so it can't be reused after it, and both carry the issuer's prefix.
  const gatewayRun = `${settings.prefix}${deadline}.${deps.randomHex(16)}`;
  const session = `${settings.prefix}s${deps.randomHex(16)}`;
  if (runIdDeadline(gatewayRun, settings.prefix) !== deadline) throw new Error("the run ID can't carry its deadline: the prefix is too long");
  const tokens = spec.intranet ?? new Map<string, string>();
  const delegation = [...tokens].sort(([a], [b]) => a.localeCompare(b)).map(([name, token]) => checkToken(name, token, startedMs, deadlineMs));
  const request = requestDigest(spec);
  const grants = runGrants(spec);
  const limits: Partial<RunLimits> = spec.maxModelRequests === undefined ? {} : { modelCalls: spec.maxModelRequests };
  // The runner-only files, read before the claim: a missing or readable-by-others key or bearer stops the run untouched.
  const authority = createEd25519Authority({ issuer: settings.issuer, audience: settings.audience, privateKeyPem: readPrivate(settings.signingKeyFile, "signing key").toString("utf8") });
  /** The gateway Pod's address the control client dials: the checked one, then, for the close, the one Ready then. */
  let controlIp: string | null = null;
  const client: ControlClient = (deps.control ?? httpsControl)(settings, () => controlIp);
  const caBytes = fs.readFileSync(settings.trustedRootsFile);
  const caPem = caBytes.toString("utf8");
  if (!caPem.includes("-----BEGIN CERTIFICATE-----")) throw new Error("the trusted roots file holds no PEM certificate");
  // The release's pins, before the claim: another gateway, CA, client image, tools image or launch profile never launches, and
  // no requested operation the release qualified for another client does.
  const mismatch = launchProblems(spec.release, {
    agent: agent.name, provider: agent.provider !== null, operations: grantedOperations(spec), image: spec.image, toolsImage: spec.toolsImage, profileSha256: profileSha256(launchProfile(agent)),
    gatewayImage: settings.image, policySha256: settings.policySha256, ca: caBytes,
  });
  if (mismatch.length) throw new Error(`the run isn't the verified release's: ${mismatch.join("; ")}`);
  // Signing, the full PUT, its verified ACK (both pins, every admission and renewal) and the close: run-client.ts, shared with
  // the local signer. Each PUT signs a higher iat and new jti; one that got no answer is re-sent byte for byte while valid.
  const control = runSession({
    client,
    authority,
    binding: { runId: gatewayRun, sessionId: session, deadline, subject: names.id, grants, ...(spec.maxModelRequests === undefined ? {} : { limits }), runKeySha256: runKeySha256(runKey), delegations: Object.fromEntries(tokens) },
    pins: { policySha256: settings.policySha256, imageDigest: pinDigest(settings.image) ?? "" },
    now: deps.now,
  });

  const own = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, own.signal]) : own.signal;
  const k = (args: readonly string[], options: KubectlOptions = {}) => deps.kubectl(args, { signal, ...options });
  const kMust = (args: readonly string[], options: KubectlOptions = {}) => must(k, args, options);
  const kJson = <T>(args: readonly string[]) => getJson<T>(k, args);
  const exec = (args: readonly string[], options: KubectlOptions = {}) => k(["exec", "-i", "-n", NS.runs, names.sandbox, "-c", "agent", "--", ...args], options);
  const step = async (name: string, options: KubectlOptions = {}) => {
    const result = await exec(["sh", STEPS, name], options);
    if (result.status !== 0) throw new Error(`step ${name} failed (${result.status ?? result.killed ?? "killed"}): ${result.stderr.trim().slice(0, 500)}`);
    return result.stdout;
  };

  const files = new Map<string, Buffer>();
  const inputs: Record<string, string> = { "steps.sh": sandboxFile("steps.sh"), "agent.sh": agent.script, "gateway-ca.pem": caPem };
  if (command) Object.assign(inputs, { argc: String(command.argv.length) }, Object.fromEntries(command.argv.map((arg, i) => [`argv.${i}`, arg])));
  else inputs.prompt = spec.prompt;
  const r: RunRecord = {
    schema: RUN_SCHEMA,
    blacksand: blacksandInfo(),
    run: { id: names.id, key: spec.key, request_sha256: request, status: "failed", complete: false, error: null },
    substrate: { kind: "kubernetes", adapter: "substrate-k8s", mode: "per-run" },
    times: { started: iso(startedMs), sandbox_ready: null, agent_started: null, agent_ended: null, ended: "", deadline: iso(deadlineMs) },
    cluster: { server_version: null, node: { name: null, os_image: null, kernel: null, container_runtime: null, architecture: null } },
    sandbox: {
      namespace: NS.runs,
      name: names.sandbox,
      uid: null,
      pod_uid: null,
      runtime_class: FLOOR.runtimes.sandbox,
      runtime_handler: null,
      observed: { uid: null, kernel: null, dmesg: null },
      controller_image: null,
      floor: { node_label: null, canary: null, canary_reached: null },
      left_running: null,
    },
    image: { requested: spec.image, resolved: null, matches: false, tools: spec.toolsImage },
    gateway: { issuer: settings.issuer, run: gatewayRun, session, image: settings.image, image_digest: null, pod_uid: null, pod_ip: null, policy_sha256: null, first_seq: null, last_seq: null, rows: null, digest: null, head_at_end: null, renewals: 0, problems: [] },
    policy: { grants, limits, effective_sha256: null, inputs_sha256: "" },
    source: { repo: spec.repo, kind: spec.repo === null ? "none" : isUrl(spec.repo) ? "url" : "local", base: null },
    agent: { name: agent.name, model: spec.model, provider: agent.provider, qualified: agent.qualified, settings: { ...agent.settings }, profile_sha256: profileSha256(launchProfile(agent), [runKey, ...tokens.values()]), exit_status: null, env_names: [] },
    command: command ? { argv_sha256: sha256(JSON.stringify(command.argv)), argc: command.argv.length, inputs: Object.fromEntries(Object.keys(command.inputs).sort().map((name) => [name, sha256(command.inputs[name] as Buffer)])) } : null,
    delegation,
    egress: { model_calls: [], intranet_calls: [], tunnels: [], tool_calls: [], other_calls: [], denied: {} },
    result: { patch: null, patch_files: null, ignored_files: null, skipped_entries: null, files: null },
    artifacts: [],
    cleanup: { status: "not-run", remaining: [], foreign: [] },
  };

  if (spec.key !== null) {
    // The receipt: one mkdir decides which runner process owns the key; the claim is on disk before the cluster or the gateway is touched.
    const claim = { schema: CLAIM_SCHEMA, key: spec.key, request_sha256: request, run_id: names.id, claimed_at: iso(startedMs), deadline: iso(deadlineMs), gateway: { issuer: settings.issuer, run: gatewayRun, session } } as const;
    if (!takeClaim(spec.out, claim)) {
      const prior = answerFromReceipt(spec.out, spec.key, request);
      deps.progress(`key ${spec.key}: already completed as run ${prior.run.id}; not launched again`);
      return prior;
    }
  } else fs.mkdirSync(spec.out, { recursive: true, mode: 0o700 });
  const exportFile = path.join(spec.out, "workspace.tar");
  let bundle: { data: Buffer; head: string } | null = null;
  let exported = false;
  let created = false;
  let sandboxUp = false;
  let putSent = false;
  let renewal: Renewal | null = null;
  /** Why the run was cut short by the runner itself (renewal ended: a refusal, the gateway moved, the deadline), if it was. */
  let interrupted: string | null = null;
  try {
    // Preflight: what the cluster says it is, before anything is created.
    const version = await kJson<{ serverVersion?: { gitVersion?: string } }>(["version"]);
    r.cluster.server_version = version.serverVersion?.gitVersion ?? null;
    const cleared = await reconcile(k, deps.now());
    if (cleared.deleted.length) deps.progress(`deleted ${cleared.deleted.length} expired run(s): ${cleared.deleted.join(", ")}`);
    for (const object of cleared.foreign) deps.progress(`left alone, not created by blacksand: ${object}`);
    // The floor: both RuntimeClasses must schedule only onto nodes labelled with this floor (k3s's, or EKS's), and such nodes must exist.
    const [sandboxClass, proxyClass] = [await kJson<object>(["get", "runtimeclass", FLOOR.runtimes.sandbox]), await kJson<object>(["get", "runtimeclass", FLOOR.runtimes.proxy])];
    const floor = requiredFloor(sandboxClass, proxyClass);
    if (!floor) throw new Error(`the RuntimeClasses don't require egress floor ${FLOOR_ID}, or an EKS floor: run blacksand k8s setup`);
    r.sandbox.runtime_handler = FLOOR.runtimes.sandbox;
    for (const selector of floor.nodes) {
      const floorNodes = await kJson<{ items: unknown[] }>(["get", "nodes", "-l", selector]);
      if (!floorNodes.items.length) throw new Error(`no node has egress floor ${selector}: install it with blacksand k8s node-setup, or on EKS label it with blacksand k8s eks-label`);
    }
    // On EKS the floor admits the proxy range whole (the egress node group's subnet), on the floor's ports, so it must hold
    // only the egress nodes, and they only the gateway and the cluster's own daemons (networking, and the CSI node plugin the
    // state volume needs), none declaring a floor port. Checked by where a Pod runs, not only by its address: a Pod still
    // starting has none yet, and a host-network one has its node's. This is a check at the run's start, not admission control:
    // the egress pool is kept to these by its taint and by whoever runs the cluster, and a process's undeclared ports aren't seen.
    const eksRange = (sandboxClass as { metadata?: { annotations?: Record<string, string> } }).metadata?.annotations?.[PROXY_CIDR] ?? null;
    const gatewayRange = eksRange ?? FLOOR.proxyRange;
    if (eksRange) {
      const nodes = await kJson<{ items: NodeJson[] }>(["get", "nodes"]);
      const egress = (node: NodeJson) => node.metadata.labels?.[EKS.label.pool] === EGRESS_ID;
      const egressNodes = new Set(nodes.items.filter(egress).map((node) => node.metadata.name));
      type Ports = { ports?: { containerPort?: number; hostPort?: number }[] }[];
      type PodState = {
        metadata: { namespace: string; name: string; labels?: Record<string, string>; ownerReferences?: { kind: string; name: string }[] };
        spec: { nodeName?: string; hostNetwork?: boolean; containers?: Ports; initContainers?: Ports };
        status: { podIPs?: { ip: string }[] };
      };
      const pods = await kJson<{ items: PodState[] }>(["get", "pods", "--all-namespaces"]);
      const floorPorts: number[] = [PORTS.model, PORTS.connect];
      const declares = (p: PodState) => [...(p.spec.containers ?? []), ...(p.spec.initContainers ?? [])].flatMap((c) => c.ports ?? []).some((q) => floorPorts.includes(q.containerPort ?? 0) || floorPorts.includes(q.hostPort ?? 0));
      const daemon = (p: PodState) => {
        const owner = p.metadata.ownerReferences?.find((o) => o.kind === "DaemonSet")?.name ?? "";
        const expected = (EKS.daemons as Record<string, { hostNetwork: boolean }>)[owner];
        return p.metadata.namespace === "kube-system" && Object.hasOwn(EKS.daemons, owner) && (p.spec.hostNetwork === true) === expected?.hostNetwork && !declares(p);
      };
      const allowed = (p: PodState) => (p.metadata.namespace === NS.egress && [GATEWAY.role, GATEWAY.initRole].includes(p.metadata.labels?.[LABEL.role] as never)) || daemon(p);
      const there = (p: PodState) => egressNodes.has(p.spec.nodeName ?? "") || !!p.status.podIPs?.some(({ ip }) => inSubnet(ip, eksRange));
      const problems = [
        ...rangeProblems(nodes.items, eksRange, egress),
        ...pods.items.filter((p) => there(p) && !allowed(p)).map((p) => `Pod ${p.metadata.namespace}/${p.metadata.name} is on an egress node or in the proxy range, and is neither the gateway nor one of the cluster's own daemons on their own ports`),
      ];
      if (problems.length) throw new Error(`the sandbox floor admits the proxy range ${eksRange} on the floor's ports, so it must hold only egress nodes running the gateway: ${problems.join("; ")}`);
    }
    const controller = await k(["get", "deployment", "agent-sandbox-controller", "-n", "agent-sandbox-system", "-o", "json"]);
    if (controller.status === 0) r.sandbox.controller_image = (JSON.parse(controller.stdout.toString()) as { spec: { template: { spec: { containers: { image: string }[] } } } }).spec.template.spec.containers[0]?.image ?? null;
    // Policies add up: another policy in either namespace could allow what the gateway's install doesn't, so refuse to run beside one.
    for (const ns of [NS.runs, NS.egress] as const) {
      const listed = await kJson<Listed>(["get", "networkpolicy", "-n", ns]);
      const want: readonly string[] = ns === NS.runs ? POLICY_NAMES.runs : POLICY_NAMES.egress;
      const foreign = listed.items.map((p) => p.metadata.name).filter((name) => !want.includes(name));
      if (foreign.length) throw new Error(`the ${ns} namespace has NetworkPolicies blacksand didn't create (${foreign.join(", ")}): they could widen what reaches the gateway or a sandbox`);
      const missing = want.filter((name) => !listed.items.some((p) => p.metadata.name === name));
      if (missing.length) throw new Error(`the ${ns} namespace is missing ${missing.join(", ")}: run blacksand k8s setup and install the gateway`);
      if (ns === NS.runs && canonical(listed.items.find((p) => p.metadata.name === "sandbox-egress")?.spec ?? null) !== canonical((sandboxPolicy(settings.ports) as { spec: unknown }).spec)) {
        throw new Error("the sandboxes' egress policy isn't the one for this gateway's ports");
      }
    }
    const dns = await kJson<{ spec: { clusterIP?: string } }>(["get", "service", "kube-dns", "-n", "kube-system"]);
    if (!dns.spec.clusterIP || dns.spec.clusterIP.includes(":")) throw new Error("no IPv4 cluster DNS Service (kube-system/kube-dns) for the tripwire's canary");
    const canary = { host: dns.spec.clusterIP, port: 53 };

    // The gateway: exactly one Pod, Ready, in the range the floor admits, running its pin. Its address is the sandbox's only route.
    const gatewayPod = async (): Promise<PodJson> => {
      const pods = await listGateway(k);
      if (pods.length !== 1) throw new Error(`there are ${pods.length} gateway Pods, not one`);
      return pods[0] as PodJson;
    };
    const pod0 = await gatewayPod();
    const gatewayIp = ipv4(pod0);
    if (!isReady(pod0)) throw new Error("the gateway Pod isn't Ready");
    if (!gatewayIp) throw new Error("the gateway Pod has no IPv4 address");
    if (!inSubnet(gatewayIp, gatewayRange)) throw new Error(`the gateway Pod's address ${gatewayIp} isn't in ${gatewayRange}, the only range the sandbox floor admits`);
    if (!sameDigest(resolvedImage(pod0), settings.image)) throw new Error("the gateway Pod isn't running its pinned image");
    // Its set as gateway-install renders it for this release: an edit made outside the installer survives re-installs
    // (`kubectl apply` keeps it), so the Pod's inputs would no longer be the reviewed ones.
    const drift = gatewayDrift(await kJson<LiveGatewaySet>(["get", "statefulset", GATEWAY.name, "-n", NS.egress]), { image: settings.image, policySha256: settings.policySha256 });
    if (drift.length) {
      throw new Error(`the gateway's StatefulSet isn't what gateway-install renders for this release (${drift.join("; ")}): an edit made outside the installer, which re-installing keeps; undo it, or delete the StatefulSet and install again (the state volume is its own claim and stays)`);
    }
    r.gateway.pod_uid = pod0.metadata.uid;
    r.gateway.pod_ip = gatewayIp;
    controlIp = gatewayIp;
    if (spec.repo !== null) bundle = await deps.bundle(spec.repo);

    // Admission before the sandbox: the gateway checks the token, the grants against the issuer's ceiling, and its own pins.
    deps.progress(`run ${names.id}: admitting ${gatewayRun} at the gateway`);
    putSent = true;
    // A PUT that got no answer is sent again, the same bytes through the same session, a bounded number of times; a refusal or
    // the run's cancellation ends that at once, and the close below reconciles whatever the gateway holds.
    await admitRetrying((s) => control.put(s), { signal, sleep: deps.sleep });
    renewal = renewLoop({
      deadlineMs,
      now: deps.now,
      // The loop's signal cuts a renewal still waiting at the deadline.
      put: async (signal) => void (await control.put(signal)),
      // A gateway that moved is unreachable from the sandbox (its hostAliases name the old address): the run ends, incomplete.
      tick: async () => {
        const ip = ipv4(await gatewayPod());
        if (ip !== gatewayIp) throw new Error(`the gateway Pod's address changed from ${gatewayIp} to ${ip ?? "none"} during the run`);
      },
      // Renewal over for good (a refusal, the move above, the deadline): stop the run's work now, never leave it running
      // without authority. Cleanup below doesn't use this signal, so it still runs.
      onEnd: (reason) => {
        interrupted = reason;
        own.abort(new Error(reason));
      },
    });

    deps.progress(`run ${names.id}: starting the sandbox`);
    const address: GatewayAddress = { name: settings.name, ip: gatewayIp, dataPort: settings.ports.data, connectPort: settings.ports.connect };
    Object.assign(inputs, agent.files({ base: gatewayBase(address) }));
    if (agent.name === "fake") inputs["fake-agent.ts"] = sandboxFile("fake-agent.ts");
    // What the agent may call as the user, and where: names and the URL, nothing secret.
    const intranetEnv: Record<string, string> = tokens.size ? { BLACKSAND_INTRANET_URL: intranetUrl(address) } : {};
    if (tokens.size) inputs["intranet.json"] = `${JSON.stringify({ url: intranetUrl(address), endpoints: grants.intranet }, null, 2)}\n`;
    const fakeEnv: Record<string, string> = spec.fake
      ? { BLACKSAND_FAKE_ALLOWED: spec.fake.allowed, BLACKSAND_FAKE_DENIED: spec.fake.denied, BLACKSAND_FAKE_DIRECT: spec.fake.direct.join(","), ...(spec.fake.intranet ? { BLACKSAND_FAKE_INTRANET: spec.fake.intranet } : {}) }
      : {};
    const env = agentEnv(address, spec.model, runKey, iso(deadline * 1000), { ...intranetEnv, ...fakeEnv });
    r.agent.env_names = Object.keys(env).sort();
    created = true;
    await kMust(["create", "-f", "-"], {
      stdin: JSON.stringify(list(sandboxObjects({ names, image: spec.image, toolsImage: spec.toolsImage, tripwire: { image: spec.tripwireImage, canary }, gateway: { name: settings.name, ip: gatewayIp }, inputs, ...(command ? { files: command.inputs } : {}), env, deadlineSeconds: lifetime, shutdownTime: iso(deadlineMs), deadline }))),
    });
    sandboxUp = true;
    await kMust(["wait", "--for=condition=Ready", `sandbox/${names.sandbox}`, "-n", NS.runs, `--timeout=${READY_TIMEOUT_S}s`], { timeoutMs: (READY_TIMEOUT_S + 10) * 1000 });
    r.times.sandbox_ready = iso(deps.now());

    // What actually runs: the Sandbox, the Pod it owns, the image it resolved, its node's floor and the policies in effect.
    const sandbox = await kJson<{ metadata: { uid: string } }>(["get", "sandbox", names.sandbox, "-n", NS.runs]);
    const pod = await kJson<PodJson>(["get", "pod", names.sandbox, "-n", NS.runs]);
    if (!pod.metadata.ownerReferences?.some((o) => o.kind === "Sandbox" && o.uid === sandbox.metadata.uid)) throw new Error("the sandbox Pod isn't owned by the run's Sandbox");
    r.sandbox.uid = sandbox.metadata.uid;
    r.sandbox.pod_uid = pod.metadata.uid;
    r.image.resolved = resolvedImage(pod);
    r.image.matches = sameDigest(r.image.resolved, spec.image);
    if (!r.image.matches) throw new Error("the sandbox isn't running the pinned agent image");
    if (pod.spec.nodeName) {
      const node = await kJson<{ metadata: { labels?: Record<string, string> }; status: { nodeInfo: Record<string, string> } }>(["get", "node", pod.spec.nodeName]);
      const info = node.status.nodeInfo;
      r.cluster.node = { name: pod.spec.nodeName, os_image: info.osImage ?? null, kernel: info.kernelVersion ?? null, container_runtime: info.containerRuntimeVersion ?? null, architecture: info.architecture ?? null };
      r.sandbox.floor.node_label = node.metadata.labels?.[floor.label] ?? null;
    }
    if (r.sandbox.floor.node_label !== floor.id) throw new Error(`the sandbox's node doesn't carry egress floor ${floor.id}`);
    const trip = await kMust(["logs", names.sandbox, "-n", NS.runs, "-c", "tripwire"]);
    let tripped: { canary?: string; reached?: boolean } = {};
    try {
      tripped = JSON.parse(trip.toString().trim().split("\n").at(-1) ?? "") as typeof tripped;
    } catch {}
    r.sandbox.floor.canary = tripped.canary ?? null;
    r.sandbox.floor.canary_reached = typeof tripped.reached === "boolean" ? tripped.reached : null;
    if (r.sandbox.floor.canary_reached !== false) throw new Error(r.sandbox.floor.canary_reached ? "the sandbox reached cluster DNS directly: the node's egress floor isn't in effect" : "the tripwire didn't report");
    const effective = [];
    for (const ns of [NS.runs, NS.egress]) {
      const items = (await kJson<{ items: { metadata: { name: string }; spec: unknown }[] }>(["get", "networkpolicy", "-n", ns])).items;
      effective.push(...items.map((p) => ({ namespace: ns, name: p.metadata.name, spec: p.spec })));
    }
    // Canonical JSON, so the record's digest is the file's own: shasum policies.json checks it.
    const policies = Buffer.from(`${canonical(effective)}\n`);
    files.set("policies.json", policies);
    r.policy.effective_sha256 = sha256(policies);

    if (bundle) {
      deps.progress(`run ${names.id}: cloning`);
      await step("receive", { stdin: bundle.data, timeoutMs: 300_000 });
    }
    const prepared = (await step(bundle ? "prepare" : "observe", { timeoutMs: 600_000 })).toString();
    files.set("prepare.txt", Buffer.from(prepared));
    const seen = Object.fromEntries(prepared.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    r.sandbox.observed = { uid: seen.uid ?? null, kernel: seen.kernel ?? null, dmesg: seen.dmesg || null };
    if (bundle) {
      if (seen.base !== bundle.head) throw new Error(`the sandbox cloned ${seen.base ?? "nothing"}, not the repository's HEAD ${bundle.head}`);
      r.source.base = bundle.head;
    }

    deps.progress(`run ${names.id}: running ${agent.name}`);
    r.times.agent_started = iso(deps.now());
    const ran = await exec(["sh", STEPS, bundle ? "agent" : "run"], { timeoutMs: spec.timeoutSeconds * 1000 });
    r.times.agent_ended = iso(deps.now());
    r.agent.exit_status = ran.status;
    files.set("agent.stdout", ran.stdout);
    files.set("agent.stderr", Buffer.from(ran.stderr));
    if (interrupted) throw new Error(interrupted);
    if (ran.killed === "output-limit") throw new Error("the agent printed more than 64 MiB");
    if (deps.inspect) await deps.inspect(exec);

    // Freeze, then export: nothing the agent started can change the workspace after this.
    const frozen = (await step("freeze", { timeoutMs: 60_000 })).toString();
    r.sandbox.left_running = (frozen.match(/^running=/gm) ?? []).length;
    if (r.sandbox.left_running) throw new Error(`${r.sandbox.left_running} process(es) still running after the freeze`);
    const tar = await exec(["sh", STEPS, bundle ? "export" : "export-workspace"], { stdoutFile: exportFile, maxOutput: EXPORT_MAX, timeoutMs: 600_000 });
    if (tar.status !== 0) throw new Error(tar.killed === "output-limit" ? "the workspace is over 1 GiB" : `step export failed (${tar.status ?? tar.killed ?? "killed"}): ${tar.stderr.trim().slice(0, 300)}`);
    exported = true;
    if (ran.killed === "timeout") {
      r.run.status = "timed_out";
      r.run.error = `the agent ran past ${spec.timeoutSeconds} s`;
    } else r.run.status = "completed";
  } catch (error) {
    r.run.status = deps.signal?.aborted ? "cancelled" : "failed";
    r.run.error = interrupted ?? (error instanceof Error ? error.message : String(error));
  } finally {
    // No signal from here on: cancelling a run doesn't cancel its cleanup.
    const quiet = (args: readonly string[], timeoutMs = 60_000) => deps.kubectl(args, { timeoutMs }).catch(() => null);
    if (sandboxUp && r.sandbox.left_running === null) await quiet(["exec", "-n", NS.runs, names.sandbox, "-c", "agent", "--", "sh", STEPS, "freeze"]);
    if (renewal) {
      await renewal.stop();
      r.gateway.renewals = renewal.renewals;
      if (renewal.failure) r.gateway.problems.push(`renewal stopped: ${renewal.failure}`);
    }
    if (putSent) {
      // Close the named run (even if its PUT got no answer: the gateway records a close that overtakes admission), then read
      // its frozen receipt and every page, here, outside the cluster: at the gateway Pod as it is now, a replacement included.
      deps.progress(`run ${names.id}: closing ${gatewayRun}`);
      if (settings.control === "pod") {
        const now = await currentGatewayPod((args, o) => deps.kubectl(args, { timeoutMs: 60_000, ...o }), deps.sleep);
        if (now) controlIp = now.ip;
        // R2-F1: a run cut by a Pod replacement is never complete, however short (the renewal tick may never have seen the move).
        // The receipt still comes from the replacement, which holds the same records.
        if (now && r.gateway.pod_uid !== null && now.uid !== r.gateway.pod_uid) r.gateway.problems.push(`the gateway Pod was replaced during the run (${r.gateway.pod_uid} → ${now.uid}): its receipt comes from the replacement`);
      }
      try {
        const { receipt } = await close(client, gatewayRun);
        const paged = await receiptLines(client, gatewayRun);
        if (JSON.stringify(paged.receipt) !== JSON.stringify(receipt)) throw new Error("the receipt pages belong to another receipt than the close returned");
        recordReceipt(r, receipt, paged.lines, files, settings.policySha256);
      } catch (error) {
        r.gateway.problems.push(`no verified receipt: ${(error as Error).message.slice(0, 300)}`);
      }
    } else r.gateway.problems.push("the run was never admitted");
    if (created) {
      deps.progress(`run ${names.id}: tearing down`);
      // Exactly this run's objects, each by its UID; anything else wearing its label is reported, not touched. Never the gateway.
      const plain = (args: readonly string[], options: KubectlOptions = {}) => deps.kubectl(args, { timeoutMs: 60_000, ...options });
      let foreign: string[] = [];
      let remaining: string[];
      try {
        const before = await census(plain, names.id);
        await deleteObjects(plain, before.runs.get(names.id) ?? []);
        const after = await census(plain, names.id);
        remaining = (after.runs.get(names.id) ?? []).map((o) => `${o.namespace}/${o.kind}/${o.name}`);
        foreign = after.foreign;
      } catch (error) {
        remaining = [`couldn't finish: ${(error as Error).message.slice(0, 200)}`];
      }
      r.cleanup = { status: remaining.length ? "incomplete" : "verified-absent", remaining, foreign };
    }
  }

  // The patch, judged here, outside the cluster.
  if (exported && bundle && r.source.base) {
    try {
      const collected = collectPatch(bundle.data, r.source.base, exportFile);
      files.set("patch.diff", collected.patch);
      r.result.patch_files = collected.files;
      r.result.ignored_files = collected.ignored;
      r.result.skipped_entries = collected.skipped;
    } catch (error) {
      if (r.run.status === "completed") r.run.status = "failed";
      r.run.error ??= `the patch couldn't be made: ${(error as Error).message}`;
    }
  }
  if (exported && command) {
    // The command's files, read from the export here, outside; its read-only inputs aren't its output.
    try {
      const collected = collectFiles(exportFile, path.join(spec.out, "files"), path.posix.relative("/workspace", COMMAND_INPUTS));
      r.result.files = collected.files;
      r.result.skipped_entries = collected.skipped;
    } catch (error) {
      if (r.run.status === "completed") r.run.status = "failed";
      r.run.error ??= `the command's files couldn't be collected: ${(error as Error).message}`;
    }
  }
  r.policy.inputs_sha256 = sha256(canonical(inputs));
  r.times.ended = iso(deps.now());
  for (const [file, data] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    writeDurable(path.join(spec.out, file), data);
    const artifact: Artifact = { file, sha256: sha256(data), bytes: data.length };
    r.artifacts.push(artifact);
    if (file === "patch.diff") r.result.patch = artifact;
  }
  if (fs.existsSync(exportFile)) r.artifacts.push({ file: "workspace.tar", sha256: hashFile(exportFile), bytes: fs.statSync(exportFile).size });
  const missing = recordProblems({ ...r, run: { ...r.run, complete: true } });
  r.run.complete = r.run.status === "completed" && missing.length === 0;
  if (r.run.status === "completed" && missing.length) r.run.error = `incomplete evidence: ${missing.join("; ")}`;
  // kubectl doesn't quote a Secret's data back in its errors, but the record mustn't depend on that: whatever set the error, last.
  for (const t of [...tokens.values(), runKey]) {
    if (r.run.error !== null) r.run.error = r.run.error.replaceAll(t, "[token]");
    r.gateway.problems = r.gateway.problems.map((p) => p.replaceAll(t, "[token]"));
  }
  const problems = recordProblems(r);
  if (problems.length) throw new Error(`run ${names.id} produced a malformed record: ${problems.join("; ")}`);
  // Last, whole or not at all: a receipt with this file is completed, and one without it is unknown.
  publishDurable(path.join(spec.out, "record.json"), `${JSON.stringify(r, null, 2)}\n`);
  return r;
}

/** The receipt and its lines into the record and the output directory: checked against the run's identity and pins first. */
function recordReceipt(r: RunRecord, receipt: GatewayReceipt, lines: string[], files: Map<string, Buffer>, policySha256: string): void {
  r.gateway.problems.push(...receiptProblems(receipt, lines, { issuer: r.gateway.issuer, run: r.gateway.run, session: r.gateway.session, imageDigest: pinDigest(r.gateway.image) ?? "", policySha256 }));
  Object.assign(r.gateway, {
    image_digest: typeof receipt.imageDigest === "string" ? receipt.imageDigest : null,
    policy_sha256: typeof receipt.policySha256 === "string" ? receipt.policySha256 : null,
    first_seq: Number.isSafeInteger(receipt.firstSeq) ? receipt.firstSeq : null,
    last_seq: Number.isSafeInteger(receipt.lastSeq) ? receipt.lastSeq : null,
    rows: Number.isSafeInteger(receipt.rows) ? receipt.rows : null,
    digest: typeof receipt.digest === "string" ? receipt.digest : null,
    head_at_end: typeof receipt.headAtEnd === "string" ? receipt.headAtEnd : null,
  });
  // The run's own lines exactly as exported, each with its LF: shasum gateway.jsonl is the receipt's digest.
  files.set("gateway.jsonl", Buffer.from(lines.map((l) => `${l}\n`).join("")));
  files.set("gateway-receipt.json", Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`));
  r.egress = summarize(lines);
}
