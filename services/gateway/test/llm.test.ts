// POST /llm/v1/language-model: what the gateway lets through to the model provider, and what it meters on the way back.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { CLAUDE, GPT, PROVIDER_KEY, asks, closeAll, errorCode, examplePolicy, fakeProvider, llmPost, ok, sse, startStack, textTurn, usage } from "./harness.ts";

afterEach(closeAll);

// Protects: the LLM route enforces policy on the traffic an SDK really sends. The model is the one in the ai-language-model-id
// header; it and a model in the body must be allowed by the policy and the token; the body carries only the accepted fields, no
// provider options and no tool the provider executes; only one path is proxied; only allowlisted headers and the gateway's own key
// travel upstream; a call states a bounded output size; a run's calls are capped. The route asks nothing of its caller beyond the
// token, so a token minted for another kind of caller (here one with no tools) works on it.
// Breaks if: only a body model is checked (the SDK sends none), the body is forwarded unexamined (a provider-executed tool or a
// fallback model then runs outside policy and audit), other /llm/v1 paths are forwarded with the key, or caller headers are
// forwarded wholesale.
// Why existing tests miss it: the other tests only ever ask for models and paths the policy allows.
test("the LLM route proxies one path, for allowed models, within a per-run budget, with only its own headers upstream", async () => {
  const provider = await fakeProvider((_request, response) => ok(response, textTurn("ok")));
  const stack = await startStack({ providerUrl: provider.url, gateway: { policy: { ...examplePolicy(), maxLlmCallsPerRun: 2, maxOutputTokensPerCall: 16384 } } });
  const token = stack.token({ runId: "run_llm", allowedModels: [CLAUDE] });
  const refused = async (response: Response): Promise<unknown[]> => [response.status, await errorCode(response)];

  assert.deepEqual(await refused(await llmPost(stack, stack.token({ runId: "run_llm", allowedModels: ["evil/unlisted-model"] }), "evil/unlisted-model")), [403, "model_denied"], "a model the policy does not list, even when the token names it");
  assert.deepEqual(await refused(await llmPost(stack, token, GPT)), [403, "model_denied"], "a model the policy lists but this token does not");
  assert.deepEqual(await refused(await llmPost(stack, token, null)), [400, "model_required"]);
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { model: GPT })), [400, "model_mismatch"]);
  // The body is held to the accepted fields. Provider options (fallback models, routing, keys) are refused wherever they appear,
  // and so is a tool the provider would run itself, outside the MCP policy and its audit.
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { providerOptions: { gateway: { models: ["evil/unlisted-model"] } } })), [400, "body_field_denied"], "a fallback model smuggled in the body");
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { reasoning: "max" })), [400, "body_field_denied"]);
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { headers: { "x-extra": "1" } })), [400, "body_field_denied"]);
  const functionTool = { type: "function", name: "search_documents", description: "Search the documents.", inputSchema: { type: "object", properties: {} } };
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { tools: [{ ...functionTool, providerOptions: { gateway: { order: ["bedrock"] } } }] })), [400, "provider_options_denied"]);
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { tools: [functionTool, { type: "provider", id: "gateway.perplexity_search", name: "perplexity_search", args: {} }] })), [403, "provider_tool_denied"]);
  // Options buried deeper than the check goes are refused with the rest: what cannot be checked does not pass.
  let buried: unknown = { providerOptions: { gateway: { models: ["evil/unlisted-model"] } } };
  for (let depth = 0; depth < 80; depth++) buried = [buried];
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { prompt: [{ role: "user", content: [{ type: "text", text: "hi" }, buried] }] })), [400, "provider_options_denied"]);
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { maxOutputTokens: undefined })), [400, "max_output_tokens_invalid"]);
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, { maxOutputTokens: 16385 })), [400, "max_output_tokens_invalid"], "one more than the policy's most");
  for (const route of ["image-model", "embedding-model", "language-model/extra", "config"]) {
    assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE, {}, {}, route)), [404, "not_found"], `/llm/v1/${route} is not proxied`);
  }
  assert.deepEqual(await refused(await llmPost(stack, "not-a-token", CLAUDE)), [401, "malformed_jwt"]);
  assert.equal(provider.requests.length, 0, "no refused call reached the provider");

  const allowed = await llmPost(stack, token, CLAUDE, { model: CLAUDE, tools: [functionTool], toolChoice: { type: "auto" }, maxOutputTokens: 16384 }, { "ai-o11y-project-id": "prj_attacker", "x-vercel-ai-gateway-team": "attacker-team", "ai-gateway-auth-method": "oidc", cookie: "a=b" });
  assert.equal(allowed.status, 200);
  assert.match(await allowed.text(), /"delta":"ok"/);
  const sent = provider.requests[0]!.headers;
  assert.equal(sent.authorization, `Bearer ${PROVIDER_KEY}`, "the run token is replaced by the gateway's key");
  assert.deepEqual(
    Object.keys(sent)
      .filter((name) => name.startsWith("ai-") || name.startsWith("x-") || name === "cookie")
      .sort(),
    ["ai-gateway-auth-method", "ai-language-model-id", "ai-language-model-streaming"],
  );
  assert.deepEqual([sent["ai-gateway-auth-method"], sent["ai-language-model-id"], sent["user-agent"]], ["api-key", CLAUDE, "blacksand-gateway/0.1"]);

  // The second allowed call is the run's last; another run, with a token that grants no tools, has its own budget.
  assert.equal((await llmPost(stack, token, CLAUDE)).status, 200);
  assert.deepEqual(await refused(await llmPost(stack, token, CLAUDE)), [429, "llm_rate_limit"]);
  assert.equal((await llmPost(stack, stack.token({ runId: "run_other", subject: "summarizer:ses_1", allowedTools: [] }), CLAUDE)).status, 200);

  // A gateway with no provider key serves no model calls, and says so.
  const keyless = await startStack();
  assert.deepEqual(await refused(await llmPost(keyless, keyless.token(), CLAUDE)), [503, "gateway_llm_unconfigured"]);
});

// Protects: the gateway meters what it proxied, by session and model, from the provider's own usage figures: a streamed answer's
// finish part, a JSON answer's usage, and a count of calls whose usage never arrived. A caller can price a session from this,
// whatever an agent reports.
// Breaks if: the reader stops finding usage in either response form, a cut stream is counted as metered, a call the provider
// refused is counted as served, or one session's usage is added to another's.
// Why existing tests miss it: no other test reads the usage endpoint.
test("the gateway reports each session's model usage from what the provider said it used", async () => {
  const provider = await fakeProvider((request, response) => {
    if (asks(request, "json")) return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(10, 0, 0, 5), warnings: [] }));
    if (asks(request, "cut")) {
      // The stream opens and is broken off before its finish part, once its first bytes are on their way.
      response.writeHead(200, { "content-type": "text/event-stream" });
      return void response.write(sse([{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t1" }]), () => response.destroy());
    }
    if (asks(request, "refused")) return void response.writeHead(529, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Overloaded" } }));
    ok(response, textTurn("ok", usage(500, 200, 100, 60)));
  });
  const stack = await startStack({ providerUrl: provider.url });
  const call = async (sessionId: string, runId: string, model: string, say = "hi"): Promise<void> => {
    const response = await llmPost(stack, stack.token({ sessionId, runId }), model, {}, {}, "language-model", say);
    await response.text().catch(() => {});
  };
  await call("ses_u", "run_u1", CLAUDE);
  await call("ses_u", "run_u1", CLAUDE, "json");
  await call("ses_u", "run_u1", CLAUDE, "cut");
  await call("ses_u", "run_u1", CLAUDE, "refused");
  await call("ses_u", "run_u2", GPT);
  await call("ses_else", "run_e1", CLAUDE);

  // Claude: 800 in and 60 out streamed, 10 and 5 in the JSON answer, one stream cut before its usage; the 529 is not a call served.
  assert.deepEqual(await (await stack.control("GET", "/sessions/ses_u/usage")).json(), {
    sessionId: "ses_u",
    models: [
      { model: CLAUDE, calls: 3, unmeteredCalls: 1, inputTokens: 810, outputTokens: 65 },
      { model: GPT, calls: 1, unmeteredCalls: 0, inputTokens: 800, outputTokens: 60 },
    ],
  });
  assert.deepEqual(await (await stack.control("GET", "/sessions/ses_nobody/usage")).json(), { sessionId: "ses_nobody", models: [] });
  assert.equal((await stack.control("GET", "/sessions/ses_u/usage", undefined, stack.token({ sessionId: "ses_u" }))).status, 401, "a run token cannot read usage");
});
