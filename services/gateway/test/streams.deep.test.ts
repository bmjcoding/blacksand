// Calls in flight: what a kill, a dying or silent provider, and an echoed key do to an answer that is already under way.
//
// Deep tier: these tests wait on wall time. The gateway's idle limit is a real timer, and the stand-in provider paces its chunks
// with real delays so that they arrive as separate reads.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { CLAUDE, PROVIDER_KEY, auditOf, callTool, closeAll, errorCode, fakeProvider, fakeTools, llmPost, startStack } from "./harness.ts";

afterEach(closeAll);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Protects: the Kill Switch is immediate. A tool call and a model stream that are in flight when it is pulled are cut, the upstream
// connections are dropped, and nothing more is delivered; a run kill reaches that run only; a restore lets the session work again.
// Breaks if: the kill is checked only when a request starts, so an open stream runs to its end after the switch is pulled.
// Why existing tests miss it: the restart test kills before the call starts.
test("a kill cuts calls already in flight, for the killed run or session only", async () => {
  // A tools server that never answers.
  const slowTools = await fakeTools(() => {});
  const provider = await fakeProvider((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    // More than the gateway's scrubber holds back, so the first event reaches the caller before the kill. A "quiet" answer starts
    // with less: the provider has answered, and nothing has reached the caller yet.
    response.write(request.body.includes("quiet") ? "data: one\n\n" : `data: one\n\n: ${"-".repeat(64)}\n\n`);
    // The rest would follow if the stream were left open.
    const later = setTimeout(() => response.end("data: two\n\n"), 1_500);
    response.on("close", () => clearTimeout(later));
  });
  const stack = await startStack({ providerUrl: provider.url, mcpUrl: slowTools.url });
  const killedRun = stack.token({ runId: "run_k", sessionId: "ses_k" });
  const sameSession = stack.token({ runId: "run_other", sessionId: "ses_k" });

  // A run kill: the killed run's in-flight tool call is refused at once, and the tools server's connection is dropped.
  const inflightTool = callTool(stack.url, killedRun, "search_documents");
  const held = await slowTools.arrived(1);
  assert.equal((await stack.control("POST", "/runs/run_k/kill", { sessionId: "ses_k" })).status, 200);
  const cutTool = await inflightTool;
  assert.deepEqual([cutTool.status, cutTool.headers.get("x-blacksand-refusal"), await errorCode(cutTool)], [403, "run_killed", "run_killed"]);
  await held.closed;

  // The same session's other run is untouched by a run kill: its stream opens and delivers.
  const stream = await llmPost(stack, sameSession, CLAUDE);
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  assert.ok(new TextDecoder().decode((await reader.read()).value).startsWith("data: one\n\n"));

  // A session kill: the open stream is broken before its second chunk, and the provider's connection is dropped.
  assert.equal((await stack.control("POST", "/sessions/ses_k/kill")).status, 200);
  await assert.rejects(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("the stream ended cleanly");
      assert.equal(new TextDecoder().decode(value).includes("two"), false);
    }
  }, /terminated|aborted|ECONNRESET|socket/i);
  await provider.requests[0]!.closed;

  const after = await llmPost(stack, sameSession, CLAUDE);
  assert.deepEqual([after.status, await after.json()], [403, { error: { code: "run_killed", message: "LLM access severed by Blacksand Kill Switch." } }]);
  const audit = await auditOf(stack, "ses_k");
  assert.ok(audit.recentCalls.some((call) => call.decision === "killed" && call.reason === "run_killed: in-flight call aborted by Blacksand Kill Switch" && call.mcpMethod === "llm/invoke"));
  assert.ok(audit.recentCalls.some((call) => call.decision === "killed" && call.reason === "run_killed: in-flight call aborted by Blacksand Kill Switch" && call.mcpMethod === "tools/call" && call.mcpName === "search_documents"));

  // Restored, the session's other run works again; the killed run does not.
  assert.equal((await stack.control("POST", "/sessions/ses_k/restore")).status, 200);
  assert.equal((await llmPost(stack, sameSession, CLAUDE)).status, 200);
  assert.equal((await llmPost(stack, killedRun, CLAUDE)).status, 403);

  // A kill that lands after the provider has started answering but before any byte went to the caller is still a 403 the
  // caller can read, not a dropped connection.
  const quiet = llmPost(stack, sameSession, CLAUDE, {}, {}, "language-model", "quiet");
  await provider.arrived(3);
  await sleep(100); // waits on time itself: the gateway has to have read the provider's status line and first bytes
  assert.equal((await stack.control("POST", "/sessions/ses_k/kill")).status, 200);
  const cutQuiet = await quiet;
  assert.deepEqual([cutQuiet.status, cutQuiet.headers.get("x-blacksand-refusal"), await errorCode(cutQuiet)], [403, "run_killed", "run_killed"]);
});

// Protects: a stream never hangs its caller. A provider that dies mid-body, or goes silent, ends the caller's response: with a
// broken stream once bytes have been passed on, and with a readable refusal (502, 504) while none have; a slow provider that keeps
// sending is given as long as it needs.
// Breaks if: an upstream failure after the status line is swallowed, the status line is sent before there is a byte to follow it
// (a fault then can only break the connection), or the idle timer is turned back into a whole-body deadline.
// Why existing tests miss it: every other fake provider answers in full at once.
test("a model stream that dies or stalls ends the caller's response, and a slow steady one completes", async () => {
  const provider = await fakeProvider(async (request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    // "late" answers start with more than the gateway's scrubber holds back, so bytes have reached the caller when the fault comes;
    // the others start with less, so nothing has.
    response.write(request.body.includes("late") ? `data: first\n\n: ${"-".repeat(64)}\n\n` : "data: first\n\n");
    if (request.body.includes("dies")) return void setTimeout(() => response.destroy(), 50);
    if (request.body.includes("stalls")) return;
    // Steady: a chunk every 100 ms for longer than the idle limit.
    for (let i = 0; i < 6; i++) {
      await sleep(100);
      response.write(`data: chunk-${i}\n\n`);
    }
    response.end();
  });
  const stack = await startStack({ providerUrl: provider.url, gateway: { llmIdleTimeoutMs: 300 } });
  const call = (say: string): Promise<Response> => llmPost(stack, stack.token({ runId: `run_${say.replace(" ", "_")}` }), CLAUDE, {}, {}, "language-model", say);
  const broken = /terminated|aborted|ECONNRESET|socket/i;

  // After the caller has bytes, the only signal left is a broken stream.
  await assert.rejects(call("dies late").then((response) => response.text()), broken);
  const stalledAt = Date.now();
  await assert.rejects(call("stalls late").then((response) => response.text()), broken);
  assert.ok(Date.now() - stalledAt < 2_000, "the stalled stream is ended by the idle limit, not left open");

  // Before the caller has any, the status line is still unsent, and the fault is answered as a refusal it can read.
  const died = await call("dies");
  assert.deepEqual([died.status, died.headers.get("x-blacksand-refusal"), await errorCode(died)], [502, "upstream_unavailable", "upstream_unavailable"]);
  const stalled = await call("stalls");
  assert.deepEqual([stalled.status, await errorCode(stalled)], [504, "upstream_timeout"]);

  assert.equal(await (await call("steady")).text(), `data: first\n\n${[0, 1, 2, 3, 4, 5].map((i) => `data: chunk-${i}\n\n`).join("")}`);
});

// Protects: a literal echo of the provider key never reaches a caller, wherever a provider puts it: split across two chunks of a
// stream, whole in one chunk, in the content type, or in another response header. What the scrubber holds back does not depend on
// whether the text looks like a secret, and it never splits a character.
// Breaks if: scrubbing goes back to chunk by chunk, the provider's response headers are passed through, the holdback depends on
// whether a chunk ends like a secret (a caller who can shape the model's output could then learn a secret a character at a time),
// or the cut lands inside a surrogate pair.
// Why existing tests miss it: no other fake provider echoes the key in a stream.
test("an echoed provider key is scrubbed across chunks and headers, with a holdback that does not depend on the text", async () => {
  /** The provider waits at each gate until the test opens it, so the test knows which of its chunks the gateway has received. */
  const gates: Array<() => void> = [];
  const gate = (): Promise<void> => new Promise((resolve) => gates.push(resolve));
  const provider = await fakeProvider(async (request, response) => {
    response.writeHead(200, { "content-type": `text/event-stream; note=${PROVIDER_KEY}`, "x-debug-authorization": `Bearer ${PROVIDER_KEY}`, "set-cookie": "upstream=1" });
    if (request.body.includes("emoji")) {
      // The holdback's cut falls between the two halves of the emoji's surrogate pair.
      response.write(`abc😀${"1".repeat(29)}`);
      await sleep(60);
      return void response.end("2".repeat(40));
    }
    if (request.body.includes("prefix") || request.body.includes("plain")) {
      // Three chunks of one length. In the "prefix" run the first ends with the start of the provider key; in the "plain" run
      // nothing in any chunk resembles a secret.
      response.write(request.body.includes("prefix") ? `${"a".repeat(50)}${PROVIDER_KEY.slice(0, 10)}` : "a".repeat(60));
      await gate();
      response.write("b".repeat(60));
      await gate();
      return void response.end("c".repeat(60));
    }
    response.write(`data: split ${PROVIDER_KEY.slice(0, 11)}`);
    await sleep(40);
    response.write(`${PROVIDER_KEY.slice(11)} and whole ${PROVIDER_KEY} and a near miss ${PROVIDER_KEY.slice(0, 20)}`);
    await sleep(40);
    response.end(`!\n\n`);
  });
  const stack = await startStack({ providerUrl: provider.url });

  const response = await llmPost(stack, stack.token(), CLAUDE);
  const text = await response.text();
  assert.equal(text, "data: split [REDACTED_BY_BLACKSAND_GATEWAY] and whole [REDACTED_BY_BLACKSAND_GATEWAY] and a near miss vck_live_secret_do_n!\n\n");
  assert.deepEqual(
    [...response.headers.keys()].filter((name) => !["connection", "date", "keep-alive", "transfer-encoding"].includes(name)).sort(),
    ["cache-control", "content-type", "x-accel-buffering"],
    "of the provider's headers only the content type is passed on",
  );
  assert.equal(response.headers.get("content-type"), "text/event-stream; note=[REDACTED_BY_BLACKSAND_GATEWAY]", "and the key is scrubbed from it");

  // How much is released does not depend on what the text holds: text ending with the start of the provider key is released on
  // the same schedule as text that resembles nothing. The key is 31 characters, so 30 are held back until the stream ends. The
  // measure is the bytes released in total once each of the provider's chunks has arrived, so it does not depend on how the
  // transport groups them into reads.
  const releasedPerStage = async (marker: string): Promise<number[]> => {
    const reader = (await llmPost(stack, stack.token({ runId: `run_${marker}` }), CLAUDE, {}, {}, "language-model", marker)).body!.getReader();
    let total = 0;
    let pending: ReturnType<typeof reader.read> | null = null;
    // Waits on time itself: a quiet window after a chunk means the gateway has released all it will release for that chunk.
    const settle = async (): Promise<number> => {
      for (;;) {
        pending ??= reader.read();
        const next = await Promise.race([pending, sleep(250).then(() => null)]);
        if (next === null) return total;
        pending = null;
        if (next.done) return total;
        total += next.value.byteLength;
      }
    };
    const totals = [await settle()];
    for (let stage = 0; stage < 2; stage++) {
      gates.shift()!();
      totals.push(await settle());
    }
    return totals;
  };
  assert.deepEqual(await releasedPerStage("prefix"), [30, 90, 180]);
  assert.deepEqual(await releasedPerStage("plain"), [30, 90, 180]);

  // A character is never cut in two by the holdback.
  assert.equal(await (await llmPost(stack, stack.token({ runId: "run_emoji" }), CLAUDE, {}, {}, "language-model", "emoji")).text(), `abc😀${"1".repeat(29)}${"2".repeat(40)}`);
});

// Protects: a tools server that never answers costs a caller the gateway's limit and no more: the call ends as a 504 the caller
// can read, the tools server's connection is dropped, and the audit says why.
// Breaks if: the per-call deadline on the MCP upstream is removed, or its expiry is reported as the tools server being unreachable.
// Why existing tests miss it: the in-flight test ends its held call with a kill, never by waiting it out.
test("a tools server that does not answer in time is a 504", async () => {
  const slowTools = await fakeTools(() => {});
  const stack = await startStack({ mcpUrl: slowTools.url, gateway: { mcpTimeoutMs: 200 } });
  const timedOut = await callTool(stack.url, stack.token({ sessionId: "ses_slow" }), "search_documents");
  assert.deepEqual([timedOut.status, timedOut.headers.get("x-blacksand-refusal"), await errorCode(timedOut)], [504, "upstream_timeout", "upstream_timeout"]);
  await slowTools.requests[0]!.closed;
  assert.deepEqual((await auditOf(stack, "ses_slow")).recentCalls.map((record) => [record.decision, record.reason]), [["allowed", "upstream_timeout"]]);
});
