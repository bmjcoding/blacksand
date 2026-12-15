// The capture tool's canned vendor replies (k3s run 2, R5/R6): each must be an answer the genuine client accepts, in the shape
// the run's notes recorded, and must survive the gateway's own projection for the capture's model.
// Breaks if: a reply is a shape a client rejects (Muse retries a bare `response.completed`; Codex falls back on a partial
// model entry; agy calls `onboardUser` without a tier, or does not recognize a model without its enum and default).

import assert from "node:assert/strict";
import { test } from "node:test";

import { validatePolicy } from "../src/policy.ts";
import { projectSide } from "../src/projections.ts";
import { cannedReply } from "../scripts/qualify-capture.ts";
import { LOAD, examplePolicy } from "./fixture.ts";
import { grantPolicyJson } from "./stub-vendor.ts";

const policy = (() => { const p = examplePolicy(); grantPolicyJson(p); return validatePolicy(p, LOAD); })();
const seen = (body = "") => ({ method: "POST", url: "/", headers: {}, body: Buffer.from(body) });
const reply = (id: string, model: string) => cannedReply(policy.routes.get(id)!, seen(JSON.stringify({ model })), model);
const events = (body: string) => body.split("\n\n").filter(Boolean).map((frame) => JSON.parse(/^data: (.*)$/m.exec(frame)![1]!) as Record<string, any>);

test("R2-5 Responses: a complete stream in order, sequence numbers from 0, one finished text item", () => {
  const list = events(reply("muse-responses", "demo-muse").body);
  assert.deepEqual(list.map((e) => e.type), [
    "response.created", "response.in_progress", "response.output_item.added", "response.content_part.added", "response.output_text.delta",
    "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed",
  ]);
  assert.deepEqual(list.map((e) => e.sequence_number), list.map((_, i) => i));
  const done = list.at(-1)!.response;
  assert.equal(done.status, "completed");
  assert.equal(done.output[0].content[0].text, "OK");
  assert.equal(done.model, "demo-muse");
});

test("R2-5 Codex: a full model entry that survives the codex-models projection unchanged", () => {
  const body = JSON.parse(reply("codex-models", "demo-codex").body);
  const entry = body.models[0];
  for (const f of ["slug", "display_name", "supported_reasoning_levels", "shell_type", "visibility", "supported_in_api", "priority", "support_verbosity", "truncation_policy", "experimental_supported_tools", "apply_patch_tool_type", "base_instructions"]) assert.ok(Object.hasOwn(entry, f), f);
  assert.deepEqual(projectSide("codex-models", body, ["demo-codex"]), body);
});

test("R2-5 agy: loadCodeAssist carries a tier; the model registry names the model with its enum, default and sort group", () => {
  const load = JSON.parse(reply("agy-loadCodeAssist", "demo-agy").body);
  assert.deepEqual(Object.keys(load).sort(), ["allowedTiers", "cloudaicompanionProject", "currentTier"]);
  assert.deepEqual(Object.keys(load.currentTier).sort(), ["id", "name"]);
  const models = JSON.parse(reply("agy-fetchAvailableModels", "demo-agy").body);
  assert.deepEqual(Object.keys(models.models), ["demo-agy"]);
  assert.ok(models.models["demo-agy"].model && models.models["demo-agy"].modelProvider);
  assert.equal(models.defaultAgentModelId, "demo-agy");
  assert.deepEqual(projectSide("agy-models", models, ["demo-agy"]), models, "the projection keeps the whole registry for a granted model");
  // Other Cloud Code side calls stay `{}` (accepted in the run).
  assert.deepEqual(JSON.parse(reply("agy-listExperiments", "demo-agy").body), {});
});

test("R2-5 Cloud Code generate: one text candidate that finishes", () => {
  const [frame] = events(reply("agy-generate", "demo-agy").body);
  assert.deepEqual(frame!.response.candidates, [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }]);
});
