// Guard hooks v1 (S §6.4, Guard §4, §7 Phase 1) against a stub hook server over loopback: the wire, the verdict rules, both
// modes with both fail modes, and the guard record lines. Breaks if: a hook sees a gateway secret or a caller trace, an invalid or
// unapproved verdict counts, a failure is not mapped by mode and fail mode, a flag is not durable before release, a kill does not
// end a scan, or a guard line carries a payload or a hook reason.

import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";

import { effectOf, parseVerdict } from "../src/hooks.ts";
import { HOOK_TOKEN, ISS, MCP_TOKEN, type Harness, type Respond, call, delegation, harness, hookReply, journalFaults, json, mcp } from "./stub-tools.ts";

let h: Harness | null = null;
afterEach(async () => {
  mock.timers.reset();
  await h?.close();
  h = null;
});

/** A hook server whose answer the test switches between calls. */
function switchable(): { respond: Respond; set(r: Respond): void } {
  let current: Respond = hookReply({ version: 1, decision: "allow" });
  return { respond: (r, res) => current(r, res), set: (r) => (current = r) };
}

test("the hook wire: bearer, version header, a fresh trace matching traceparent, the guarded reply text, and no other secret", async () => {
  const dlg = delegation("api://wiki", Math.floor(Date.now() / 1000) + 3600);
  h = await harness();
  const { key, runId, sessionId } = await h.admit({ delegations: { wiki: dlg } });
  const answer = await mcp(h, key, call("read_document"), { traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01` });
  assert.equal(answer.status, 200);
  const sent = h.hooks.requests[0]!;
  assert.equal(sent.headers.authorization, `Bearer ${HOOK_TOKEN}`);
  assert.equal(sent.headers["x-blacksand-hook-version"], "1");
  const body = JSON.parse(sent.body) as Record<string, any>;
  assert.deepEqual(Object.keys(body).sort(), ["hookId", "payload", "runId", "sessionId", "stage", "tool", "traceId", "version"]);
  assert.equal(body.stage, "post_tool");
  assert.equal(body.runId, runId);
  assert.equal(body.sessionId, sessionId);
  assert.deepEqual(body.tool, { name: "read_document", risk: "low" });
  assert.equal(body.payload.contentType, "application/json");
  assert.match(body.payload.text, /plain tool output/);
  assert.match(body.traceId, /^[0-9a-f]{32}$/);
  assert.notEqual(body.traceId, "1".repeat(32));
  assert.match(String(sent.headers.traceparent), new RegExp(`^00-${body.traceId}-[0-9a-f]{16}-01$`));
  for (const secret of [MCP_TOKEN, HOOK_TOKEN, dlg, key]) assert.ok(!sent.body.includes(secret), "no gateway secret in a hook payload");
  // Taint came first, then one guard line, then the end.
  const guard = h.lines("guard");
  assert.equal(guard.length, 1);
  assert.equal(guard[0]!.parent, h.lines("call").find((l) => l.event === "accept")!.id);
  assert.deepEqual({ ...guard[0], v: 0, seq: 0, t: "", prev: "", parent: "", trace: "" }, {
    v: 0, seq: 0, t: "", prev: "", kind: "guard", event: "post_tool", iss: ISS, run: runId, session: sessionId, parent: "", trace: "", tool: "read_document",
    hook: "content_scan", mode: "audit", verdict: "allow", failure: null, failMode: "taint", effect: "record",
  });
  assert.equal(guard[0]!.trace, body.traceId);
  assert.ok(guard[0]!.seq < h.lines("call").find((l) => l.event === "end")!.seq);
});

test("verdict rules: version, decision, finite score in [0,1], approved detector only, no unknown keys", () => {
  const v = (x: unknown, detectors: string[] = []) => parseVerdict(Buffer.from(JSON.stringify(x)), { detectors });
  assert.equal(v({ version: 1, decision: "allow" })?.verdict, "allow");
  assert.equal(v({ version: 1, decision: "flag", score: 0.91, reason: "ignored text" })?.score, 0.91);
  assert.equal(v({ version: 1, decision: "deny", detector: "defender@1" }, ["defender@1"])?.detector, "defender@1");
  for (const bad of [
    { version: 2, decision: "allow" }, { version: 1, decision: "kill" }, { version: 1 }, { version: 1, decision: "allow", score: 1.5 },
    { version: 1, decision: "allow", score: -0.1 }, { version: 1, decision: "allow", score: "0.5" }, { version: 1, decision: "allow", detector: "unlisted" },
    { version: 1, decision: "allow", replacementPayload: "x" }, { version: 1, decision: "allow", reason: 5 }, [], "allow",
  ]) assert.equal(v(bad), null, JSON.stringify(bad));
  assert.equal(v({ version: 1, decision: "allow", detector: "other" }, ["defender@1"]), null, "a detector outside the approved list");
  assert.equal(parseVerdict(Buffer.from('{"version":1,"decision":"allow","decision":"deny"}'), { detectors: [] }), null, "duplicate keys");
  // Mode and fail mode decide the effect.
  const fail = { verdict: null, score: null, detector: null, failure: "timeout" as const };
  assert.deepEqual(effectOf({ mode: "audit", failMode: "closed" }, fail), { effect: "record", flag: null });
  assert.deepEqual(effectOf({ mode: "enforce", failMode: "taint" }, fail), { effect: "flag", flag: "hook_failure" });
  assert.deepEqual(effectOf({ mode: "enforce", failMode: "closed" }, fail), { effect: "block", flag: null });
});

test("enforce verdicts: allow passes, flag journals and continues (then whenFlagged refuses), deny journals and blocks", async () => {
  const hook = switchable();
  h = await harness({ hook: hook.respond, hookConfig: { mode: "enforce" } });
  const a = await h.admit();
  assert.equal((await mcp(h, a.key, call("read_document"))).status, 200);
  assert.equal(h.gw.journal.status(ISS, a.sessionId).flagged, null);
  hook.set(hookReply({ version: 1, decision: "flag", score: 0.8 }));
  assert.equal((await mcp(h, a.key, call("read_document"))).status, 200, "flag continues");
  assert.equal(h.gw.journal.status(ISS, a.sessionId).flagged?.by, "read_document:content_scan");
  const planned = await mcp(h, a.key, call("plan_change"));
  assert.equal(planned.headers["x-blacksand-refusal"], "tool_denied_flagged");
  assert.equal((await mcp(h, a.key, call("list_trusted"))).status, 200, "reads keep working");
  const b = await h.admit();
  hook.set(hookReply({ version: 1, decision: "deny" }));
  const denied = await mcp(h, b.key, call("read_document"));
  assert.equal(denied.status, 403);
  assert.equal(denied.headers["x-blacksand-refusal"], "guard_response_blocked");
  assert.ok(!denied.body.includes("plain tool output"));
  assert.equal(h.gw.journal.status(ISS, b.sessionId).flagged?.by, "read_document:content_scan");
  assert.deepEqual(h.lines("guard").map((l) => [l.verdict, l.effect]), [["allow", "pass"], ["flag", "flag"], ["deny", "block"]]);
  assert.equal(h.lines("call").filter((l) => l.event === "end").at(-1)?.refusal, "guard_response_blocked");
});

for (const mode of ["audit", "enforce"] as const) {
  for (const failMode of ["taint", "closed"] as const) {
    test(`a failing hook in ${mode} mode with failMode ${failMode}`, async () => {
      h = await harness({ hook: (_r, res) => json(res, 500, { error: "down" }), hookConfig: { mode, failMode } });
      const { key, sessionId } = await h.admit();
      const answer = await mcp(h, key, call("read_document"));
      const blocked = mode === "enforce" && failMode === "closed";
      assert.equal(answer.status, blocked ? 503 : 200);
      if (blocked) assert.equal(answer.headers["x-blacksand-refusal"], "guard_unavailable");
      assert.equal(h.gw.journal.status(ISS, sessionId).flagged?.by ?? null, mode === "enforce" && failMode === "taint" ? "read_document:content_scan" : null);
      assert.equal(h.gw.journal.status(ISS, sessionId).tainted?.by, "read_document", "taint holds whatever the hook did");
      const [line] = h.lines("guard");
      assert.equal(line?.failure, "status");
      assert.equal(line?.verdict, null);
      assert.equal(line?.effect, mode === "audit" ? "record" : failMode === "taint" ? "flag" : "block");
    });
  }
}

test("hook failures: an oversized reply, a redirect (not followed), an invalid or unapproved verdict", async () => {
  const hook = switchable();
  h = await harness({ hook: hook.respond, hookConfig: { mode: "enforce", detectors: ["defender@1"] } });
  const { key } = await h.admit();
  const cases: [Respond, string][] = [
    [(_r, res) => json(res, 200, { version: 1, decision: "allow", reason: "x".repeat(17_000) }), "oversize"],
    [(_r, res) => void res.writeHead(302, { location: `http://scanner.lab.svc:${h!.hooks.port}/elsewhere` }).end(), "status"],
    [hookReply({ version: 1, decision: "maybe" }), "protocol"],
    [hookReply({ version: 1, decision: "allow", detector: "unapproved@2" }), "protocol"],
    [(_r, res) => void res.writeHead(200, { "content-type": "application/json" }).end("not json"), "protocol"],
  ];
  for (const [respond] of cases) {
    hook.set(respond);
    assert.equal((await mcp(h, key, call("read_document"))).status, 200, "failMode taint flags and continues");
  }
  assert.deepEqual(h.lines("guard").map((l) => l.failure), cases.map(([, f]) => f));
  assert.equal(h.hooks.requests.length, cases.length, "no redirect was followed");
  hook.set(hookReply({ version: 1, decision: "allow", detector: "defender@1", score: 0.1 }));
  await mcp(h, key, call("read_document"));
  const last = h.lines("guard").at(-1)!;
  assert.deepEqual([last.verdict, last.detector, last.score, last.failure], ["allow", "defender@1", 0.1, null]);
  for (const line of h.lines("guard")) assert.equal(line.reason, undefined, "no hook reason is recorded");
});

test("a hook that does not answer in time is a timeout failure (fake clock)", async () => {
  h = await harness({ hook: () => {}, hookConfig: { mode: "enforce", failMode: "closed", timeoutMs: 3000 } });
  const { key } = await h.admit();
  mock.timers.enable({ apis: ["setTimeout"] });
  const pending = mcp(h, key, call("read_document"));
  await h.hooks.arrived(1);
  mock.timers.tick(3000);
  const answer = await pending;
  assert.equal(answer.status, 503);
  assert.equal(answer.headers["x-blacksand-refusal"], "guard_unavailable");
  assert.equal(h.lines("guard")[0]?.failure, "timeout");
});

test("a kill ends a scan in flight: the call ends killed, nothing is released and no verdict is recorded", async () => {
  h = await harness({ hook: () => {}, hookConfig: { mode: "enforce" } });
  const { key, runId } = await h.admit();
  const pending = mcp(h, key, call("read_document"));
  await h.hooks.arrived(1);
  h.gw.runs.killRun(ISS, runId, "owner", "operator");
  const answer = await pending;
  assert.equal(answer.status, 403);
  assert.equal(answer.headers["x-blacksand-refusal"], "run_killed");
  assert.equal(h.lines("guard").length, 0);
  assert.equal(h.lines("call").find((l) => l.event === "end")?.result, "killed");
});

test("a flag that cannot be made durable blocks the reply", async () => {
  const faults = journalFaults();
  h = await harness({
    fs: faults.fs, hook: hookReply({ version: 1, decision: "flag" }), hookConfig: { mode: "enforce" },
    policy: (p) => (p.tools.list_trusted.postHooks = ["content_scan"]),
  });
  const { key, sessionId } = await h.admit();
  faults.on = true;
  const answer = await mcp(h, key, call("list_trusted"));
  assert.equal(answer.status, 503);
  assert.equal(answer.headers["x-blacksand-refusal"], "taint_not_durable");
  assert.equal(h.gw.journal.status(ISS, sessionId).flagged?.by, "list_trusted:content_scan", "the flag applies in memory");
  assert.equal(h.gw.journal.status(ISS, sessionId).tainted, null, "a trusted tool never taints");
});

test("a concurrent call's flag applies before release; this call's own flag does not block it", async () => {
  let releaseTools: (() => void) | null = null;
  let first = true;
  h = await harness({
    hookConfig: { mode: "enforce" }, hook: hookReply({ version: 1, decision: "flag" }),
    tools: (r, res) => {
      const reply = () => json(res, 200, { jsonrpc: "2.0", id: (JSON.parse(r.body) as { id: unknown }).id, result: {} });
      if (first) {
        first = false;
        releaseTools = reply;
      } else reply();
    },
  });
  const { key } = await h.admit();
  const planned = mcp(h, key, call("plan_change", "p1"));
  await h.tools.arrived(1);
  // While plan_change waits on the tools server, another call's hook flags the session.
  assert.equal((await mcp(h, key, call("read_document", "r1"))).status, 200, "its own flag does not block it");
  (releaseTools as (() => void) | null)?.();
  const answer = await planned;
  assert.equal(answer.headers["x-blacksand-refusal"], "tool_denied_flagged");
});
