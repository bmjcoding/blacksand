// The rule and its condition, together: agents run with full access inside
// the sandbox (no inner sandbox, no approval prompts, no harness permission
// modes) because the sandbox is the boundary. So every registered adapter
// must render full access, and the Pod every adapter's run creates must stay
// locked down. A new adapter without a check here, or a change to either
// half, fails this file.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { profileSha256, renderProfile, type ProfileVar } from "../../../services/gateway/src/qualify.ts";
import { AGENTS, GATEWAY_CA, agentEnv, gatewayBase, launchProfile, type Agent, type AgentName } from "../src/agents.ts";
import { COMMAND_INPUTS, HOME_MOUNT, NS, SANDBOX_API, TOOLS_MOUNT, setupObjects } from "../src/manifests.ts";
import { FLOOR, FLOOR_ID } from "../src/node.ts";
import type { RunRecord } from "../src/record.ts";
import { hostBundle, runOnce, type RunSpec } from "../src/run.ts";
import { AGENT_IMAGE, TRIPWIRE_IMAGE, fakeCluster, fakeRepo } from "./fake-cluster.ts";
import { fakeGateway, releaseOf } from "./fixtures/fake-gateway.ts";

type Any = Record<string, any>;

const ctx = { base: "https://gateway.blacksand.example:8080" };
const gateway = await fakeGateway();
let unique = 0;
const rendered = (agent: Agent) => ({ script: agent.script, files: agent.files(ctx) });

/** How each adapter shows full access, no approvals, in what it renders. */
const FULL_ACCESS: Record<AgentName, (r: ReturnType<typeof rendered>, agent: Agent) => void> = {
  // No harness at all: the runner's own script, nothing that could prompt or sandbox.
  fake: (r, agent) => {
    assert.equal(r.script, "exec node /run/blacksand/inputs/fake-agent.ts\n");
    assert.deepEqual(r.files, {});
    assert.deepEqual(agent.settings, {});
  },
  claude: (r, agent) => {
    assert.equal(agent.settings.permission_mode, "bypassPermissions");
    assert.deepEqual(r.script.match(/--permission-mode \S+/g), ["--permission-mode bypassPermissions"], "one permission mode, bypassPermissions");
    assert.doesNotMatch(r.script, /--allowedTools|--permission-prompt-tool|--settings/, "no tool limits or permission prompts");
    // The one tool setting removes the vendor-run tools (web search and fetch run on the provider's side), nothing local.
    assert.deepEqual(r.script.match(/--disallowedTools \S+/g), ["--disallowedTools WebSearch,WebFetch"]);
  },
  codex: (r, agent) => {
    assert.equal(agent.settings.sandbox_mode, "danger-full-access");
    assert.equal(agent.settings.approval_policy, "never");
    const config = r.files["codex-config.toml"] ?? "";
    assert.deepEqual(config.match(/^(?:sandbox_mode|approval_policy) = .*$/gm), ['approval_policy = "never"', 'sandbox_mode = "danger-full-access"']);
    assert.doesNotMatch(config, /\[sandbox_workspace_write\]|workspace-write|read-only|on-request|untrusted/, "no inner sandbox settings left");
    assert.doesNotMatch(r.script, /--sandbox|\s-s\s|--ask-for-approval|\s-a\s|--full-auto|--dangerously|-c\s/, "set in config.toml, never by flags");
  },
  grok: (r, agent) => {
    assert.equal(agent.settings.permission_mode, "bypassPermissions");
    assert.deepEqual(r.script.match(/--permission-mode \S+/g), ["--permission-mode bypassPermissions"], "one permission mode, bypassPermissions");
    assert.doesNotMatch(r.script, /--sandbox|GROK_SANDBOX|--allow |--deny |--tools /, "no inner sandbox, no tool rules");
  },
  // Qualification only; its permission profile is untested (spec §5.4), so none is set: no inner sandbox or prompts are configured.
  muse: (r) => {
    assert.doesNotMatch(r.script, /--permission-profile|--workspace|sandbox/, "no permission profile or sandbox of its own");
  },
  agy: (r) => {
    assert.doesNotMatch(r.script, /sandbox|--approval|--permission/, "no inner sandbox or approvals");
  },
  // No harness: the runner's fixed script, which rebuilds the caller's argv from read-only files and execs it, as data.
  command: (r, agent) => {
    assert.deepEqual(r.files, {});
    assert.deepEqual(agent.settings, {});
    assert.equal(agent.provider, null, "a model only if the caller grants one");
    assert.doesNotMatch(r.script, /\beval\b|\$\(\s*\$|\bsh -c\b/, "nothing the caller gives is run as shell code");
    assert.deepEqual(r.script.match(/^exec .*$/gm), ['exec "$@"']);
  },
};

test("every registered adapter runs with full access and no approvals", () => {
  for (const [name, agent] of Object.entries(AGENTS)) {
    const check = FULL_ACCESS[name as AgentName];
    assert.ok(check, `adapter ${name} has no full-access check: add one to FULL_ACCESS`);
    check(rendered(agent), agent);
  }
});

/**
 * The launch profile's hash per adapter (the gateway's profileSha256, which qualification evidence names). A change to an
 * adapter's script, files or environment changes its hash and needs a new qualification: update this table only with that.
 */
const PROFILE_SHA256: Record<AgentName, string> = {
  fake: "b7d7004afdb299f94013915c7158c66de642fbfa8d3e4d7edb0ab436d8f7f7d7",
  claude: "9c9510b773c10dbe4a5b770d20175fed64dbcf64fbeb7956323681d22c1cffd7",
  codex: "1786a32429e6000d7acf04dfea09899bd5458858ae125bb551db1403d5343e4d",
  grok: "abf3d78c165665b15259c6beb27583299b456051c71e63c26685f0664b452335",
  muse: "09e3c17e1c09923325b798755d9592b4b7571dc5c8413161273031409e7c43e3",
  agy: "3768c6b80b9bb5ab5869ae06e106c0cddc66eb4f761e2f03eb5d906ed83e80c8",
  command: "18144f628b2bcbdbaccbc6fe5a1f2cdcfd1eca2564b3da876c212efd41e37e32",
};

// Protects: what an adapter launches is exactly its launch profile, so what the owner's capture qualified is what runs.
// Breaks if: agentEnv, `script` or `files` stop being the profile rendered with the sandbox's values, the profile carries an
// installation value or a secret, or an adapter changes without its profile hash changing in PROFILE_SHA256.
test("each adapter launches its launch profile rendered with the sandbox's values: one template, one renderer, a stable hash", () => {
  const g = { name: "gateway.blacksand.example", ip: "10.0.0.7", dataPort: 8080, connectPort: 3128 };
  const key = "k".repeat(64);
  const deadline = "2026-11-01T01:00:00.000Z";
  for (const agent of Object.values(AGENTS)) {
    const profile = launchProfile(agent);
    const model = agent.provider ? "claude-opus-5-5" : null;
    const vars: Partial<Record<ProfileVar, string>> = {
      BLACKSAND_INPUTS: "/run/blacksand/inputs", BLACKSAND_TOOLS: TOOLS_MOUNT, BLACKSAND_HOME: HOME_MOUNT, BLACKSAND_CA_FILE: GATEWAY_CA,
      BLACKSAND_RUN_KEY: key, BLACKSAND_BASE_URL: gatewayBase(g), BLACKSAND_PROXY_URL: `https://run:${key}@${g.name}:${g.connectPort}`,
      BLACKSAND_NO_PROXY: `${g.name},${g.ip}`, BLACKSAND_GATEWAY_NAME: g.name, BLACKSAND_DEADLINE: deadline, ...(model ? { BLACKSAND_MODEL: model } : {}),
    };
    const rendered = renderProfile(profile, vars);
    assert.deepEqual(rendered.env, agentEnv(g, model, key, deadline), agent.name);
    assert.deepEqual(rendered.files, { "agent.sh": agent.script, ...agent.files({ base: gatewayBase(g) }) }, agent.name);
    assert.equal(profile.env.HTTPS_PROXY, "${BLACKSAND_PROXY_URL}", agent.name);
    assert.doesNotMatch(JSON.stringify(profile), /\/run\/blacksand|\/home\/agent|\/opt\/agent-tools|gateway\.blacksand|k{64}/, `${agent.name}: no installation value or secret`);
    assert.equal(profileSha256(profile, [key]), PROFILE_SHA256[agent.name], `${agent.name}: its profile changed, so it needs a new qualification`);
  }
});

/** The user's token for an intranet endpoint every adapter's run is given: it must reach the gateway only. */
const USER_TOKEN = `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ aud: "api://wiki", exp: Date.parse("2026-11-01T01:00:00Z") / 1000 })).toString("base64url")}.user-token-signature`;

/** The Pod each adapter's run actually creates, through the runner against a scripted cluster and gateway, and its record. */
async function runPod(name: AgentName, { intranet: delegated = true } = {}) {
  const repo = fakeRepo();
  const cluster = fakeCluster(repo.head, repo.exportTar);
  const agent = AGENTS[name];
  const model = agent.provider === "openai" ? "gpt-6.1-sol" : agent.provider ? "claude-opus-5-5" : null;
  const base: Omit<RunSpec, "release"> = {
    repo: agent.provider ? repo.repo : null,
    prompt: agent.provider ? "p" : "",
    agent: name,
    model,
    models: model ? [model] : [],
    operations: model ? ["messages"] : [],
    billing: agent.provider ? [`subscription:${agent.provider}`] : [],
    tools: [],
    allow: [],
    image: AGENT_IMAGE,
    toolsImage: name === "fake" ? null : `blacksand.local/agent-tools@sha256:${"b".repeat(64)}`,
    tripwireImage: TRIPWIRE_IMAGE,
    gateway: gateway.settings,
    timeoutSeconds: 60,
    key: null,
    enableUnqualified: true,
    out: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-access-")), "out"),
    ...(delegated ? { intranet: new Map([["wiki", USER_TOKEN]]) } : {}),
    ...(name === "fake" ? { fake: { allowed: "", denied: "example.org:443", direct: [] } } : {}),
    ...(name === "command" ? { command: { argv: ["python3", "-I", "inputs/attempt.py"], inputs: { "attempt.py": Buffer.from("print(1)\n") } } } : {}),
  };
  const spec: RunSpec = { release: releaseOf(base), ...base };
  let hex = 0;
  const record = (await runOnce(spec, { kubectl: cluster.kubectl, now: () => Date.parse("2026-11-01T00:00:00Z") + hex * 1000, randomHex: (bytes) => (hex++ ? String(++unique).padStart(bytes * 2, "f") : "abcdef012345"), bundle: hostBundle, progress: () => {}, sleep: async () => {} })) as RunRecord;
  const created = cluster.calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items);
  const sandboxes = created.filter((o) => o.kind === "Sandbox");
  assert.equal(sandboxes.length, 1);
  return { record, sandbox: sandboxes[0] as Any, created, cluster };
}

test("the condition: every adapter's sandbox Pod is locked down, so full access inside it stays inside it", async () => {
  const classes = (setupObjects() as Any[]).filter((o) => o.kind === "RuntimeClass");
  const sandboxClass = classes.find((c) => c.metadata.name === FLOOR.runtimes.sandbox);
  assert.deepEqual(sandboxClass?.scheduling.nodeSelector, { [FLOOR.label]: FLOOR_ID }, "the sandbox RuntimeClass schedules only onto nodes with this floor");
  for (const name of Object.keys(AGENTS) as AgentName[]) {
    const { record, sandbox, created, cluster } = await runPod(name);
    const pod = sandbox.spec.podTemplate.spec as Any;
    const at = `adapter ${name}`;
    assert.equal(sandbox.apiVersion, SANDBOX_API);
    assert.equal(pod.runtimeClassName, FLOOR.runtimes.sandbox, at);
    // Non-root, no privilege escalation, every capability dropped: the Pod and each container, the tripwire included.
    assert.equal(pod.securityContext.runAsNonRoot, true, at);
    assert.notEqual(pod.securityContext.runAsUser, 0, at);
    for (const c of [...pod.initContainers, ...pod.containers]) {
      const sc = c.securityContext as Any;
      assert.equal(sc.runAsNonRoot, true, `${at}: ${c.name}`);
      assert.ok(Number.isInteger(sc.runAsUser) && sc.runAsUser > 0, `${at}: ${c.name}`);
      assert.equal(sc.allowPrivilegeEscalation, false, `${at}: ${c.name}`);
      assert.notEqual(sc.privileged, true, `${at}: ${c.name}`);
      assert.deepEqual(sc.capabilities, { drop: ["ALL"] }, `${at}: ${c.name} adds no capability`);
    }
    // No service-account token or account of its own, no host paths or host namespaces.
    assert.equal(pod.automountServiceAccountToken, false, at);
    assert.equal(pod.serviceAccountName, undefined, at);
    for (const field of ["hostNetwork", "hostPID", "hostIPC"]) assert.notEqual(pod[field], true, `${at}: ${field}`);
    for (const v of pod.volumes as Any[]) {
      const kinds = Object.keys(v).filter((k) => k !== "name");
      assert.ok(kinds.length === 1 && ["emptyDir", "configMap", "image"].includes(kinds[0] ?? ""), `${at}: volume ${v.name} is ${kinds.join(",")}`);
    }
    // No provider credential: nothing from a Secret, by volume or environment; the run creates no Secret at all.
    for (const c of [...pod.initContainers, ...pod.containers]) {
      assert.equal(c.envFrom, undefined, `${at}: ${c.name}`);
      for (const e of (c.env ?? []) as Any[]) assert.equal(e.valueFrom, undefined, `${at}: ${c.name} ${e.name}`);
    }
    assert.ok(!created.some((o) => o.kind === "Secret" || o.kind === "ServiceAccount"), at);
    assert.doesNotMatch(JSON.stringify(created), /secretKeyRef|secretRef|secretName|projected|hostPath|PRIVATE KEY/, at);
    // Nor the user's intranet token, anywhere the cluster sees: it went to the gateway's admission alone.
    assert.ok(cluster.calls.every((c) => !c.stdin.includes(USER_TOKEN) && !c.args.some((a) => a.includes(USER_TOKEN))), at);
    // Every mount but the workspace, scratch and HOME is read-only: the inputs, a command's input files, the tools image.
    for (const m of pod.containers[0].volumeMounts as Any[]) assert.ok(["/workspace", "/tmp", "/home/agent"].includes(m.mountPath) || m.readOnly === true, `${at}: ${m.mountPath} is read-only`);
    // A run with no model gets no model grant: the user's tokens, if it calls intranet endpoints, and nothing else.
    if (!record.agent.provider) {
      assert.deepEqual(record.policy.grants.allowedModels, [], at);
      assert.deepEqual(record.policy.grants.intranet, ["wiki"], at);
      assert.ok(pod.containers[0].volumeMounts.some((m: Any) => m.mountPath === COMMAND_INPUTS && m.readOnly), at);
      const bare = await runPod(name, { intranet: false });
      assert.deepEqual(bare.record.policy.grants, { allowedTools: [], allowedModels: [], billing: [], operations: [], egress: [], intranet: [], creditFallback: false, repos: {} }, `${at}, no intranet: no grant at all`);
      assert.equal(bare.record.run.complete, true, `${at}: ${bare.record.run.error}`);
    }
    // And the record says how the harness ran, and whether the adapter is qualified.
    assert.deepEqual(record.agent.settings, AGENTS[name].settings, at);
    assert.equal(record.agent.qualified, AGENTS[name].qualified, at);
    assert.equal(record.run.complete, true, `${at}: ${record.run.error} ${record.gateway.problems.join("; ")}`);
  }
});
