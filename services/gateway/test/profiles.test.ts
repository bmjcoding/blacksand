// The five launch profiles (round 1 A1/N3, ported from the retired substrate's full-access.test.ts): every client runs with full
// access where it is launched (no inner sandbox, no approval prompts, no harness permission modes) because the VM is the boundary,
// with the vendor-run web tools off; and each profile's hash is pinned, because qualification evidence names it.
// Breaks if: a client gains an inner sandbox, an approval or permission setting, or vendor web tools; a client is added without a
// full-access check; a profile carries an installation value or a secret, or leaves a placeholder unrendered; or a template
// changes without its hash changing here (which needs a new qualification).

import assert from "node:assert/strict";
import { test } from "node:test";

import { CLIENTS, launchProfile, type Client, type ClientName } from "../src/profiles.ts";
import { PROFILE_VARS, profileSha256, renderProfile, type ProfileVar } from "../src/qualify.ts";

/** How each client shows full access, no approvals and no vendor web tools, in its script, files and settings. */
const FULL_ACCESS: Record<ClientName, (client: Client) => void> = {
  claude: (c) => {
    assert.equal(c.settings.permission_mode, "bypassPermissions");
    assert.deepEqual(c.script.match(/--permission-mode \S+/g), ["--permission-mode bypassPermissions"], "one permission mode, bypassPermissions");
    assert.doesNotMatch(c.script, /--allowedTools|--permission-prompt-tool|--settings/, "no tool limits or permission prompts");
    // The one tool setting removes the vendor-run tools (web search and fetch run on the provider's side), nothing local.
    assert.deepEqual(c.script.match(/--disallowedTools \S+/g), ["--disallowedTools WebSearch,WebFetch"]);
  },
  codex: (c) => {
    assert.equal(c.settings.sandbox_mode, "danger-full-access");
    assert.equal(c.settings.approval_policy, "never");
    const config = c.files["codex-config.toml"] ?? "";
    assert.deepEqual(config.match(/^(?:sandbox_mode|approval_policy) = .*$/gm), ['approval_policy = "never"', 'sandbox_mode = "danger-full-access"']);
    assert.doesNotMatch(config, /\[sandbox_workspace_write\]|workspace-write|read-only|on-request|untrusted/, "no inner sandbox settings left");
    assert.doesNotMatch(c.script, /--sandbox|\s-s\s|--ask-for-approval|\s-a\s|--full-auto|--dangerously|-c\s/, "set in config.toml, never by flags");
    assert.match(config, /^web_search = "disabled"$/m, "no vendor web search");
  },
  grok: (c) => {
    assert.equal(c.settings.permission_mode, "bypassPermissions");
    assert.deepEqual(c.script.match(/--permission-mode \S+/g), ["--permission-mode bypassPermissions"], "one permission mode, bypassPermissions");
    assert.doesNotMatch(c.script, /--sandbox|GROK_SANDBOX|--allow |--deny |--tools /, "no inner sandbox, no tool rules");
    assert.match(c.script, /--disable-web-search/);
    assert.match(c.script, /GROK_WEB_FETCH=0/);
  },
  // Qualification only; its permission profile is untested (spec §5.4), so none is set: no inner sandbox or prompts are configured.
  muse: (c) => {
    assert.doesNotMatch(c.script, /--permission-profile|--workspace|sandbox/, "no permission profile or sandbox of its own");
    assert.match(c.script, /--disable-web-tools/);
    assert.deepEqual(JSON.parse(c.files["muse-settings.json"] ?? "{}").tools, { web_search: { mode: "off" }, web_fetch: { enabled: false } });
  },
  agy: (c) => {
    assert.doesNotMatch(c.script, /sandbox|--approval|--permission/, "no inner sandbox or approvals");
  },
};

/**
 * Each client's launch profile hash (the gateway's profileSha256, which qualification evidence names). A change to a client's
 * script, files or environment changes its hash and needs a new qualification: update this table only with that.
 */
const PROFILE_SHA256: Record<ClientName, string> = {
  claude: "9c9510b773c10dbe4a5b770d20175fed64dbcf64fbeb7956323681d22c1cffd7",
  codex: "1786a32429e6000d7acf04dfea09899bd5458858ae125bb551db1403d5343e4d",
  grok: "abf3d78c165665b15259c6beb27583299b456051c71e63c26685f0664b452335",
  muse: "09e3c17e1c09923325b798755d9592b4b7571dc5c8413161273031409e7c43e3",
  agy: "3768c6b80b9bb5ab5869ae06e106c0cddc66eb4f761e2f03eb5d906ed83e80c8",
};

test("A1/N3 every client runs with full access, no approvals and no vendor web tools", () => {
  assert.deepEqual(Object.keys(CLIENTS).sort(), Object.keys(FULL_ACCESS).sort(), "every client has a full-access check: add one to FULL_ACCESS");
  for (const [name, client] of Object.entries(CLIENTS)) FULL_ACCESS[name as ClientName](client);
});

test("A1/N3 each client's launch profile has its pinned hash, renders fully, and carries no installation value or secret", () => {
  assert.deepEqual(Object.keys(CLIENTS).sort(), Object.keys(PROFILE_SHA256).sort(), "every client has a pinned profile hash");
  const key = "k".repeat(64);
  const vars = Object.fromEntries(PROFILE_VARS.map((v) => [v, v === "BLACKSAND_RUN_KEY" ? key : `<${v.toLowerCase()}>`])) as Record<ProfileVar, string>;
  for (const client of Object.values(CLIENTS)) {
    const profile = launchProfile(client);
    assert.equal(profile.files["agent.sh"], client.script, `${client.name}: agent.sh is the entry point`);
    assert.equal(profile.env.HTTPS_PROXY, "${BLACKSAND_PROXY_URL}", client.name);
    assert.equal(profile.env.BLACKSAND_RUN_KEY, "${BLACKSAND_RUN_KEY}", client.name);
    assert.doesNotMatch(JSON.stringify(profile), /\/run\/blacksand|\/home\/agent|\/opt\/agent-tools|gateway\.blacksand|k{64}|sk-ant-|ghs_|PRIVATE KEY/, `${client.name}: no installation value or secret`);
    // Every placeholder is a known one (renderProfile throws otherwise) and nothing is left unrendered.
    const rendered = renderProfile(profile, vars);
    assert.doesNotMatch(JSON.stringify(rendered), /\$\{BLACKSAND_/, `${client.name}: every placeholder rendered`);
    assert.equal(rendered.env.BLACKSAND_RUN_KEY, key, client.name);
    assert.equal(profileSha256(profile, [key]), PROFILE_SHA256[client.name], `${client.name}: its profile changed, so it needs a new qualification`);
  }
});
