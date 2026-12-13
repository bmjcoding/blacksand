// Side-call projections from the k3s run (k3s fixes 5–8): what each genuine CLI's side reply is rebuilt into.
// Breaks if: an ungranted model, a nested object or an identity field reaches the sandbox, or a field the client needs is lost.

import assert from "node:assert/strict";
import { test } from "node:test";

import { validatePolicy } from "../src/policy.ts";
import { projectSide } from "../src/projections.ts";
import { operationShape } from "../src/providers.ts";
import { LOAD, examplePolicy } from "./fixture.ts";
import { grantPolicyJson } from "./stub-vendor.ts";

// K3S-F5: Codex's models reply keeps only granted models and the typed fields Codex reads, base_instructions as sent.
test("K3S-F5 codex-models: granted models only, Codex's typed fields, its own base_instructions kept", () => {
  const reply = projectSide("codex-models", {
    models: [
      { slug: "demo-codex", display_name: "Demo", base_instructions: "vendor text", shell_type: "default", visibility: "list", supported_in_api: true, priority: 1, account_email: "owner@example.com", internal: { x: 1 } },
      { slug: "other", display_name: "Other" },
    ],
    etag: "e",
  }, ["demo-codex"]);
  assert.deepEqual(reply, { models: [{ slug: "demo-codex", display_name: "Demo", shell_type: "default", visibility: "list", supported_in_api: true, priority: 1, base_instructions: "vendor text" }] });
});

// K3S-6/7: Grok (`data`) and Muse (`models`) lists keep granted models and flat typed fields only.
test("K3S-6 K3S-7 list-models: granted models only, flat fields only, both list shapes", () => {
  assert.deepEqual(projectSide("list-models", { object: "list", data: [{ id: "demo-grok", object: "model", created: 1, owner: { email: "x" } }, { id: "other" }] }, ["demo-grok"]), { object: "list", data: [{ id: "demo-grok", object: "model", created: 1 }] });
  assert.deepEqual(projectSide("list-models", { models: [{ slug: "demo-muse", aliases: ["m"] }, { slug: "x" }] }, ["demo-muse"]), { models: [{ slug: "demo-muse", aliases: ["m"] }] });
});

// K3S-8: agy's userinfo keeps the opaque id only; fetchAvailableModels lists granted models only; other Cloud Code side replies
// lose personal identity fields and keep the rest.
test("K3S-8 agy side calls: userinfo id only, granted models only, identity fields removed", () => {
  assert.deepEqual(projectSide("userinfo", { id: "123", email: "owner@example.com", name: "Owner", picture: "https://x" }, []), { id: "123" });
  assert.deepEqual(projectSide("agy-models", { models: { "demo-agy": { maxTokens: 1 }, "gemini-other": {} }, defaultAgentModelId: "demo-agy" }, ["demo-agy"]), { models: { "demo-agy": { maxTokens: 1 } }, defaultAgentModelId: "demo-agy" });
  assert.deepEqual(projectSide("cloudcode-side", { currentTier: { id: "free", name: "Free" }, user: { email: "owner@example.com", givenName: "O" }, experiments: [{ name: "e1" }] }, []), { currentTier: { id: "free", name: "Free" }, user: {}, experiments: [{ name: "e1" }] });
});

// K3S-5..8: every new side row compiles against the operation table, Muse's catalog path at the origin root included.
test("K3S-5 K3S-6 K3S-7 K3S-8 every side row the clients called loads in a qualification policy", () => {
  const p = examplePolicy();
  grantPolicyJson(p);
  const policy = validatePolicy(p, LOAD);
  for (const id of ["codex-models", "grok-models", "muse-models", "agy-userinfo", "agy-loadCodeAssist", "agy-listExperiments", "agy-fetchAdminControls", "agy-retrieveUserQuotaSummary", "agy-fetchUserInfo", "agy-fetchAvailableModels"]) {
    const route = policy.routes.get(id);
    assert.ok(route, id);
    assert.equal(route.shape.kind, "side", id);
    assert.notEqual(route.shape.projection, null, `${id} has a typed projection`);
  }
  assert.equal(policy.routes.get("codex-responses")!.maxOutputTokens, 32000);
});

// K3S-7: Muse Code's catalog sits at its base's origin root, so `/muse-code/` is Meta's second local prefix; nobody else gets it.
test("K3S-7 /muse-code/ is a Meta local path only; other prefixes stay refused", () => {
  const load = (mutate: (p: Record<string, any>) => void) => { const p = examplePolicy(); grantPolicyJson(p); mutate(p); return validatePolicy(p, LOAD); };
  assert.equal(load(() => {}).routes.get("muse-models")!.path, "/muse-code/models");
  assert.throws(() => load((p) => (p.providers.grok.routes["grok-models"].path = "/muse-code/models")), /must start with \/grok\//);
  assert.throws(() => load((p) => (p.providers.meta.routes["muse-models"].path = "/other/models")), /must start with \/meta\/ or \/muse-code\//);
});

// K3S-F5: Codex's models request carries its own version; only that one query shape is in the compiled table.
test("K3S-F5 codex models: client_version query compiles, any other query has no protocol match", () => {
  const load = (url: string) => { const p = examplePolicy(); grantPolicyJson(p); p.providers.openai.routes["codex-models"].url = url; return validatePolicy(p, LOAD); };
  assert.equal(operationShape("openai", "GET", "/backend-api/codex/models", "?client_version=0.177.3")?.kind, "side");
  for (const search of ["", "?client_version=", "?client_version=0.177.3&x=1", "?other=1", `?client_version=${"9".repeat(80)}`]) {
    assert.equal(operationShape("openai", "GET", "/backend-api/codex/models", search), null, search);
  }
  assert.throws(() => load("https://chatgpt.com/backend-api/codex/models?client_version=0.177.3&debug=1"), /has no compiled protocol match/);
});

// K3S-10: the shipped example carries Claude Code's real qualification fixtures: its exact User-Agent, its four betas, a cap it sends.
test("K3S-10 example fixtures: Claude Code's exact User-Agent, four betas and an output cap of at least 128000", () => {
  const policy = validatePolicy(examplePolicy(), LOAD);
  const messages = policy.routes.get("messages")!;
  assert.equal(messages.fixtures?.qualificationUserAgent, "claude-cli/2.1.346 (external, sdk-cli)");
  assert.deepEqual([...messages.betas].sort(), ["claude-code-20250219", "effort-2025-11-24", "interleaved-thinking-2025-05-14", "oauth-2025-04-20"]);
  assert.ok(policy.principals.get("lab")!.limits.maxOutputTokensPerCall >= 128000);
});

// R2 item 6 (k3s run 2): agy's registry names models outside `models` too: the default, the sort groups and every `*ModelIds`
// list. Left as sent, agy may pick an ungranted model the gateway then refuses.
test("R2-6 agy fetchAvailableModels: the default, sort groups and every *ModelIds list keep granted models only", () => {
  const reply = projectSide("agy-models", {
    models: { "demo-agy": { displayName: "Demo", model: "MODEL_X", modelProvider: "MODEL_PROVIDER_GOOGLE" }, "gemini-other": { displayName: "Other" } },
    defaultAgentModelId: "gemini-other",
    agentModelSorts: [{ displayName: "Recommended", groups: [{ modelIds: ["gemini-other", "demo-agy"] }] }],
    commandModelIds: ["gemini-other"], tabModelIds: ["demo-agy", "gemini-other"], tieredModelIds: ["demo-agy"], deprecatedModelIds: "not-a-list",
    groupedModels: [{ models: ["gemini-other"] }],
    tier: "standard",
  }, ["demo-agy"]);
  assert.deepEqual(reply, {
    models: { "demo-agy": { displayName: "Demo", model: "MODEL_X", modelProvider: "MODEL_PROVIDER_GOOGLE" } },
    agentModelSorts: [{ displayName: "Recommended", groups: [{ modelIds: ["demo-agy"] }] }],
    commandModelIds: [], tabModelIds: ["demo-agy"], tieredModelIds: ["demo-agy"],
    tier: "standard",
  });
  assert.equal(projectSide("agy-models", { models: {}, defaultAgentModelId: "demo-agy" }, ["demo-agy"]).defaultAgentModelId, "demo-agy", "a granted default stays");
});

// R2 item 7 (k3s run 2): the fixtures sign what the genuine clients sent: Muse's full build id, agy's userinfo through Go's
// client, Grok's null output cap answered by the route's cap, and rows for agy's writeTrajectoryAcls and AICode fetchConfig.
test("R2-7 fixtures: Muse's full User-Agent, agy userinfo's Go client, Grok's route cap, agy writeTrajectoryAcls and fetchConfig rows", () => {
  const p = examplePolicy();
  grantPolicyJson(p);
  const policy = validatePolicy(p, LOAD);
  assert.equal(policy.routes.get("muse-responses")!.fixtures?.qualificationUserAgent, "muse-build/1.4.28 (non-interactive; linux-aarch64; build 6e0a20b82fdab9e08ea5fa21cb894d1ef1d7e14c)");
  assert.equal(policy.routes.get("agy-userinfo")!.fixtures?.qualificationUserAgent, "Go-http-client/1.1");
  assert.ok((policy.routes.get("grok-responses")!.maxOutputTokens ?? 0) > 0);
  for (const id of ["agy-writeTrajectoryAcls", "agy-fetchConfig"]) assert.equal(policy.routes.get(id)?.shape.projection, "cloudcode-side", id);
  assert.equal(policy.routes.get("agy-fetchConfig")!.path, "/antigravity/aicode/v1alpha:fetchConfig");
});
