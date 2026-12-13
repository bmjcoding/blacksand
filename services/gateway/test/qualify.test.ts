// The qualification comparison and its records (spec §9 steps 2 and 6): headers compared by name, presence and equality only,
// the carrier always removed, transport rebuilds explained, the User-Agent judged only against the signed fixture, a contract hash
// that ignores enablement, fixtures and evidence but moves with any header rule, and evidence bound by its digest.
// Breaks if: a comparison result or evidence file carries a header value or body text, an unexplained or changed header passes,
// a carrier token survives into the outbound request unnoticed, or the contract hash ignores a rule change.

import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import { test } from "node:test";

import { contractSha256, type Route } from "../src/policy.ts";
import {
  bodyFieldChanges, capturePasses, checkEvidence, compareHeaders, evidenceMarkdown, ownerPressCall, profileSha256, qualifiedRecord, renderProfile, renderTemplate,
  type AttemptEvidence, type CallEvidence,
} from "../src/qualify.ts";
import { AGENTS } from "../../../substrates/kubernetes/src/agents.ts";
import { IMAGE, type RawPolicy, signer, testPolicy } from "./fixture.ts";
import { grantPolicyJson } from "./stub-vendor.ts";

const UA = "example-claude/1.0.0 (external, cli)";
const RUN_KEY = "5".repeat(64);
const GRANT = "sk-ant-oat01-" + "g".repeat(40);
const route = (mutate: (r: RawPolicy) => void = () => {}): Route =>
  testPolicy({ lab: signer("lab") }, (p) => {
    p.providers.anthropic.routes.messages.fixtures = { qualificationUserAgent: UA };
    mutate(p.providers.anthropic.routes.messages);
  }).routes.get("messages")!;

const BODY = Buffer.from(JSON.stringify({ model: "demo-model", max_tokens: 8, messages: [{ role: "user", content: "body-text-77" }], metadata: { user_id: "uid-value-31" } }));
const OUT_BODY = Buffer.from(JSON.stringify({ model: "demo-model", max_tokens: 8, messages: [{ role: "user", content: "body-text-77" }] }));
const inbound = (): IncomingHttpHeaders => ({
  authorization: `Bearer ${RUN_KEY}`, host: "127.0.0.1:4443", "content-type": "application/json", "content-length": String(BODY.length),
  "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "user-agent": UA, "x-app": "app-value-19", "x-claude-code-session-id": "session-value-42",
});
const outbound = (): IncomingHttpHeaders => ({
  authorization: `Bearer ${GRANT}`, host: "api.anthropic.com", "content-type": "application/json", "content-length": String(OUT_BODY.length), "accept-encoding": "identity",
  "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "user-agent": UA, "x-app": "app-value-19", connection: "close",
});
const compare = (i: IncomingHttpHeaders, o: IncomingHttpHeaders, r = route()) => compareHeaders(i, o, r, { bodyBytes: OUT_BODY.length, grants: [{ bearer: GRANT }] });
const row = (c: ReturnType<typeof compare>, name: string) => c.rows.find((r) => r.name === name)!;
const VALUES = [RUN_KEY, GRANT, "app-value-19", "session-value-42", "2023-06-01", UA, "oauth-2025-04-20", "127.0.0.1:4443", "api.anthropic.com", "body-text-77", "uid-value-31"];

test("equal approved headers pass; carrier, host and unpassed names are dropped; transport rebuilds are explained", () => {
  const c = compare(inbound(), outbound());
  assert.equal(c.pass, true);
  assert.equal(c.carrierRemoved, true);
  assert.deepEqual(c.userAgent, { inbound: true, outbound: true });
  assert.deepEqual(c.dropped, ["authorization", "content-length", "host", "x-claude-code-session-id"]);
  assert.deepEqual(c.unexplained, []);
  assert.deepEqual(row(c, "x-app"), { name: "x-app", rule: "pass", inbound: true, outbound: true, equal: true, ok: true });
  for (const name of ["host", "content-length", "accept-encoding", "authorization"]) assert.deepEqual(row(c, name), { name, rule: "add", inbound: name !== "accept-encoding", outbound: true, equal: true, ok: true });
  assert.equal(row(c, "connection").rule, "transport");
  assert.deepEqual(row(c, "accept"), { name: "accept", rule: "pass", inbound: false, outbound: false, equal: null, ok: true });
});

test("a missing, changed or injected passed header fails, and so does an outbound header no rule explains", () => {
  const missing = outbound();
  delete missing["x-app"];
  assert.equal(compare(inbound(), missing).pass, false);
  assert.equal(row(compare(inbound(), missing), "x-app").ok, false);

  const changed = { ...outbound(), "anthropic-version": "2099-01-01" };
  assert.deepEqual(row(compare(inbound(), changed), "anthropic-version"), { name: "anthropic-version", rule: "pass", inbound: true, outbound: true, equal: false, ok: false });

  const injected = inbound();
  delete injected["x-app"];
  assert.equal(row(compare(injected, outbound()), "x-app").ok, false);

  const extra = { ...outbound(), "x-forwarded-for": "198.51.100.7" };
  const c = compare(inbound(), extra);
  assert.equal(c.pass, false);
  assert.deepEqual(c.unexplained, ["x-forwarded-for"]);
  // A name the caller sent but the route does not pass must not go out either.
  assert.deepEqual(compare(inbound(), { ...outbound(), "x-claude-code-session-id": "session-value-42" }).unexplained, ["x-claude-code-session-id"]);
});

test("the carrier is always removed: its token in any outbound value fails, through either carrier header", () => {
  assert.equal(compare(inbound(), { ...outbound(), "x-app": `x ${RUN_KEY}` }).carrierRemoved, false);
  assert.equal(compare(inbound(), { ...outbound(), "x-app": `x ${RUN_KEY}` }).pass, false);
  const apiKey = { ...inbound(), "x-api-key": RUN_KEY };
  delete apiKey.authorization;
  assert.equal(compare(apiKey, { ...outbound(), authorization: `Bearer ${RUN_KEY}` }).pass, false);
  // The added bearer must be the imported grant, not the run key passed through.
  assert.equal(row(compare(inbound(), { ...outbound(), authorization: `Bearer ${RUN_KEY}` }), "authorization").equal, false);
});

test("transport additions are checked against their sources: authority, body length, identity", () => {
  assert.equal(row(compare(inbound(), { ...outbound(), host: "api.anthropic.com:8443" }), "host").ok, false);
  assert.equal(row(compare(inbound(), { ...outbound(), "content-length": "1" }), "content-length").ok, false);
  assert.equal(row(compare(inbound(), { ...outbound(), "accept-encoding": "gzip" }), "accept-encoding").ok, false);
  const noEncoding = outbound();
  delete noEncoding["accept-encoding"];
  assert.equal(row(compare(inbound(), noEncoding), "accept-encoding").ok, false); // a declared addition must be present
  // Without the grant values, grant additions are judged by presence only.
  assert.equal(row(compareHeaders(inbound(), outbound(), route()), "authorization").equal, null);
});

test("the User-Agent is only equal or not equal to the signed fixture; betas compare as checked lists", () => {
  const other = { ...inbound(), "user-agent": `${UA}x` };
  const c = compare(other, { ...outbound(), "user-agent": `${UA}x` });
  assert.deepEqual(c.userAgent, { inbound: false, outbound: false });
  assert.equal(c.pass, false);
  assert.deepEqual(compareHeaders(inbound(), outbound(), route((r) => delete r.fixtures)).userAgent, { inbound: null, outbound: null });
  const spaced = { ...inbound(), "anthropic-beta": " oauth-2025-04-20" };
  assert.equal(row(compare(spaced, outbound()), "anthropic-beta").equal, true);
});

test("no header value or body text appears in a comparison, an evidence file or a record", () => {
  const cases = [compare(inbound(), outbound()), compare(inbound(), { ...outbound(), "x-forwarded-for": "198.51.100.7", "x-app": `x ${RUN_KEY}` })];
  for (const c of cases) for (const v of [...VALUES, "198.51.100.7"]) assert.ok(!JSON.stringify(c).includes(v), v);
  const r = route();
  const attempt: AttemptEvidence = { operation: "messages", target: true, headers: cases[0]!, body: bodyFieldChanges(BODY, OUT_BODY) };
  const calls: CallEvidence[] = [
    { call: "POST messages", outcome: "relayed", status: 200, refusal: null, attempts: [attempt] },
    { call: "POST unlisted /anthropic/v1/models", outcome: "refused", status: 404, refusal: "not_found", attempts: [] },
  ];
  const e = { route: r, scenario: "client" as const, trigger: null, idleUpstream: 0, clientExit: 0, calls, checks: [] };
  const md = evidenceMarkdown({ ...e, clientVersion: "1.0.0", imageDigest: IMAGE, profileSha256: "1".repeat(64), contractSha256: contractSha256(r, null), date: "2026-12-12" });
  for (const v of VALUES) assert.ok(!md.includes(v), v);
  assert.match(md, /\| Step 2 capture verdict \| pass \|/); // a refused side call is listed, not failed
  assert.match(md, /Dropped body fields: `metadata`, `metadata.user_id`/);
  assert.match(md, /\| 2 \| `POST unlisted \/anthropic\/v1\/models` \| refused \| 404 \| not_found \| 0 \| – \|/);
  assert.match(md, /- \[ \] Exemption recorded: this grant kind does not renew/);
  assert.equal(capturePasses(e), true);
  assert.equal(capturePasses({ ...e, idleUpstream: 1 }), false); // a startup vendor call fails
  assert.equal(capturePasses({ ...e, calls: [calls[1]!] }), false); // the route itself never ran
  assert.equal(capturePasses({ ...e, calls: [{ ...calls[0]!, attempts: [attempt, attempt] }] }), false); // one call, two vendor requests
  assert.equal(capturePasses({ ...e, calls: [{ ...calls[0]!, attempts: [{ ...attempt, target: false }] }] }), false); // the wrong vendor path
  assert.equal(capturePasses({ ...e, clientExit: 1 }), false);
});

/** The example's Messages route plus an internal credit route that signs no betas, as the credit fallback uses (S §7.3). */
const withCredit = (p: RawPolicy): void => {
  const anthropic = p.providers.anthropic;
  const messages = anthropic.routes.messages;
  anthropic.credentials.push({ label: "credit", kind: "credit" });
  anthropic.creditAcknowledgement = { mode: "api-credit-key", record: "owner-2026-12-12" };
  anthropic.routes.credit = {
    ...structuredClone(messages), class: "credit", path: null, url: "https://api.anthropic.com/v1/messages", betas: [],
    add: { "x-api-key": { source: "grantApiKey", reason: "credit authentication" }, host: messages.add.host, "content-length": messages.add["content-length"], "accept-encoding": messages.add["accept-encoding"] },
  };
  delete anthropic.routes.credit.planWindowClaims;
  delete anthropic.routes.credit.fixtures;
};
const creditPolicy = () => testPolicy({ lab: signer("lab") }, (p) => {
  withCredit(p);
  p.providers.anthropic.routes.messages.fixtures = { qualificationUserAgent: UA };
});

test("a credit attempt passes only without the OAuth beta: anthropic-beta goes out as the caller's betas the route signs", () => {
  const credit = creditPolicy().routes.get("credit")!;
  const KEY = "sk-ant-api03-" + "k".repeat(40);
  const out = outbound();
  delete out.authorization;
  delete out["anthropic-beta"];
  const keyed = { ...out, "x-api-key": KEY, host: "api.anthropic.com" };
  const c = compareHeaders(inbound(), keyed, credit, { bodyBytes: OUT_BODY.length, grants: [{ apiKey: KEY }] });
  assert.equal(c.pass, true, JSON.stringify(c.rows.filter((x) => !x.ok)));
  assert.deepEqual(row(c, "anthropic-beta"), { name: "anthropic-beta", rule: "pass", inbound: true, outbound: false, equal: null, ok: true });
  // The OAuth beta going out with a key fails, and so does a bearer beside the key.
  assert.equal(row(compareHeaders(inbound(), { ...keyed, "anthropic-beta": "oauth-2025-04-20" }, credit), "anthropic-beta").ok, false);
  assert.equal(compareHeaders(inbound(), { ...keyed, authorization: `Bearer ${GRANT}` }, credit).pass, false);
});

test("credit-fallback passes only with three attempts per call, each on its operation's target, and every scenario check", () => {
  const policy = creditPolicy();
  const credit = policy.routes.get("credit")!;
  const messages = policy.routes.get("messages")!;
  const ok = (operation: string): AttemptEvidence => ({ operation, target: true, headers: compare(inbound(), outbound()), body: { dropped: [], added: [] } });
  const call: CallEvidence = { call: "POST messages", outcome: "relayed", status: 200, refusal: null, attempts: [ok("messages"), ok("messages"), ok("credit")] };
  const checks = [{ name: "All three attempts sent the same body", ok: true }];
  const e = { route: credit, scenario: "credit-fallback" as const, trigger: messages, idleUpstream: 0, clientExit: 0, calls: [call], checks };
  assert.equal(capturePasses(e), true);
  // Without the trigger the scenario has nothing to look for (A18: a null path never matches an inbound call).
  assert.throws(() => capturePasses({ ...e, trigger: null }), /needs its trigger route/);
  assert.equal(capturePasses({ ...e, calls: [{ ...call, attempts: call.attempts.slice(0, 2) }] }), false); // no credit attempt
  assert.equal(capturePasses({ ...e, calls: [{ ...call, attempts: [ok("messages"), ok("messages"), { ...ok("credit"), target: false }] }] }), false);
  assert.equal(capturePasses({ ...e, checks: [{ name: "linked", ok: false }] }), false);
  const md = evidenceMarkdown({ ...e, clientVersion: "1", imageDigest: IMAGE, profileSha256: "1".repeat(64), contractSha256: contractSha256(credit, null), date: "2026-12-12" });
  assert.match(md, /\| Scenario \| credit-fallback \(client calls `messages`\) \|/);
  assert.match(md, /\| 1 \| `POST messages` \| relayed \| 200 \| – \| 3 \| pass \|/);
  assert.match(md, /### Call 1, attempt 3: `POST messages` → `credit`/);
  assert.match(md, /\| All three attempts sent the same body \| yes \|/);
});

test("owner-check passes on exactly one press with one vendor GET and nothing else; it needs no client", () => {
  const r = route();
  const attempt: AttemptEvidence = { operation: r.id, target: true, headers: compare(inbound(), outbound()), body: { dropped: [], added: [] } };
  const press: CallEvidence = { call: ownerPressCall(r), outcome: "relayed", status: 200, refusal: null, attempts: [attempt] };
  const e = { route: r, scenario: "owner-check" as const, trigger: null, idleUpstream: 0, clientExit: null, calls: [press], checks: [{ name: "No follow-up request after the reply", ok: true }] };
  assert.equal(capturePasses(e), true);
  assert.equal(capturePasses({ ...e, calls: [{ ...press, attempts: [attempt, attempt] }] }), false); // a retry
  assert.equal(capturePasses({ ...e, calls: [press, press] }), false);
  assert.equal(capturePasses({ ...e, checks: [{ name: "No follow-up request after the reply", ok: false }] }), false);
  assert.match(evidenceMarkdown({ ...e, clientVersion: "1", imageDigest: IMAGE, profileSha256: "1".repeat(64), contractSha256: "2".repeat(64), date: "2026-12-12" }), /\| Client exit code \| no client \|/);
});

test("the profile renderer fills known placeholders once, refuses unknown or missing ones, and leaves shell references alone", () => {
  assert.equal(renderTemplate('cp ${BLACKSAND_INPUTS}/a "$HOME/b" "${arg%x}" $BLACKSAND_MODEL', { BLACKSAND_INPUTS: "/in" }), 'cp /in/a "$HOME/b" "${arg%x}" $BLACKSAND_MODEL');
  assert.equal(renderTemplate("${BLACKSAND_HOME}", { BLACKSAND_HOME: "${BLACKSAND_RUN_KEY}" }), "${BLACKSAND_RUN_KEY}"); // a value is never rescanned
  assert.throws(() => renderTemplate("${HTTPS_PROXY}", {}), /unknown placeholder \$\{HTTPS_PROXY\}/);
  assert.throws(() => renderTemplate("${BLACKSAND_MODEL}", { BLACKSAND_HOME: "/h" }), /\$\{BLACKSAND_MODEL\} has no value/);
  assert.deepEqual(renderProfile({ env: { HOME: "${BLACKSAND_HOME}" }, files: { "agent.sh": "cd ${BLACKSAND_HOME}" } }, { BLACKSAND_HOME: "/h" }), { env: { HOME: "/h" }, files: { "agent.sh": "cd /h" } });
});

test("body field changes are names to depth two, never values or array contents", () => {
  const a = Buffer.from(JSON.stringify({ model: "m", input: [{ secretKey: "v" }], metadata: { user_id: "u", "bad key!": 1 }, client_metadata: { x: "y" } }));
  const b = Buffer.from(JSON.stringify({ model: "m", input: [{}], stream: true }));
  assert.deepEqual(bodyFieldChanges(a, b), { dropped: ["client_metadata", "client_metadata.x", "metadata", "metadata.<unnamed>", "metadata.user_id"], added: ["stream"] });
  assert.deepEqual(bodyFieldChanges(Buffer.from("not json"), b), { dropped: [], added: ["input", "model", "stream"] });
});

test("the contract hash ignores state, fixtures and evidence and moves with every header rule and the refresh", () => {
  const base = contractSha256(route(), null);
  const qualified = { date: "2026-12-12", version: "1", imageDigest: IMAGE, profileSha256: "1".repeat(64), contractSha256: "2".repeat(64), artifact: "a.md", sha256: "3".repeat(64) };
  assert.equal(contractSha256(route((r) => ((r.route = "off"), delete r.fixtures)), null), base); // an off route carries no fixtures
  assert.equal(contractSha256(route((r) => (r.fixtures = { qualificationUserAgent: "other/2" })), null), base);
  assert.equal(contractSha256(route((r) => (r.qualified = qualified)), null), base);
  const changes: ((r: RawPolicy) => void)[] = [
    (r) => r.pass.push("x-claude-code-session-id"),
    (r) => r.pass.splice(r.pass.indexOf("x-app"), 1),
    (r) => r.return.pop(),
    (r) => (r.betas = []),
    (r) => (r.add["anthropic-dangerous-direct-browser-access"] = { source: "constant", value: "false", reason: "client mark" }),
    (r) => (r.add.host.reason = "rebuilt host"),
    (r) => (r.requestBytes = 2048),
  ];
  for (const change of changes) assert.notEqual(contractSha256(route(change), null), base);
  const refresh = { issuer: "https://issuer.example", clientId: "c", url: "https://issuer.example/token", encoding: "json" as const, leadSeconds: 60, timeoutMs: 1000, responseBytes: 1024, add: {} };
  assert.notEqual(contractSha256(route(), refresh), base);
});

test("a qualified record binds the evidence bytes and the contract; changed markdown or rules fail the check", () => {
  const r = route();
  const markdown = "# evidence\n";
  const q = qualifiedRecord(r, null, { date: "2026-12-12", version: "1.0.0", imageDigest: IMAGE, profileSha256: "1".repeat(64), artifact: "x.md", markdown, userAgent: UA });
  assert.equal(q.contractSha256, contractSha256(r, null));
  assert.equal(q.userAgent, UA);
  assert.deepEqual(checkEvidence(r, null, q, Buffer.from(markdown)), { ok: true, contract: true, evidence: true });
  assert.deepEqual(checkEvidence(r, null, q, Buffer.from("# evidence \n")), { ok: false, contract: true, evidence: false });
  assert.deepEqual(checkEvidence(route((x) => x.pass.push("x-new")), null, q, Buffer.from(markdown)), { ok: false, contract: false, evidence: true });
  assert.equal(Object.hasOwn(qualifiedRecord(r, null, { date: "2026-12-12", version: "1", imageDigest: IMAGE, profileSha256: "1".repeat(64), artifact: "x.md", markdown }), "userAgent"), false);
});

test("a launch profile hashes canonically and refuses one that holds a secret", () => {
  const a = profileSha256({ env: { B: "2", A: "${BLACKSAND_RUN_KEY}" }, files: {} });
  assert.equal(profileSha256({ files: {}, env: { A: "${BLACKSAND_RUN_KEY}", B: "2" } }), a);
  assert.notEqual(profileSha256({ env: { A: "${BLACKSAND_RUN_KEY}", B: "3" }, files: {} }), a);
  assert.throws(() => profileSha256({ env: { A: RUN_KEY } }, [RUN_KEY]), /contains a secret/);
});

// Protects (round 2 item 25): the Antigravity qualification fixture routes live under the base the agy adapter actually calls
// (CLOUD_CODE_URL), so a capture exercises the real client paths. Breaks if: the fixture or the adapter moves one of them.
test("the agy fixture routes sit under the adapter's Cloud Code, AICode and userinfo bases", () => {
  const base = /CLOUD_CODE_URL="\$BLACKSAND_GATEWAY_URL(\/[^"]+)"/.exec(AGENTS.agy.script)?.[1];
  assert.equal(base, "/antigravity/cloudcode");
  const p: RawPolicy = JSON.parse(JSON.stringify({ network: { destinations: [] }, providers: { anthropic: { credentials: [], routes: {} } } }));
  grantPolicyJson(p);
  const userinfo = /USER_INFO_OVERRIDE_URL="\$BLACKSAND_GATEWAY_URL(\/[^"]+)"/.exec(AGENTS.agy.script)?.[1];
  const aicode = /AICODE_ENDPOINT_URL="\$BLACKSAND_GATEWAY_URL(\/[^"]+)"/.exec(AGENTS.agy.script)?.[1];
  assert.equal(aicode, "/antigravity/aicode");
  // Cloud Code calls sit under the Cloud Code base, AICode's under its base; agy's userinfo call is its override URL itself.
  for (const route of Object.values(p.providers.antigravity.routes) as { path: string }[]) assert.ok(route.path.startsWith(`${base}/`) || route.path.startsWith(`${aicode}/`) || route.path === userinfo, route.path);
});
