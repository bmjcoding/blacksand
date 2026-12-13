// The runner's own checks on what it is given: egress grants, delegations
// (the user's tokens), canonical JSON, kubectl's plain-word argv, and what
// each agent's environment points at (the gateway, by name, with the run
// key). Breaks if a token's check prints the token, if an agent gets a
// plaintext URL or a provider key, or if a shell word reaches kubectl.

import assert from "node:assert/strict";
import { test } from "node:test";

import { AGENTS, agentEnv, agentNamed } from "../src/agents.ts";
import { assertPlain, kubectlPrefix } from "../src/kubectl.ts";
import { canonical, checkToken, parseAllow, PolicyError } from "../src/policy.ts";

const GATEWAY = { name: "gateway.blacksand.example", ip: "10.247.1.9", dataPort: 8080, connectPort: 3128 };
const BASE = { base: "https://gateway.blacksand.example:8080" };

test("allowlist entries are exact DNS names and ports: no wildcards, IP literals or bad ports", () => {
  assert.deepEqual(parseAllow("Example.COM:443"), { host: "example.com", port: 443, private: false });
  assert.deepEqual(parseAllow("git.internal:8443", true), { host: "git.internal", port: 8443, private: true });
  for (const bad of ["example.com", "*.example.com:443", "1.1.1.1:443", "[::1]:443", "example.com:0", "example.com:70000", ":443", "exa mple.com:443"]) {
    assert.throws(() => parseAllow(bad), /allow/, bad);
  }
});

test("canonical JSON doesn't depend on key order", () => {
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: 3 }] }), canonical({ a: [{ c: 3, d: 2 }], b: 1 }));
});

test("kubectl gets only plain words, so a prefix through SSH can't be turned into a shell command", () => {
  assertPlain(["exec", "-i", "-n", "blacksand-runs", "sabcdef012345", "--", "sh", "/run/blacksand/inputs/steps.sh", "export"]);
  for (const bad of ["a b", "$(id)", "x;y", "'q'", "", "a\nb", "--for=jsonpath={.x}"]) assert.throws(() => assertPlain([bad]), /plain word/, JSON.stringify(bad));
});

test("the kubectl prefix comes from BLACKSAND_KUBECTL as a JSON list, else plain kubectl", () => {
  assert.deepEqual(kubectlPrefix(undefined), ["kubectl"]);
  assert.deepEqual(kubectlPrefix('["limactl","shell","lab","sudo","k3s","kubectl"]'), ["limactl", "shell", "lab", "sudo", "k3s", "kubectl"]);
  for (const bad of ['"kubectl"', "[]", '[""]', "[1]"]) assert.throws(() => kubectlPrefix(bad), /JSON list/, bad);
});

test("agent scripts are fixed text: the prompt and model reach them only through stdin, read-only inputs and the environment", () => {
  for (const agent of Object.values(AGENTS)) assert.match(agent.script, /exec /, agent.name);
  assert.match(AGENTS.claude.script, /claude -p .*--model "\$BLACKSAND_MODEL"/);
  assert.match(AGENTS.claude.script, /ANTHROPIC_SMALL_FAST_MODEL="\$BLACKSAND_MODEL"/, "Claude Code's own model picks are the granted model");
  assert.match(AGENTS.codex.script, /codex exec .*--model "\$BLACKSAND_MODEL" -$/m);
  assert.match(AGENTS.grok.script, /grok --prompt-file \/run\/blacksand\/inputs\/prompt .*--model "\$BLACKSAND_MODEL"$/m);
});

test("every agent reaches the gateway by its name over HTTPS, the run key its only credential; no plaintext URL, no provider key", () => {
  const env = agentEnv(GATEWAY, "claude-opus-5-5", "k".repeat(64), "2026-11-01T00:10:00.000Z");
  assert.equal(env.BLACKSAND_GATEWAY_URL, "https://gateway.blacksand.example:8080");
  assert.equal(env.HTTPS_PROXY, `https://run:${"k".repeat(64)}@gateway.blacksand.example:3128`);
  assert.equal(env.https_proxy, env.HTTPS_PROXY);
  assert.equal(env.NO_PROXY, "gateway.blacksand.example,10.247.1.9");
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/run/blacksand/inputs/gateway-ca.pem");
  assert.equal(env.BLACKSAND_RUN_KEY, "k".repeat(64));
  assert.equal(env.HOME, "/home/agent");
  for (const name of ["HTTP_PROXY", "http_proxy", "BLACKSAND_RUN_TOKEN", "BLACKSAND_MODEL_URL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) assert.equal(env[name], undefined, name);
  assert.doesNotMatch(JSON.stringify(Object.values(AGENTS).map((a) => [a.script, a.files(BASE)])), /http:\/\//, "no plaintext URL in any adapter");
  // Claude: its OAuth token is the run key, its base the gateway's Anthropic route, its own keys unset.
  assert.match(AGENTS.claude.script, /ANTHROPIC_BASE_URL="\$BLACKSAND_GATEWAY_URL\/anthropic" CLAUDE_CODE_OAUTH_TOKEN="\$BLACKSAND_RUN_KEY"/);
  assert.match(AGENTS.claude.script, /^unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN /m);
  assert.match(AGENTS.claude.script, /CLAUDE_CONFIG_DIR="\$HOME\/\.claude-blacksand"/, "an isolated, empty config: no apiKeyHelper");
  for (const v of ["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "ENABLE_CLAUDEAI_MCP_SERVERS=false", "DISABLE_AUTOUPDATER=1", "DISABLE_TELEMETRY=1"]) assert.ok(AGENTS.claude.script.includes(v), v);
  // Codex: a custom provider on the gateway's Responses route, the run key as its key, no OpenAI auth, no websockets. No local
  // catalog (k3s run F5): one would replace Codex's own instructions, so its models come through the gateway.
  const codex = AGENTS.codex.files(BASE)["codex-config.toml"] ?? "";
  for (const line of ['base_url = "https://gateway.blacksand.example:8080/openai/v1"', 'env_key = "BLACKSAND_RUN_KEY"', 'wire_api = "responses"', "requires_openai_auth = false", "supports_websockets = false"]) assert.ok(codex.includes(line), line);
  assert.doesNotMatch(`${codex}\n${AGENTS.codex.script}`, /catalog/, "no model catalog file or config key");
  // Grok: command auth printing the run key, the gateway's model base, no API key, updater, telemetry or web fetch.
  assert.match(AGENTS.grok.script, /GROK_AUTH_PROVIDER_COMMAND="printenv BLACKSAND_RUN_KEY" GROK_MODELS_BASE_URL="\$BLACKSAND_GATEWAY_URL\/grok\/v1"/);
  assert.match(AGENTS.grok.script, /^unset XAI_API_KEY$/m);
  assert.match(AGENTS.grok.script, /GROK_DISABLE_AUTOUPDATER=1 GROK_TELEMETRY_ENABLED=false GROK_WEB_FETCH=0/);
  assert.match(AGENTS.grok.script, /--disable-web-search/);
  assert.match(AGENTS.grok.files(BASE)["grok-config.toml"] ?? "", /^api_backend = "responses"\nsupports_backend_search = false$/m);
  // Muse: endpoint transport on the gateway with command auth, contributor mode, web and telemetry off.
  const muse = JSON.parse(AGENTS.muse.files(BASE)["muse-settings.json"] ?? "{}");
  assert.deepEqual(muse.endpoint_transport, { base_url: "https://gateway.blacksand.example:8080/meta/v1", auth: "command", bearer_command: ["/usr/bin/printenv", "BLACKSAND_RUN_KEY"] });
  assert.equal(muse.contributor_mode_enabled, false);
  assert.equal(muse.telemetry.enabled, false);
  // k3s run F8: Muse Code 1.4.28 refuses settings without schema 1, and its launcher self-updates unless told not to (S §5.1).
  assert.equal(muse.schema_version, 1);
  assert.match(AGENTS.muse.script, /^export .*\bMUSE_NO_AUTO_UPDATE=1\b/m);
  // Antigravity: a placeholder token file holding the run key and the deadline, file storage, no updater, its overrides on the gateway.
  assert.match(AGENTS.agy.script, /"access_token":"%s","token_type":"Bearer","refresh_token":"blacksand-placeholder","expiry":"%s"\},"auth_method":"consumer"\}\\n' "\$BLACKSAND_RUN_KEY" "\$BLACKSAND_DEADLINE" > "\$HOME\/\.gemini\/antigravity-cli\/antigravity-oauth-token"/);
  for (const v of ["AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1", "AGY_CLI_DISABLE_AUTO_UPDATE=true", "BROWSER=/usr/bin/false", 'AGY_CA_CERT="$BLACKSAND_GATEWAY_CA"', 'CLOUD_CODE_URL="$BLACKSAND_GATEWAY_URL/antigravity/cloudcode"', 'AICODE_ENDPOINT_URL="$BLACKSAND_GATEWAY_URL/antigravity/aicode"', 'USER_INFO_OVERRIDE_URL="$BLACKSAND_GATEWAY_URL/antigravity/userinfo"']) assert.ok(AGENTS.agy.script.includes(v), v);
});

test("adapters not proven by qualification are marked so, and every other is", () => {
  assert.deepEqual(Object.values(AGENTS).filter((a) => !a.qualified).map((a) => a.name), ["muse", "agy"]);
  assert.deepEqual(Object.fromEntries(Object.values(AGENTS).map((a) => [a.name, a.provider])), { fake: "anthropic", claude: "anthropic", codex: "openai", grok: "grok", muse: "meta", agy: "antigravity", command: null });
});

test("unknown agents and models are refused, including names that exist on every object", () => {
  for (const name of ["aider", "constructor", "__proto__", "toString"]) assert.throws(() => agentNamed(name), /unknown agent/, name);
  for (const model of ["", "m odel", "m;x", "$(id)", "a".repeat(200)]) assert.throws(() => agentEnv(GATEWAY, model, "k", "t"), /model id/, model);
});

// ---- Delegations: the user's tokens ----

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "RS256" })}.${b64(claims)}.c2ln`;

test("the user's token must be a JWT, live past the next minute, and not long past the run; its facts are kept, never it", () => {
  const now = Date.parse("2026-11-01T00:00:00Z");
  const deadline = now + 2_100_000;
  const exp = now / 1000 + 3600;
  assert.deepEqual(checkToken("wiki", jwt({ iss: "https://idp.example", sub: "user@example.internal", aud: ["api://other", "api://wiki"], exp, jti: "j-1" }), now, deadline), {
    endpoint: "wiki",
    audience: "api://other api://wiki",
    sub: "user@example.internal",
    iss: "https://idp.example",
    jti: "j-1",
    exp: "2026-11-01T01:00:00.000Z",
  });
  const cases: [string, RegExp][] = [
    ["not-a-jwt", /isn't a JWT/],
    [`${b64({ alg: "none" })}.${Buffer.from("[1]").toString("base64url")}.`, /isn't a JWT/],
    [`${b64({ alg: "none" })}.bm90IGpzb24.`, /isn't a JWT/],
    [jwt({ aud: "api://wiki" }), /no numeric exp/],
    [jwt({ aud: "api://wiki", exp: "1793500000" }), /no numeric exp/],
    [jwt({ aud: "api://wiki", exp: now / 1000 - 1 }), /has expired/],
    [jwt({ aud: "api://wiki", exp: now / 1000 + 59 }), /expires within 60 s/],
    [jwt({ aud: "api://wiki", exp: deadline / 1000 + 3601 }), /more than an hour past the run's deadline/],
    [jwt({ aud: "api://wiki", exp, padding: "x".repeat(17000) }), /is over 16384 bytes, more than the runner sends/],
  ];
  for (const [token, error] of cases) {
    assert.throws(() => checkToken("wiki", token, now, deadline), (e: unknown) => e instanceof PolicyError && error.test(e.message) && e.message.startsWith("the token for intranet endpoint wiki") && !e.message.includes(token), token);
  }
  assert.throws(() => checkToken("Wiki!", jwt({ exp }), now, deadline), /the name must match/);
  // Claims that aren't fit to record are recorded as null, never as given.
  const odd = checkToken("wiki", jwt({ aud: "api://wiki", exp, sub: "s".repeat(257), iss: 7, jti: "a\nb" }), now, deadline);
  assert.deepEqual([odd.sub, odd.iss, odd.jti], [null, null, null]);
});
