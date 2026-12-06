// The tool policy and the policy file: what a run may call, how often, and what the gateway does about a policy it cannot read.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";

import { loadGatewayPolicy } from "../src/policy.ts";
import { startBlacksandGateway } from "../src/server.ts";
import { CONTROL_TOKEN, EXAMPLE_POLICY_FILE, META, callTool, closeAll, examplePolicy, mcpPost, startStack, tracked } from "./harness.ts";

afterEach(closeAll);

// Protects: the gateway's tool policy. A tool the policy denies, a tool the policy does not name and a tool outside the run's
// token are each refused with the contract's message and never forwarded; a run's requests to /mcp are capped, the refused and
// the malformed ones counted with the rest; and the cap is each run's own.
// Breaks if: a denied or unlisted tool reaches the tools server, the token's own list is not consulted, the cap counts only the
// calls that were allowed, or one run's count is charged to another.
// Why existing tests miss it: the other tests call only tools the example policy allows, a few times each.
test("the gateway refuses tools the policy or the token does not allow, and caps a run's requests to /mcp", async () => {
  const stack = await startStack({ gateway: { policy: { ...examplePolicy(), maxCallsPerRun: 4 } } });
  const refusal = async (response: Response): Promise<unknown[]> => [response.status, response.headers.get("x-blacksand-refusal"), ((await response.json()) as { error: unknown }).error];
  const everyTool = ["search_documents", "read_document", "plan_change", "delete_document", "launch_rocket"];

  assert.deepEqual(await refusal(await callTool(stack.url, stack.token({ runId: "run_p", allowedTools: everyTool }), "delete_document", { id: "doc_1" })), [
    403,
    "tool_denied",
    { code: "tool_denied", message: 'Blacksand policy denied high-risk tool "delete_document" (critical)' },
  ]);
  assert.deepEqual(await refusal(await callTool(stack.url, stack.token({ runId: "run_p", allowedTools: ["search_documents"] }), "plan_change")), [
    403,
    "tool_denied",
    { code: "tool_denied", message: 'Tool "plan_change" is not in this run\'s allowed tools' },
  ]);
  assert.equal(stack.tools.requests.length, 0, "neither refused call reached the tools server");

  assert.equal((await callTool(stack.url, stack.token({ runId: "run_p" }), "search_documents")).status, 200);
  // A request that is not well formed counts against the run all the same.
  assert.equal((await mcpPost(stack.url, stack.token({ runId: "run_p" }), { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_documents", _meta: META } }, {})).status, 400);

  // That was the run's fourth request (two refused, one allowed, one malformed). The fifth is over the cap.
  assert.deepEqual(await refusal(await callTool(stack.url, stack.token({ runId: "run_p" }), "search_documents")), [
    429,
    "tool_rate_limit",
    { code: "tool_rate_limit", message: "This run has made its 4 tool calls." },
  ]);
  assert.equal((await callTool(stack.url, stack.token({ runId: "run_q" }), "search_documents")).status, 200, "the cap is per run");

  // A tool the policy does not name is refused even when the run's token lists it.
  assert.deepEqual(await refusal(await callTool(stack.url, stack.token({ runId: "run_r", allowedTools: everyTool }), "launch_rocket")), [
    403,
    "tool_denied",
    { code: "tool_denied", message: 'Tool "launch_rocket" is not in this run\'s allowed tools' },
  ]);
  assert.equal(stack.tools.requests.length, 2, "only the two allowed calls were forwarded");

  const health = await fetch(`${stack.url}/healthz`);
  assert.deepEqual([health.status, await health.json()], [200, { status: "ok", service: "blacksand-gateway", protocol: "2026-07-28", authScheme: "ed25519-jwks", policyId: "example-readonly", zeroKeyAgent: true }]);
});

// Protects: the policy is the one the operator named, or the gateway does not start. A named file that is missing, no file named
// at all, and a file without one of its limits each stop it; the shipped example is a policy the loader accepts.
// Breaks if: a missing policy falls back to some built-in one, or a policy without a limit is accepted (a comparison with a
// missing number is never true, so the run it applies to would have no cap at all).
// Why existing tests miss it: every other test hands the gateway a policy object that is already loaded and whole.
test("the gateway starts only on a policy that is named, readable and whole", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-policy-"));
  const start = (): Promise<unknown> => startBlacksandGateway({ upstreamMcpUrl: "http://127.0.0.1:9", tokenIssuer: "test-issuer", controlToken: CONTROL_TOKEN }).then(tracked);
  const before = process.env.BLACKSAND_POLICY_FILE;
  try {
    delete process.env.BLACKSAND_POLICY_FILE;
    await assert.rejects(start(), /no gateway policy is named: pass its path or set BLACKSAND_POLICY_FILE/);
    // A policy file that is named is the only policy: if it cannot be read the gateway does not start on another one.
    process.env.BLACKSAND_POLICY_FILE = path.join(dir, "no-such-policy.json");
    await assert.rejects(start(), /gateway policy not found \(looked in .*no-such-policy\.json\)$/);

    const whole = JSON.parse(fs.readFileSync(EXAMPLE_POLICY_FILE, "utf8")) as Record<string, unknown>;
    const broken: [string, Record<string, unknown>][] = [
      ["no maxCallsPerRun", { ...whole, maxCallsPerRun: undefined }],
      ["a maxLlmCallsPerRun of zero", { ...whole, maxLlmCallsPerRun: 0 }],
      ["a maxOutputTokensPerCall that is not a whole number", { ...whole, maxOutputTokensPerCall: 1.5 }],
      ["allowedModels that is not a list", { ...whole, allowedModels: "anthropic/claude-sonnet-5.5" }],
      ["no tools", { ...whole, tools: null }],
      ["no policyId", { ...whole, policyId: undefined }],
    ];
    for (const [what, policy] of broken) {
      const file = path.join(dir, "broken.json");
      fs.writeFileSync(file, JSON.stringify(policy));
      assert.throws(() => loadGatewayPolicy(file), /broken\.json is missing a required field$/, what);
    }

    process.env.BLACKSAND_POLICY_FILE = EXAMPLE_POLICY_FILE;
    const policy = loadGatewayPolicy();
    assert.deepEqual([policy.policyId, policy.maxCallsPerRun, policy.maxLlmCallsPerRun, policy.maxOutputTokensPerCall, policy.tools.delete_document?.effect], ["example-readonly", 24, 12, 16384, "deny"]);
  } finally {
    if (before === undefined) delete process.env.BLACKSAND_POLICY_FILE;
    else process.env.BLACKSAND_POLICY_FILE = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
