// Deep tier: full CLI process-exit sweep of `node src/egress.ts` (moved from egress-policy.test.ts to stay within the fast-tier
// CPU budget; egress-policy.test.ts keeps real-process init, serve+SIGTERM, and gateway-only env refusal, plus in-process checks
// for every state, pin, uid and group rule).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe } from "node:test";
import { fileURLToPath } from "node:url";

import { parseEgressPolicy } from "../src/egress-policy.ts";
import { initEgressState } from "../src/egress-state.ts";
import { contractCase } from "./contract.ts";
import { GROUPS, policyJson, stateDir, tempRoot, TooFewGroups, VOLUME, writePolicy, test } from "./egress-stand.ts";

const EGRESS = fileURLToPath(new URL("../src/egress.ts", import.meta.url));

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
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve(status));
  });
  return { code, stdout, stderr };
}

function deployment(mode: "scratch" | "production", mutate: (j: Record<string, any>) => void = () => {}) {
  const root = tempRoot();
  const json = policyJson(root, { mode });
  mutate(json);
  const { file, sha256 } = writePolicy(root, json);
  const state = stateDir(root);
  return { root, json, state, sha256, env: { BLACKSAND_POLICY_FILE: file, BLACKSAND_POLICY_SHA256: sha256, BLACKSAND_STATE_DIR: state } };
}

describe("egress process sweep", { concurrency: true }, () => {
  test("contract no-reset: repeated egress init exits 1 with state_unavailable", async () => {
    const d = deployment("production");
    initEgressState(d.state, parseEgressPolicy(fs.readFileSync(d.env.BLACKSAND_POLICY_FILE)), VOLUME);
    const n = contractCase("no-reset");
    const again = await run(["init", "--volume", VOLUME, "--policy-sha256", d.sha256], d.env);
    assert.deepEqual([again.code, again.stderr, again.stdout], [n.exit, `${n.code}\n`, ""]);
  });

  test("contract no-seed, state-mode: scratch without its pinned state, or with a production watermark, exits state_unavailable", async () => {
    const seedless = deployment("scratch");
    const c = contractCase("no-seed");
    const mixed = deployment("scratch");
    fs.writeFileSync(path.join(mixed.state, "scratch.json"), JSON.stringify(mixed.json.scratchState));
    fs.writeFileSync(path.join(mixed.state, "watermark.json"), JSON.stringify({ v: 1, mode: "production", volume: VOLUME, generation: 0, digest: null }));
    const m = contractCase("state-mode");
    const [r, r2] = await Promise.all([run(["serve"], seedless.env), run(["serve"], mixed.env)]);
    assert.deepEqual([r.code, r.stderr, r.stdout], [c.exit, `${c.code}\n`, ""]);
    assert.deepEqual([r2.code, r2.stderr], [m.exit, `${m.code}\n`]);
  });

  test("contract wrong-user: another uid exits bind_unsafe before binding anything", async () => {
    const c = contractCase("wrong-user");
    const d = deployment("scratch", (j) => (j.uid = process.getuid!() + 1));
    fs.writeFileSync(path.join(d.state, "scratch.json"), JSON.stringify(d.json.scratchState));
    const r = await run(["serve"], d.env);
    assert.deepEqual([r.code, r.stderr], [c.exit, `${c.code}\n`]);
    for (const l of Object.values((d.json as Record<string, any>).listeners) as { socket: string }[]) assert.equal(fs.existsSync(l.socket), false, "no partial service");
  });

  test("contract wrong-user: a leaf in another group exits bind_unsafe before binding anything", async () => {
    if (GROUPS.length < 4) throw new TooFewGroups(4);
    const g = deployment("scratch");
    fs.writeFileSync(path.join(g.state, "scratch.json"), JSON.stringify(g.json.scratchState));
    const json = g.json as Record<string, any>;
    fs.chownSync(path.dirname(json.listeners["apps-out"].socket), -1, GROUPS.at(-1)!);
    const r2 = await run(["serve"], g.env);
    assert.deepEqual([r2.code, r2.stderr], [1, "bind_unsafe\n"]);
    for (const l of Object.values(json.listeners) as { socket: string }[]) assert.equal(fs.existsSync(l.socket), false, "no partial service");
  });

  test("contract no-extra-cli-out (TLS var): gateway TLS input in egress's environment exits invalid_config", async () => {
    const d = deployment("production");
    const tls = await run(["serve"], { ...d.env, BLACKSAND_TLS_CERT_FILE: "/x" });
    assert.equal(tls.stderr, "invalid_config\n");
  });

  test("production serve binds closed and reports suspend_unavailable until a snapshot", async () => {
    const d = deployment("production");
    initEgressState(d.state, parseEgressPolicy(fs.readFileSync(d.env.BLACKSAND_POLICY_FILE)), VOLUME);
    const r = await run(["serve"], d.env, { until: /\n/, then: (child) => child.kill("SIGTERM") });
    const first = JSON.parse(r.stdout.split("\n")[0]!);
    assert.deepEqual([first.event, first.code, first.mode], ["unavailable", "suspend_unavailable", "production"]);
  });
});
