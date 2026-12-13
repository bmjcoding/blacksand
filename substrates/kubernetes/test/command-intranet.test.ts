// The command adapter acting as the user, under a caller's key: the two
// features together. The user's token reaches the gateway's admission alone
// (the PUT body's delegations), never the cluster, the command's argv or
// input files, the claim, the record, the logs or what the request digest
// covers. The claim is on disk before the cluster or the gateway is touched,
// and status lists a claimed run's objects left, never a token.

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { runSpec } from "../src/command.ts";
import { NS, runNames, sandboxObjects } from "../src/manifests.ts";
import { provisionReceipts, readReceipt, ReceiptError, receiptDir, receiptStatus, takeClaim, type Claim } from "../src/receipt.ts";
import type { RunRecord } from "../src/record.ts";
import { hostBundle, reconcile, requestDigest, runOnce, type RunDeps, type RunSpec } from "../src/run.ts";
import { AGENT_IMAGE, GATEWAY_IP, TRIPWIRE_IMAGE, commandSpec, fakeCluster, workspaceTar, type Call } from "./fake-cluster.ts";
import { fakeGateway } from "./fixtures/fake-gateway.ts";

type Any = Record<string, any>;

const START = Date.parse("2026-11-01T00:00:00Z");
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** The user's token as the desktop mints one for each attempt: the same audience, its own id and signature. */
const mint = (jti: string, exp = START / 1000 + 3600, principal: Record<string, unknown> = {}) => `${b64({ alg: "RS256" })}.${b64({ iss: "https://idp.example", sub: "user@example.internal", aud: "api://wiki", exp, jti, ...principal })}.${Buffer.from(`signature-of-${jti}`).toString("base64url")}`;
/** The user's token for each named endpoint (the gateway's policy says what each one is). */
const asUser = (token: string, names = ["wiki"]) => new Map(names.map((name) => [name, token]));
/** One loopback gateway for the file. */
const gateway = await fakeGateway();
let unique = 0;
const WORKSPACE = workspaceTar({ "out/page.json": "{}\n" });
const KEY = "attempt/case-7/as-user";

function receipt(token: string) {
  const root = provisionReceipts(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-as-user-")));
  return { root, spec: commandSpec(receiptDir(root, KEY), gateway.settings, { key: KEY, intranet: asUser(token) }) };
}

function deps(cluster = fakeCluster("", WORKSPACE)) {
  const progress: string[] = [];
  let time = START;
  let hex = 0;
  const d: RunDeps = { kubectl: cluster.kubectl, now: () => (time += 1000), randomHex: (bytes) => (hex++ ? String(++unique).padStart(bytes * 2, "f") : "abcdef012345"), bundle: hostBundle, progress: (t) => progress.push(t), sleep: async () => {} };
  return { cluster, progress, deps: d };
}

const created = (calls: Call[]): Any[] => calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items);
/** Every file the runner wrote under a directory, at any depth. */
const written = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

test("a command can act as the user: the token reaches the gateway's admission alone; never the cluster, the argv, the inputs, the claim, the record or the logs", async () => {
  const token = mint("j-1");
  const { spec } = receipt(token);
  const { cluster, progress, deps: d } = deps();
  const before = gateway.calls.length;
  const record = (await runOnce(spec, d)) as RunRecord;
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.deepEqual(record.delegation, [{ endpoint: "wiki", audience: "api://wiki", sub: "user@example.internal", iss: "https://idp.example", jti: "j-1", exp: "2026-11-01T01:00:00.000Z" }]);
  assert.deepEqual(record.policy.grants.intranet, ["wiki"]);
  // In the admission's delegations, and nowhere in the cluster: no Secret, no object, no argv, no stdin.
  const put = gateway.calls.slice(before).find((c) => c.method === "PUT");
  assert.deepEqual(put?.body?.delegations, { wiki: token });
  const items = created(cluster.calls);
  assert.ok(!items.some((o) => o.kind === "Secret"));
  assert.ok(cluster.calls.every((c) => !c.args.some((a) => a.includes(token)) && !c.stdin.includes(token)), "never sent to the cluster");
  // The command learns where to call and which endpoints, and nothing secret; its argv and input files are its own.
  const inputs = items.find((o) => o.kind === "ConfigMap" && o.metadata.namespace === NS.runs);
  assert.deepEqual(Object.keys(inputs?.data ?? {}).sort(), ["agent.sh", "argc", "argv.0", "argv.1", "argv.2", "gateway-ca.pem", "intranet.json", "steps.sh"]);
  assert.deepEqual(Object.values(inputs?.binaryData ?? {}).map((data) => Buffer.from(String(data), "base64").toString("latin1")).sort(), [...Object.values(spec.command?.inputs ?? {})].map((data) => data.toString("latin1")).sort());
  assert.deepEqual(JSON.parse(inputs?.data["intranet.json"]), { url: "https://gateway.blacksand.example:8080/intranet", endpoints: ["wiki"] });
  const sandbox = items.find((o) => o.kind === "Sandbox");
  const env = Object.fromEntries((sandbox?.spec.podTemplate.spec.containers[0].env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
  assert.equal(env.BLACKSAND_INTRANET_URL, "https://gateway.blacksand.example:8080/intranet");
  assert.equal(env.BLACKSAND_MODEL, undefined, "and no model");
  assert.equal(record.cleanup.status, "verified-absent");
  // Nothing the runner wrote or said holds the token or its signature: the claim, the record, the receipt lines, the command's files, its progress.
  const signature = token.split(".")[2] ?? "-";
  const paths = written(spec.out);
  for (const name of ["claim.json", "record.json", "gateway.jsonl", path.join("files", "out", "page.json")]) assert.ok(paths.includes(path.join(spec.out, name)), name);
  for (const file of paths) {
    const text = fs.readFileSync(file, "latin1");
    assert.ok(!text.includes(token) && !text.includes(signature), file);
  }
  assert.ok(progress.length && !progress.join("\n").includes(signature));
});

test("the request digest covers the endpoints asked for, never a token: a retry with fresh tokens is the same request, answered from the receipt", async () => {
  const { spec } = receipt(mint("j-1"));
  const retry: RunSpec = { ...spec, intranet: asUser(mint("j-2", START / 1000 + 1800)) };
  assert.equal(requestDigest(retry), requestDigest(spec), "a token minted again, with another id, signature and expiry: the same request");
  // What the caller asked for counts: which endpoints, and whether it acts as the user at all.
  for (const names of [["docs"], ["wiki", "docs"]]) assert.notEqual(requestDigest({ ...spec, intranet: asUser(mint("j-1"), names) }), requestDigest(spec), names.join());
  const { intranet: _, ...alone } = spec;
  assert.notEqual(requestDigest(alone), requestDigest(spec), "acting as the user, or not");

  const first = deps();
  const record = (await runOnce(spec, first.deps)) as RunRecord;
  assert.equal(record.run.complete, true, record.run.error ?? "");
  const claim = JSON.parse(fs.readFileSync(path.join(spec.out, "claim.json"), "utf8")) as Claim;
  assert.equal(claim.request_sha256, record.run.request_sha256);
  const again = deps();
  assert.deepEqual(await runOnce(retry, again.deps), record);
  assert.equal(again.cluster.calls.length, 0, "not launched again");
  const changed = deps();
  await assert.rejects(runOnce({ ...retry, intranet: asUser(mint("j-3"), ["wiki", "docs"]) }, changed.deps), (e: unknown) => e instanceof ReceiptError && e.code === "request-changed");
  assert.equal(changed.cluster.calls.length, 0);
});

test("a different delegated principal cannot reuse a completed or retained receipt", async () => {
  for (const state of ["completed", "claimed"] as const) {
    const { spec } = receipt(mint("principal-1"));
    let record;
    if (state === "completed") record = await runOnce(spec, deps().deps);
    else takeClaim(spec.out, { schema: "blacksand.claim/1", key: KEY, request_sha256: requestDigest(spec), run_id: "aaaaaaaaaaaa", claimed_at: new Date(START).toISOString(), deadline: new Date(START + 360_000).toISOString() });

    for (const principal of [{ sub: "another-user@example.internal" }, { iss: "https://another-idp.example" }]) {
      const attempt = { ...spec, intranet: asUser(mint("principal-2", START / 1000 + 1800, principal)) };
      assert.notEqual(requestDigest(attempt), requestDigest(spec));
      const d = deps();
      await assert.rejects(runOnce(attempt, d.deps), (e: unknown) => e instanceof ReceiptError && e.code === "request-changed");
      assert.equal(d.cluster.calls.length, 0, `${state}: changing principal never launches another run`);
      assert.equal(readReceipt(spec.out).state, state);
    }

    const d = deps();
    const refreshed = { ...spec, intranet: asUser(mint("principal-3", START / 1000 + 1800)) };
    if (state === "completed") assert.deepEqual(await runOnce(refreshed, d.deps), record);
    else await assert.rejects(runOnce(refreshed, d.deps), (e: unknown) => e instanceof ReceiptError && e.code === "claimed");
    assert.equal(d.cluster.calls.length, 0, "a refresh preserves the receipt's outcome");
  }
});

test("keyed intranet requests require a usable identity and distinguish full issuer and subject strings", async () => {
  for (const field of ["iss", "sub"]) {
    for (const value of [undefined, null, "", 17, ["user"], { id: "user" }]) {
      const { spec } = receipt(mint("missing-principal", START / 1000 + 3600, { [field]: value }));
      const d = deps();
      await assert.rejects(runOnce(spec, d.deps), /intranet endpoint wiki needs non-empty JWT iss and sub strings for a keyed run/);
      assert.equal(d.cluster.calls.length, 0);
      assert.equal(readReceipt(spec.out).state, "unclaimed");
    }
    // These are distinct opaque strings even though the record's printable-ASCII filter omits them.
    const { spec } = receipt(mint("opaque-principal", START / 1000 + 3600, { [field]: `${"u".repeat(257)}é` }));
    const other = { ...spec, intranet: asUser(mint("opaque-principal-2", START / 1000 + 1800, { [field]: `${"u".repeat(257)}ñ` })) };
    assert.notEqual(requestDigest(spec), requestDigest(other));
  }
});

test("the claim is synced before the cluster or the gateway is touched; a token refused before the claim leaves the key free", async () => {
  const { root, spec } = receipt(mint("j-1"));
  // An expired token is refused before anything is claimed or created, so the caller can retry the key with a good one.
  const refused = deps();
  await assert.rejects(runOnce({ ...spec, intranet: asUser(mint("j-0", START / 1000 - 5)) }, refused.deps), /wiki has expired/);
  assert.equal(refused.cluster.calls.length, 0);
  assert.equal(readReceipt(receiptDir(root, KEY)).state, "unclaimed");
  const d = deps();
  const seen: boolean[] = [];
  const admitted = gateway.calls.length;
  const real = { openSync: fs.openSync, fsyncSync: fs.fsyncSync };
  const opened = new Map<number, string>();
  const synced: string[] = [];
  Object.assign(fs, {
    openSync: (file: fs.PathLike, ...args: unknown[]) => {
      const fd = (real.openSync as (...args: unknown[]) => number)(file, ...args);
      opened.set(fd, String(file));
      return fd;
    },
    fsyncSync: (fd: number) => {
      real.fsyncSync(fd);
      synced.push(opened.get(fd) ?? "?");
    },
  });
  syncBuiltinESMExports();
  try {
    const record = await runOnce(spec, {
      ...d.deps,
      kubectl: (args, options) => {
        assert.ok(synced.includes(path.join(spec.out, "claim.json.partial")), "claim contents synced before any kubectl call");
        assert.ok(synced.includes(root) && synced.includes(spec.out), "receipt and claim names synced before any kubectl call");
        if (!seen.length) assert.equal(gateway.calls.length, admitted, "nothing sent to the gateway before the first kubectl call");
        seen.push(fs.existsSync(path.join(spec.out, "claim.json")) && !fs.existsSync(path.join(spec.out, "record.json")));
        return d.cluster.kubectl(args, options);
      },
    });
    assert.equal(record.run.complete, true, record.run.error ?? "");
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  assert.ok(seen.length && seen.every(Boolean), "the claim, and no record yet, for every kubectl call");
});

test("status lists a claimed run's objects left, never a token; reconcile deletes them", async () => {
  const token = mint("j-1");
  const { root } = receipt(token);
  const deadline = START + 30 * 60_000;
  const claim: Claim = { schema: "blacksand.claim/1", key: KEY, request_sha256: "0".repeat(64), run_id: "aaaaaaaaaaaa", claimed_at: new Date(START).toISOString(), deadline: new Date(deadline).toISOString(), gateway: { issuer: "lab", run: "lab-1.aa", session: "lab-saa" } };
  assert.equal(takeClaim(receiptDir(root, KEY), claim), true);
  const live = sandboxObjects({ names: runNames("aaaaaaaaaaaa"), image: AGENT_IMAGE, toolsImage: null, tripwire: { image: TRIPWIRE_IMAGE, canary: { host: "10.43.0.10", port: 53 } }, gateway: { name: "gateway.blacksand.example", ip: GATEWAY_IP }, inputs: {}, files: {}, env: {}, deadlineSeconds: 600, shutdownTime: claim.deadline, deadline: deadline / 1000 }) as Any[];
  const cluster = fakeCluster("", WORKSPACE, {}, live);
  const before = await receiptStatus(root, KEY, cluster.kubectl, deadline + 1000);
  assert.equal(before.state, "claimed");
  assert.deepEqual(before.authority?.objects?.sort(), [`${NS.runs}/ConfigMap/saaaaaaaaaaaa`, `${NS.runs}/Pod/saaaaaaaaaaaa`, `${NS.runs}/Sandbox/saaaaaaaaaaaa`]);
  assert.deepEqual(before.claim?.gateway, { issuer: "lab", run: "lab-1.aa", session: "lab-saa" });
  assert.ok(!JSON.stringify(before).includes(token));
  assert.deepEqual((await reconcile(cluster.kubectl, deadline + 1000)).deleted, ["aaaaaaaaaaaa"]);
  assert.deepEqual((await receiptStatus(root, KEY, cluster.kubectl, deadline + 1000)).authority?.objects, []);
});

test("the CLI gives the command adapter --intranet-token like any adapter", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-as-user-cli-"));
  fs.writeFileSync(path.join(dir, "token"), `${mint("j-1")}\n`);
  const settings = ["--issuer", "lab", "--issuer-prefix", "lab-", "--audience", "a", "--signing-key-file", "/k", "--control-bearer-file", "/b", "--control", "unix:/s", "--trusted-roots", "/c", "--gateway-name", "g.example", "--data-port", "8080", "--connect-port", "3128", "--control-port", "9443", "--release", "/r.json"];
  const parsed = runSpec(["--agent", "command", "--argv", '["python3","-I","inputs/a.py"]', "--intranet-token", `wiki=${path.join(dir, "token")}`, "--key", "k", "--receipts", dir, ...settings], {}, () => ({ gatewayImage: `r.example/g@sha256:${"a".repeat(64)}`, policySha256: "b".repeat(64), caSha256: "c".repeat(64), clients: {}, operations: {}, sha256: "d".repeat(64), commit: null })) as RunSpec;
  assert.ok(!("error" in parsed), JSON.stringify(parsed));
  assert.deepEqual([parsed.agent, [...(parsed.intranet?.keys() ?? [])]], ["command", ["wiki"]]);
});
