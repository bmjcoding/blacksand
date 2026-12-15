// The S §9 step 2 capture harness end to end: the real gateway in-process, a loopback TLS vendor stub, a capture front, and the
// exact launch profile each substrate adapter ships (`launchProfile(agentNamed(x))`) rendered and run, with an imitation client
// binary on the tools PATH standing in for Claude Code, Codex, Grok Build, Muse Code or agy.
// Protects: the adapters' real profiles run under capture (one renderer for sandbox and capture); evidence that passes only when
// every call is relayed with only approved headers, lists the dropped names, holds no header value or body text; a
// `qualified.json` that validates when pasted into the signed policy with the route `on`; the internal credit fallback captured
// as three linked attempts (two synthetic plan limits, then the key without the OAuth beta); and the owner check captured as one
// admin press, one GET and no follow-up.
// Breaks if: an adapter emits a placeholder the capture can't render, the harness writes or prints a value, the gateway calls
// the vendor before the client runs, a call causes the wrong number of vendor requests, the contract hash is taken from the
// stub-port copy, a failing capture still emits a record, or a null-path route can't be captured at all.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { agentNamed, launchProfile } from "../../../substrates/kubernetes/src/agents.ts";
import { validatePolicy } from "../src/policy.ts";
import { checkEvidence } from "../src/qualify.ts";
import { IMAGE, LOAD, examplePolicy, type RawPolicy } from "./fixture.ts";
import { QUALIFIED_UA, UA, grantPolicyJson } from "./stub-vendor.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/qualify-capture.ts", import.meta.url));
const TLS = (name: string): string => fileURLToPath(new URL(`./tls/${name}`, import.meta.url));
const CLAUDE_UA = "example-claude/1.0.0 (external, cli)";

// Distinctive values the imitation clients send: none may appear in evidence or console output.
const VALUES = {
  app: "xapp-value-7f3a91",
  session: "session-value-c0ffee42",
  version: "2023-06-01",
  prompt: "PROMPT-must-not-leak-5521",
  userId: "user-id-value-8812",
  originator: "originator-value-77ab",
  instructions: "INSTRUCTIONS-must-not-leak-1209",
};

/**
 * One imitation client for every adapter, called as `<binary> <args>` through the tools wrapper. Each reads its settings the
 * way the adapter's profile hands them over (env, config file, auth command, token file), checks the profile gave it the
 * model and its CA, makes its requests and writes `{statuses, problems}`. Exit 0 only if every call got 200 with no problem.
 */
const client = (name: string, ua: string, outFile: string, sideFirst = false): string => `
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
const args = process.argv.slice(2);
const flag = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const V = ${JSON.stringify(VALUES)};
const UA = ${JSON.stringify(ua)};
const problems = [];
const model = flag("--model");
if (!model || model !== process.env.BLACKSAND_MODEL) problems.push("model flag");
if (!fs.existsSync(process.env.NODE_EXTRA_CA_CERTS ?? "")) problems.push("ca");
const readPrompt = (f) => fs.readFileSync(f, "utf8");
const requests = [];
const json = (base, suffix, bearer, headers, body) => ({ base: new URL(base), suffix, headers: { authorization: "Bearer " + bearer, "content-type": "application/json", "user-agent": UA, ...headers }, body: JSON.stringify(body) });
const responses = (prompt) => ({ model, input: prompt, store: false, stream: true, max_output_tokens: 64 });
switch (${JSON.stringify(name)}) {
  case "claude": {
    const prompt = fs.readFileSync(0, "utf8");
    if (process.env.ANTHROPIC_MODEL !== model) problems.push("claude model env");
    for (let turn = 0; turn < 2; turn++) requests.push(json(process.env.ANTHROPIC_BASE_URL, "/v1/messages?beta=true", process.env.CLAUDE_CODE_OAUTH_TOKEN,
      { accept: "application/json", "anthropic-version": V.version, "anthropic-beta": "oauth-2025-04-20", "x-app": V.app, "x-claude-code-session-id": V.session },
      { model, max_tokens: 64, stream: true, metadata: { user_id: V.userId }, messages: [{ role: "user", content: prompt + turn }] }));
    break;
  }
  case "codex": {
    const config = fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8");
    if (!fs.existsSync(process.env.CODEX_CA_CERTIFICATE ?? "")) problems.push("codex ca");
    const base = /^base_url = "([^"]+)"$/m.exec(config)[1];
    const key = process.env[/^env_key = "([^"]+)"$/m.exec(config)[1]];
    requests.push(json(base, "/responses", key, { accept: "text/event-stream", originator: V.originator, "session-id": V.session },
      { ...responses(fs.readFileSync(0, "utf8")), instructions: V.instructions, client_metadata: { originator: V.originator } }));
    break;
  }
  case "grok": {
    if (!fs.existsSync(path.join(process.env.GROK_HOME, "config.toml"))) problems.push("grok config");
    const key = execSync(process.env.GROK_AUTH_PROVIDER_COMMAND, { encoding: "utf8" }).trim();
    // Grok Build lists its models before the first model call (k3s run): a GET with no body.
    if (${JSON.stringify(sideFirst)}) requests.push({ base: new URL(process.env.GROK_MODELS_BASE_URL), suffix: "/models", method: "GET", headers: { authorization: "Bearer " + key, accept: "application/json", "user-agent": UA }, body: "" });
    requests.push(json(process.env.GROK_MODELS_BASE_URL, "/responses", key, { accept: "text/event-stream" }, responses(readPrompt(flag("--prompt-file")))));
    break;
  }
  case "muse": {
    const settings = JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, "muse", "settings.json"), "utf8"));
    const [cmd, ...rest] = settings.endpoint_transport.bearer_command;
    const key = execFileSync(cmd, rest, { encoding: "utf8" }).trim();
    requests.push(json(settings.endpoint_transport.base_url, "/responses", key, { accept: "text/event-stream" }, responses(readPrompt(flag("--prompt-file")))));
    break;
  }
  case "agy": {
    const token = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8")).token;
    if (token.expiry !== process.env.BLACKSAND_DEADLINE) problems.push("agy expiry");
    requests.push(json(process.env.CLOUD_CODE_URL, "/v1internal:streamGenerateContent?alt=sse", token.access_token, { accept: "text/event-stream" },
      { model, request: { contents: [{ role: "user", parts: [{ text: flag("-p") }] }] } }));
    break;
  }
}
const statuses = [];
const sideReplies = [];
for (const r of requests) {
  statuses.push(await new Promise((resolve) => {
    const method = r.method ?? "POST";
    const req = https.request({ host: r.base.hostname, port: r.base.port, method, path: r.base.pathname + r.suffix, headers: method === "GET" ? r.headers : { ...r.headers, "content-length": Buffer.byteLength(r.body) } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => { if (method === "GET") sideReplies.push(text); resolve(res.statusCode); });
    });
    req.on("error", () => resolve(0));
    req.end(r.body);
  }));
}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ statuses, problems, ...(sideReplies.length ? { sideReplies } : {}) }));
process.exit(statuses.length && statuses.every((s) => s === 200) && !problems.length ? 0 : 1);
`;

interface Run { code: number | null; stdout: string; stderr: string; evidence: string; qualified: unknown | null; client: { statuses: number[]; problems: string[]; sideReplies?: string[] } | null }

/** One capture: the adapter's exact profile (none for an owner check) and its imitation binary at `<tools>/bin/<binary>`. */
async function runCapture(policy: RawPolicy, route: string, agent: string | null, o: { ua?: string; sideFirst?: boolean } = {}): Promise<Run> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qualify-capture-test-"));
  try {
    const policyFile = path.join(dir, "policy.json");
    fs.writeFileSync(policyFile, JSON.stringify(policy));
    const out = path.join(dir, "out");
    const calls = path.join(dir, "calls.json");
    const profileArgs: string[] = [];
    if (agent) {
      const a = agentNamed(agent);
      const clientFile = path.join(dir, "client.mjs");
      fs.writeFileSync(clientFile, client(agent, o.ua ?? (agent === "claude" ? CLAUDE_UA : QUALIFIED_UA), calls, o.sideFirst ?? false));
      fs.mkdirSync(path.join(dir, "tools", "bin"), { recursive: true });
      fs.writeFileSync(path.join(dir, "tools", "bin", a.binary), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(clientFile)} "$@"\n`, { mode: 0o755 });
      const profileFile = path.join(dir, "profile.json");
      fs.writeFileSync(profileFile, JSON.stringify(launchProfile(a)));
      profileArgs.push("--profile", profileFile, "--tools", path.join(dir, "tools"), "--prompt", VALUES.prompt);
    }
    const args = [
      SCRIPT, "--policy", policyFile, "--route", route, ...profileArgs,
      "--client-version", "1.0.0-test", "--image-digest", IMAGE, "--stub-cert", TLS("server.pem"), "--stub-key", TLS("server.key"), "--stub-ca", TLS("ca.pem"),
      "--out", out, "--date", "2026-12-12",
    ];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    const qualifiedFile = path.join(out, "qualified.json");
    return {
      code, stdout, stderr,
      evidence: fs.existsSync(path.join(out, "evidence.md")) ? fs.readFileSync(path.join(out, "evidence.md"), "utf8") : "",
      qualified: fs.existsSync(qualifiedFile) ? JSON.parse(fs.readFileSync(qualifiedFile, "utf8")) : null,
      client: fs.existsSync(calls) ? JSON.parse(fs.readFileSync(calls, "utf8")) : null,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The example with every provider configured (stub-vendor.ts) and the qualify issuer's ceiling granting each subscription route. */
function allProviders(): RawPolicy {
  const p = examplePolicy();
  grantPolicyJson(p);
  p.providers.anthropic.routes.messages.fixtures = { qualificationUserAgent: CLAUDE_UA };
  const g = p.principals.lab.grants;
  for (const [op, billing, model] of [["codex-responses", "subscription:openai", "demo-codex"], ["grok-responses", "subscription:grok", "demo-grok"], ["muse-responses", "subscription:meta", "demo-muse"], ["agy-generate", "subscription:antigravity", "demo-agy"]] as const) {
    g.operations.push(op);
    g.billing.push(billing);
    g.allowedModels.push(model);
  }
  return p;
}

/** The example with an internal credit route and the qualification policy's fallback switch on (S §9 "SDK and fallback"). */
function fallbackPolicy(): RawPolicy {
  const p = examplePolicy();
  const anthropic = p.providers.anthropic;
  const messages = anthropic.routes.messages;
  messages.fixtures = { qualificationUserAgent: CLAUDE_UA }; // before the credit copy: both routes expect the imitation client's string
  anthropic.credentials.push({ label: "credit", kind: "credit" });
  anthropic.creditAcknowledgement = { mode: "api-credit-key", record: "owner-2026-12-12" };
  anthropic.routes.credit = {
    ...structuredClone(messages), class: "credit", path: null, url: "https://api.anthropic.com/v1/messages", betas: [],
    add: { "x-api-key": { source: "grantApiKey", reason: "credit authentication" }, host: messages.add.host, "content-length": messages.add["content-length"], "accept-encoding": messages.add["accept-encoding"] },
  };
  delete anthropic.routes.credit.planWindowClaims;
  anthropic.creditFallback = { enabled: true, operation: "credit" };
  p.principals.lab.grants.creditFallback = true;
  return p;
}

/** Codex's owner read (S §7.2 (c)): a usage route with no local path, the owner check switched on for it. */
function ownerCheckPolicy(): RawPolicy {
  const p = allProviders();
  const openai = p.providers.openai;
  openai.routes["codex-usage"] = {
    route: "qualify", class: "subscription", client: "codex", method: "GET", path: null, url: "https://chatgpt.com/backend-api/wham/usage",
    requestBytes: 1024, responseBytes: 65536, pass: [], betas: [], return: ["content-type"], qualified: null,
    add: { authorization: { source: "grantBearer", reason: "subscription authentication" }, "chatgpt-account-id": { source: "grantAccountId", reason: "account selection" }, host: { source: "authority", reason: "pinned destination" }, "accept-encoding": { source: "identity", reason: "scannable reply" } },
  };
  openai.quotaCheck = { enabled: true, operation: "codex-usage" };
  return p;
}

/** No imitation value, credential spelling or body text in the text. */
function assertNoValues(text: string, extra: string[]): void {
  for (const v of [...Object.values(VALUES), ...extra]) assert.ok(!text.includes(v), `a captured value leaked: ${v}`);
  assert.doesNotMatch(text, /sk-ant-|Bearer |acct-capture|capture-access-|capture-key-/);
}

/** The step-2 call rows of the evidence: [call, outcome, upstream requests, header verdict]. */
const callRows = (evidence: string): string[][] =>
  [...evidence.matchAll(/^\| (\d+) \| `([^`]+)` \| (\w+) \| (\d+) \| [^|]+ \| (\d+) \| (\S+) \|$/gm)].map((m) => [m[2]!, m[3]!, m[5]!, m[6]!]);

/** Paste the record into the signed policy with the route `on` (fixtures go: production-style `on` routes carry none). */
function pasted(p: RawPolicy, provider: string, route: string, qualified: unknown) {
  const r = p.providers[provider].routes[route];
  r.route = "on";
  delete r.fixtures;
  r.qualified = qualified;
  return validatePolicy(p, LOAD);
}

test("Claude's exact launch profile: evidence passes, names dropped headers and fields, holds no value, and its record validates on", { timeout: 60_000 }, async () => {
  const run = await runCapture(allProviders(), "messages", "claude");
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.deepEqual(run.client, { statuses: [200, 200], problems: [] });
  assert.match(run.evidence, /\| Step 2 capture verdict \| pass \|/);
  assert.match(run.evidence, /\| Vendor requests before the client ran \| 0 \|/); // no startup call
  assert.deepEqual(callRows(run.evidence), [["POST messages", "relayed", "1", "pass"], ["POST messages", "relayed", "1", "pass"]]);
  assert.match(run.evidence, /Dropped inbound headers: .*`x-claude-code-session-id`/);
  assert.match(run.evidence, /Dropped inbound headers: .*`authorization`/); // the carrier, replaced by the grant bearer
  assert.match(run.evidence, /\| `anthropic-version` \| pass \| yes \| yes \| yes \| yes \|/);
  assert.match(run.evidence, /\| `x-app` \| pass \| yes \| yes \| yes \| yes \|/);
  assert.match(run.evidence, /\| `host` \| add \| yes \| yes \| yes \| yes \|/);
  assert.match(run.evidence, /\| `authorization` \| add \| yes \| yes \| yes \| yes \|/);
  assert.match(run.evidence, /Carrier removed: yes/);
  assert.match(run.evidence, /User-Agent equals the signed `fixtures.qualificationUserAgent`: inbound yes, outbound yes/);
  assert.match(run.evidence, /Dropped body fields: `metadata`, `metadata.user_id`/);
  assert.match(run.evidence, /- \[ \] Extra usage is off on both Ultra accounts/);
  assertNoValues(run.evidence, [CLAUDE_UA]);
  assertNoValues(run.stdout, [CLAUDE_UA]);
  assert.doesNotMatch(run.stdout, /oauth-2025-04-20/);

  assert.ok(run.qualified);
  const q = run.qualified as { userAgent: string; artifact: string; imageDigest: string };
  assert.equal(q.userAgent, CLAUDE_UA); // the signed fixture, copied
  assert.equal(q.imageDigest, IMAGE);
  assert.equal(q.artifact, `.council/research/gateway-proxy/qualifications/anthropic/messages/${IMAGE.slice(7)}.md`);
  const claudeOnly = () => { const p = examplePolicy(); p.providers.anthropic.routes.messages.fixtures = { qualificationUserAgent: CLAUDE_UA }; return p; };
  const policy = pasted(claudeOnly(), "anthropic", "messages", run.qualified);
  const route = policy.routes.get("messages")!;
  assert.equal(route.route, "on");
  assert.deepEqual(checkEvidence(route, null, route.qualified!, Buffer.from(run.evidence)), { ok: true, contract: true, evidence: true });
  // A different gateway image refuses the pasted record.
  assert.throws(() => validatePolicy((() => { const p = claudeOnly(); const r = p.providers.anthropic.routes.messages; r.route = "on"; delete r.fixtures; r.qualified = run.qualified; return p; })(), { ...LOAD, imageDigest: `sha256:${"b".repeat(64)}` }), /is not this gateway image/);
});

test("Codex's exact launch profile: its config file renders, the account header is added, client metadata is dropped, the record validates on", { timeout: 60_000 }, async () => {
  const run = await runCapture(allProviders(), "codex-responses", "codex");
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.deepEqual(run.client, { statuses: [200], problems: [] });
  assert.deepEqual(callRows(run.evidence), [["POST codex-responses", "relayed", "1", "pass"]]);
  assert.match(run.evidence, /\| `chatgpt-account-id` \| add \| no \| yes \| yes \| yes \|/);
  assert.match(run.evidence, /Dropped inbound headers: .*`originator`.*`session-id`/);
  assert.match(run.evidence, /Dropped body fields: `client_metadata`, `client_metadata.originator`/);
  assert.match(run.evidence, /- \[ \] Account selection, native JSON refresh/);
  assert.match(run.evidence, /A real refresh is forced once/);
  assertNoValues(run.evidence, [QUALIFIED_UA]);
  assertNoValues(run.stdout, [QUALIFIED_UA]);
  assert.ok(run.qualified);
  const codexOnly = () => { const p = examplePolicy(); grantPolicyJson(p); const g = p.principals.lab.grants; g.operations.push("codex-responses"); g.billing.push("subscription:openai"); g.allowedModels.push("demo-codex"); return p; };
  const policy = pasted(codexOnly(), "openai", "codex-responses", run.qualified);
  const route = policy.routes.get("codex-responses")!;
  assert.equal(checkEvidence(route, policy.providers.get("openai")!.refresh, route.qualified!, Buffer.from(run.evidence)).ok, true);
});

test("Grok, Muse and agy run from their exact launch profiles too: auth command, settings file and token file all render", { timeout: 90_000 }, async () => {
  for (const [agent, route] of [["grok", "grok-responses"], ["muse", "muse-responses"], ["agy", "agy-generate"]] as const) {
    const run = await runCapture(allProviders(), route, agent, { ua: UA[agent] });
    assert.equal(run.code, 0, `${agent}: ${run.stderr || run.stdout}`);
    assert.deepEqual(run.client, { statuses: [200], problems: [] }, agent);
    assert.deepEqual(callRows(run.evidence), [[`POST ${route}`, "relayed", "1", "pass"]], agent);
    assertNoValues(run.evidence, [UA[agent]]);
    assert.ok(run.qualified, agent);
  }
});

// K3S-6 / K3S-8: a genuine client calls a side route before its model call. The capture keeps and grants the provider's side
// routes, answers each in its projection's shape, and the gateway relays the side reply as its typed projection only.
test("K3S-6 K3S-8 capture: Grok lists its models first, gets only the granted model back, then makes its model call", { timeout: 60_000 }, async () => {
  const p = allProviders();
  p.principals.lab.grants.operations.push("grok-models");
  const run = await runCapture(p, "grok-responses", "grok", { ua: UA.grok, sideFirst: true });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.client?.statuses, [200, 200]);
  assert.deepEqual(callRows(run.evidence), [["GET grok-models", "relayed", "1", "pass"], ["POST grok-responses", "relayed", "1", "pass"]], run.stdout);
  assert.deepEqual(JSON.parse(run.client!.sideReplies![0]!), { object: "list", data: [{ id: "demo-grok", object: "model" }] }, "the stub's ungranted model is not relayed");
  assert.ok(run.qualified);
});

test("credit fallback: two synthetic plan limits, then one credit attempt with the key, no OAuth beta, the same body, three linked attempts", { timeout: 60_000 }, async () => {
  const run = await runCapture(fallbackPolicy(), "credit", "claude");
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.deepEqual(run.client, { statuses: [200, 200], problems: [] }); // the credit attempt's answer reached the client
  assert.match(run.evidence, /\| Scenario \| credit-fallback \(client calls `messages`\) \|/);
  assert.deepEqual(callRows(run.evidence), [["POST messages", "relayed", "3", "pass"], ["POST messages", "relayed", "3", "pass"]]);
  for (const check of ["the two different logins", "the credit key and no subscription bearer", "no OAuth beta", "the same body", "links three attempts per call"]) {
    assert.match(run.evidence, new RegExp(`\\| [^|]*${check}[^|]* \\| yes \\|`), check);
  }
  assert.match(run.evidence, /### Call 1, attempt 3: `POST messages` → `credit`/);
  assert.match(run.evidence, /\| `x-api-key` \| add \| no \| yes \| yes \| yes \|/);
  assert.match(run.evidence, /\| `anthropic-beta` \| pass \| yes \| no \| – \| yes \|/); // dropped on the credit attempt
  assert.match(run.evidence, /- \[ \] With real dual limits in isolation/);
  assertNoValues(run.evidence, [CLAUDE_UA]);
  assertNoValues(run.stdout, [CLAUDE_UA]);
  assert.ok(run.qualified);
  const policy = pasted(fallbackPolicy(), "anthropic", "credit", run.qualified);
  const route = policy.routes.get("credit")!;
  assert.deepEqual(checkEvidence(route, null, route.qualified!, Buffer.from(run.evidence)), { ok: true, contract: true, evidence: true });

  // Without the qualification policy's switch there is no fallback capture at all.
  const off = fallbackPolicy();
  off.providers.anthropic.creditFallback = { enabled: false, operation: "credit" };
  const refused = await runCapture(off, "credit", "claude");
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /needs the signed policy's creditFallback enabled with operation credit/);
});

test("owner check: one admin press, exactly one GET with the grant's headers, no follow-up, no client and no run", { timeout: 60_000 }, async () => {
  const run = await runCapture(ownerCheckPolicy(), "codex-usage", null);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.equal(run.client, null);
  assert.match(run.evidence, /\| Scenario \| owner-check \|/);
  assert.match(run.evidence, /\| Client exit code \| no client \|/);
  assert.deepEqual(callRows(run.evidence), [["POST codex-usage (owner press)", "relayed", "1", "pass"]]);
  for (const check of ["Exactly one GET", "No follow-up request", "typed projection"]) assert.match(run.evidence, new RegExp(`\\| [^|]*${check}[^|]* \\| yes \\|`), check);
  assert.match(run.evidence, /\| `chatgpt-account-id` \| add \| no \| yes \| yes \| yes \|/);
  assert.match(run.evidence, /- \[ \] The exact read, grant, path and projection are qualified separately/);
  assertNoValues(run.evidence, []);
  assert.ok(run.qualified);
});

test("a client whose User-Agent is not the signed fixture fails the capture and gets no record", { timeout: 60_000 }, async () => {
  const other = "example-claude/1.0.1 (external, cli)";
  const run = await runCapture(allProviders(), "messages", "claude", { ua: other });
  assert.equal(run.code, 1, run.stderr || run.stdout);
  assert.match(run.evidence, /\| Step 2 capture verdict \| FAIL \|/);
  assert.match(run.evidence, /User-Agent equals the signed `fixtures.qualificationUserAgent`: inbound no, outbound no/);
  assert.equal(run.qualified, null);
  assertNoValues(run.evidence, [other, CLAUDE_UA]);
});
