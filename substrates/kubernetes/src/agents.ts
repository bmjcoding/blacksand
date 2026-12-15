// Agent adapters: what runs in the sandbox for `--agent NAME`. Each renders a
// fixed agent.sh; the prompt arrives on stdin (or as the read-only inputs
// file) and the model in BLACKSAND_MODEL, so nothing the caller types is ever
// spliced into a command line. Each agent talks to its vendor's native API
// through the gateway (spec §5): an HTTPS base on the gateway's fixed name,
// with the run key as its credential. The gateway swaps in the owner's
// grant, which never enters the sandbox. The command adapter runs a fixed
// argv instead of an agent: each argument is a read-only input file, so none
// of it is ever parsed by a shell either.
//
// The rule: agents run with full access inside the sandbox; the sandbox is
// the boundary. No inner sandbox, no approval prompts, no harness permission
// modes: the Pod (gVisor, the node's egress floor, non-root, no
// service-account token, no provider key) is what holds the agent, and
// test/full-access.test.ts checks both halves for every adapter. What is
// switched off is the vendor-run side: provider web search and fetch,
// updaters, telemetry, feedback and remote discovery, which the gateway
// refuses anyway.
//
// Every client setting below is a candidate contract until the owner's
// qualification (spec §9) passes for that client. An adapter not yet proven
// compatible (`qualified: false`) is refused unless the run explicitly
// enables it, and the record names it.

import { renderProfile, renderTemplate, type LaunchProfile, type ProfileVar } from "../../../services/gateway/src/qualify.ts";
import { HOME_MOUNT, TOOLS_MOUNT } from "./manifests.ts";
import { assertModel } from "./policy.ts";

/** The sandbox's read-only inputs: agent.sh, the adapter's files, the prompt and the installation CA. */
const INPUTS = "/run/blacksand/inputs";
/** Where the installation CA is, inside the sandbox: one of the run's read-only inputs. */
export const GATEWAY_CA = `${INPUTS}/gateway-ca.pem`;
/** The placeholders that are fixed in every sandbox: its mounts. */
const SANDBOX: Readonly<Partial<Record<ProfileVar, string>>> = { BLACKSAND_INPUTS: INPUTS, BLACKSAND_TOOLS: TOOLS_MOUNT, BLACKSAND_HOME: HOME_MOUNT, BLACKSAND_CA_FILE: GATEWAY_CA };

// Every adapter is written once, as a template (see qualify.ts PROFILE_VARS): `${BLACKSAND_…}` placeholders for what differs
// between a sandbox and the owner's capture, `$NAME` for what the shell reads at run time. Its sandbox script, files and
// environment are that template rendered with the sandbox's values, and its launch profile is the template itself.
const TOOLS_PATH = 'export PATH="${BLACKSAND_TOOLS}/bin:$PATH"';
/**
 * Clients that replace their roots (OpenSSL, rustls with a file) get the system's bundle plus the installation CA, so the
 * gateway and every tunnelled destination both verify. git gets the CA for the proxy hop alone.
 */
const TRUST = [
  'mkdir -p "$HOME/.blacksand" && { cat /etc/ssl/certs/ca-certificates.crt 2>/dev/null; cat "$BLACKSAND_GATEWAY_CA"; } > "$HOME/.blacksand/roots.pem"',
  'export SSL_CERT_FILE="$HOME/.blacksand/roots.pem" GIT_PROXY_SSL_CAINFO="$BLACKSAND_GATEWAY_CA"',
].join("\n");

export type AgentName = "fake" | "claude" | "codex" | "grok" | "muse" | "agy" | "command";
/** The provider whose subscription an agent's calls bill to (its grant's billing class). */
export type Provider = "anthropic" | "openai" | "grok" | "meta" | "antigravity";

export interface AgentContext {
  /** `https://<gateway name>:<data port>`: the name hostAliases maps to the checked Pod IP. */
  base: string;
}

export interface Agent {
  name: AgentName;
  /** Whose subscription its model calls use; null: none of its own (the command adapter, which takes the caller's billing). */
  provider: Provider | null;
  /** Proven compatible by the owner's qualification. False: refused unless the run explicitly enables it. */
  qualified: boolean;
  /** agent.sh, run in the repository with the prompt on stdin (the command adapter: in /workspace, stdin empty). */
  script: string;
  /** Extra input files, by name. */
  files(ctx: AgentContext): Record<string, string>;
  /** What `script` and `files` are rendered from (with the sandbox's values): the launch profile's files. */
  template: { script: string; files: Readonly<Record<string, string>> };
  /** What the agent's binary must be called on the image's PATH, for the docs and the preflight. */
  binary: string;
  /** How the agent's harness is set to run (full access, no approvals, its effort), as the script and config render it. Recorded in the run record. */
  settings: Readonly<Record<string, string>>;
  /** The model when the caller names none. */
  defaultModel?: string;
}

type AdapterTemplate = Omit<Agent, "script" | "files" | "template"> & { script: string; files?: Record<string, string> };

/** An adapter from its template: the sandbox script and files are the template rendered with the sandbox's values. */
function adapter({ script, files = {}, ...rest }: AdapterTemplate): Agent {
  return {
    ...rest,
    template: { script, files },
    script: renderTemplate(script, SANDBOX),
    files: (ctx) => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, renderTemplate(text, { ...SANDBOX, BLACKSAND_BASE_URL: ctx.base })])),
  };
}

const fake = adapter({
  name: "fake",
  provider: "anthropic",
  qualified: true,
  binary: "node",
  script: "exec node ${BLACKSAND_INPUTS}/fake-agent.ts\n", // fake-agent.ts is added by the runner, from sandbox/
  settings: {}, // no harness: nothing to switch off
});

// Claude Code in print mode on its native Messages route, with the run key as
// its OAuth token: no API key, no auth token, no apiKeyHelper (its config
// directory is new and empty). Permissions are bypassed: the sandbox is the
// boundary. WebSearch and WebFetch are removed: they run on the vendor's side,
// outside the run's grants. Effort is CLAUDE_CODE_EFFORT_LEVEL, which takes
// precedence over --effort and holds for its sub-agents too.
const CLAUDE = { permission_mode: "bypassPermissions", effort_level: "medium", removed_tools: "WebSearch,WebFetch" } as const;
const claude = adapter({
  name: "claude",
  provider: "anthropic",
  qualified: true,
  binary: "claude",
  settings: CLAUDE,
  defaultModel: "claude-sonnet-5-5",
  script: [
    TOOLS_PATH,
    TRUST,
    "unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_MANTLE",
    'export CLAUDE_CONFIG_DIR="$HOME/.claude-blacksand" && mkdir -p "$CLAUDE_CONFIG_DIR"',
    'export ANTHROPIC_BASE_URL="$BLACKSAND_GATEWAY_URL/anthropic" CLAUDE_CODE_OAUTH_TOKEN="$BLACKSAND_RUN_KEY"',
    // Every model Claude Code would pick for itself (background, sub-agents) is the granted one, which the gateway checks.
    'export ANTHROPIC_MODEL="$BLACKSAND_MODEL" ANTHROPIC_SMALL_FAST_MODEL="$BLACKSAND_MODEL" ANTHROPIC_DEFAULT_HAIKU_MODEL="$BLACKSAND_MODEL" ANTHROPIC_DEFAULT_SONNET_MODEL="$BLACKSAND_MODEL" ANTHROPIC_DEFAULT_OPUS_MODEL="$BLACKSAND_MODEL" CLAUDE_CODE_SUBAGENT_MODEL="$BLACKSAND_MODEL"',
    `export CLAUDE_CODE_EFFORT_LEVEL=${CLAUDE.effort_level}`,
    "export CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 ENABLE_CLAUDEAI_MCP_SERVERS=false DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1",
    `exec claude -p --output-format json --permission-mode ${CLAUDE.permission_mode} --disallowedTools ${CLAUDE.removed_tools} --model "$BLACKSAND_MODEL"`,
    "",
  ].join("\n"),
});

// Codex's non-interactive mode with a custom provider on the gateway's
// Responses route, the run key as its API key: no auth.json, and no local model
// catalog: Codex asks the gateway for its models, which relays the vendor's own
// list cut to the run's grant (a local catalog would replace Codex's own
// instructions with ours). Codex's own sandbox is off (danger-full-access) and
// it never asks for approval: the Pod is the boundary. Its Linux sandbox
// (bubblewrap) would need user namespaces, which a gVisor Pod doesn't grant,
// and granting them would loosen the Pod. All of it is in config.toml, none in
// flags. Its update checks, feedback, analytics and web search are off.
const CODEX = { sandbox_mode: "danger-full-access", approval_policy: "never", model_reasoning_effort: "medium" } as const;
const CODEX_HOME = "${BLACKSAND_HOME}/.codex";
const codex = adapter({
  name: "codex",
  provider: "openai",
  qualified: true,
  binary: "codex",
  settings: CODEX,
  defaultModel: "gpt-6.1-sol",
  script: [
    TOOLS_PATH,
    TRUST,
    'export CODEX_CA_CERTIFICATE="$SSL_CERT_FILE"',
    `export CODEX_HOME="${CODEX_HOME}"`,
    'mkdir -p "$CODEX_HOME" && cp ${BLACKSAND_INPUTS}/codex-config.toml "$CODEX_HOME/config.toml"',
    'exec codex exec --skip-git-repo-check --model "$BLACKSAND_MODEL" -',
    "",
  ].join("\n"),
  files: {
    "codex-config.toml": [
      'model_provider = "blacksand"',
      `approval_policy = "${CODEX.approval_policy}"`,
      `sandbox_mode = "${CODEX.sandbox_mode}"`,
      `model_reasoning_effort = "${CODEX.model_reasoning_effort}"`,
      "check_for_update_on_startup = false",
      // Web search runs on the provider's side, outside the run's grants: the gateway refuses it, so Codex mustn't ask.
      'web_search = "disabled"',
      "",
      "[feedback]",
      "enabled = false",
      "",
      "[analytics]",
      "enabled = false",
      "",
      "[model_providers.blacksand]",
      'name = "Blacksand gateway"',
      'base_url = "${BLACKSAND_BASE_URL}/openai/v1"',
      'env_key = "BLACKSAND_RUN_KEY"',
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "supports_websockets = false",
      "",
    ].join("\n"),
  },
});

// Grok Build, headless, on the gateway's Responses route: its auth comes from
// a command that prints the run key (no API key), the model base is the
// gateway's, and its updater, telemetry, web fetch and backend search are off.
const GROK = { permission_mode: "bypassPermissions", reasoning_effort: "medium" } as const;
const grok = adapter({
  name: "grok",
  provider: "grok",
  qualified: true,
  binary: "grok",
  settings: GROK,
  script: [
    TOOLS_PATH,
    TRUST,
    "unset XAI_API_KEY",
    'export GROK_HOME="$HOME/.grok" && mkdir -p "$GROK_HOME" && cp ${BLACKSAND_INPUTS}/grok-config.toml "$GROK_HOME/config.toml"',
    'export GROK_AUTH_PROVIDER_COMMAND="printenv BLACKSAND_RUN_KEY" GROK_MODELS_BASE_URL="$BLACKSAND_GATEWAY_URL/grok/v1"',
    "export GROK_DISABLE_AUTOUPDATER=1 GROK_TELEMETRY_ENABLED=false GROK_WEB_FETCH=0",
    `exec grok --prompt-file \${BLACKSAND_INPUTS}/prompt --output-format json --disable-web-search --permission-mode ${GROK.permission_mode} --reasoning-effort ${GROK.reasoning_effort} --model "$BLACKSAND_MODEL"`,
    "",
  ].join("\n"),
  files: {
    "grok-config.toml": ['api_backend = "responses"', "supports_backend_search = false", "", "[features]", "telemetry = false", ""].join("\n"),
  },
});

// Muse Code, qualification only: its user settings (schema 1, which it requires)
// point endpoint transport at the gateway with command auth printing the run
// key; its model list comes through the gateway; contributor mode, web tools,
// telemetry and its launcher's self-update are off. Expected to fail until a
// portable subscription credential is proven (spec §5.4).
const MUSE = { contributor_mode: "off", web_tools: "off" } as const;
const muse = adapter({
  name: "muse",
  provider: "meta",
  qualified: false,
  binary: "muse",
  settings: MUSE,
  script: [
    TOOLS_PATH,
    TRUST,
    "unset META_API_KEY",
    'export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_STATE_HOME="$HOME/.local/state" XDG_CACHE_HOME="$HOME/.cache"',
    'mkdir -p "$XDG_CONFIG_HOME/muse" && cp ${BLACKSAND_INPUTS}/muse-settings.json "$XDG_CONFIG_HOME/muse/settings.json"',
    "export MUSE_ENABLE_WEB_TOOLS=0 MUSE_CONTRIBUTOR_MODE=0 MUSE_NO_AUTO_UPDATE=1",
    `exec muse exec --prompt-file \${BLACKSAND_INPUTS}/prompt --contributor-mode ${MUSE.contributor_mode} --disable-web-tools --model "$BLACKSAND_MODEL"`,
    "",
  ].join("\n"),
  files: {
    "muse-settings.json": `${JSON.stringify(
      {
        schema_version: 1,
        endpoint_transport: { base_url: "${BLACKSAND_BASE_URL}/meta/v1", auth: "command", bearer_command: ["/usr/bin/printenv", "BLACKSAND_RUN_KEY"] },
        contributor_mode_enabled: false,
        telemetry: { enabled: false },
        tui: { feedback_enabled: false },
        tools: { web_search: { mode: "off" }, web_fetch: { enabled: false } },
      },
      null,
      2,
    )}\n`,
  },
});

// Antigravity (agy), disabled until qualified: an isolated HOME holding only a
// placeholder token file whose access token is the run key and whose expiry
// is the run's deadline (so it never refreshes on its own; its refresh host
// is refused anyway), file token storage, no updater, no browser, and its
// three endpoint overrides on the gateway, one base each under the data port
// (the floor admits no other port), with the installation CA.
const agy = adapter({
  name: "agy",
  provider: "antigravity",
  qualified: false,
  binary: "agy",
  settings: { token_storage: "file", auto_update: "off" },
  script: [
    TOOLS_PATH,
    TRUST,
    "export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_CLI_DISABLE_AUTO_UPDATE=true BROWSER=/usr/bin/false AGY_CA_CERT=\"$BLACKSAND_GATEWAY_CA\"",
    'export CLOUD_CODE_URL="$BLACKSAND_GATEWAY_URL/antigravity/cloudcode" AICODE_ENDPOINT_URL="$BLACKSAND_GATEWAY_URL/antigravity/aicode" USER_INFO_OVERRIDE_URL="$BLACKSAND_GATEWAY_URL/antigravity/userinfo"',
    'mkdir -p "$HOME/.gemini/antigravity-cli"',
    // The run key is 64 hex digits and the deadline an RFC 3339 time: nothing here needs quoting inside the JSON.
    '(umask 077 && printf \'{"token":{"access_token":"%s","token_type":"Bearer","refresh_token":"blacksand-placeholder","expiry":"%s"},"auth_method":"consumer"}\\n\' "$BLACKSAND_RUN_KEY" "$BLACKSAND_DEADLINE" > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")',
    'exec agy -p "$(cat ${BLACKSAND_INPUTS}/prompt)" --model "$BLACKSAND_MODEL"',
    "",
  ].join("\n"),
});

// A fixed command, no agent and no prompt: for a caller that stages its own
// program as frozen inputs (mounted read-only at /workspace/inputs) and wants
// back the files it writes under /workspace. The runner writes argc and one
// file per argument (argv.0, argv.1, …); this script reads each back whole and
// execs the list, so an argument is only ever data: no eval, no splitting, no
// globbing. The trailing x keeps trailing newlines, which $(…) would strip.
const command = adapter({
  name: "command",
  provider: null,
  qualified: true,
  binary: "sh",
  settings: {}, // no harness: nothing to switch off
  script: [
    "set -eu",
    "n=$(cat ${BLACKSAND_INPUTS}/argc)",
    "set --",
    "i=0",
    'while [ "$i" -lt "$n" ]; do',
    '  arg=$(cat "${BLACKSAND_INPUTS}/argv.$i"; printf x)',
    '  set -- "$@" "${arg%x}"',
    "  i=$((i + 1))",
    "done",
    'exec "$@"',
    "",
  ].join("\n"), // argc and argv.N are added by the runner, from the run's argv
});

export const AGENTS: Record<AgentName, Agent> = { fake, claude, codex, grok, muse, agy, command };

export function agentNamed(name: string): Agent {
  const agent = AGENTS[name as AgentName];
  if (!agent || !Object.hasOwn(AGENTS, name)) throw new Error(`unknown agent ${JSON.stringify(name)}: one of ${Object.keys(AGENTS).join(", ")}`);
  return agent;
}

/** Where the sandbox reaches the gateway, by name and checked address. */
export interface GatewayAddress {
  name: string;
  ip: string;
  dataPort: number;
  connectPort: number;
}

export const gatewayBase = (g: GatewayAddress) => `https://${g.name}:${g.dataPort}`;
/** Where an agent calls intranet endpoints as the user: `$BLACKSAND_INTRANET_URL/<endpoint>/<path>`, the run key as its Bearer. */
export const intranetUrl = (g: GatewayAddress) => `${gatewayBase(g)}/intranet`;

/** The environment every agent gets, as a template; BLACKSAND_MODEL only when a model is granted. */
function envTemplate(withModel: boolean): Record<string, string> {
  return {
    HOME: "${BLACKSAND_HOME}",
    HTTPS_PROXY: "${BLACKSAND_PROXY_URL}",
    https_proxy: "${BLACKSAND_PROXY_URL}",
    NO_PROXY: "${BLACKSAND_NO_PROXY}",
    no_proxy: "${BLACKSAND_NO_PROXY}",
    BLACKSAND_GATEWAY: "${BLACKSAND_GATEWAY_NAME}",
    BLACKSAND_GATEWAY_URL: "${BLACKSAND_BASE_URL}",
    BLACKSAND_GATEWAY_CA: "${BLACKSAND_CA_FILE}",
    NODE_EXTRA_CA_CERTS: "${BLACKSAND_CA_FILE}",
    BLACKSAND_RUN_KEY: "${BLACKSAND_RUN_KEY}",
    BLACKSAND_DEADLINE: "${BLACKSAND_DEADLINE}",
    ...(withModel ? { BLACKSAND_MODEL: "${BLACKSAND_MODEL}" } : {}),
    GIT_AUTHOR_NAME: "blacksand agent",
    GIT_AUTHOR_EMAIL: "agent@blacksand.invalid",
    GIT_COMMITTER_NAME: "blacksand agent",
    GIT_COMMITTER_EMAIL: "agent@blacksand.invalid",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * The environment every agent gets: the run key, the gateway's HTTPS base and its CONNECT proxy (by name, so clients verify
 * the certificate; hostAliases maps the name to the checked IP), the installation CA, a HOME of its own, a git identity.
 * `extra` (the run's intranet and test settings) is outside the launch profile.
 */
export function agentEnv(g: GatewayAddress, model: string | null, runKey: string, deadlineIso: string, extra: Record<string, string> = {}): Record<string, string> {
  const vars: Partial<Record<ProfileVar, string>> = {
    ...SANDBOX,
    BLACKSAND_RUN_KEY: runKey,
    BLACKSAND_BASE_URL: gatewayBase(g),
    BLACKSAND_PROXY_URL: `https://run:${runKey}@${g.name}:${g.connectPort}`,
    BLACKSAND_NO_PROXY: `${g.name},${g.ip}`,
    BLACKSAND_GATEWAY_NAME: g.name,
    BLACKSAND_DEADLINE: deadlineIso,
    ...(model !== null ? { BLACKSAND_MODEL: assertModel(model) } : {}),
  };
  return { ...renderProfile({ env: envTemplate(model !== null), files: {} }, vars).env, ...extra };
}

/**
 * An adapter's launch profile: its environment and input files as templates, `agent.sh` the entry point. agentEnv, `script`
 * and `files` are this rendered with the sandbox's values; the capture harness renders it with its own (one renderer,
 * qualify.ts renderTemplate), so what is qualified is what is launched. Its hash (the gateway's profileSha256) is what
 * qualification evidence names: the same template hashes the same wherever and whenever it runs.
 */
export function launchProfile(agent: Agent): LaunchProfile {
  return { env: envTemplate(agent.provider !== null), files: { "agent.sh": agent.template.script, ...agent.template.files } };
}
