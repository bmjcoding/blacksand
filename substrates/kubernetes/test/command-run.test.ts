// The command adapter: a fixed argv, given as data, run in the sandbox with
// frozen input files mounted read-only and no agent or prompt; the files it
// wrote collected outside, from the export, with their digests. Breaks if an
// argument is ever parsed by a shell, an input becomes output, or the request
// digest stops covering what the run does.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { AGENTS } from "../src/agents.ts";
import { COMMAND_INPUTS, NS } from "../src/manifests.ts";
import { sha256 } from "../src/policy.ts";
import { recordProblems, type RunRecord } from "../src/record.ts";
import { hostBundle, requestDigest, runOnce, type RunDeps, type RunSpec } from "../src/run.ts";
import { AGENT_IMAGE, ATTEMPT, CASE, commandSpec as specFor, fakeCluster, workspaceTar, type Call } from "./fake-cluster.ts";
import { fakeGateway } from "./fixtures/fake-gateway.ts";

type Any = Record<string, any>;

const outDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-command-")), "out");
const WORKSPACE = workspaceTar({ "out/decision.json": '{"refund":true}\n', "outbox/refunds.jsonl": "{}\n", "inputs/refunds/attempt.py": "the read-only inputs, not output\n", ".git/config": "[core]\n" }, (ws) => {
  fs.symlinkSync("/etc/passwd", path.join(ws, "out", "link"));
});

/** One loopback gateway for the file: every run here is admitted, closed and read back through it. */
const gateway = await fakeGateway();
const commandSpec = (out: string, change: Partial<RunSpec> = {}) => specFor(out, gateway.settings, change);
const run = async (spec: RunSpec, deps: RunDeps) => (await runOnce(spec, deps)) as RunRecord;

/** Every run through the shared gateway gets IDs of its own: it refuses a closed run's ID. */
let unique = 0;

function setup(exportTar = WORKSPACE, overrides: Parameters<typeof fakeCluster>[2] = {}) {
  const cluster = fakeCluster("", exportTar, overrides);
  let time = Date.parse("2026-11-01T00:00:00Z");
  let hex = 0;
  const deps: RunDeps = { kubectl: cluster.kubectl, now: () => (time += 1000), randomHex: (bytes) => (hex++ ? String(++unique).padStart(bytes * 2, "f") : "abcdef012345"), bundle: hostBundle, progress: () => {}, sleep: async () => {} };
  return { cluster, deps };
}

const created = (calls: Call[]): Any[] => calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items);
const steps = (calls: Call[]) => calls.filter((c) => c.args[0] === "exec" && c.args.includes("/run/blacksand/inputs/steps.sh")).map((c) => c.args.at(-1));

test("the command's argv reaches it exactly, every argument as data: no shell parses any of it", () => {
  // The adapter's own script, run here by sh against the argv files the runner writes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-argv-"));
  const nasty = ["$(touch pwned)", "`touch pwned`", "; touch pwned", "a b", "*", "'", '"', "", "-n", " lead and trail ", "two\nlines\n\n", "\\", "$HOME", "ünïcode", "x".repeat(10_000)];
  const argv = [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...nasty];
  fs.writeFileSync(path.join(dir, "argc"), String(argv.length));
  argv.forEach((arg, i) => fs.writeFileSync(path.join(dir, `argv.${i}`), arg));
  const script = AGENTS.command.script.replaceAll("/run/blacksand/inputs", dir);
  // sh here, and dash (Debian's sh, as in the default image) where there is one.
  for (const shell of ["sh", ...(fs.existsSync("/bin/dash") ? ["/bin/dash"] : [])]) {
    const got = execFileSync(shell, ["-c", script], { cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }).toString();
    assert.deepEqual(JSON.parse(got), nasty, shell);
  }
  assert.ok(!fs.existsSync(path.join(dir, "pwned")), "nothing in an argument ran");
});

test("a command run: argv and input files read-only in the sandbox, no repository, prompt or agent, its files collected outside", async () => {
  const { cluster, deps } = setup();
  const spec = commandSpec(outDir());
  const record = await run(spec, deps);
  assert.deepEqual(recordProblems(record), []);
  assert.equal(record.run.complete, true, record.run.error ?? "");
  // What ran: no bundle or clone, the command in /workspace, the workspace exported.
  assert.deepEqual(steps(cluster.calls), ["observe", "run", "freeze", "export-workspace"]);
  assert.ok(!cluster.calls.some((c) => c.args.includes("receive") || c.args.includes("prepare")));
  const objects = created(cluster.calls);
  const map = objects.find((o) => o.kind === "ConfigMap" && o.metadata.namespace === NS.runs) as Any;
  assert.deepEqual(Object.keys(map.data).sort(), ["agent.sh", "argc", "argv.0", "argv.1", "argv.2", "gateway-ca.pem", "steps.sh"], "no prompt");
  assert.deepEqual([map.data.argc, map.data["argv.0"], map.data["argv.2"]], ["3", "python3", "inputs/refunds/attempt.py"]);
  assert.deepEqual(Buffer.from(map.binaryData["file.0"], "base64"), CASE, "input bytes exactly, binary included");
  const pod = (objects.find((o) => o.kind === "Sandbox") as Any).spec.podTemplate.spec;
  assert.deepEqual(pod.containers[0].volumeMounts.find((m: Any) => m.name === "files"), { name: "files", mountPath: COMMAND_INPUTS, readOnly: true });
  assert.deepEqual(pod.volumes.find((v: Any) => v.name === "files").configMap.items, [{ key: "file.0", path: "case.bin" }, { key: "file.1", path: "refunds/attempt.py" }]);
  assert.ok(!pod.volumes.find((v: Any) => v.name === "inputs").configMap.items.some((i: Any) => i.key.startsWith("file.")), "input files appear only under the workspace");
  // No model grant: no model in its environment, none in the token it was admitted with.
  const env = Object.fromEntries(pod.containers[0].env.map((e: Any) => [e.name, e.value]));
  assert.equal(env.BLACKSAND_MODEL, undefined);
  assert.deepEqual(record.policy.grants.allowedModels, []);
  assert.deepEqual(record.policy.grants.operations, []);
  // The record says what ran.
  assert.deepEqual(record.command, { argv_sha256: sha256(JSON.stringify(spec.command?.argv)), argc: 3, inputs: { "case.bin": sha256(CASE), "refunds/attempt.py": sha256(ATTEMPT) } });
  assert.deepEqual([record.agent.name, record.agent.provider, record.agent.model, record.source.kind], ["command", null, null, "none"]);
  assert.equal(record.run.request_sha256, requestDigest(spec));
  assert.equal(record.image.requested, AGENT_IMAGE);
  assert.ok(record.image.matches && record.sandbox.uid && record.sandbox.runtime_class);
  // Its files: regular files only, copied out with their digests; its inputs, links and any .git are not output.
  assert.deepEqual(record.result.files, [
    { path: "out/decision.json", sha256: sha256('{"refund":true}\n'), bytes: 16 },
    { path: "outbox/refunds.jsonl", sha256: sha256("{}\n"), bytes: 3 },
  ]);
  assert.equal(record.result.skipped_entries, 2, "the symlink and .git/config");
  assert.equal(record.result.patch, null);
  assert.equal(fs.readFileSync(path.join(spec.out, "files", "out", "decision.json"), "utf8"), '{"refund":true}\n');
  assert.ok(!fs.existsSync(path.join(spec.out, "files", "inputs")) && !fs.existsSync(path.join(spec.out, "files", "out", "link")));
});

test("a command given a model gets that model, its operation and billing, and only those", async () => {
  const { cluster, deps } = setup();
  const record = await run(commandSpec(outDir(), { model: "gpt-6.1-sol", models: ["gpt-6.1-sol"], operations: ["responses"], billing: ["subscription:openai"] }), deps);
  assert.equal(record.run.complete, true, record.run.error ?? "");
  const objects = created(cluster.calls);
  const env = Object.fromEntries((objects.find((o) => o.kind === "Sandbox") as Any).spec.podTemplate.spec.containers[0].env.map((e: Any) => [e.name, e.value]));
  assert.deepEqual([env.BLACKSAND_GATEWAY_URL, env.BLACKSAND_MODEL], ["https://gateway.blacksand.example:8080", "gpt-6.1-sol"]);
  assert.deepEqual([record.policy.grants.allowedModels, record.policy.grants.operations, record.policy.grants.billing], [["gpt-6.1-sol"], ["responses"], ["subscription:openai"]]);
});

/** A copy of `tar` with one entry renamed (to a name of the same length), its header checksum fixed: names this disk couldn't hold side by side. */
function renamed(tar: string, from: string, to: string): string {
  const raw = fs.readFileSync(tar);
  const at = raw.indexOf(Buffer.from(`${from}\0`, "latin1"));
  assert.ok(at >= 0 && at % 512 === 0 && from.length === to.length);
  raw.write(to, at, "latin1");
  raw.fill(0x20, at + 148, at + 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += raw[at + i] ?? 0;
  raw.write(`${sum.toString(8).padStart(6, "0")}\0 `, at + 148, "latin1");
  const out = `${tar}.renamed`;
  fs.writeFileSync(out, raw);
  return out;
}

test("an export that didn't come from the exporter, or files that would be one file on a case-insensitive disk, fail the run", async () => {
  const hardlink = workspaceTar({ "a.txt": "a" }, (ws) => fs.linkSync(path.join(ws, "a.txt"), path.join(ws, "b.txt")));
  const folded = renamed(workspaceTar({ "d/R.txt": "1", "d/x.txt": "2" }), "./d/x.txt", "./d/r.txt");
  for (const [tar, error] of [[hardlink, /hard-link/], [folded, /case-insensitive/]] as const) {
    const { deps } = setup(tar);
    const record = await run(commandSpec(outDir()), deps);
    assert.equal(record.run.status, "failed");
    assert.match(record.run.error ?? "", error);
    assert.equal(record.cleanup.status, "verified-absent");
    assert.deepEqual(recordProblems(record), []);
  }
});

test("command specs that can't run safely are refused before the cluster is touched", async () => {
  const cases = [
    [{ command: { argv: [], inputs: {} } }, /needs an argv/],
    [{ command: { argv: ["a\0b"], inputs: {} } }, /NUL/],
    [{ command: { argv: ["x".repeat(70_000)], inputs: {} } }, /argv is over/],
    ...["../x", ".hidden", "a//b", "/abs", "a/./b", "a b", ""].map((name): [Partial<RunSpec>, RegExp] => [{ command: { argv: ["a"], inputs: { [name]: Buffer.from("") } } }, /plain segments/]),
    [{ command: { argv: ["a"], inputs: { a: Buffer.from(""), "a/b": Buffer.from("") } } }, /both a file and a directory/],
    [{ command: { argv: ["a"], inputs: { big: Buffer.alloc(800 * 1024) } } }, /over 786432 bytes/],
    [{ repo: "/repo" }, /not a repository or a prompt/],
    [{ prompt: "do it" }, /not a repository or a prompt/],
    [{ model: "m", models: ["m"] }, /needs the gateway operations/],
    [{ model: "m" }, /can't name one/],
    [{ models: ["m"] }, /needs a model/],
    [{ agent: "fake", command: undefined }, /takes a repository/],
  ] as [Partial<RunSpec>, RegExp][];
  for (const [change, error] of cases) {
    const { cluster, deps } = setup();
    await assert.rejects(runOnce(commandSpec(outDir(), change), deps), error, JSON.stringify(change).slice(0, 80));
    assert.equal(cluster.calls.length, 0);
  }
  await assert.rejects(runOnce({ ...commandSpec(outDir()), agent: "codex", command: { argv: ["a"], inputs: {} }, repo: "/r", prompt: "p" }, setup().deps), /not a command/);
});

test("the request digest covers what the run does and nothing else", () => {
  const base = commandSpec("/a");
  const d = requestDigest(base);
  assert.equal(requestDigest({ ...base, out: "/b", key: "k" }), d, "not where it's written or under which key");
  assert.equal(requestDigest({ ...base, slackSeconds: 300 }), d, "defaults count as given");
  assert.equal(requestDigest({ ...base, replayOnly: true, enableUnqualified: true }), d, "nor execution controls");
  assert.equal(requestDigest({ ...base, gateway: { ...base.gateway, signingKeyFile: "/elsewhere/key.pem", controlBearerFile: "/elsewhere/bearer", control: "unix:/elsewhere.sock" } }), d, "nor where the runner keeps its key and bearer, or how it reaches the gateway");
  for (const change of [
    { command: { argv: ["python3", "-I", "inputs/other.py"], inputs: base.command!.inputs } },
    { command: { argv: base.command!.argv, inputs: { ...base.command!.inputs, "case.bin": Buffer.from([0, 1, 2, 254]) } } },
    { image: AGENT_IMAGE.replace(/.$/, "0") },
    { timeoutSeconds: 61 },
    { allow: [{ host: "a.test", port: 443, private: false }] },
    { maxModelRequests: 20 },
    { tools: ["read_document"] },
    { gateway: { ...base.gateway, policySha256: "9".repeat(64) } },
    { gateway: { ...base.gateway, image: base.gateway.image.replace(/.$/, "0") } },
    { gateway: { ...base.gateway, issuer: "other" } },
    { tripwireImage: AGENT_IMAGE },
  ] as Partial<RunSpec>[]) {
    assert.notEqual(requestDigest({ ...base, ...change }), d, JSON.stringify(change).slice(0, 60));
  }
});

test("the request digest of a fixed request is fixed, so a replay-only read of a keyed receipt still matches", () => {
  // This fixture's digest under the current formula. A change here makes every earlier keyed receipt answer "request-changed".
  // Last changed by the shared launch-profile template (item 33): the command adapter's profile digest is part of the request.
  assert.equal(requestDigest(commandSpec("/a")), "82dd7a3885342531bd11e3f62a65592008f5e07303f6813e69f18863433396d6");
});

test("a command with no input files still gets inputs/ as a read-only mount, so nothing it writes is left out as input", async () => {
  // The reviewer's case: a no-input command that writes inputs/decision.json. With inputs/ always mounted read-only, it can't.
  const tar = workspaceTar({ "kept.json": "{}\n" });
  const { cluster, deps } = setup(tar);
  const record = await run(commandSpec(outDir(), { command: { argv: ["node", "-e", "/* writes inputs/decision.json */"], inputs: {} } }), deps);
  assert.equal(record.run.complete, true, record.run.error ?? "");
  const pod = (created(cluster.calls).find((o) => o.kind === "Sandbox") as Any).spec.podTemplate.spec;
  assert.deepEqual(pod.containers[0].volumeMounts.find((m: Any) => m.mountPath === COMMAND_INPUTS), { name: "files", mountPath: COMMAND_INPUTS, readOnly: true });
  assert.deepEqual(pod.volumes.find((v: Any) => v.name === "files"), { name: "files", emptyDir: { sizeLimit: "1Mi" } });
  assert.deepEqual(record.result.files?.map((f) => f.path), ["kept.json"]);
});
