// The control plane and the Kill Switch's durable state.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";

import { createEd25519Authority } from "../src/ed25519-jwt.ts";
import { startBlacksandGateway } from "../src/server.ts";
import { CONTROL_TOKEN, ISSUER, MCP_TOKEN, PROVIDER_KEY, auditOf, callTool, closeAll, errorCode, examplePolicy, startStack, tracked } from "./harness.ts";

afterEach(closeAll);

// Protects: the control plane is apart from everything an agent holds. No run token and no other secret of the deployment opens
// it, the audit names a session or is refused, each route answers in the contract's shape, and a kill is itself in the audit.
// Breaks if: a run token is accepted on /control, the control token is compared loosely, /audit serves all sessions, or a
// browser page is let in.
// Why existing tests miss it: the kill tests below use the right token throughout.
test("the control plane takes only its own token, and its audit only a named session", async () => {
  const stack = await startStack();
  for (const bearer of [stack.token(), MCP_TOKEN, PROVIDER_KEY, CONTROL_TOKEN.slice(0, -1), `${CONTROL_TOKEN}x`, ""]) {
    const refused = await stack.control("POST", "/sessions/ses_1/restore", undefined, bearer);
    assert.equal(refused.status, 401);
    assert.equal(await errorCode(refused), "unauthorized");
  }
  assert.equal((await stack.control("GET", "/audit", undefined, stack.token())).status, 401);

  const noSession = await stack.control("GET", "/audit");
  assert.deepEqual([noSession.status, await errorCode(noSession)], [400, "session_required"]);

  assert.deepEqual(await (await stack.control("GET", "/sessions/ses_1/status")).json(), { killed: false, killedRuns: [] });
  assert.deepEqual(await (await stack.control("POST", "/sessions/ses_1/kill", { reason: "test" })).json(), { ok: true, killed: true });
  assert.deepEqual(await (await stack.control("POST", "/runs/run_9/kill", { sessionId: "ses_1" })).json(), { ok: true, killed: true });
  assert.deepEqual(await (await stack.control("GET", "/sessions/ses_1/status")).json(), { killed: true, killedRuns: ["run_9"] });
  assert.deepEqual(await (await stack.control("GET", "/sessions/ses_2/status")).json(), { killed: false, killedRuns: [] }, "another session's status shows none of this one's kills");
  assert.deepEqual(await (await stack.control("POST", "/sessions/ses_1/restore")).json(), { ok: true, killed: false });
  assert.deepEqual(await (await stack.control("GET", "/sessions/ses_1/status")).json(), { killed: false, killedRuns: ["run_9"] }, "a restore lifts the session's kill; a killed run stays killed");

  // Each kill is a record in the session's audit, under the reason it was given or the default one.
  const audit = await auditOf(stack, "ses_1");
  assert.deepEqual(
    audit.recentCalls.toReversed().map((record) => [record.runId, record.mcpMethod, record.mcpName, record.decision, record.reason]),
    [
      ["session_kill", "control/kill", "session:ses_1", "killed", "test"],
      ["run_9", "control/kill", "run:run_9", "killed", "Blacksand Kill Switch pulled"],
    ],
  );
  assert.deepEqual([audit.killed, audit.killedRuns, audit.killedCalls], [false, ["run_9"], 2]);

  assert.equal((await stack.control("POST", "/sessions/bad%20id/kill")).status, 400);
  assert.equal((await stack.control("GET", "/nothing")).status, 404);
  // A page in a browser has no business at the gateway, whatever it sends.
  const fromPage = await fetch(`${stack.url}/control/v1/sessions/ses_1/status`, { headers: { authorization: `Bearer ${CONTROL_TOKEN}`, origin: "https://evil.example" } });
  assert.deepEqual([fromPage.status, await errorCode(fromPage)], [403, "origin_forbidden"]);
});

// Protects: kills survive a gateway restart. A killed session and a killed run are still refused by a new gateway process reading
// the same journal, a restore survives too, and a token issued before the restart gains nothing from it.
// Breaks if: kill state lives only in memory, or the journal is written after the control call is answered.
// Why existing tests miss it: every other test keeps one gateway for its whole life.
test("a killed session and a killed run stay killed across a gateway restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-kills-"));
  try {
    const stack = await startStack({ gateway: { killStateFile: path.join(dir, "kills.jsonl") } });
    const inKilledSession = stack.token({ runId: "run_a", sessionId: "ses_killed" });
    const killedRun = stack.token({ runId: "run_b", sessionId: "ses_other" });
    const untouched = stack.token({ runId: "run_c", sessionId: "ses_other" });
    assert.equal((await stack.control("POST", "/sessions/ses_killed/kill", { reason: "before restart" })).status, 200);
    assert.equal((await stack.control("POST", "/runs/run_b/kill", { sessionId: "ses_other" })).status, 200);

    await stack.restart();
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_killed/status")).json(), { killed: true, killedRuns: [] });
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_other/status")).json(), { killed: false, killedRuns: ["run_b"] });
    const refused = await callTool(stack.url, inKilledSession, "search_documents");
    assert.deepEqual([refused.status, refused.headers.get("x-blacksand-refusal"), await refused.json()], [403, "run_killed", { error: { code: "run_killed", message: "Tool execution severed by Blacksand Kill Switch." } }]);
    assert.equal(await errorCode(await callTool(stack.url, killedRun, "search_documents")), "run_killed");
    assert.equal((await callTool(stack.url, untouched, "search_documents")).status, 200);

    assert.equal((await stack.control("POST", "/sessions/ses_killed/restore")).status, 200);
    await stack.restart();
    assert.equal((await callTool(stack.url, inKilledSession, "search_documents")).status, 200, "a restore is as durable as a kill");
    assert.equal((await callTool(stack.url, killedRun, "search_documents")).status, 403);
  } finally {
    await closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Protects: what the kill journal does when it cannot be trusted or cannot be committed. A journal with a damaged record stops the
// gateway from starting; a torn last line is dropped and the records before it hold; a kill whose commit fails after its
// replacement journal was written is in force anyway and answers 500 kill_not_durable; a restore whose commit fails is not
// applied; and after a restart the journal says exactly what the 200s said, never what a 500 attempted.
// Breaks if: a damaged record is skipped (the kill it held is then lifted at restart), a failed kill is left unapplied, a failed
// restore lifts the kill in memory, or a change reaches the journal before its one commit point.
// Why existing tests miss it: the restart test's journal is always whole and always writable.
test("a damaged kill journal stops the gateway, and a journal change that cannot be committed fails toward refusing calls", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blacksand-journal-"));
  const file = path.join(dir, "kills.jsonl");
  const kill = (id: string): string => JSON.stringify({ op: "kill-session", id, at: new Date().toISOString(), reason: "seeded" });
  const startOn = (journal: string): ReturnType<typeof startBlacksandGateway> => {
    fs.writeFileSync(file, journal);
    // Noted if it does start, so a gateway that should have refused does not stay listening.
    return startBlacksandGateway({ upstreamMcpUrl: "http://127.0.0.1:9", authority: createEd25519Authority({ issuer: ISSUER }), controlToken: CONTROL_TOKEN, policy: examplePolicy(), killStateFile: file }).then(tracked);
  };
  try {
    await assert.rejects(startOn(`${kill("ses_first")}\n{"op":"kill-session","id":\n${kill("ses_third")}\n`), /kills\.jsonl has a damaged record on line 2\./);
    await assert.rejects(startOn(`${kill("ses_first")}\n{"op":"lift-everything","id":"ses_first","at":"2026-12-03T00:00:00.000Z"}\n`), /damaged record on line 2\./);

    // A crash in the middle of an append leaves a last line without its line feed: that one is dropped, and the rest stands.
    fs.writeFileSync(file, `${kill("ses_first")}\n{"op":"kill-session","id":"ses_to`);
    const stack = await startStack({ gateway: { killStateFile: file } });
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_first/status")).json(), { killed: true, killedRuns: [] });

    // The gateway commits a change by writing the journal as it will be to a file beside it, syncing that, and renaming it over
    // the journal. Here the rename is what fails: the journal's name is taken by a directory, after the replacement was written
    // and synced. The journal itself is kept under another name, as a crash-safe store would still hold it.
    const kept = path.join(dir, "kills.kept");
    fs.renameSync(file, kept);
    fs.mkdirSync(file);
    const token = stack.token({ runId: "run_j", sessionId: "ses_j" });
    const failed = await stack.control("POST", "/sessions/ses_j/kill", { reason: "journal cannot be replaced" });
    assert.deepEqual([failed.status, failed.headers.get("x-blacksand-refusal")], [500, "kill_not_durable"]);
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_j/status")).json(), { killed: true, killedRuns: [] }, "the kill is in force all the same");
    assert.equal(await errorCode(await callTool(stack.url, token, "search_documents")), "run_killed");
    const failedRun = await stack.control("POST", "/runs/run_other/kill", { sessionId: "ses_j2" });
    assert.deepEqual([failedRun.status, await errorCode(failedRun)], [500, "kill_not_durable"]);
    assert.equal(await errorCode(await callTool(stack.url, stack.token({ runId: "run_other", sessionId: "ses_j2" }), "search_documents")), "run_killed");

    const unrestored = await stack.control("POST", "/sessions/ses_first/restore");
    assert.deepEqual([unrestored.status, await errorCode(unrestored)], [500, "restore_failed"]);
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_first/status")).json(), { killed: true, killedRuns: [] }, "a restore that was not committed did not lift the kill");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["kills.jsonl", "kills.kept"], "a failed commit leaves no half-written file behind");

    // Restarted on the journal as it last was: the restore that answered 500 is not in it, and neither are the kills that answered
    // 500 (they were in force in the process that is gone, which is what the 500 said).
    fs.rmdirSync(file);
    fs.renameSync(kept, file);
    await stack.restart();
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_first/status")).json(), { killed: true, killedRuns: [] });
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_j/status")).json(), { killed: false, killedRuns: [] });

    // Committed, a restore answers 200 and holds across a restart.
    assert.equal((await stack.control("POST", "/sessions/ses_first/restore")).status, 200);
    await stack.restart();
    assert.deepEqual(await (await stack.control("GET", "/sessions/ses_first/status")).json(), { killed: false, killedRuns: [] });
  } finally {
    await closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
