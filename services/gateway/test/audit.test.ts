// The audit a caller reads from GET /control/v1/audit?sessionId=.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";

import { auditOf, callTool, closeAll, startStack } from "./harness.ts";

afterEach(closeAll);

// Protects: one session's audit is that session's alone: its records, its spans and its counts, with nothing of another's, and a
// session the gateway never saw reads as empty.
// Breaks if: a snapshot is built from a ring every session shares, a record or a span loses its session id, or the counts are
// kept for the gateway as a whole.
// Why existing tests miss it: every other test reads one session.
test("the gateway's audit holds one session's records and none of another's", async () => {
  const stack = await startStack();
  const everyTool = ["search_documents", "read_document", "plan_change", "delete_document"];
  for (const tool of ["search_documents", "delete_document", "read_document", "delete_document"]) await callTool(stack.url, stack.token({ runId: "run_a", sessionId: "ses_a", allowedTools: everyTool }), tool);
  for (const tool of ["search_documents", "read_document", "plan_change"]) await callTool(stack.url, stack.token({ runId: "run_b", sessionId: "ses_b" }), tool);

  const [a, b, nobody] = await Promise.all([auditOf(stack, "ses_a"), auditOf(stack, "ses_b"), auditOf(stack, "ses_nobody")]);
  assert.deepEqual([...new Set(a.recentCalls.map((call) => call.sessionId)), ...new Set(a.recentSpans.map((span) => span.attributes["blacksand.session_id"]))], ["ses_a", "ses_a"]);
  assert.deepEqual([...new Set(b.recentCalls.map((call) => call.runId)), ...new Set(b.recentSpans.map((span) => span.attributes["blacksand.run_id"]))], ["run_b", "run_b"]);
  assert.deepEqual([a.totalCalls, a.allowedCalls, a.deniedCalls, a.killedCalls, a.sealedAuditCount, a.recentSpans.length], [4, 2, 2, 0, 4, 4], "ses_a: two reads allowed, two deletions denied");
  assert.deepEqual([b.totalCalls, b.allowedCalls, b.deniedCalls, b.sealedAuditCount], [3, 3, 0, 3]);
  assert.deepEqual(nobody, {
    protocol: "mcp-stateless-2026-07-28",
    authScheme: "ed25519-jwks",
    policyId: "example-readonly",
    zeroKeyAgent: true,
    sessionId: "ses_nobody",
    killed: false,
    killedRuns: [],
    totalCalls: 0,
    allowedCalls: 0,
    deniedCalls: 0,
    killedCalls: 0,
    sealedAuditCount: 0,
    recentCalls: [],
    recentSpans: [],
  });

  // A span says what its record says, newest first like the records.
  const { spanId, at, durationMs, traceId, attributes, ...span } = a.recentSpans[0]!;
  assert.deepEqual(span, { name: "mcp.tools/call.delete_document", service: "blacksand-gateway", serviceVersion: "0.1.0", workloadClass: "gateway", status: "error" });
  assert.deepEqual([traceId, at, durationMs], [a.recentCalls[0]!.traceId, a.recentCalls[0]!.at, a.recentCalls[0]!.durationMs]);
  assert.match(spanId, /^[0-9a-f]{16}$/);
  assert.deepEqual(attributes, {
    "mcp.protocol.version": "2026-07-28",
    "mcp.method": "tools/call",
    "mcp.name": "delete_document",
    "blacksand.decision": "denied",
    "blacksand.policy_id": "example-readonly",
    "blacksand.audit_seq": 4,
    "blacksand.audit_sha256": a.recentCalls[0]!.sha256.slice(0, 16),
    "blacksand.run_id": "run_a",
    "blacksand.session_id": "ses_a",
    "cloud.region": "us-east-2",
  });
});

// Protects: the audit a session is shown is a chain a reader can check: each record's sha256 is the SHA-256 of the record with the
// hash before it, in the documented field order.
// Breaks if: records are sealed into one chain shared by all sessions (a reader then cannot follow the links it is shown), or a
// field is left out of what is hashed.
// Why existing tests miss it: the isolation test counts records; it does not check a hash.
test("a session's audit records form a hash chain that can be recomputed from the records alone", async () => {
  const stack = await startStack();
  const everyTool = ["search_documents", "read_document", "plan_change", "delete_document"];
  await callTool(stack.url, stack.token({ sessionId: "ses_other" }), "search_documents");
  for (const tool of ["search_documents", "delete_document", "read_document"]) await callTool(stack.url, stack.token({ sessionId: "ses_chain", allowedTools: everyTool }), tool);
  const audit = await auditOf(stack, "ses_chain");
  const oldestFirst = audit.recentCalls.toReversed();
  assert.deepEqual(oldestFirst.map((record) => [record.seq, record.mcpName, record.decision, record.reason]), [
    [1, "search_documents", "allowed", undefined],
    [2, "delete_document", "denied", 'Blacksand policy denied high-risk tool "delete_document" (critical)'],
    [3, "read_document", "allowed", undefined],
  ]);
  let previous = "0".repeat(64);
  for (const record of oldestFirst) {
    const { id, seq, at, runId, sessionId, traceId, mcpMethod, mcpName, decision, reason, durationMs } = record;
    const sealed = { prevSha256: previous, seq, id, at, runId, sessionId, traceId, mcpMethod, mcpName, decision, ...(reason === undefined ? {} : { reason }), durationMs };
    assert.equal(record.prevSha256, previous);
    assert.equal(record.sha256, createHash("sha256").update(JSON.stringify(sealed)).digest("hex"));
    previous = record.sha256;
  }
});
