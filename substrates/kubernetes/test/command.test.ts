// `bs k8s run`'s flags as a RunSpec, touching nothing: the gateway settings
// (each a flag or its environment variable, none defaulted), the adapters'
// defaults, the grants, intranet tokens read once from files, the command
// adapter's argv, and the receipt directory for a key. Breaks if a setting
// gains a default, a token is ever printed back, or a removed route or
// Bedrock flag is accepted again.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { AGENTS } from "../src/agents.ts";
import { runSpec } from "../src/command.ts";
import { sha256 } from "../src/policy.ts";
import type { Release } from "../src/release.ts";
import { requestDigest, type RunSpec } from "../src/run.ts";

const TOOLS = `blacksand.local/agent-tools@sha256:${"c".repeat(64)}`;
const GATEWAY = `registry.example.com/blacksand/gateway@sha256:${"a".repeat(64)}`;
const SETTINGS = [
  "--issuer", "lab", "--issuer-prefix", "lab-", "--audience", "lab.gateway", "--signing-key-file", "/etc/blacksand/key.pem",
  "--control-bearer-file", "/etc/blacksand/bearer", "--control", "pod", "--trusted-roots", "/etc/blacksand/ca.pem",
  "--gateway-name", "gateway.example.com", "--data-port", "8080", "--connect-port", "3128", "--control-port", "9443",
  "--release", "/etc/blacksand/release.json",
];
/** The release the settings name, as the runner reads it from its verified commit (release.test.ts tests that read). */
const RELEASE: Release = { gatewayImage: GATEWAY, policySha256: "b".repeat(64), caSha256: "d".repeat(64), clients: {}, operations: {}, sha256: "e".repeat(64), commit: null };
const loaded: string[] = [];
const load = (file: string) => (loaded.push(file), RELEASE);
const args = (agent: string) => ["--repo", "/repo", "--prompt", "p", "--agent", agent, "--operation", "messages", "--tools-image", TOOLS, "--out", "/tmp/never-made", ...SETTINGS];
const codex = args("codex");
const claude = args("claude");
const spec = (a: string[], env: NodeJS.ProcessEnv = {}) => {
  const parsed = runSpec(a, env, load);
  assert.ok(!("error" in parsed), "error" in parsed ? String(parsed.error) : "");
  return parsed as RunSpec;
};
const error = (a: string[], env: NodeJS.ProcessEnv = {}) => {
  const parsed = runSpec(a, env, load);
  return "error" in parsed ? parsed.error : null;
};

test("the gateway settings come from flags or their environment variables, all of them, none defaulted", () => {
  const parsed = spec(codex);
  assert.deepEqual(parsed.gateway, {
    issuer: "lab", prefix: "lab-", audience: "lab.gateway", signingKeyFile: "/etc/blacksand/key.pem", controlBearerFile: "/etc/blacksand/bearer",
    control: "pod", trustedRootsFile: "/etc/blacksand/ca.pem", name: "gateway.example.com",
    ports: { data: 8080, connect: 3128, control: 9443 }, image: GATEWAY, policySha256: "b".repeat(64),
  });
  // The gateway's pins are the release's, read from the file the settings name; the spec carries the release itself.
  assert.equal(parsed.release, RELEASE);
  assert.equal(loaded.at(-1), "/etc/blacksand/release.json");
  const bare = codex.slice(0, codex.indexOf("--issuer"));
  const env: Record<string, string> = { BLACKSAND_ISSUER: "lab", BLACKSAND_ISSUER_PREFIX: "lab-", BLACKSAND_AUDIENCE: "lab.gateway", BLACKSAND_SIGNING_KEY_FILE: "/etc/blacksand/key.pem", BLACKSAND_CONTROL_BEARER_FILE: "/etc/blacksand/bearer", BLACKSAND_CONTROL: "pod", BLACKSAND_TRUSTED_ROOTS: "/etc/blacksand/ca.pem", BLACKSAND_GATEWAY_NAME: "gateway.example.com", BLACKSAND_DATA_PORT: "8080", BLACKSAND_CONNECT_PORT: "3128", BLACKSAND_CONTROL_PORT: "9443", BLACKSAND_RELEASE: "/etc/blacksand/release.json" };
  assert.deepEqual(spec(bare, env).gateway, parsed.gateway);
  assert.equal(spec([...bare, "--issuer", "other"], env).gateway.issuer, "other", "a flag wins over its variable");
  for (const name of Object.keys(env)) {
    const { [name]: _, ...without } = env;
    assert.match(error(bare, without) ?? "", new RegExp(`the gateway settings need --[a-z0-9-]+ \\(or ${name}\\)`), name);
  }
});

test("--replay-only requires a key and leaves the immutable request digest unchanged", () => {
  const a = ["--agent", "command", "--argv", '["true"]', "--key", "check/known", ...SETTINGS];
  const original = spec(a);
  const replay = spec([...a, "--replay-only"]);
  assert.equal(replay.replayOnly, true);
  assert.equal(original.replayOnly, undefined);
  assert.equal(requestDigest(replay), requestDigest(original));
  assert.match(error(["--agent", "command", "--argv", '["true"]', "--out", "/tmp/never-made", "--replay-only"]) ?? "", /needs --key/);
});

test("each adapter renders its defaults: codex gpt-6.1-sol at medium reasoning effort, claude claude-sonnet-5-5 at medium effort, its own subscription", () => {
  assert.deepEqual([spec(codex).model, spec(codex).models, spec(codex).billing], ["gpt-6.1-sol", ["gpt-6.1-sol"], ["subscription:openai"]]);
  assert.match(AGENTS.codex.files({ base: "https://gateway.example.com:8080" })["codex-config.toml"] ?? "", /^model_reasoning_effort = "medium"$/m);
  assert.deepEqual([spec(claude).model, spec(claude).models, spec(claude).billing], ["claude-sonnet-5-5", ["claude-sonnet-5-5"], ["subscription:anthropic"]]);
  assert.match(AGENTS.claude.script, /^export CLAUDE_CODE_EFFORT_LEVEL=medium$/m);
  assert.doesNotMatch(AGENTS.claude.script, /--effort/, "one effort setting, the one that wins");
  assert.equal(AGENTS.claude.settings.effort_level, "medium");
  assert.equal(AGENTS.codex.settings.model_reasoning_effort, "medium");
  // A model given, the grant and the billing are the caller's; the fake agent and the newer adapters have no default model.
  assert.equal(spec([...codex, "--model", "gpt-5.5"]).model, "gpt-5.5");
  assert.deepEqual(spec([...claude, "--grant-model", "claude-opus-5-5"]).models, ["claude-sonnet-5-5", "claude-opus-5-5"]);
  assert.deepEqual(spec([...claude, "--billing", "credit:anthropic"]).billing, ["credit:anthropic"]);
  for (const name of ["fake", "grok", "muse", "agy"]) assert.equal(error(args(name)), `--agent ${name} needs --model ID`, name);
  assert.equal(spec([...args("muse"), "--model", "m", "--enable-unqualified"]).enableUnqualified, true);
});

test("the removed per-run proxy's flags are refused: no routes, no Bedrock, no proxy image", () => {
  for (const flag of [["--route", "anthropic=https://api.anthropic.com@k"], ["--backend-model", "a=b"], ["--proxy-image", GATEWAY], ["--intranet", "/x.json"]]) {
    assert.throws(() => runSpec([...codex, ...flag], {}, load), /Unknown option/, flag[0]);
  }
});

test("--max-model-requests lowers the run's model-call limit: none when not given, whole numbers 1 to 100000", () => {
  assert.equal(spec(codex).maxModelRequests, undefined);
  assert.equal(spec([...codex, "--max-model-requests", "20"]).maxModelRequests, 20);
  for (const bad of ["0", "-1", "1.5", "2e3", "x", "100001"]) assert.match(error([...codex, `--max-model-requests=${bad}`]) ?? "", /--max-model-requests must be a whole number from 1 to 100000/, bad);
});

test("--intranet-token: one token per endpoint, read once from its file, never printed back", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-command-"));
  fs.writeFileSync(path.join(dir, "token"), "header.payload.signature\n");
  const parsed = spec([...codex, "--intranet-token", `wiki=${path.join(dir, "token")}`]);
  assert.deepEqual([...(parsed.intranet ?? [])], [["wiki", "header.payload.signature"]]);
  assert.equal(spec(codex).intranet, undefined);
  assert.match(error([...codex, "--intranet-token", "wiki"]) ?? "", /needs NAME=FILE/);
  // The token itself given in place of FILE, or in place of the pair: it isn't printed back.
  const mistaken = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJl";
  for (const pair of [`wiki=${mistaken}`, mistaken]) {
    const message = error([...codex, "--intranet-token", pair]) ?? "";
    assert.match(message, /--intranet-token/);
    assert.ok(!message.includes(mistaken) && !message.includes("c2lnbmF0dXJl"), message);
  }
  assert.match(error([...codex, "--intranet-token", `wiki=${path.join(dir, "token")}`, "--intranet-token", `wiki=${path.join(dir, "token")}`]) ?? "", /once per endpoint/);
  const fake = spec([...args("fake"), "--model", "m", "--fake-intranet", "wiki/pages/1"]);
  assert.equal(fake.fake?.intranet, "wiki/pages/1");
});

test("--agent command: --argv is one JSON list, kept whole (an argument like --json included); --input reads PATH=FILE", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-cli-"));
  fs.writeFileSync(path.join(dir, "attempt.py"), "print(1)\n");
  const base = ["--agent", "command", "--argv", '["python3","-I","inputs/attempt.py","--json"]', "--input", `attempt.py=${path.join(dir, "attempt.py")}`, ...SETTINGS];
  const parsed = spec([...base, "--out", "/tmp/never-made"]);
  assert.deepEqual(parsed.command?.argv, ["python3", "-I", "inputs/attempt.py", "--json"]);
  assert.deepEqual({ ...parsed.command?.inputs }, { "attempt.py": Buffer.from("print(1)\n") });
  assert.deepEqual([parsed.repo, parsed.prompt, parsed.model, parsed.models, parsed.billing, parsed.toolsImage, parsed.key], [null, "", null, [], [], null, null]);
  const granted = spec([...base, "--model", "gpt-6.1-sol", "--operation", "responses", "--billing", "subscription:openai", "--out", "/tmp/never-made"]);
  assert.deepEqual([granted.model, granted.models, granted.operations, granted.billing], ["gpt-6.1-sol", ["gpt-6.1-sol"], ["responses"], ["subscription:openai"]]);
  // --key: the output directory is the key's receipt, under --receipts or BLACKSAND_RECEIPTS.
  const keyed = runSpec([...base, "--key", "attempt/7", "--receipts", dir], {}, load) as RunSpec;
  assert.deepEqual([keyed.out, keyed.key], [path.join(dir, sha256("attempt/7")), "attempt/7"]);
  assert.equal((runSpec([...base, "--key", "k"], { BLACKSAND_RECEIPTS: "/srv/receipts" }, load) as RunSpec).out, path.join("/srv/receipts", sha256("k")));
  const refusals: [string[], RegExp][] = [
    [[...base, "--key", "k", "--out", "/tmp/x"], /--key or --out, not both/],
    [[...base, "--out", "/tmp/x", "--receipts", dir], /--receipts needs --key/],
    [["--agent", "command", "--argv", "[]", "--out", "/tmp/x"], /JSON list of one or more strings/],
    [["--agent", "command", "--argv", "python3 x.py", "--out", "/tmp/x"], /JSON list/],
    [["--agent", "command", "--argv", '["a",1]', "--out", "/tmp/x"], /JSON list/],
    [["--agent", "command", "--out", "/tmp/x"], /needs --argv/],
    [[...base, "--repo", "/repo", "--out", "/tmp/x"], /not --repo or a prompt/],
    [[...base, "--grant-model", "m", "--out", "/tmp/x"], /--grant-model needs --model/],
    [[...base, "--input", `attempt.py=${path.join(dir, "attempt.py")}`, "--out", "/tmp/x"], /given twice/],
    [[...base, "--input", "nofile", "--out", "/tmp/x"], /PATH=FILE/],
    [[...codex, "--argv", '["x"]'], /only --agent command/],
    [["--repo", "/repo", "--prompt", "p", "--key", "k", "--out", "/tmp/x"], /not both/],
  ];
  for (const [a, e] of refusals) assert.match(error(a) ?? "", e, a.join(" "));
  assert.equal(error(["--repo", "/repo", "--prompt", "p", "--out", "/tmp/x"]), null, "no --agent: just the usage");
  assert.equal(error(["--agent", "codex", "--repo", "/repo", "--prompt", "p"]), null, "neither --out nor --key: just the usage");
});
