// The verified release (item 32): its manifest parsed strictly, read only
// from the commit a signed clone verifies (never the working tree), the
// install inputs it pins (policy bytes through the gateway's strict loader,
// the installation CA, each qualified route's evidence, contract, client
// mapping and launch profile, the listeners the Pod serves on, no unmounted
// intranet CA) and the launch pins a run must match (gateway, CA, the
// operations' qualified client, the model client's images and launch
// profile). Before this the installer compared the policy with a typed
// digest, nothing called checkEvidence, and the runner recorded a profile
// digest without comparing it. Breaks if any of those mismatches passes, or
// an unsigned or edited manifest is read.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { loadGatewayPolicy, validatePolicy } from "../../../services/gateway/src/policy.ts";
import { qualifiedRecord } from "../../../services/gateway/src/qualify.ts";
import { sha256 } from "../src/policy.ts";
import { installProblems, launchProblems, OWNER_READ_PROFILE_SHA256, parseRelease, RELEASE_SCHEMA, verifiedRelease, type InstallInputs, type LaunchInputs, type Release } from "../src/release.ts";
import { hasSshKeygen, signedRepo } from "./fixtures/signed-repo.ts";

const H = (c: string) => c.repeat(64);
const IMAGE = (c: string) => `registry.example.com/blacksand/x@sha256:${H(c)}`;
const MANIFEST = { schema: RELEASE_SCHEMA, gatewayImage: IMAGE("a"), policySha256: H("b"), caSha256: H("c"), clients: { claude: { image: IMAGE("d"), toolsImage: IMAGE("e"), profileSha256: H("f") } }, operations: { messages: "claude" } };
const bytes = (v: unknown) => Buffer.from(`${JSON.stringify(v)}\n`);

test("a release manifest is parsed strictly: exact keys, pinned images, 64-hex digests, agent names", () => {
  const r = parseRelease(bytes(MANIFEST));
  assert.deepEqual({ ...r, clients: { ...r.clients }, operations: { ...r.operations } }, { gatewayImage: IMAGE("a"), policySha256: H("b"), caSha256: H("c"), clients: { claude: MANIFEST.clients.claude }, operations: { messages: "claude" }, sha256: sha256(bytes(MANIFEST)), commit: null });
  const bad: [unknown, RegExp][] = [
    [{ ...MANIFEST, schema: "blacksand.gateway-release/2" }, /schema/],
    [{ ...MANIFEST, extra: 1 }, /exactly/],
    [{ ...MANIFEST, gatewayImage: "registry.example.com/blacksand/x:latest" }, /gatewayImage isn't an image pinned/],
    [{ ...MANIFEST, policySha256: H("B") }, /policySha256 isn't 64 hex/],
    [{ ...MANIFEST, clients: { Claude: MANIFEST.clients.claude } }, /isn't an agent name/],
    [{ ...MANIFEST, clients: { claude: { ...MANIFEST.clients.claude, toolsImage: "x" } } }, /toolsImage isn't an image pinned/],
    [{ ...MANIFEST, clients: { claude: { image: IMAGE("d"), profileSha256: H("f") } } }, /exactly image, toolsImage, profileSha256/],
    [{ ...MANIFEST, operations: undefined }, /exactly .*operations/],
    [{ ...MANIFEST, operations: { messages: "codex" } }, /operations\.messages names no client this release pins/],
    [{ ...MANIFEST, operations: { "bad id": "claude" } }, /isn't a route ID/],
  ];
  for (const [value, problem] of bad) assert.throws(() => parseRelease(bytes(value)), problem, problem.source);
  assert.throws(() => parseRelease(Buffer.from("{")), /isn't strict JSON/);
  // A duplicated key is refused, never resolved to its last value (the gateway's strict parser, as for the policy).
  const twice = bytes(MANIFEST).toString().replace(`"policySha256":"${H("b")}"`, `"policySha256":"${H("0")}","policySha256":"${H("b")}"`);
  assert.throws(() => parseRelease(Buffer.from(twice)), /isn't strict JSON: .*repeats the key "policySha256"/);
  // A client named like an Object property is only ever its own entry.
  const empty = parseRelease(bytes({ ...MANIFEST, clients: {}, operations: {} }));
  assert.equal(empty.clients.constructor, undefined);
  assert.equal(empty.operations.constructor, undefined);
});

test("the manifest is read from the commit a signed clone verifies, never the working tree; an unsigned clone is refused", { skip: !hasSshKeygen && "needs ssh-keygen" }, () => {
  const repo = signedRepo({ "release/gateway.json": bytes(MANIFEST) });
  const file = path.join(repo, "release", "gateway.json");
  const read = verifiedRelease(file, Date.now());
  assert.equal(read.sha256, sha256(bytes(MANIFEST)));
  assert.match(read.commit ?? "", /^[0-9a-f]{40}$/);
  // Edited in place, uncommitted: the verified commit's bytes are what's read.
  fs.writeFileSync(file, bytes({ ...MANIFEST, policySha256: H("0") }));
  assert.equal(verifiedRelease(file, Date.now()).policySha256, H("b"));
  // A file the commit doesn't have, or one outside any clone.
  fs.writeFileSync(path.join(repo, "release", "new.json"), bytes(MANIFEST));
  assert.throws(() => verifiedRelease(path.join(repo, "release", "new.json"), Date.now()), /isn't committed at the verified/);
  const loose = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bs-loose-")), "release.json");
  fs.writeFileSync(loose, bytes(MANIFEST));
  assert.throws(() => verifiedRelease(loose, Date.now()), /isn't in a git clone/);
  assert.throws(() => verifiedRelease(path.join(repo, "missing.json"), Date.now()), /can't be read/);
  // An unsigned commit doesn't verify.
  const unsigned = fs.mkdtempSync(path.join(os.tmpdir(), "bs-unsigned-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", unsigned, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(unsigned, "release.json"), bytes(MANIFEST));
  git("add", ".");
  git("commit", "-q", "-m", "unsigned");
  assert.throws(() => verifiedRelease(path.join(unsigned, "release.json"), Date.now()), /isn't verified/);
});

// The example policy with its one route turned `on`: qualified for the release's gateway image, its evidence and contract
// recorded by the gateway's own qualifiedRecord, its launch profile the release's claude profile.
const EXAMPLE = JSON.parse(fs.readFileSync(new URL("../../../services/gateway/policy.example.json", import.meta.url), "utf8")) as Record<string, any>;
const CTX = { imageDigest: `sha256:${H("a")}`, hookTokenEnv: new Set(["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN"]), mcpToken: true };
const EVIDENCE = Buffer.from("# claude messages\n\nredacted evidence\n");
const ARTIFACT = `.council/research/gateway-proxy/qualifications/anthropic/messages/${H("a")}.md`;
function onPolicy(change: (p: Record<string, any>) => void = () => {}): Buffer {
  const route = validatePolicy(EXAMPLE, CTX).routes.get("messages");
  assert.ok(route);
  const p = structuredClone(EXAMPLE);
  p.providers.anthropic.routes.messages.route = "on";
  delete p.providers.anthropic.routes.messages.fixtures; // a qualify route's capture fixtures only
  p.providers.anthropic.routes.messages.qualified = qualifiedRecord(route, null, { date: "2026-12-12", version: "1.0.0", imageDigest: CTX.imageDigest, profileSha256: H("f"), artifact: ARTIFACT, markdown: EVIDENCE });
  change(p);
  return Buffer.from(JSON.stringify(p));
}
const CA = Buffer.from("-----BEGIN CERTIFICATE-----\nMIIBca\n-----END CERTIFICATE-----\n");
const releaseFor = (policy: Buffer): Release => parseRelease(bytes({ ...MANIFEST, policySha256: sha256(policy), caSha256: sha256(CA) }));
const inputs = (policy: Buffer, change: Partial<InstallInputs> = {}): InstallInputs => ({ policy, ca: CA, hooks: ["content_scan"], mcpToken: true, evidence: (a) => (a === ARTIFACT ? EVIDENCE : null), ...change });

test("install inputs are the release's: policy bytes, CA, a policy that loads, each on route's evidence, contract, client and launch profile", () => {
  const policy = onPolicy();
  const release = releaseFor(policy);
  const ok = installProblems(release, inputs(policy));
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.policy?.routes.get("messages")?.route, "on");
  assert.deepEqual(ok.ports, { data: 8080, connect: 3128, control: 9443 }, "the Pod's ports are the policy's listeners");
  const cases: [Release, InstallInputs, RegExp][] = [
    [release, inputs(Buffer.from(`${policy.toString()} `)), /policy isn't the release's.*has SHA-256 .*not the pinned/],
    [release, inputs(policy, { ca: Buffer.from("other") }), /isn't the release's installation CA/],
    [release, inputs(policy, { evidence: () => null }), /route messages: its evidence .* can't be read/],
    [release, inputs(policy, { evidence: () => Buffer.from("other evidence") }), /route messages: its evidence or contract doesn't match/],
    [{ ...release, clients: {} }, inputs(policy), /client claude has no pin in the release/],
    [{ ...release, clients: { claude: { ...MANIFEST.clients.claude, profileSha256: H("9") } } }, inputs(policy), /the release's claude launch profile isn't the one qualified/],
    // Item 22: the release binds each on operation to the client qualified for it, and nothing else.
    [{ ...release, operations: {} }, inputs(policy), /route messages: the release maps no client to it/],
    [{ ...release, operations: { messages: "codex" } }, inputs(policy), /route messages: the release maps it to codex, but it was qualified for claude/],
    [{ ...release, operations: { messages: "claude", other: "claude" } }, inputs(policy), /the release maps other, which isn't an on operation a run launches/],
    // Qualified for another gateway image: the policy itself refuses to load for this release.
    [{ ...release, gatewayImage: IMAGE("9") }, inputs(policy), /doesn't load for its gateway image: .*imageDigest/],
  ];
  for (const [r, i, problem] of cases) assert.match(installProblems(r, i).problems.join("; "), problem, problem.source);
  // A route whose contract changed after qualification: the policy refuses it at load.
  const changed = onPolicy((p) => (p.providers.anthropic.routes.messages.requestBytes = 2097152));
  assert.match(installProblems(releaseFor(changed), inputs(changed)).problems.join("; "), /contractSha256.*requalify/);
  // An intranet endpoint with a CA file this installer doesn't mount.
  const withCa = onPolicy((p) => {
    p.intranet = { wiki: { origin: "https://wiki.example.com", basePath: "/rest/api", audience: "api://wiki", internal: false, caFile: "/etc/blacksand/intranet/wiki.pem", operations: [{ name: "page", method: "GET", path: "/content/*", query: false, pass: ["accept"], return: ["content-type"], requestBytes: 1024, responseBytes: 65536 }] } };
    p.network.destinations.push({ host: "wiki.example.com", port: 443 });
  });
  const intranet = installProblems(releaseFor(withCa), inputs(withCa)).problems.join("; ");
  assert.match(intranet, /intranet endpoint wiki names a CA file, which this installer doesn't mount/, intranet);
});

// Item 21 (F17): the installer parsed the policy with JSON.parse (a duplicated key silently takes its last value) while the
// gateway's loader refuses it, so the installer passed bytes the gateway then refused. Both now use policyFromBytes. Breaks if
// pinned bytes with a duplicate key pass the install check.
test("the installer and the gateway load the same bytes the same way: a duplicate key, pinned exactly, is refused by both", () => {
  const policy = onPolicy();
  const twice = Buffer.from(policy.toString().replace('"version":3', '"version":3,"version":3'));
  assert.notEqual(twice.toString(), policy.toString());
  const r = installProblems(releaseFor(twice), inputs(twice));
  assert.match(r.problems.join("; "), /policy isn't the release's.*strict JSON.*repeats the key "version"/, r.problems.join("; "));
  assert.equal(r.policy, null);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bs-dup-")), "policy.json");
  fs.writeFileSync(file, twice);
  assert.throws(() => loadGatewayPolicy(file, sha256(twice), CTX), /strict JSON/, "the gateway refuses the same bytes");
});

// Item 20 (F16): the installer rendered the Pod's ports from its own flags, ignoring the policy's listeners, so a gateway
// whose control listened on another port was installed and declared ready. The ports are now the policy's, and each of data,
// CONNECT and control must be TLS on every Pod address. Breaks if a listener the Pod's callers can't reach installs.
test("the Pod's ports are the policy's listeners: data, CONNECT and control each TLS on 0.0.0.0", () => {
  const moved = onPolicy((p) => (p.listeners["cluster-gw"].ports.control = 9445));
  assert.deepEqual(installProblems(releaseFor(moved), inputs(moved)).ports, { data: 8080, connect: 3128, control: 9445 });
  const cases: [(p: Record<string, any>) => void, RegExp][] = [
    [(p) => (p.listeners["cluster-gw"].host = "127.0.0.1"), /data plane isn't TLS on 0\.0\.0\.0/],
    [(p) => (p.listeners["cluster-gw"].host = "10.0.0.1"), /control plane isn't TLS on 0\.0\.0\.0/],
    // Addendum §2: the cluster keeps one multi-plane floor listener; a control split off into its own listener is not the floor.
    [(p) => {
      p.listeners["cluster-gw"] = { planes: ["data", "connect"], ports: { data: 8080, connect: 3128 }, host: "0.0.0.0", tls: true };
      p.listeners["cluster-control"] = { planes: ["control"], for: "cluster-gw", host: "0.0.0.0", port: 9443, tls: true };
    }, /exactly one listener serving data, connect and control/],
  ];
  for (const [change, problem] of cases) {
    const policy = onPolicy(change);
    const r = installProblems(releaseFor(policy), inputs(policy));
    assert.match(r.problems.join("; "), problem, problem.source);
    assert.equal(r.ports, null);
  }
});

// Item 18 (F2): an owner read (a usage route with no local path, S §7.2 (c)) is qualified by the owner's check, which runs no
// client, so its record names the empty launch profile; the installer compared it with its client's pin, so Codex's model
// route and its usage read could never install together. Breaks if the pair is refused, if an owner read qualified with a
// client's profile passes, or if the release maps an owner read to a client.
test("Codex's Responses route and its owner usage read install together: the read against the empty profile, the route against codex's", () => {
  const CODEX_PROFILE = H("7");
  const withCodex = (usageProfile: string) =>
    onPolicy((p) => {
      const transport = { host: { source: "authority", reason: "pinned destination" }, "accept-encoding": { source: "identity", reason: "scannable reply" } };
      const bearer = { authorization: { source: "grantBearer", reason: "subscription authentication" }, "chatgpt-account-id": { source: "grantAccountId", reason: "account selection" } };
      const length = { "content-length": { source: "bodyBytes", reason: "checked serialization" } };
      p.network.destinations.push({ host: "chatgpt.com", port: 443 }, { host: "auth.openai.com", port: 443 });
      p.providers.openai = {
        acknowledgement: { mode: "chatgpt-cli-import-refresh-substitution", record: "owner-2026-12-12" },
        credentials: [{ label: "main", kind: "chatgpt" }], models: ["demo-codex"], quotaCheck: { enabled: true, operation: "codex-usage" },
        refresh: {
          issuer: "https://auth.openai.com", clientId: "app_test-client", url: "https://auth.openai.com/oauth/token", encoding: "json", leadSeconds: 300, timeoutMs: 5000, responseBytes: 65536,
          add: { ...transport, ...length, "content-type": { source: "constant", value: "application/json", reason: "token request encoding" } },
        },
        routes: {
          "codex-responses": {
            route: "qualify", class: "subscription", client: "codex", method: "POST", path: "/openai/v1/responses", url: "https://chatgpt.com/backend-api/codex/responses",
            requestBytes: 1048576, responseBytes: 8388608, pass: ["content-type"], betas: [], return: ["content-type"], qualified: null, add: { ...bearer, ...length, ...transport },
          },
          "codex-usage": {
            route: "qualify", class: "subscription", client: "codex", method: "GET", path: null, url: "https://chatgpt.com/backend-api/wham/usage",
            requestBytes: 1, responseBytes: 65536, pass: [], betas: [], return: ["content-type"], qualified: null, add: { ...bearer, ...transport },
          },
        },
      };
      const loaded = validatePolicy(p, CTX);
      const refresh = loaded.providers.get("openai")?.refresh ?? null;
      for (const [id, profile] of [["codex-responses", CODEX_PROFILE], ["codex-usage", usageProfile]] as const) {
        const route = loaded.routes.get(id);
        assert.ok(route);
        p.providers.openai.routes[id].route = "on";
        p.providers.openai.routes[id].qualified = qualifiedRecord(route, refresh, { date: "2026-12-12", version: "1.0.0", imageDigest: CTX.imageDigest, profileSha256: profile, artifact: `${id}.md`, markdown: EVIDENCE });
      }
    });
  const releaseWith = (policy: Buffer, operations: Record<string, string>): Release => ({
    ...releaseFor(policy),
    clients: { claude: MANIFEST.clients.claude, codex: { image: IMAGE("1"), toolsImage: null, profileSha256: CODEX_PROFILE } },
    operations,
  });
  const evidence = (a: string) => (a === ARTIFACT || a.endsWith(".md") ? EVIDENCE : null);
  const both = withCodex(OWNER_READ_PROFILE_SHA256);
  const ok = installProblems(releaseWith(both, { messages: "claude", "codex-responses": "codex" }), inputs(both, { evidence }));
  assert.deepEqual(ok.problems, []);
  assert.deepEqual([ok.policy?.routes.get("codex-responses")?.route, ok.policy?.routes.get("codex-usage")?.route], ["on", "on"]);
  // The usage read mapped to a client a run would launch: refused.
  const mapped = installProblems(releaseWith(both, { messages: "claude", "codex-responses": "codex", "codex-usage": "codex" }), inputs(both, { evidence }));
  assert.match(mapped.problems.join("; "), /the release maps codex-usage, which isn't an on operation a run launches/);
  // The usage read qualified with a client's profile: no client runs for it, so the record is wrong.
  const clientProfile = withCodex(CODEX_PROFILE);
  const wrong = installProblems(releaseWith(clientProfile, { messages: "claude", "codex-responses": "codex" }), inputs(clientProfile, { evidence }));
  assert.match(wrong.problems.join("; "), /route codex-usage: an owner read runs no client, but its qualified record names a launch profile/);
});

// Item 22 (F18): the launch compared images and the profile only for a model client, and nothing tied a requested operation
// to the client it was qualified with, so a command run (never "a client") could call a qualified model route with any
// image. Breaks if a requested mapped operation launches under another agent, or if a command calling one skips the pins.
test("a launch is the release's: gateway pins, the trusted roots, each requested operation's client, and the client's image, tools image and launch profile", () => {
  const release = parseRelease(bytes({ ...MANIFEST, caSha256: sha256(CA), clients: { ...MANIFEST.clients, command: { image: IMAGE("5"), toolsImage: null, profileSha256: H("6") } }, operations: { messages: "claude", batch: "command" } }));
  const launch: LaunchInputs = { agent: "claude", provider: true, operations: ["messages"], image: IMAGE("d"), toolsImage: IMAGE("e"), profileSha256: H("f"), gatewayImage: IMAGE("a"), policySha256: H("b"), ca: CA };
  assert.deepEqual(launchProblems(release, launch), []);
  const cases: [Partial<LaunchInputs>, RegExp][] = [
    [{ gatewayImage: IMAGE("9") }, /gateway image isn't the release's/],
    [{ policySha256: H("9") }, /policy digest isn't the release's/],
    [{ ca: Buffer.from("x") }, /trusted roots file isn't the release's installation CA/],
    [{ image: IMAGE("9") }, /claude image isn't the release's/],
    [{ toolsImage: null }, /claude tools image isn't the release's/],
    [{ profileSha256: H("9") }, /claude launch profile isn't the release's/],
    [{ agent: "codex" }, /operation messages was qualified for claude, not codex.*pins no codex client/],
    [{ agent: "constructor" }, /pins no constructor client/],
    [{ operations: ["messages", "batch"] }, /operation batch was qualified for command, not claude/],
  ];
  for (const [change, problem] of cases) assert.match(launchProblems(release, { ...launch, ...change }).join("; "), problem, problem.source);
  // The command adapter runs the caller's image only while it requests no operation.
  const command: LaunchInputs = { ...launch, agent: "command", provider: false, operations: [], image: IMAGE("9"), toolsImage: null, profileSha256: H("9") };
  assert.deepEqual(launchProblems(release, command), []);
  assert.match(launchProblems(release, { ...command, operations: ["messages"] }).join("; "), /operation messages was qualified for claude, not command.*command image isn't the release's/);
  assert.match(launchProblems(release, { ...command, operations: ["batch"] }).join("; "), /command image isn't the release's.*command launch profile isn't the release's/);
  assert.deepEqual(launchProblems(release, { ...command, operations: ["batch"], image: IMAGE("5"), profileSha256: H("6") }), [], "a command qualified as the operation's client, at its pins");
});

// A3-R4 (Astra round 3, R4): the reviewer's probe. A release with the shipped example policy's hash, matching gateway and CA,
// and empty clients and operations: a claude launch requesting `messages` (a qualify model route for claude in that policy) and
// a command launch (provider false) requesting `messages` must both be refused; a command requesting nothing still runs.
test("A3-R4 launch refuses an unmapped requested operation, for a client and for a command", () => {
  const exampleSha = sha256(fs.readFileSync(new URL("../../../services/gateway/policy.example.json", import.meta.url)));
  const release = parseRelease(bytes({ ...MANIFEST, policySha256: exampleSha, caSha256: sha256(CA), clients: {}, operations: {} }));
  const base: LaunchInputs = { agent: "claude", provider: true, operations: ["messages"], image: IMAGE("d"), toolsImage: IMAGE("e"), profileSha256: H("f"), gatewayImage: IMAGE("a"), policySha256: exampleSha, ca: CA };
  assert.match(launchProblems(release, base).join("; "), /operation messages has no qualified client in the release/);
  const command: LaunchInputs = { ...base, agent: "command", provider: false, image: IMAGE("9"), toolsImage: null, profileSha256: H("9") };
  assert.match(launchProblems(release, command).join("; "), /operation messages has no qualified client in the release/);
  assert.deepEqual(launchProblems(release, { ...command, operations: [] }), [], "a command with no operation keeps its exemption");
});
