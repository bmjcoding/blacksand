import assert from "node:assert/strict";
import { test } from "node:test";

import { AGENTS, agentEnv, agentNamed } from "../src/agents.ts";
import { assertPlain, kubectlPrefix } from "../src/kubectl.ts";
import { canonical, checkToken, DEFAULT_LIMITS, parseAllow, parseIntranet, parseRoute, PolicyError, proxyConfig, sha256 } from "../src/policy.ts";

test("allowlist entries are exact DNS names and ports: no wildcards, IP literals or bad ports", () => {
  assert.deepEqual(parseAllow("Example.COM:443"), { host: "example.com", port: 443, private: false });
  assert.deepEqual(parseAllow("git.internal:8443", true), { host: "git.internal", port: 8443, private: true });
  for (const bad of ["example.com", "*.example.com:443", "1.1.1.1:443", "[::1]:443", "example.com:0", "example.com:70000", ":443", "exa mple.com:443"]) {
    assert.throws(() => parseAllow(bad), /allow/, bad);
  }
});

test("a model route is a bare origin and a plain path prefix, with the Secret holding its key", () => {
  assert.deepEqual(parseRoute("anthropic=https://api.anthropic.com/@anthropic-key"), { kind: "anthropic", origin: "https://api.anthropic.com", basePath: "", secret: "anthropic-key" });
  assert.deepEqual(parseRoute("openai=http://10.43.0.20:8080/v0@fake-key"), { kind: "openai", origin: "http://10.43.0.20:8080", basePath: "/v0", secret: "fake-key" });
  assert.deepEqual(parseRoute("anthropic=https://api.example:443/anthropic@k"), { kind: "anthropic", origin: "https://api.example", basePath: "/anthropic", secret: "k" });
  for (const bad of ["bedrock=https://x@k", "anthropic=https://user:pw@host@k", "anthropic=https://host/?key=1@k", "anthropic=ftp://host@k", "anthropic=https://host@Bad_Name", "anthropic=https://host", "anthropic=https://host/a%2Fb@k"]) {
    assert.throws(() => parseRoute(bad), /route/, bad);
  }
});

test("the proxy config has one route, the agent's, with its grant, expiry and limits", () => {
  const config = proxyConfig({ run: "abcdef012345", allow: [parseAllow("b.example:443"), parseAllow("a.example:443")], route: parseRoute("openai=https://o.test@ok"), models: ["gpt-6.1-sol", "gpt-6.1-sol"], tokenSha256: "0".repeat(64), expiresAt: 5 });
  assert.deepEqual(config.connect.allow.map((a) => a.host), ["a.example", "b.example"]);
  assert.deepEqual(config.model.routes, [{ name: "openai", origin: "https://o.test", base_path: "", header: "authorization", secret_file: "/secrets/openai/key", models: ["gpt-6.1-sol"] }]);
  assert.equal(config.expires_at, 5);
  assert.deepEqual(config.limits, DEFAULT_LIMITS);
  assert.ok(DEFAULT_LIMITS.audit_bytes < 10 * 1024 * 1024, "the audit stays under the kubelet's log rotation");
  assert.throws(() => proxyConfig({ run: "abcdef012345", allow: [], route: parseRoute("openai=https://o.test@ok"), models: [], tokenSha256: "0".repeat(64), expiresAt: 5 }), /granted model/);
  const budget = proxyConfig({ run: "abcdef012345", allow: [], route: parseRoute("openai=https://o.test@ok"), models: ["gpt-6.1-sol"], tokenSha256: "0".repeat(64), expiresAt: 5, limits: { ...DEFAULT_LIMITS, requests_total: 20 } });
  assert.equal(budget.limits.requests_total, 20);
});

test("a run without a model route gets a proxy whose model listener grants nothing, and no model in its environment", () => {
  const config = proxyConfig({ run: "abcdef012345", allow: [], route: null, models: [], tokenSha256: "0".repeat(64), expiresAt: 5 });
  assert.deepEqual(config.model.routes, []);
  assert.throws(() => proxyConfig({ run: "abcdef012345", allow: [], route: null, models: ["gpt-6.1-sol"], tokenSha256: "0".repeat(64), expiresAt: 5 }), /can't grant models/);
  const env = agentEnv(null, { proxyIp: "10.247.1.9" }, null, "t0k3n");
  assert.equal(env.BLACKSAND_MODEL_URL, undefined);
  assert.equal(env.BLACKSAND_MODEL, undefined);
  assert.equal(env.HTTPS_PROXY, "http://run:t0k3n@10.247.1.9:3128", "the allowlist still goes through its proxy");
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

test("agent scripts are fixed text: the prompt and model reach them only through stdin and the environment", () => {
  for (const agent of Object.values(AGENTS)) assert.match(agent.script, /exec /, agent.name);
  assert.match(AGENTS.claude.script, /claude -p .*--model "\$BLACKSAND_MODEL"/);
  assert.match(AGENTS.claude.script, /ANTHROPIC_SMALL_FAST_MODEL="\$BLACKSAND_MODEL"/, "Claude Code's own model picks are the granted model");
  assert.match(AGENTS.codex.script, /codex exec .*--model "\$BLACKSAND_MODEL" -$/m);
});

test("each agent's traffic goes to its own proxy with the run token: as the API key, and as the CONNECT password", () => {
  const env = agentEnv(AGENTS.claude.route, { proxyIp: "10.247.1.9" }, "claude-opus-5-5", "t0k3n");
  assert.equal(env.BLACKSAND_MODEL_URL, "http://10.247.1.9:8080/anthropic");
  assert.equal(env.HTTPS_PROXY, "http://run:t0k3n@10.247.1.9:3128");
  assert.equal(env.NO_PROXY, "10.247.1.9");
  assert.match(AGENTS.claude.script, /ANTHROPIC_BASE_URL="\$BLACKSAND_MODEL_URL" ANTHROPIC_API_KEY="\$BLACKSAND_RUN_TOKEN"/);
  const codex = AGENTS.codex.files({ proxyIp: "10.247.1.9" })["codex-config.toml"] ?? "";
  assert.match(codex, /base_url = "http:\/\/10\.247\.1\.9:8080\/openai\/v1"/);
  assert.match(codex, /env_key = "BLACKSAND_RUN_TOKEN"/);
  assert.equal(env.HOME, "/home/agent");
});

test("unknown agents and models are refused, including names that exist on every object", () => {
  for (const name of ["aider", "constructor", "__proto__", "toString"]) assert.throws(() => agentNamed(name), /unknown agent/, name);
  for (const model of ["", "m odel", "m;x", "$(id)", "a".repeat(200)]) assert.throws(() => agentEnv(AGENTS.fake.route, { proxyIp: "10.0.0.1" }, model, "t"), /model id/, model);
});

// ---- Intranet endpoints ----

const CA = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n";
const FILES: Record<string, string> = { "corp-ca.pem": CA, "key.pem": "-----BEGIN PRIVATE KEY-----\nMIIEfake\n-----END PRIVATE KEY-----\n" };
const readCa = (name: string) => {
  if (!Object.hasOwn(FILES, name)) throw new Error(`ENOENT: ${name}`);
  return FILES[name] ?? "";
};
const EXAMPLE = {
  endpoints: [
    {
      name: "wiki",
      url: "https://wiki.example.internal/base",
      audience: "api://wiki",
      ca_file: "corp-ca.pem",
      operations: [
        { id: "page.get", method: "GET", path: "/rest/api/content/*" },
        { id: "search", method: "GET", path: "/rest/api/search", query: true },
        { id: "mcp", method: "POST", path: "/mcp" },
      ],
    },
  ],
};
/** The example policy with one change, parsed. */
const intranet = (change: (p: Record<string, any>) => void) => {
  const policy = structuredClone(EXAMPLE) as Record<string, any>;
  change(policy);
  return parseIntranet(JSON.stringify(policy), readCa);
};

test("the intranet policy: https endpoints, each with its audience, its CA by content and digest, and its operations", () => {
  assert.deepEqual(intranet(() => {}), [
    {
      name: "wiki",
      origin: "https://wiki.example.internal",
      basePath: "/base",
      audience: "api://wiki",
      ca: { pem: CA, sha256: sha256(CA) },
      operations: [
        { id: "page.get", method: "GET", path: "/rest/api/content/*", query: false },
        { id: "search", method: "GET", path: "/rest/api/search", query: true },
        { id: "mcp", method: "POST", path: "/mcp", query: false },
      ],
    },
  ]);
  assert.equal(intranet((p) => delete p.endpoints[0].ca_file)[0]?.ca, null, "no ca_file: the default roots");
});

test("each rule of the intranet policy refuses what breaks it, and says which", () => {
  const endpoint = (i: number) => ({ ...EXAMPLE.endpoints[0], name: `e${i}` });
  const cases: [(p: Record<string, any>) => void, RegExp][] = [
    [(p) => (p.endpoints[0].url = "http://wiki.example.internal"), /wiki: the URL must be https$/],
    [(p) => (p.endpoints[0].url = "https://user:pw@wiki.example.internal"), /credentials/],
    [(p) => (p.endpoints[0].url = "https://wiki.example.internal/?token=1"), /a query/],
    [(p) => (p.endpoints[0].url = "https://wiki.example.internal/#x"), /a fragment/],
    [(p) => (p.endpoints[0].url = "https://wiki.example.internal/a%2fb"), /plain segments/],
    [(p) => (p.endpoints[0].url = "wiki.example.internal"), /isn't a URL/],
    [(p) => (p.endpoints[0].name = "Wiki"), /the name must match/],
    [(p) => (p.endpoints[0].name = `w${"x".repeat(31)}`), /the name must match/],
    [(p) => p.endpoints.push(structuredClone(p.endpoints[0])), /endpoint wiki is listed twice/],
    [(p) => (p.endpoints = Array.from({ length: 17 }, (_, i) => endpoint(i))), /1 to 16 endpoints/],
    [(p) => (p.endpoints = []), /1 to 16 endpoints/],
    [(p) => (p.endpoints[0].audience = ""), /audience/],
    [(p) => (p.endpoints[0].audience = "a".repeat(257)), /audience/],
    [(p) => (p.endpoints[0].audience = "api://wiki\n"), /audience/],
    [(p) => (p.endpoints[0].ca_file = "missing.pem"), /can't read ca_file "missing.pem"/],
    [(p) => (p.endpoints[0].ca_file = "key.pem"), /holds no PEM certificate/],
    [(p) => (p.endpoints[0].operations = []), /1 to 64 operations/],
    [(p) => (p.endpoints[0].operations = Array.from({ length: 65 }, (_, i) => ({ id: `o${i}`, method: "GET", path: "/" }))), /1 to 64 operations/],
    [(p) => (p.endpoints[0].operations[1].id = "page.get"), /operation page.get is listed twice/],
    [(p) => (p.endpoints[0].operations[0].id = "Page.Get"), /operation id "Page.Get"/],
    [(p) => (p.endpoints[0].operations[0].method = "get"), /operation page.get: the method/],
    [(p) => (p.endpoints[0].operations[0].method = "CONNECT"), /the method/],
    [(p) => (p.endpoints[0].operations[0].query = "yes"), /query must be true or false/],
    [(p) => (p.extra = 1), /^the intranet policy: unknown key "extra"$/],
    [(p) => (p.endpoints[0].headers = { cookie: "x" }), /unknown key "headers"/],
    [(p) => (p.endpoints[0].operations[0].host = "attacker.example"), /unknown key "host"/],
  ];
  for (const [change, error] of cases) assert.throws(() => intranet(change), (e: unknown) => e instanceof PolicyError && error.test(e.message), String(change));
  for (const template of ["", "rest/api", "/a//b", "/a/../b", "/./a", "/..", "/**/a", "/a/**/", "/a*", "/a/***", "/a?b", "/a%2fb", "/a;b", "/a b", "/a\\b"]) {
    assert.throws(() => intranet((p) => (p.endpoints[0].operations[0].path = template)), /the path must start with \//, JSON.stringify(template));
  }
  for (const template of ["/", "/a/", "/*", "/**", "/a/*/b/**", "/...", "/v1.2/x_y~z"]) assert.doesNotThrow(() => intranet((p) => (p.endpoints[0].operations[0].path = template)), template);
  assert.throws(() => parseIntranet("{", readCa), /isn't JSON/);
  assert.throws(() => parseIntranet("[]", readCa), /must be an object/);
  assert.throws(() => parseIntranet('{"endpoints":[],"__proto__":{}}', readCa), /unknown key "__proto__"/);
});

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "RS256" })}.${b64(claims)}.c2lnbmF0dXJl`;

test("the user's token must be a JWT for its endpoint's audience, live past the next minute, and not long past the run", () => {
  const [wiki] = intranet(() => {});
  assert.ok(wiki);
  const now = Date.parse("2026-11-01T00:00:00Z");
  const deadline = now + 2_100_000;
  const exp = now / 1000 + 3600;
  assert.deepEqual(checkToken(wiki, jwt({ iss: "https://idp.example", sub: "user@example.internal", aud: ["api://other", "api://wiki"], exp, jti: "j-1" }), now, deadline), {
    endpoint: "wiki",
    audience: "api://wiki",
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
    [jwt({ aud: "api://wikis", exp }), /isn't for audience "api:\/\/wiki"/],
    [jwt({ aud: ["api://other"], exp }), /isn't for audience/],
    [jwt({ exp }), /isn't for audience/],
    [jwt({ aud: "api://wiki", exp: now / 1000 - 1 }), /has expired/],
    [jwt({ aud: "api://wiki", exp: now / 1000 + 59 }), /expires within 60 s/],
    [jwt({ aud: "api://wiki", exp: deadline / 1000 + 3601 }), /more than an hour past the run's deadline/],
    [jwt({ aud: "api://wiki", exp, padding: "x".repeat(13000) }), /is over 16384 bytes, more than the proxy reads/],
  ];
  for (const [token, error] of cases) {
    assert.throws(() => checkToken(wiki, token, now, deadline), (e: unknown) => e instanceof PolicyError && error.test(e.message) && e.message.startsWith("the token for intranet endpoint wiki") && !e.message.includes(token), token);
  }
  // Claims that aren't fit to record are recorded as null, never as given.
  const odd = checkToken(wiki, jwt({ aud: "api://wiki", exp, sub: "s".repeat(257), iss: 7, jti: "a\nb" }), now, deadline);
  assert.deepEqual([odd.sub, odd.iss, odd.jti], [null, null, null]);
});

test("the proxy config carries each endpoint, its token file and CA file and nothing secret; a run without endpoints has none", () => {
  const base = { run: "abcdef012345", allow: [], route: parseRoute("openai=https://o.test@ok"), models: ["gpt-6.1-sol"], tokenSha256: "0".repeat(64), expiresAt: 5 };
  const config = proxyConfig({ ...base, intranet: intranet(() => {}) });
  assert.deepEqual(config.intranet, {
    endpoints: [
      {
        name: "wiki",
        origin: "https://wiki.example.internal",
        base_path: "/base",
        audience: "api://wiki",
        token_file: "/run/blacksand/tokens/wiki",
        ca_file: "/proxy/ca-wiki.pem",
        operations: EXAMPLE.endpoints[0]?.operations.map((o) => ({ query: false, ...o })),
      },
    ],
  });
  assert.ok(!JSON.stringify(config).includes("BEGIN CERTIFICATE"), "the CA is a file beside the config, not in it");
  assert.equal("intranet" in proxyConfig(base), false);
  assert.equal(config.limits.intranet_requests_total, 1000);
});
