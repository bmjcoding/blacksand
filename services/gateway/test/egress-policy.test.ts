// The egress policy, private state and command line (addendum v2 §1, §3 production fragment, §6). Protects: strict keys and
// mode-specific blocks, absolute paths, numeric ids, unique ids, sockets and connector groups, canonical list names, excluded
// hosts, the suspend timing order and a complete issuer map; the pinned digest; scratch needs its pinned scratch state and refuses a
// watermark, production the reverse; `egress init` writes only the zero/null watermark into an empty directory; the role takes only
// its three inputs and dies with one fixed code. Breaks if any check is dropped or a mode falls back to the other.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { fileURLToPath } from "node:url";

import { startEgress } from "../src/egress.ts";
import { loadEgressPolicy, parseEgressPolicy } from "../src/egress-policy.ts";
import { initEgressState, openEgressState, parseWatermark } from "../src/egress-state.ts";
import { Fatal } from "../src/lifecycle.ts";
import { validateSignerPolicy } from "../src/signer-policy.ts";
import { BindUnsafe } from "../src/listen.ts";
import { contractCase } from "./contract.ts";
import { darwin, GROUPS, policyJson, stateDir, tempRoot, TooFewGroups, VOLUME, writePolicy, test } from "./egress-stand.ts";

const EGRESS = fileURLToPath(new URL("../src/egress.ts", import.meta.url));
const bytes = (v: unknown) => Buffer.from(JSON.stringify(v));
const invalid = (pattern: RegExp) => (e: unknown) => e instanceof Fatal && e.code === "invalid_config" && pattern.test(e.message);

function scratch(): Record<string, any> {
  return policyJson(tempRoot(), { mode: "scratch" });
}
function production(): Record<string, any> {
  return policyJson(tempRoot(), { mode: "production" });
}

test("the addendum's scratch and production shapes load", () => {
  const s = parseEgressPolicy(bytes(scratch()));
  assert.equal(s.mode, "scratch");
  assert.deepEqual(s.lists.get("cli"), [{ host: "cache.example", port: 443 }]);
  assert.equal(s.suspend, null);
  const p = parseEgressPolicy(bytes(production()));
  assert.equal(p.suspend!.paths.get("sandbox"), "cli-out");
  assert.equal(p.suspend!.paths.get("remote"), null);
  assert.equal(p.webFetch!.inflight, 4);
  assert.equal(p.scratchState, null);
});

test("strict keys at every level, and each mode's own blocks only", () => {
  const cases: [string, (j: Record<string, any>) => void][] = [
    ["unknown top", (j) => (j.extra = 1)], ["unknown listener key", (j) => (j.listeners["cli-out"].tls = true)], ["unknown limit", (j) => (j.limits.burst = 1)],
    ["missing log", (j) => delete j.log], ["missing limit", (j) => delete j.limits.idleMs], ["version", (j) => (j.version = 2)],
    ["scratch with suspend", (j) => (j.suspend = {})], ["mode", (j) => (j.mode = "cluster")],
  ];
  for (const [name, mutate] of cases) {
    const j = scratch();
    mutate(j);
    assert.throws(() => parseEgressPolicy(bytes(j)), invalid(/./), name);
  }
  const p = production();
  p.scratchState = { version: 1, scope: "scratch", generation: 1, blocked: [] };
  assert.throws(() => parseEgressPolicy(bytes(p)), invalid(/scratchState/), "production with scratch state");
  const q = production();
  delete q.webFetch;
  assert.throws(() => parseEgressPolicy(bytes(q)), invalid(/webFetch/), "production needs the fetch listener");
  assert.throws(() => parseEgressPolicy(Buffer.from('{"version":1,"version":1}')), invalid(/repeats/), "duplicate keys");
});

test("absolute paths, numeric ids, unique sockets and connector groups", () => {
  const cases: [string, (j: Record<string, any>) => void, RegExp][] = [
    ["relative socket", (j) => (j.listeners["cli-out"].socket = "run/s"), /absolute/],
    ["dotted socket", (j) => (j.listeners["cli-out"].socket = "/a/../b/s"), /absolute/],
    ["named uid", (j) => (j.uid = "_blacksand-egress"), /numeric/],
    ["named gid", (j) => (j.listeners["cli-out"].gid = "vm"), /numeric/],
    ["shared socket", (j) => (j.listeners["apps-out"].socket = j.listeners["cli-out"].socket), /used twice/],
    ["shared group", (j) => (j.listeners["apps-out"].gid = j.listeners["cli-out"].gid), /own group/],
    ["listener id", (j) => (j.listeners["Cli_Out"] = j.listeners["cli-out"]), /listener id/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const j = scratch();
    mutate(j);
    assert.throws(() => parseEgressPolicy(bytes(j)), invalid(pattern), name);
  }
  const p = production();
  p.webFetch.gid = p.suspend.gid;
  assert.throws(() => parseEgressPolicy(bytes(p)), invalid(/own group/), "fetch and suspend groups differ");
});

test("lists: canonical DNS names (the shared validator), ports, no repeats, every list used, no excluded host", () => {
  const cases: [string, (j: Record<string, any>) => void, RegExp][] = [
    ["IP literal", (j) => (j.lists.cli = [{ host: "192.0.2.1", port: 443 }]), /DNS name/],
    ["numeric spelling", (j) => (j.lists.cli = [{ host: "0x7f.1", port: 443 }]), /DNS name/],
    ["uppercase", (j) => (j.lists.cli = [{ host: "Cache.example", port: 443 }]), /DNS name/],
    ["wildcard", (j) => (j.lists.cli = [{ host: "*.example", port: 443 }]), /DNS name/],
    ["port", (j) => (j.lists.cli = [{ host: "cache.example", port: 0 }]), /port/],
    ["repeat", (j) => (j.lists.cli = [{ host: "cache.example", port: 443 }, { host: "cache.example", port: 443 }]), /twice/],
    ["unused", (j) => (j.lists.spare = []), /not used/],
    ["unknown list", (j) => (j.listeners["cli-out"].list = "nope"), /name a list/],
    ["excluded", (j) => (j.lists.cli = [{ host: "api.model.example", port: 443 }]), /excluded/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const j = scratch();
    mutate(j);
    assert.throws(() => parseEgressPolicy(bytes(j)), invalid(pattern), name);
  }
});

test("scratch state: pinned, sorted unique listener ids; the build forwarder is scratch only", () => {
  const j = scratch();
  j.scratchState.blocked = ["cli-out", "apps-out"];
  assert.throws(() => parseEgressPolicy(bytes(j)), invalid(/sorted/));
  j.scratchState.blocked = ["nobody"];
  assert.throws(() => parseEgressPolicy(bytes(j)), invalid(/listener id/));
  const p = policyJson(tempRoot(), { mode: "production", listeners: ["build-out", "cli-out"] });
  assert.throws(() => parseEgressPolicy(bytes(p)), invalid(/scratch image construction only/));
});

test("suspend: heartbeatMs < ackMs < leaseMs, a volume, and every listener some issuer's path", () => {
  const cases: [string, (j: Record<string, any>) => void, RegExp][] = [
    ["order", (j) => (j.suspend.ackMs = j.suspend.leaseMs), /heartbeatMs < ackMs < leaseMs/],
    ["volume", (j) => (j.suspend.volume = "A".repeat(64)), /hex/],
    ["unknown path", (j) => (j.suspend.paths.cli = "nope-out"), /listener id or null/],
    ["unreachable listener", (j) => (j.suspend.paths.apps = null), /no issuer's path/],
    ["empty map", (j) => (j.suspend.paths = {}), /./],
  ];
  for (const [name, mutate, pattern] of cases) {
    const j = production();
    mutate(j);
    assert.throws(() => parseEgressPolicy(bytes(j)), invalid(pattern), name);
  }
});

test("limits, log and network are checked", () => {
  const cases: [string, (j: Record<string, any>) => void][] = [
    ["perListener over connections", (j) => (j.limits.perListener = j.limits.connections + 1)], ["zero", (j) => (j.limits.idleMs = 0)],
    ["one segment", (j) => (j.log.segments = 1)], ["no resolver", (j) => (j.network.resolver = [])], ["resolver name", (j) => (j.network.resolver = ["dns.example"])],
    ["cidr", (j) => (j.network.protectedCidrs = ["198.51.100.0/33"])], ["excluded name", (j) => (j.network.excludedHosts = ["*.example"])],
  ];
  for (const [name, mutate] of cases) {
    const j = scratch();
    mutate(j);
    assert.throws(() => parseEgressPolicy(bytes(j)), invalid(/./), name);
  }
  const j = scratch();
  j.network.resolver = ["192.0.2.53:5353", "[2001:db8::53]:53", "2001:db8::53"];
  assert.doesNotThrow(() => parseEgressPolicy(bytes(j)));
});

test("the policy's digest is pinned: another digest is pin_mismatch", () => {
  const root = tempRoot();
  const { file, sha256 } = writePolicy(root, policyJson(root, { mode: "scratch" }));
  assert.equal(loadEgressPolicy(file, sha256).sha256, sha256);
  assert.throws(() => loadEgressPolicy(file, "0".repeat(64)), (e: unknown) => e instanceof Fatal && e.code === "pin_mismatch");
});

const unavailable = (e: unknown) => e instanceof Fatal && e.code === "state_unavailable";

test("state: scratch needs its pinned state and refuses a watermark; production the reverse; private directory only", () => {
  const root = tempRoot();
  const sp = parseEgressPolicy(bytes(policyJson(root, { mode: "scratch" })));
  const dir = stateDir(root);
  assert.throws(() => openEgressState(dir, sp), unavailable, "missing scratch state");
  fs.writeFileSync(path.join(dir, "scratch.json"), JSON.stringify({ blocked: [], generation: 1, scope: "scratch", version: 1 }));
  assert.equal(openEgressState(dir, sp), null, "key order does not matter");
  fs.writeFileSync(path.join(dir, "scratch.json"), JSON.stringify({ version: 1, scope: "scratch", generation: 2, blocked: [] }));
  assert.throws(() => openEgressState(dir, sp), unavailable, "not the pinned state");
  fs.writeFileSync(path.join(dir, "scratch.json"), JSON.stringify({ version: 1, scope: "scratch", generation: 1, blocked: [] }));
  fs.writeFileSync(path.join(dir, "watermark.json"), JSON.stringify({ v: 1, mode: "production", volume: VOLUME, generation: 0, digest: null }));
  assert.throws(() => openEgressState(dir, sp), unavailable, "scratch refuses production state");
  const pp = parseEgressPolicy(bytes(policyJson(tempRoot(), { mode: "production" })));
  assert.throws(() => openEgressState(dir, pp), unavailable, "production refuses scratch state");
  fs.rmSync(path.join(dir, "scratch.json"));
  assert.equal(openEgressState(dir, pp)!.generation, 0);
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  assert.throws(() => openEgressState(dir, pp), unavailable, "unexpected entries");
  fs.rmSync(path.join(dir, "notes.txt"));
  fs.chmodSync(dir, 0o750);
  assert.throws(() => openEgressState(dir, pp), unavailable, "not private");
  fs.chmodSync(dir, 0o700);
  for (const w of [{ v: 1, mode: "production", volume: "b".repeat(64), generation: 0, digest: null }]) {
    fs.writeFileSync(path.join(dir, "watermark.json"), JSON.stringify(w));
    assert.throws(() => openEgressState(dir, pp), unavailable, "another volume");
  }
  for (const w of [{ v: 1, mode: "production", volume: VOLUME, generation: 3, digest: null }, { v: 1, mode: "scratch", volume: VOLUME, generation: 0, digest: null }, { v: 1, mode: "production", volume: VOLUME, generation: 0, digest: null, extra: 1 }]) {
    assert.throws(() => parseWatermark(w), unavailable, JSON.stringify(w));
  }
});

test("egress init: only the pinned volume, a production policy and an empty private directory", () => {
  const root = tempRoot();
  const pp = parseEgressPolicy(bytes(policyJson(root, { mode: "production" })));
  const dir = stateDir(root);
  assert.throws(() => initEgressState(dir, pp, "b".repeat(64)), (e: unknown) => e instanceof Fatal && e.code === "invalid_config");
  const sp = parseEgressPolicy(bytes(policyJson(tempRoot(), { mode: "scratch" })));
  assert.throws(() => initEgressState(dir, sp, VOLUME), (e: unknown) => e instanceof Fatal && e.code === "invalid_config");
  assert.deepEqual(initEgressState(dir, pp, VOLUME), { v: 1, mode: "production", volume: VOLUME, generation: 0, digest: null });
  assert.throws(() => initEgressState(dir, pp, VOLUME), unavailable);
  assert.equal(fs.statSync(path.join(dir, "watermark.json")).mode & 0o777, 0o600);
});

/** Run `node src/egress.ts …` with exactly `env`; resolve its exit code, stdout and stderr. */
async function run(args: string[], env: Record<string, string>, o: { until?: RegExp; then?: (child: ReturnType<typeof spawn>) => void } = {}) {
  const child = spawn(process.execPath, [EGRESS, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let fired = false;
  child.stdout!.on("data", (d) => {
    stdout += d;
    if (!fired && o.until?.test(stdout)) {
      fired = true;
      o.then?.(child);
    }
  });
  child.stderr!.on("data", (d) => (stderr += d));
  const [code] = await once(child, "exit");
  return { code: code as number, stdout, stderr };
}

function deployment(mode: "scratch" | "production", mutate: (j: Record<string, any>) => void = () => {}) {
  const root = tempRoot();
  const json = policyJson(root, { mode });
  mutate(json);
  const { file, sha256 } = writePolicy(root, json);
  const state = stateDir(root);
  return { root, json, state, sha256, env: { BLACKSAND_POLICY_FILE: file, BLACKSAND_POLICY_SHA256: sha256, BLACKSAND_STATE_DIR: state } };
}

test("contract initial, no-reset: egress init writes generation 0 with a null digest once, then refuses", async () => {
  const d = deployment("production");
  const c = contractCase("initial");
  const first = await run(["init", "--volume", VOLUME, "--policy-sha256", d.sha256], d.env);
  assert.equal(first.code, c.exit);
  assert.equal(c.effect, "zero-generation-null-digest");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d.state, "watermark.json"), "utf8")), { v: 1, mode: "production", volume: VOLUME, generation: 0, digest: null });
  assert.equal(JSON.parse(first.stdout).event, "initialized");
  const n = contractCase("no-reset");
  const again = await run(["init", "--volume", VOLUME, "--policy-sha256", d.sha256], d.env);
  assert.equal(again.code, n.exit);
  assert.equal(again.stderr, `${n.code}\n`);
  assert.equal(again.stdout, "");
  const wrongPin = await run(["init", "--volume", VOLUME, "--policy-sha256", "0".repeat(64)], deployment("production").env);
  assert.deepEqual([wrongPin.code, wrongPin.stderr], [1, "pin_mismatch\n"]);
});

test("contract no-seed, state-mode: scratch without its pinned state, or with a production watermark, exits state_unavailable", async () => {
  const seedless = deployment("scratch");
  const c = contractCase("no-seed");
  const r = await run(["serve"], seedless.env);
  assert.deepEqual([r.code, r.stderr, r.stdout], [c.exit, `${c.code}\n`, ""]);
  const mixed = deployment("scratch");
  fs.writeFileSync(path.join(mixed.state, "scratch.json"), JSON.stringify(mixed.json.scratchState));
  fs.writeFileSync(path.join(mixed.state, "watermark.json"), JSON.stringify({ v: 1, mode: "production", volume: VOLUME, generation: 0, digest: null }));
  const m = contractCase("state-mode");
  const r2 = await run(["serve"], mixed.env);
  assert.deepEqual([r2.code, r2.stderr], [m.exit, `${m.code}\n`]);
});

test("contract wrong-user: another uid, or a leaf in another group, exits bind_unsafe before binding anything", async () => {
  const c = contractCase("wrong-user");
  const d = deployment("scratch", (j) => (j.uid = process.getuid!() + 1));
  fs.writeFileSync(path.join(d.state, "scratch.json"), JSON.stringify(d.json.scratchState));
  const r = await run(["serve"], d.env);
  assert.deepEqual([r.code, r.stderr], [c.exit, `${c.code}\n`]);
  // A group the policy does not name needs one more than the stand's own (run fix E1).
  if (GROUPS.length < 4) throw new TooFewGroups(4);
  const g = deployment("scratch");
  fs.writeFileSync(path.join(g.state, "scratch.json"), JSON.stringify(g.json.scratchState));
  const json = g.json as Record<string, any>;
  fs.chownSync(path.dirname(json.listeners["apps-out"].socket), -1, GROUPS.at(-1)!); // the leaf is now in a group the policy does not name
  const r2 = await run(["serve"], g.env);
  assert.deepEqual([r2.code, r2.stderr], [1, "bind_unsafe\n"]);
  for (const l of Object.values(json.listeners) as { socket: string }[]) assert.equal(fs.existsSync(l.socket), false, "no partial service");
});

test("contract no-extra-cli-out: a gateway-only input in egress's environment exits invalid_config", async () => {
  const d = deployment("production");
  const c = contractCase("no-extra-cli-out");
  const r = await run(["serve"], { ...d.env, BLACKSAND_IMAGE_DIGEST: `sha256:${"c".repeat(64)}` });
  assert.deepEqual([r.code, r.stderr, r.stdout], [c.exit, `${c.code}\n`, ""]);
  const tls = await run(["serve"], { ...d.env, BLACKSAND_TLS_CERT_FILE: "/x" });
  assert.equal(tls.stderr, "invalid_config\n");
});

test("serve: ready on stdout once bound (scratch), then SIGTERM cuts, removes its sockets and exits 0", async () => {
  const d = deployment("scratch");
  fs.writeFileSync(path.join(d.state, "scratch.json"), JSON.stringify(d.json.scratchState));
  const socket = (d.json as Record<string, any>).listeners["cli-out"].socket as string;
  const r = await run(["serve"], d.env, { until: /\n/, then: (child) => {
    assert.equal(fs.lstatSync(socket).isSocket(), true);
    child.kill("SIGTERM");
  } });
  const [ready] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(ready, { event: "ready", role: "egress", mode: "scratch", policySha256: d.sha256, listeners: ["build-out", "cli-out", "apps-out"] });
  // The `unavailable`/`shutdown` line is lifecycle.ts's; on Darwin an exit right after it can drop it from a pipe (reported).
  assert.equal(r.code, 0);
  assert.equal(fs.existsSync(socket), false);
});

test("production serve binds closed and reports suspend_unavailable until a snapshot", async () => {
  const d = deployment("production");
  initEgressState(d.state, parseEgressPolicy(fs.readFileSync(d.env.BLACKSAND_POLICY_FILE)), VOLUME);
  const r = await run(["serve"], d.env, { until: /\n/, then: (child) => child.kill("SIGTERM") });
  const first = JSON.parse(r.stdout.split("\n")[0]!);
  assert.deepEqual([first.event, first.code, first.mode], ["unavailable", "suspend_unavailable", "production"]);
});

test("in-process: a uid mismatch is BindUnsafe before state or binds are touched", async () => {
  const root = tempRoot();
  const policy = parseEgressPolicy(bytes(policyJson(root, { mode: "scratch" })));
  await assert.rejects(startEgress({ policy, policySha256: "0".repeat(64), stateDir: stateDir(root), system: { ...darwin, uid: () => 4242 } }), (e: unknown) => e instanceof BindUnsafe);
  assert.equal(net.isIP("1.1.1.1"), 4);
});

// Protects (round 1 fixes item 18, A10): offline validation applies listen.ts's socket-path rules for every supported platform
// (the stricter sun_path, Darwin's 104 bytes with the terminator) to every socket of every role: egress listeners, suspend and
// fetch; the signer's own socket and the gateway control socket it connects to. Breaks if a path only some host could bind passes.
test("R1-18 A10 offline validation refuses socket paths over the stricter sun_path, every role", () => {
  const long = (n: number) => `/run/${"d".repeat(n - "/run//s".length - 1)}/s`; // n bytes with the terminator
  assert.equal(Buffer.byteLength(long(105)) + 1, 105);
  for (const [field, set] of [
    ["listeners.cli-out.socket", (j: Record<string, any>, v: string) => (j.listeners["cli-out"].socket = v)],
    ["suspend.socket", (j: Record<string, any>, v: string) => (j.suspend.socket = v)],
    ["webFetch.socket", (j: Record<string, any>, v: string) => (j.webFetch.socket = v)],
  ] as const) {
    const j = production();
    set(j, long(105)); // Linux's 108 would take it; Darwin's 104 does not
    assert.throws(() => parseEgressPolicy(bytes(j)), invalid(/105 bytes with its terminator/), field);
    set(j, long(104));
    assert.doesNotThrow(() => parseEgressPolicy(bytes(j)), field);
  }
  const signer = (change: (p: Record<string, any>) => void) => {
    const p: Record<string, any> = {
      version: 1, uid: 5100, issuer: "cli", listener: "cluster-gw", audience: "fixture.cli", prefix: "cli-", socket: "/run/bs/cli-signer/s", gid: 5101,
      controlSocket: "/run/bs/cli-control/s", gateway: "https://127.0.0.1:9443", caFile: "/etc/bs/ca.pem", gatewayServerName: "gateway.example",
      gatewayPolicySha256: "b".repeat(64), gatewayImageDigest: `sha256:${"c".repeat(64)}`, keyFile: "/data/cli-signer/key", controlFile: "/data/cli-signer/control",
      tokenRoot: "/run/bs/cli-tokens", startsPerMinute: 4, defaultProfile: "docs",
      profiles: { docs: { limits: { runSeconds: 1800, calls: 20 }, grants: { allowedTools: [], allowedModels: ["demo-model"], billing: [], operations: [], egress: [], intranet: [], creditFallback: false, repos: {} } } },
    };
    change(p);
    return p;
  };
  assert.doesNotThrow(() => validateSignerPolicy(signer(() => {})));
  for (const field of ["socket", "controlSocket"]) {
    assert.throws(() => validateSignerPolicy(signer((p) => (p[field] = long(105)))), invalid(/105 bytes with its terminator/), field);
    assert.throws(() => validateSignerPolicy(signer((p) => (p[field] = "/s"))), invalid(/own leaf directory/), field);
  }
});

// R1-14 A7 follow-up: a log segment too small for every open end line the limits allow is refused at load, not at run time.
test("R1-14 A7 an egress policy whose log segment cannot hold an end line per allowed tunnel and fetch is invalid_config", async () => {
  const { policyJson, tempRoot } = await import("./egress-stand.ts");
  const { parseEgressPolicy } = await import("../src/egress-policy.ts");
  const root = tempRoot();
  try {
    const p = policyJson(root, { mode: "production", limits: { connections: 64 }, log: { segmentBytes: 8192, segments: 4 } });
    assert.throws(() => parseEgressPolicy(Buffer.from(JSON.stringify(p))), /log\.segmentBytes: must hold 69 end lines/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
