// The supervisor contract every role shares (addendum v2 §6): ready/unavailable JSON lines on transitions only, one fixed fatal
// code on stderr, SIGTERM that withdraws readiness and exits by how close went, and the egress/signer environment allowlist.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mock, test } from "node:test";

import { FATAL_CODES, Fatal, checkRoleEnv, createLifecycle, fatalCode } from "../src/lifecycle.ts";

const SHA = "a".repeat(64);
const ENV = { BLACKSAND_POLICY_FILE: "/etc/bs/signer.json", BLACKSAND_POLICY_SHA256: SHA, BLACKSAND_STATE_DIR: "/data/signer" };

function harness() {
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  const signals = new EventEmitter();
  const life = createLifecycle({
    role: "signer",
    mode: "production",
    stdout: { write: (l: string) => out.push(l) },
    stderr: { write: (l: string) => err.push(l) },
    exit: (c) => exits.push(c),
    signals: signals as unknown as { on(s: "SIGTERM", l: () => void): unknown },
  });
  return { out, err, exits, signals, life, lines: () => out.map((l) => JSON.parse(l)) };
}

test("lifecycle: ready and unavailable lines are written on transitions only", () => {
  const h = harness();
  h.life.emitUnavailable({ code: "state_unavailable" });
  h.life.emitUnavailable({ code: "state_unavailable" });
  h.life.emitReady({ policySha256: SHA, listeners: ["cli-signer"] });
  h.life.emitReady({ policySha256: SHA, listeners: ["cli-signer"] });
  h.life.emitUnavailable({ code: "suspend_unavailable" });
  h.life.emitReady({ policySha256: SHA, listeners: ["cli-signer"] });
  assert.deepEqual(h.lines(), [
    { event: "unavailable", role: "signer", mode: "production", policySha256: null, listeners: [], code: "state_unavailable" },
    { event: "ready", role: "signer", mode: "production", policySha256: SHA, listeners: ["cli-signer"] },
    { event: "unavailable", role: "signer", mode: "production", policySha256: SHA, listeners: ["cli-signer"], code: "suspend_unavailable" },
    { event: "ready", role: "signer", mode: "production", policySha256: SHA, listeners: ["cli-signer"] },
  ]);
  assert.ok(h.out.every((l) => l.endsWith("}\n") && !l.slice(0, -1).includes("\n")));
  assert.equal(h.life.state, "ready");
  assert.throws(() => h.life.emitReady({ policySha256: "A".repeat(64), listeners: [] }), TypeError);
  assert.throws(() => h.life.emitUnavailable({ code: "Bad Code\n" }), TypeError);
});

test("lifecycle: fatal writes one fixed code plus LF on stderr, nothing on stdout, and exits 1", () => {
  for (const code of FATAL_CODES) {
    const h = harness();
    assert.throws(() => h.life.fatal(code), (e: unknown) => e instanceof Fatal && e.code === code);
    assert.deepEqual(h.err, [`${code}\n`]);
    assert.deepEqual(h.out, []);
    assert.deepEqual(h.exits, [1]);
  }
  const h = harness();
  assert.throws(() => h.life.fatal("not a code" as never));
  assert.deepEqual(h.err, ["invalid_config\n"]);
  assert.equal(fatalCode(new Fatal("pin_mismatch")), "pin_mismatch");
  assert.equal(fatalCode({ code: "bind_unsafe" }), "bind_unsafe");
  assert.equal(fatalCode(new Error("boom")), "invalid_config");
  assert.equal(fatalCode({ code: "run_unknown" }), "invalid_config");
});

test("lifecycle: SIGTERM withdraws readiness, runs close and exits 0", async () => {
  const h = harness();
  let closed = false;
  h.life.emitReady({ policySha256: SHA, listeners: ["cli-signer"] });
  h.life.onSigterm({ close: async () => void (closed = true), timeoutMs: 1000 });
  h.signals.emit("SIGTERM");
  // Readiness is withdrawn before close runs, and a later ready from a half-closed role is ignored.
  assert.equal(h.lines().at(-1).event, "unavailable");
  assert.equal(h.lines().at(-1).code, "shutdown");
  h.life.emitReady({ policySha256: SHA, listeners: ["cli-signer"] });
  await new Promise((r) => setImmediate(r));
  assert.equal(closed, true);
  assert.deepEqual(h.exits, [0]);
  assert.equal(h.lines().length, 2);
  // A second SIGTERM during or after shutdown is held by the handler: no second close, no default kill.
  h.signals.emit("SIGTERM");
  assert.equal(h.signals.listenerCount("SIGTERM"), 1);
  assert.deepEqual(h.exits, [0]);
});

test("lifecycle: SIGTERM exits nonzero when close fails or overruns its timeout", async () => {
  const failing = harness();
  failing.life.onSigterm({ close: () => Promise.reject(new Error("sync failed")), timeoutMs: 1000 });
  failing.signals.emit("SIGTERM");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(failing.exits, [1]);

  const throwing = harness();
  throwing.life.onSigterm({ close: () => { throw new Error("sync"); }, timeoutMs: 1000 });
  throwing.signals.emit("SIGTERM");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(throwing.exits, [1]);

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const slow = harness();
    slow.life.onSigterm({ close: () => new Promise(() => {}), timeoutMs: 10_000 });
    slow.signals.emit("SIGTERM");
    mock.timers.tick(9_999);
    assert.deepEqual(slow.exits, []);
    mock.timers.tick(1);
    assert.deepEqual(slow.exits, [1]);
  } finally {
    mock.timers.reset();
  }
});

test("lifecycle: egress and signer accept exactly the three role inputs", () => {
  for (const role of ["egress", "signer"] as const) {
    assert.deepEqual(checkRoleEnv(role, { ...ENV, PATH: "/usr/bin", HOME: "/var/empty" }), { policyFile: ENV.BLACKSAND_POLICY_FILE, policySha256: SHA, stateDir: ENV.BLACKSAND_STATE_DIR });
    for (const extra of ["BLACKSAND_IMAGE_DIGEST", "BLACKSAND_TLS_CERT_FILE", "BLACKSAND_TLS_KEY_FILE", "BLACKSAND_UPSTREAM_MCP_TOKEN", "BLACKSAND_HOOK_A_TOKEN", "BLACKSAND_SIGNER_SOCKET", "BLACKSAND_X"]) {
      assert.throws(() => checkRoleEnv(role, { ...ENV, [extra]: "sha256:" + "c".repeat(64) }), (e: unknown) => e instanceof Fatal && e.code === "invalid_config", extra);
    }
    for (const name of Object.keys(ENV)) {
      const { [name as keyof typeof ENV]: _, ...missing } = ENV;
      assert.throws(() => checkRoleEnv(role, missing), (e: unknown) => e instanceof Fatal && e.code === "invalid_config", name);
    }
    assert.throws(() => checkRoleEnv(role, { ...ENV, BLACKSAND_STATE_DIR: "data/signer" }), Fatal);
    assert.throws(() => checkRoleEnv(role, { ...ENV, BLACKSAND_POLICY_FILE: "/etc/bs/../x.json" }), Fatal);
    assert.throws(() => checkRoleEnv(role, { ...ENV, BLACKSAND_POLICY_SHA256: SHA.toUpperCase() }), Fatal);
  }
  assert.throws(() => checkRoleEnv("gateway" as never, ENV), Fatal);
});
