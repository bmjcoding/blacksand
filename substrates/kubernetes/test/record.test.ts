// blacksand.run/2 and the read-only run/1 check: `complete` is earned by its
// evidence (the sandbox's UIDs, pins, floor, freeze, the gateway's checked Pod
// and its verified receipt), never asserted. Breaks if a record can claim to
// be complete without one of them, or if receipts already on disk as run/1
// stop being readable.

import assert from "node:assert/strict";
import { test } from "node:test";

import { recordProblems, RUN_SCHEMA, RUN_SCHEMA_V1, type RunRecord, type RunRecordV1 } from "../src/record.ts";

const digest = "a".repeat(64);
const image = `docker.io/library/node@sha256:${digest}`;
const gatewayImage = `registry.example.com/blacksand/gateway@sha256:${digest}`;
const grants = { allowedTools: [], allowedModels: ["gpt-6.1-sol"], billing: ["subscription:openai"], operations: ["responses"], egress: [{ host: "example.com", port: 443, private: false }], intranet: [], creditFallback: false, repos: {} };
const complete: RunRecord = {
  schema: RUN_SCHEMA,
  blacksand: { version: "0.1.0", commit: null },
  run: { id: "abcdef012345", key: null, request_sha256: digest, status: "completed", complete: true, error: null },
  substrate: { kind: "kubernetes", adapter: "substrate-k8s", mode: "per-run" },
  times: { started: "2026-11-01T00:00:00.000Z", sandbox_ready: "2026-11-01T00:00:02.000Z", agent_started: "2026-11-01T00:00:03.000Z", agent_ended: "2026-11-01T00:00:09.000Z", ended: "2026-11-01T00:00:12.000Z", deadline: "2026-11-01T00:10:00.000Z" },
  cluster: { server_version: "v1.37.1+k3s1", node: { name: "n", os_image: "Ubuntu", kernel: "6.8", container_runtime: "containerd", architecture: "arm64" } },
  sandbox: { namespace: "blacksand-runs", name: "sabcdef012345", uid: "u1", pod_uid: "u2", runtime_class: "blacksand-sandbox", runtime_handler: "blacksand-sandbox", observed: { uid: "1000", kernel: "4.19.0-gvisor", dmesg: "Starting gVisor..." }, controller_image: null, floor: { node_label: "0123456789abcdef", canary: "10.43.0.10:53", canary_reached: false }, left_running: 0 },
  image: { requested: image, resolved: image, matches: true, tools: null },
  gateway: { issuer: "lab", run: "lab-1793500000.ab", session: "lab-sab", image: gatewayImage, image_digest: `sha256:${digest}`, pod_uid: "u3", pod_ip: "10.247.1.9", policy_sha256: digest, first_seq: 4, last_seq: 19, rows: 9, digest, head_at_end: digest, renewals: 1, problems: [] },
  policy: { grants, limits: {}, effective_sha256: digest, inputs_sha256: digest },
  source: { repo: "/repo", kind: "local", base: "0".repeat(40) },
  agent: { name: "codex", model: "gpt-6.1-sol", provider: "openai", qualified: true, settings: { sandbox_mode: "danger-full-access", approval_policy: "never", model_reasoning_effort: "medium" }, profile_sha256: digest, exit_status: 0, env_names: ["HOME"] },
  command: null,
  delegation: [],
  egress: { model_calls: [], intranet_calls: [], tunnels: [], tool_calls: [], other_calls: [], denied: {} },
  result: { patch: { file: "patch.diff", sha256: digest, bytes: 10 }, patch_files: 1, ignored_files: 0, skipped_entries: 0, files: null },
  artifacts: [{ file: "patch.diff", sha256: digest, bytes: 10 }],
  cleanup: { status: "verified-absent", remaining: [], foreign: [] },
};
const gw = (change: Partial<RunRecord["gateway"]>): Partial<RunRecord> => ({ gateway: { ...complete.gateway, ...change } });

test("a complete record with all its evidence has no problems", () => {
  assert.deepEqual(recordProblems(complete), []);
});

test("a record can't claim to be complete without the evidence that earns it", () => {
  const cases: [Partial<RunRecord>, RegExp][] = [
    [{ sandbox: { ...complete.sandbox, pod_uid: null } }, /UIDs/],
    [{ image: { ...complete.image, matches: false } }, /agent image/],
    [{ sandbox: { ...complete.sandbox, floor: { ...complete.sandbox.floor, canary_reached: true } } }, /egress floor/],
    [{ sandbox: { ...complete.sandbox, floor: { ...complete.sandbox.floor, node_label: null } } }, /egress floor/],
    [{ sandbox: { ...complete.sandbox, left_running: 1 } }, /frozen/],
    [{ policy: { ...complete.policy, effective_sha256: null } }, /effective policy/],
    [{ source: { ...complete.source, base: null } }, /base commit/],
    [{ result: { ...complete.result, patch: null } }, /patch/],
    [gw({ pod_ip: null }), /gateway Pod checked/],
    [gw({ image_digest: `sha256:${"b".repeat(64)}` }), /gateway image matching its pin/],
    [gw({ image_digest: null }), /gateway image matching its pin/],
    [gw({ policy_sha256: null }), /policy digest/],
    [gw({ rows: 0 }), /bounds and count/],
    [gw({ first_seq: 20 }), /bounds and count/],
    [gw({ digest: null }), /receipt's digests/],
    [gw({ problems: ["the lines don't hash to the receipt's digest"] }), /verified receipt/],
    [{ run: { ...complete.run, status: "timed_out", error: "late" } }, /didn't complete/],
  ];
  for (const [change, problem] of cases) assert.match(recordProblems({ ...complete, ...change }).join("; "), problem, JSON.stringify(change).slice(0, 80));
});

test("a run that didn't complete must say why", () => {
  const failed = { ...complete, run: { ...complete.run, status: "failed" as const, complete: false, error: null } };
  assert.match(recordProblems(failed).join("; "), /says why/);
  assert.deepEqual(recordProblems({ ...failed, run: { ...failed.run, error: "the gateway Pod isn't Ready" } }), []);
});

test("an unpinned image or malformed digest is a problem in any record", () => {
  assert.match(recordProblems({ ...complete, image: { ...complete.image, requested: "node:24" } }).join(), /pinned/);
  assert.match(recordProblems({ ...complete, ...gw({ image: "registry.example.com/gateway:latest" }) }).join(), /gateway image isn't pinned/);
  assert.match(recordProblems({ ...complete, artifacts: [{ file: "x", sha256: "nope", bytes: 1 }] }).join(), /malformed digest/);
  assert.match(recordProblems({ ...complete, times: { ...complete.times, ended: "2025-01-01T00:00:00Z" } }).join(), /ended before/);
  assert.match(recordProblems({ ...complete, ...gw({ session: "bad session" }) }).join(), /gateway identity/);
  assert.match(recordProblems({ ...complete, agent: { ...complete.agent, profile_sha256: "x" } }).join(), /launch profile digest/);
  const { settings: _, ...unsettled } = complete.agent;
  assert.match(recordProblems({ ...complete, agent: unsettled as RunRecord["agent"] }).join(), /agent\.settings/);
});

test("a command run is complete with its files instead of a base and a patch, and with or without a model", () => {
  const command: RunRecord = {
    ...complete,
    source: { repo: null, kind: "none", base: null },
    agent: { ...complete.agent, name: "command", model: null, provider: null, settings: {} },
    policy: { ...complete.policy, grants: { ...grants, allowedModels: [], billing: [], operations: [] } },
    command: { argv_sha256: digest, argc: 3, inputs: { "refunds/attempt.py": digest } },
    result: { patch: null, patch_files: null, ignored_files: null, skipped_entries: 0, files: [{ path: "out/decision.json", sha256: digest, bytes: 2 }] },
    artifacts: [],
  };
  assert.deepEqual(recordProblems(command), []);
  assert.deepEqual(recordProblems({ ...command, agent: { ...command.agent, model: "gpt-6.1-sol" }, policy: complete.policy }), [], "a command given a model");
  assert.match(recordProblems({ ...command, result: { ...command.result, files: null } }).join(), /command's files/);
  assert.match(recordProblems({ ...command, policy: complete.policy }).join(), /disagree/, "no granted model without one named");
  assert.match(recordProblems({ ...command, command: { ...command.command!, argv_sha256: "x" } }).join(), /command's digests/);
  assert.match(recordProblems({ ...command, result: { ...command.result, files: [{ path: "../x", sha256: digest, bytes: 1 }] } }).join(), /output file/);
});

/** A blacksand.run/1 record as the per-run proxy era wrote it: still read and checked, never written. */
const v1: RunRecordV1 = {
  ...(complete as unknown as Record<string, unknown>),
  schema: RUN_SCHEMA_V1,
  run: complete.run,
  agent: { ...complete.agent, route: "openai" } as RunRecordV1["agent"],
  cleanup: complete.cleanup,
  proxy: { pod: "pabcdef012345", pod_uid: "u3", image, resolved: image, matches: true, source_sha256: digest },
  policy: { allow: [], route: { kind: "openai", origin: "https://api.openai.com", base_path: "", secret: "k" }, models: ["m"], limits: {}, intranet: null, effective_sha256: digest, inputs_sha256: digest },
  egress: { allowed: 1, denied: 0, denied_hosts: {}, model_calls: [], intranet_calls: [], audit: { entries: 4, sealed: true, problems: [] } },
};

test("run/1 receipts on disk still verify, and still refuse what they always refused", () => {
  assert.deepEqual(recordProblems(v1), []);
  assert.match(recordProblems({ ...v1, egress: { audit: { entries: 3, sealed: false, problems: [] } } }).join(), /sealed audit/);
  assert.match(recordProblems({ ...v1, proxy: { ...(v1.proxy as object), matches: false } }).join(), /proxy image/);
  assert.match(recordProblems({ ...v1, proxy: { ...(v1.proxy as object), image: "node:24" } }).join(), /pinned/);
});
