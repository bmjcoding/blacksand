// The verified release (spec §1.2, §1.3, §9.6): one manifest, committed in the
// owner-signed tree, that pins what an installation runs and what each run
// launches. The installer and the runner read it from the verified commit
// (never the working tree) and stop on any mismatch:
//
//   {
//     "schema": "blacksand.gateway-release/1",
//     "gatewayImage": "<registry>/<name>@sha256:…",
//     "policySha256": "<hex>",                       the signed policy's exact bytes
//     "caSha256": "<hex>",                           the installation CA file's exact bytes
//     "clients": { "<agent>": { "image": "…@sha256:…", "toolsImage": "…@sha256:…" | null, "profileSha256": "<hex>" } },
//     "operations": { "<route id>": "<agent>" }      each `on` operation a run launches, by the client it was qualified with
//   }
//
// Qualification evidence is pinned through the policy: each `on` route's
// `qualified` record names its evidence bytes and contract, and the installer
// checks both with the gateway's own `checkEvidence`, that the release maps
// the route to the client it was qualified for and that the record's launch
// profile is that client's here (an owner read, which no client launches,
// is qualified with the empty profile). A run is then compared with the same
// mapping: every requested operation the release maps must be mapped to the
// run's agent. Where its protection ends: the tree is
// verified by its own first commit's signer list (`blacksand verify`'s
// check); that this clone is the owner's is what the operator confirmed when
// cloning it. A hostile installer remains trusted.

import * as fs from "node:fs";
import * as path from "node:path";

import { parseStrictJson } from "../../../services/gateway/src/json.ts";
import { hookTokenEnv, policyFromBytes, type GatewayPolicy, type Plane, type Route } from "../../../services/gateway/src/policy.ts";
import { OWNER_READ_PROFILE, checkEvidence, profileSha256 } from "../../../services/gateway/src/qualify.ts";
import { verifyHead } from "../../../src/trust/check.ts";
import { catBatch, localGit, out, type Git } from "../../../src/trust/git.ts";
import type { GatewayPorts } from "./manifests.ts";
import { sha256 } from "./policy.ts";

export const RELEASE_SCHEMA = "blacksand.gateway-release/1";

export interface ClientPin {
  image: string;
  /** The image holding the client's binaries, mounted read-only; null when `image` has them. */
  toolsImage: string | null;
  /** The adapter's launch profile, as `profileSha256(launchProfile(agent))` hashes it and qualification records it. */
  profileSha256: string;
}

export interface Release {
  gatewayImage: string;
  policySha256: string;
  caSha256: string;
  /** By agent name (a route's `client`). */
  clients: Record<string, ClientPin>;
  /**
   * Each `on` operation a run launches (a route with a local path, or the credit route a client's limit triggers), by route ID:
   * the agent it was qualified with, whose pin above is its launch profile. Owner reads aren't here: no client launches them.
   */
  operations: Record<string, string>;
  /** SHA-256 of the manifest's bytes, and the verified commit they were read from (null when parsed from bytes alone). */
  sha256: string;
  commit: string | null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const AGENT = /^[a-z][a-z0-9-]{0,31}$/;
/** A route ID as the run's grant names one (run.ts `checkSpec`). */
const OPERATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const PINNED = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export class ReleaseError extends Error {}
const fail = (why: string): never => {
  throw new ReleaseError(`the release manifest: ${why}`);
};
const exact = (v: unknown, at: string, keys: readonly string[]): Record<string, unknown> => {
  if (!isObject(v)) return fail(`${at} isn't an object`);
  const extra = Object.keys(v).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !(k in v));
  if (extra.length || missing.length) fail(`${at} must have exactly ${keys.join(", ")}`);
  return v;
};
const pinned = (v: unknown, at: string): string => (typeof v === "string" && PINNED.test(v) ? v : fail(`${at} isn't an image pinned by digest`));
const hex = (v: unknown, at: string): string => (typeof v === "string" && HEX64.test(v) ? v : fail(`${at} isn't 64 hex digits`));

/** The manifest's bytes as a Release, every field checked; anything else is refused. */
export function parseRelease(bytes: Buffer, commit: string | null = null): Release {
  let value: unknown;
  try {
    // The gateway's strict parser, as for the policy: a duplicated key is refused, never resolved to its last value.
    value = parseStrictJson(bytes, { maxBytes: 1_048_576, maxDepth: 8 });
  } catch (error) {
    return fail(`isn't strict JSON: ${(error as Error).message}`);
  }
  const top = exact(value, "the manifest", ["schema", "gatewayImage", "policySha256", "caSha256", "clients", "operations"]);
  if (top.schema !== RELEASE_SCHEMA) fail(`schema isn't ${RELEASE_SCHEMA}`);
  if (!isObject(top.clients)) fail("clients isn't an object");
  const clients: Record<string, ClientPin> = Object.create(null) as Record<string, ClientPin>;
  for (const [name, entry] of Object.entries(top.clients as Record<string, unknown>)) {
    if (!AGENT.test(name)) fail(`client ${JSON.stringify(name)} isn't an agent name`);
    const c = exact(entry, `clients.${name}`, ["image", "toolsImage", "profileSha256"]);
    clients[name] = { image: pinned(c.image, `clients.${name}.image`), toolsImage: c.toolsImage === null ? null : pinned(c.toolsImage, `clients.${name}.toolsImage`), profileSha256: hex(c.profileSha256, `clients.${name}.profileSha256`) };
  }
  if (!isObject(top.operations)) fail("operations isn't an object");
  const operations: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [id, agent] of Object.entries(top.operations as Record<string, unknown>)) {
    if (!OPERATION.test(id)) fail(`operation ${JSON.stringify(id)} isn't a route ID`);
    if (typeof agent !== "string" || !Object.hasOwn(clients, agent)) fail(`operations.${id} names no client this release pins`);
    operations[id] = agent as string;
  }
  return { gatewayImage: pinned(top.gatewayImage, "gatewayImage"), policySha256: hex(top.policySha256, "policySha256"), caSha256: hex(top.caSha256, "caSha256"), clients, operations, sha256: sha256(bytes), commit };
}

/**
 * The release manifest at `file`, read from the commit its clone's signed history verifies, never from the working tree: a
 * manifest edited, uncommitted or in an unsigned clone is refused. `verify` is `blacksand verify`'s check (tests replace it).
 */
export function verifiedRelease(file: string, now: number, verify: (o: { repo: string; now: number; git: Git }) => { result: string; message: string } = verifyHead): Release {
  let absolute: string;
  try {
    // git names the clone by its real path, so the file is too (a symlinked temp or home directory included).
    absolute = fs.realpathSync(path.resolve(file));
  } catch {
    return fail(`${file} can't be read`);
  }
  const probe = localGit(path.dirname(absolute));
  const top = out(probe, ["rev-parse", "--show-toplevel"]);
  if (!top) return fail(`${file} isn't in a git clone, so no signed commit vouches for it`);
  const git = localGit(top);
  const head = out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head) return fail(`${top} has no commit`);
  const verdict = verify({ repo: top, now, git });
  if (verdict.result !== "verified") return fail(`${top} isn't verified: ${verdict.message}`);
  if (out(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) !== head) return fail("HEAD moved while it was verified");
  const relative = path.relative(top, absolute).split(path.sep).join("/");
  const blob = catBatch(git, [`${head}:${relative}`])?.get(`${head}:${relative}`);
  if (blob?.type !== "blob") return fail(`${relative} isn't committed at the verified ${head.slice(0, 10)}`);
  return parseRelease(blob.bytes, head);
}

const digestOf = (image: string) => /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1] ?? "";

export interface InstallInputs {
  policy: Buffer;
  /** The installation CA's bytes, as the TLS Secret holds them (`ca.crt`). */
  ca: Buffer;
  hooks: readonly string[];
  mcpToken: boolean;
  /** An `on` route's evidence file by its `qualified.artifact` path, or null when it can't be read. */
  evidence(artifact: string): Buffer | null;
}

/**
 * An owner read's launch profile: none, since no client runs for it (qualify-capture's owner check records the empty profile),
 * so its qualified record is checked against this rather than any client's pin.
 */
export const OWNER_READ_PROFILE_SHA256 = profileSha256(OWNER_READ_PROFILE);
/** A usage read with no local path: only the owner's check calls it, never a run (S §7.2 (c)). */
const ownerRead = (route: Route) => route.path === null && route.shape.kind === "usage";

/**
 * The Pod's listeners as the policy binds them (addendum §2 "Cluster keeps cluster-gw"): exactly one multi-plane listener serving
 * data, CONNECT (the sandboxes) and control (the runner) on separate ports, reached at the Pod's address, so TLS on 0.0.0.0. Admin
 * is a separate loopback (or socket) listener, never exposed. Any other shape is a problem, never a guess.
 */
function podPorts(policy: GatewayPolicy, problems: string[]): GatewayPorts | null {
  const floor = [...policy.listeners.values()].filter((l) => ["data", "connect", "control"].every((p) => l.planes.includes(p as Plane)));
  if (floor.length !== 1) {
    problems.push("the policy needs exactly one listener serving data, connect and control (the cluster floor)");
    return null;
  }
  const ports: Partial<GatewayPorts> = {};
  for (const bind of floor[0]!.binds) {
    if (bind.plane !== "data" && bind.plane !== "connect" && bind.plane !== "control") continue;
    if ("port" in bind.at && bind.at.host === "0.0.0.0" && bind.tls) ports[bind.plane] = bind.at.port;
    else problems.push(`the policy's ${bind.plane} plane isn't TLS on 0.0.0.0, the Pod address its callers reach`);
  }
  return ports.data !== undefined && ports.connect !== undefined && ports.control !== undefined ? { data: ports.data, connect: ports.connect, control: ports.control } : null;
}

/**
 * Whether these install inputs are the release's: the CA hashes to its pin; the policy's bytes load through the gateway's own
 * strict loader (`policyFromBytes`: the release's pin, strict JSON, every rule) for the release's gateway image with exactly
 * these hook tokens; each `on` route's evidence bytes and contract check out (`checkEvidence`); the release maps each `on` route
 * a run launches to the client it was qualified for, and maps nothing else, and that client's launch profile is the one
 * qualified (an owner read's is the empty profile); data, CONNECT and control listen where the Pod's callers reach them; and no
 * intranet endpoint names a CA file (this installer mounts none). An empty list means install; the loaded policy and the Pod's
 * ports, read from its listeners, come back.
 */
export function installProblems(release: Release, i: InstallInputs): { problems: string[]; policy: GatewayPolicy | null; ports: GatewayPorts | null } {
  const problems: string[] = [];
  if (sha256(i.ca) !== release.caSha256) problems.push("the TLS Secret's ca.crt isn't the release's installation CA");
  let policy: GatewayPolicy;
  try {
    policy = policyFromBytes(i.policy, release.policySha256, { imageDigest: digestOf(release.gatewayImage), hookTokenEnv: new Set(i.hooks.map(hookTokenEnv)), mcpToken: i.mcpToken }, "the policy file").policy;
  } catch (error) {
    problems.push(`the policy isn't the release's, or doesn't load for its gateway image: ${(error as Error).message}`);
    return { problems, policy: null, ports: null };
  }
  for (const config of policy.providers.values()) {
    for (const route of config.routes.values()) {
      if (route.route !== "on" || !route.qualified) continue;
      const q = route.qualified;
      const bytes = i.evidence(q.artifact);
      if (!bytes) problems.push(`route ${route.id}: its evidence ${q.artifact} can't be read`);
      else if (!checkEvidence(route, config.refresh, q, bytes).ok) problems.push(`route ${route.id}: its evidence or contract doesn't match its qualified record`);
      if (ownerRead(route)) {
        if (q.profileSha256 !== OWNER_READ_PROFILE_SHA256) problems.push(`route ${route.id}: an owner read runs no client, but its qualified record names a launch profile`);
        continue;
      }
      const mapped = Object.hasOwn(release.operations, route.id) ? release.operations[route.id] : undefined;
      if (mapped === undefined) problems.push(`route ${route.id}: the release maps no client to it`);
      else if (mapped !== route.client) problems.push(`route ${route.id}: the release maps it to ${mapped}, but it was qualified for ${route.client}`);
      const client = Object.hasOwn(release.clients, route.client) ? release.clients[route.client] : undefined;
      if (!client) problems.push(`route ${route.id}: client ${route.client} has no pin in the release`);
      else if (client.profileSha256 !== q.profileSha256) problems.push(`route ${route.id}: the release's ${route.client} launch profile isn't the one qualified`);
    }
  }
  for (const id of Object.keys(release.operations)) {
    const route = policy.routes.get(id);
    if (!route || route.route !== "on" || ownerRead(route)) problems.push(`the release maps ${id}, which isn't an on operation a run launches in the policy`);
  }
  const ports = podPorts(policy, problems);
  for (const endpoint of policy.intranet.values()) if (endpoint.caFile !== null) problems.push(`intranet endpoint ${endpoint.name} names a CA file, which this installer doesn't mount`);
  return { problems, policy, ports };
}

export interface LaunchInputs {
  agent: string;
  /** Whether the agent is a model client (it has a provider): those are always pinned. */
  provider: boolean;
  /** The gateway operations (route IDs) the run's grant names. */
  operations: readonly string[];
  image: string;
  toolsImage: string | null;
  profileSha256: string;
  gatewayImage: string;
  policySha256: string;
  /** The runner's trusted roots file's bytes: the installation CA. */
  ca: Buffer;
}

/**
 * Whether a run's launch is the release's: its gateway pins and CA; every requested operation the release maps is mapped to this
 * agent; and, for a model client or any run that requests a mapped operation, its image, tools image and launch profile. Only a
 * run calling no mapped operation (the command adapter with no model grant, say) runs an unpinned image. An operation the release
 * doesn't map isn't `on` in its policy: the gateway serves it only to its qualification issuer, or refuses it.
 */
export function launchProblems(release: Release, l: LaunchInputs): string[] {
  const problems: string[] = [];
  if (l.gatewayImage !== release.gatewayImage) problems.push("the gateway image isn't the release's");
  if (l.policySha256 !== release.policySha256) problems.push("the policy digest isn't the release's");
  if (sha256(l.ca) !== release.caSha256) problems.push("the trusted roots file isn't the release's installation CA");
  // Every requested operation needs the client it was qualified with, mapped in the release (A3-R4). An unmapped one — a
  // qualification route included — is refused by this runner rather than launched with no client check.
  for (const op of l.operations) {
    if (!Object.hasOwn(release.operations, op)) problems.push(`operation ${op} has no qualified client in the release: map it, or this runner refuses it`);
    else if (release.operations[op] !== l.agent) problems.push(`operation ${op} was qualified for ${release.operations[op]}, not ${l.agent}`);
  }
  // The command adapter runs the caller's image only while it requests no operation at all.
  if (!l.provider && l.operations.length === 0) return problems;
  const pin = Object.hasOwn(release.clients, l.agent) ? release.clients[l.agent] : undefined;
  if (!pin) return [...problems, `the release pins no ${l.agent} client`];
  if (l.image !== pin.image) problems.push(`the ${l.agent} image isn't the release's`);
  if (l.toolsImage !== pin.toolsImage) problems.push(`the ${l.agent} tools image isn't the release's`);
  if (l.profileSha256 !== pin.profileSha256) problems.push(`the ${l.agent} launch profile isn't the release's (requalify, or use the release's adapter)`);
  return problems;
}
