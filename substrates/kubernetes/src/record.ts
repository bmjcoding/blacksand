// blacksand.run/2: what one run did, written when it ends, failed and
// cancelled runs included. It records what was observed in the cluster (the
// Pods' resolved images, their UIDs, the node's egress floor, the policies in
// effect) and at the gateway (the run's frozen receipt and the lines it
// covers), not only what was asked for, and reports cleanup separately from
// the run's own status. `complete` is true only when every step ran and its
// evidence was captured and checked; an incomplete record can't stand in for a
// finished run. A command run (the command adapter) has no repository, prompt
// or patch: it records the command's digest, its input files' digests and the
// files it wrote instead, and a model grant only if it was given one.
//
// blacksand.run/1 records (a per-run proxy's sealed audit) are still read and
// checked, never written: recordProblems accepts the receipts already on disk.

import type { BlacksandInfo } from "../../../src/core/envelope.ts";
import type { RunGrants, RunLimits } from "../../../services/gateway/src/ed25519-jwt.ts";
import type { OutputFile } from "./collect.ts";
import type { ReceiptSummary } from "./gateway.ts";
import type { Delegation } from "./policy.ts";

export type { Delegation, OutputFile };

export const RUN_SCHEMA = "blacksand.run/2";
export const RUN_SCHEMA_V1 = "blacksand.run/1";

export type RunStatus = "completed" | "failed" | "timed_out" | "cancelled";

export interface Artifact {
  file: string;
  sha256: string;
  bytes: number;
}

export interface RunRecord {
  schema: typeof RUN_SCHEMA;
  blacksand: BlacksandInfo;
  /** `request_sha256`: the digest of the whole request (requestDigest), which a receipt for `key` compares. */
  run: { id: string; key: string | null; request_sha256: string; status: RunStatus; complete: boolean; error: string | null };
  substrate: { kind: "kubernetes"; adapter: "substrate-k8s"; mode: "per-run" };
  times: { started: string; sandbox_ready: string | null; agent_started: string | null; agent_ended: string | null; ended: string; deadline: string };
  cluster: { server_version: string | null; node: { name: string | null; os_image: string | null; kernel: string | null; container_runtime: string | null; architecture: string | null } };
  sandbox: {
    namespace: string;
    name: string;
    uid: string | null;
    pod_uid: string | null;
    runtime_class: string;
    runtime_handler: string | null;
    /** What the sandbox itself reports: gVisor shows in its kernel's first message. */
    observed: { uid: string | null; kernel: string | null; dmesg: string | null };
    controller_image: string | null;
    /** The node's egress floor: the digest its label carries, and the tripwire's direct try at the canary (reached means no floor). */
    floor: { node_label: string | null; canary: string | null; canary_reached: boolean | null };
    /** Processes still able to run after the freeze, before the export: must be none. */
    left_running: number | null;
  };
  /** `tools`: the read-only tools image, pinned by digest (an image volume reports no resolved digest of its own). */
  image: { requested: string; resolved: string | null; matches: boolean; tools: string | null };
  /**
   * The gateway the run used, and its receipt: `image` the pin, `image_digest` what the receipt says it ran, `pod_uid` and
   * `pod_ip` the Pod checked at preflight; first and last global sequence, row count and digest of the run's ordered lines,
   * and the global head when it ended. `problems`: why the evidence can't be relied on, empty when it can.
   */
  gateway: {
    issuer: string;
    run: string;
    session: string;
    image: string;
    image_digest: string | null;
    pod_uid: string | null;
    pod_ip: string | null;
    policy_sha256: string | null;
    first_seq: number | null;
    last_seq: number | null;
    rows: number | null;
    digest: string | null;
    head_at_end: string | null;
    renewals: number;
    problems: string[];
  };
  policy: {
    /** What the run asked the gateway for: the signed grant, which the gateway narrows to the issuer's ceiling. */
    grants: RunGrants;
    limits: Partial<RunLimits>;
    /** SHA-256 of policies.json: every NetworkPolicy in both namespaces as read back during the run, canonical JSON. */
    effective_sha256: string | null;
    /** SHA-256 of the run's inputs (steps, agent script, prompt, repository source) as canonical JSON. */
    inputs_sha256: string;
  };
  /** `kind: "none"`: a command run, with no repository. */
  source: { repo: string | null; kind: "local" | "url" | "none"; base: string | null };
  /**
   * `settings`: how its harness was set to run (agents run with full access; the sandbox is the boundary). `qualified`: false
   * for an adapter the owner's qualification hasn't proven, which ran only because the run enabled it explicitly.
   */
  /** `profile_sha256`: the adapter's launch profile (env and files, as a template), as the gateway's qualification evidence names it. */
  agent: { name: string; model: string | null; provider: string | null; qualified: boolean; settings: Record<string, string>; profile_sha256: string; exit_status: number | null; env_names: string[] };
  /**
   * What a command run ran: `argv_sha256` is SHA-256 of JSON.stringify(argv), the argument
   * list as a JSON array; `inputs` maps each input file's path (under /workspace/inputs) to
   * the SHA-256 of its bytes. Null for an agent run.
   */
  command: { argv_sha256: string; argc: number; inputs: Record<string, string> } | null;
  /** Per intranet endpoint, what the user's token said: its audience, subject, issuer, id and expiry. Never the token. */
  delegation: Delegation[];
  /** What the run did, from its receipt lines: a summary; the receipt and gateway.jsonl are the evidence. */
  egress: ReceiptSummary;
  /** `files`: a command's output, each regular file it left under /workspace (its inputs aside), copied to `files/<path>` in the output directory. */
  result: { patch: Artifact | null; patch_files: number | null; ignored_files: number | null; skipped_entries: number | null; files: OutputFile[] | null };
  artifacts: Artifact[];
  /** `remaining`: this run's own objects still there. `foreign`: objects wearing its label that it didn't create, left alone. */
  cleanup: { status: "verified-absent" | "incomplete" | "not-run"; remaining: string[]; foreign: string[] };
}

/** A run/1 record as stored: only the fields every reader of a receipt needs are typed. */
export interface RunRecordV1 {
  schema: typeof RUN_SCHEMA_V1;
  run: RunRecord["run"];
  agent: { name: string; exit_status: number | null };
  cleanup: RunRecord["cleanup"];
  [field: string]: unknown;
}
/** What a receipt directory may hold: a record this version wrote, or one an earlier version did. */
export type StoredRecord = RunRecord | RunRecordV1;

const STATUSES: readonly RunStatus[] = ["completed", "failed", "timed_out", "cancelled"];
const HEX64 = /^[0-9a-f]{64}$/;
const PINNED = /@sha256:[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
type Need = (ok: boolean, text: string) => void;

/** The checks both schemas share: identity, times, pins, the command's shape, artifacts, the harness settings. */
function common(r: any, need: Need): void {
  need(/^[0-9a-f]{12}$/.test(r.run?.id), "run.id isn't 12 hex digits");
  need(STATUSES.includes(r.run?.status), "run.status is unknown");
  need(!Number.isNaN(Date.parse(r.times?.started)) && !Number.isNaN(Date.parse(r.times?.ended)), "times aren't ISO timestamps");
  need(Date.parse(r.times?.ended) >= Date.parse(r.times?.started), "the run ended before it started");
  need(PINNED.test(r.image?.requested), "an image isn't pinned by digest");
  need(r.image?.tools === null || PINNED.test(r.image?.tools), "image.tools isn't pinned by digest");
  need(HEX64.test(r.policy?.inputs_sha256) && HEX64.test(r.run?.request_sha256), "a source digest is malformed");
  if (r.command) {
    need(HEX64.test(r.command.argv_sha256) && Number.isInteger(r.command.argc) && r.command.argc > 0 && Object.values(r.command.inputs).every((d) => HEX64.test(String(d))), "the command's digests are malformed");
    need(r.source?.kind === "none" && r.result?.patch === null, "a command run has no repository or patch");
  }
  for (const f of r.result?.files ?? []) need(HEX64.test(f.sha256) && Number.isInteger(f.bytes) && !f.path.startsWith("/") && !f.path.split("/").includes(".."), `output file ${f.path} is malformed`);
  need(r.run?.status === "completed" || r.run?.error !== null, "a run that didn't complete says why");
  for (const a of [...(r.artifacts ?? []), ...(r.result?.patch ? [r.result.patch] : [])]) need(HEX64.test(a.sha256) && Number.isInteger(a.bytes), `artifact ${a.file} has a malformed digest`);
  need(r.agent?.settings !== undefined && Object.values(r.agent.settings).every((v) => typeof v === "string"), "agent.settings is missing or malformed");
  for (const name of r.agent?.env_names ?? []) need(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), `env name ${name} is malformed`);
}

/** Evidence every complete run has, whichever schema: the sandbox as it ran, frozen, its floor, its result. */
function completeCommon(r: any, need: Need): void {
  need(r.run.status === "completed", "complete, but the run didn't complete");
  need(r.sandbox.uid !== null && r.sandbox.pod_uid !== null, "complete without the sandbox's UIDs");
  need(r.image.resolved !== null && r.image.matches, "complete without the agent image matching its pin");
  need(r.sandbox.floor.node_label !== null && r.sandbox.floor.canary_reached === false, "complete without the node's egress floor in effect");
  need(r.sandbox.left_running === 0, "complete without the agent frozen before its export");
  need(r.policy.effective_sha256 !== null && HEX64.test(r.policy.effective_sha256), "complete without the effective policy");
  if (r.command) need(r.result.files !== null, "complete without the command's files");
  else {
    need(r.source.base !== null && /^[0-9a-f]{40}$/.test(r.source.base), "complete without the base commit");
    need(r.result.patch !== null, "complete without the patch");
  }
  need(r.agent.exit_status !== null, "complete without the agent's exit status");
  need(r.times.sandbox_ready !== null && r.times.agent_started !== null && r.times.agent_ended !== null, "complete without step times");
}

/** A blacksand.run/1 record, as earlier versions wrote it: read-only, for receipts already on disk. */
function v1Problems(r: any, need: Need): void {
  common(r, need);
  need(PINNED.test(r.proxy?.image), "an image isn't pinned by digest");
  need(HEX64.test(r.proxy?.source_sha256), "a source digest is malformed");
  need((r.policy.route === null) === (r.agent.route === null) && (r.policy.route === null) === (r.policy.models.length === 0), "the route, the agent's route and the granted models disagree");
  if (r.run.complete) {
    completeCommon(r, need);
    need(r.proxy.pod_uid !== null, "complete without the Pods' UIDs");
    need(r.proxy.resolved !== null && r.proxy.matches, "complete without the proxy image matching its pin");
    need(r.egress.audit !== null && r.egress.audit.sealed && r.egress.audit.problems.length === 0, "complete without the proxy's whole, sealed audit");
  }
}

/** What's wrong with a record, if anything: an empty list means it's well-formed and consistent. Reads run/2 and run/1. */
export function recordProblems(r: StoredRecord): string[] {
  const problems: string[] = [];
  const need: Need = (ok, text) => void (ok || problems.push(text));
  if (r.schema === RUN_SCHEMA_V1) {
    v1Problems(r, need);
    return problems;
  }
  need(r.schema === RUN_SCHEMA, `schema is ${JSON.stringify(r.schema)}`);
  if (r.schema !== RUN_SCHEMA) return problems;
  common(r, need);
  const g = r.gateway;
  need(PINNED.test(g.image), "the gateway image isn't pinned by digest");
  need(HEX64.test(r.agent.profile_sha256), "the launch profile digest is malformed");
  need(ID.test(g.issuer) && ID.test(g.run) && ID.test(g.session), "the gateway identity is malformed");
  need((r.agent.model === null) === (r.policy.grants.allowedModels.length === 0), "the agent's model and the granted models disagree");
  need(r.agent.model === null || r.policy.grants.allowedModels.includes(r.agent.model), "the agent's model isn't granted");
  if (r.run.complete) {
    completeCommon(r, need);
    need(g.pod_uid !== null && g.pod_ip !== null, "complete without the gateway Pod checked");
    need(g.image_digest !== null && g.image.endsWith(`@${g.image_digest}`), "complete without the gateway image matching its pin");
    need(g.policy_sha256 !== null && HEX64.test(g.policy_sha256), "complete without the gateway's policy digest");
    need(Number.isSafeInteger(g.first_seq) && Number.isSafeInteger(g.last_seq) && (g.first_seq ?? 0) <= (g.last_seq ?? -1) && Number.isSafeInteger(g.rows) && (g.rows ?? 0) > 0, "complete without the receipt's bounds and count");
    need(g.digest !== null && HEX64.test(g.digest) && g.head_at_end !== null && HEX64.test(g.head_at_end), "complete without the receipt's digests");
    need(g.problems.length === 0, "complete without the gateway's whole, verified receipt");
  }
  return problems;
}
