// The command adapter acting as the user, under a caller's key: the two
// features together. The user's token reaches the proxy's Secret alone, never
// the command's argv or input files, the claim, the record, the logs or what
// the request digest covers. The claim is on disk before that Secret exists,
// teardown and reconcile delete it, and status lists it among a claimed run's
// objects left.

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { runSpec } from "../src/command.ts";
import { NS, proxyObjects, runNames, sandboxObjects } from "../src/manifests.ts";
import { parseIntranet, type IntranetSpec } from "../src/policy.ts";
import { provisionReceipts, readReceipt, ReceiptError, receiptDir, receiptStatus, takeClaim, type Claim } from "../src/receipt.ts";
import { hostBundle, reconcile, requestDigest, runOnce, type RunDeps, type RunSpec } from "../src/run.ts";
import { AGENT_IMAGE, PROXY_IMAGE, commandSpec, fakeCluster, workspaceTar, type Call } from "./fake-cluster.ts";

type Any = Record<string, any>;

const START = Date.parse("2026-11-01T00:00:00Z");
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** The user's token as the desktop mints one for each attempt: the same audience, its own id and signature. */
const mint = (jti: string, exp = START / 1000 + 3600, principal: Record<string, unknown> = {}) => `${b64({ alg: "RS256" })}.${b64({ iss: "https://idp.example", sub: "user@example.internal", aud: "api://wiki", exp, jti, ...principal })}.${Buffer.from(`signature-of-${jti}`).toString("base64url")}`;
const CA = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n";
/** The wiki endpoint as the policy file names it; `change` alters what the caller asks for. */
const endpoints = (change: Record<string, unknown> = {}): IntranetSpec[] =>
  parseIntranet(JSON.stringify({ endpoints: [{ name: "wiki", url: "https://wiki.example.internal", audience: "api://wiki", operations: [{ id: "page.get", method: "GET", path: "/pages/*" }], ...change }] }), () => CA);
const asUser = (token: string, list = endpoints()) => ({ endpoints: list, tokens: new Map(list.map((e) => [e.name, token])) });
const WORKSPACE = workspaceTar({ "out/page.json": "{}\n" });
const KEY = "attempt/case-7/as-user";

function receipt(token: string) {
  const root = provisionReceipts(fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-as-user-")));
  return { root, spec: commandSpec(receiptDir(root, KEY), { key: KEY, intranet: asUser(token) }) };
}

function deps(cluster = fakeCluster("", WORKSPACE)) {
  const progress: string[] = [];
  let time = START;
  let hex = 0;
  const d: RunDeps = { kubectl: cluster.kubectl, now: () => (time += 1000), randomHex: (bytes) => (hex++ ? "f".repeat(bytes * 2) : "abcdef012345"), bundle: hostBundle, progress: (t) => progress.push(t), sleep: async () => {} };
  return { cluster, progress, deps: d };
}

const created = (calls: Call[]): Any[] => calls.filter((c) => c.args[0] === "create").flatMap((c) => (JSON.parse(c.stdin) as { items: Any[] }).items);
/** Every file the runner wrote under a directory, at any depth. */
const written = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

test("a command can act as the user: the token reaches the proxy's Secret alone, on stdin; never the argv, the inputs, the claim, the record or the logs", async () => {
  const token = mint("j-1");
  const { spec } = receipt(token);
  const { cluster, progress, deps: d } = deps();
  const record = await runOnce(spec, d);
  assert.equal(record.run.complete, true, record.run.error ?? "");
  assert.deepEqual(record.delegation, [{ endpoint: "wiki", audience: "api://wiki", sub: "user@example.internal", iss: "https://idp.example", jti: "j-1", exp: "2026-11-01T01:00:00.000Z" }]);
  const items = created(cluster.calls);
  // One Secret, the user's, in the egress namespace, and only the proxy's Pod mounts it.
  assert.deepEqual(items.filter((o) => o.kind === "Secret").map((o) => [o.metadata.namespace, o.metadata.name, o.stringData]), [[NS.egress, "pabcdef012345", { wiki: token }]]);
  assert.deepEqual(items.filter((o) => JSON.stringify(o).includes('"secretName":"pabcdef012345"')).map((o) => `${o.metadata.namespace}/${o.kind}`), [`${NS.egress}/Pod`]);
  assert.ok(!JSON.stringify(items.filter((o) => o.kind !== "Secret")).includes(token), "in no other object: not the argv files, the input files or the sandbox's spec");
  assert.ok(cluster.calls.every((c) => !c.args.some((a) => a.includes(token))), "never in kubectl's argv");
  // The command learns where to call and what it may call, and nothing secret; its argv and input files are its own.
  const inputs = items.find((o) => o.kind === "ConfigMap" && o.metadata.namespace === NS.runs);
  assert.deepEqual(Object.keys(inputs?.data ?? {}).sort(), ["agent.sh", "argc", "argv.0", "argv.1", "argv.2", "intranet.json", "steps.sh"]);
  assert.deepEqual(Object.values(inputs?.binaryData ?? {}).map((data) => Buffer.from(String(data), "base64").toString("latin1")).sort(), [...Object.values(spec.command?.inputs ?? {})].map((data) => data.toString("latin1")).sort());
  assert.deepEqual(JSON.parse(inputs?.data["intranet.json"]), { url: "http://10.247.1.9:8080/intranet", endpoints: [{ name: "wiki", operations: [{ id: "page.get", method: "GET", path: "/pages/*", query: false }] }] });
  const sandbox = items.find((o) => o.kind === "Sandbox");
  const env = Object.fromEntries((sandbox?.spec.podTemplate.spec.containers[0].env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
  assert.equal(env.BLACKSAND_INTRANET_URL, "http://10.247.1.9:8080/intranet");
  assert.equal(env.BLACKSAND_MODEL_URL, undefined, "and no model route");
  // Deleted at teardown, by its UID, with the rest of the run.
  assert.ok(cluster.calls.some((c) => c.args[0] === "delete" && c.args.includes(`/api/v1/namespaces/${NS.egress}/secrets/pabcdef012345`)));
  assert.equal(record.cleanup.status, "verified-absent");
  assert.ok(!cluster.objects.some((o) => o.kind === "Secret"));
  // Nothing the runner wrote or said holds the token or its signature: the claim, the record, the command's files, its progress.
  const signature = token.split(".")[2] ?? "-";
  const paths = written(spec.out);
  for (const name of ["claim.json", "record.json", path.join("files", "out", "page.json")]) assert.ok(paths.includes(path.join(spec.out, name)), name);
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
  // What the caller asked for counts: each endpoint's audience, origin, CA and operations, and whether it acts as the user at all.
  for (const change of [{ name: "docs" }, { audience: "api://wiki-2" }, { url: "https://wiki-2.example.internal" }, { url: "https://wiki.example.internal/base" }, { ca_file: "ca.pem" }, { operations: [{ id: "page.get", method: "GET", path: "/pages/**" }] }]) {
    assert.notEqual(requestDigest({ ...spec, intranet: asUser(mint("j-1"), endpoints(change)) }), requestDigest(spec), JSON.stringify(change));
  }
  const { intranet: _, ...alone } = spec;
  assert.notEqual(requestDigest(alone), requestDigest(spec), "acting as the user, or not");

  const first = deps();
  const record = await runOnce(spec, first.deps);
  assert.equal(record.run.complete, true, record.run.error ?? "");
  const claim = JSON.parse(fs.readFileSync(path.join(spec.out, "claim.json"), "utf8")) as Claim;
  assert.equal(claim.request_sha256, record.run.request_sha256);
  const again = deps();
  assert.deepEqual(await runOnce(retry, again.deps), record);
  assert.equal(again.cluster.calls.length, 0, "not launched again");
  const changed = deps();
  await assert.rejects(runOnce({ ...retry, intranet: asUser(mint("j-3"), endpoints({ operations: [{ id: "page.put", method: "PUT", path: "/pages/*" }] })) }, changed.deps), (e: unknown) => e instanceof ReceiptError && e.code === "request-changed");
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

test("the claim is synced before the cluster is touched, the user's Secret included; a token refused before the claim leaves the key free", async () => {
  const { root, spec } = receipt(mint("j-1"));
  // An expired token is refused before anything is claimed or created, so the caller can retry the key with a good one.
  const refused = deps();
  await assert.rejects(runOnce({ ...spec, intranet: asUser(mint("j-0", START / 1000 - 5)) }, refused.deps), /wiki has expired/);
  assert.equal(refused.cluster.calls.length, 0);
  assert.equal(readReceipt(receiptDir(root, KEY)).state, "unclaimed");
  const d = deps();
  const seen: { claim: boolean; secret: boolean }[] = [];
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
        seen.push({ claim: fs.existsSync(path.join(spec.out, "claim.json")) && !fs.existsSync(path.join(spec.out, "record.json")), secret: args[0] === "create" && String(options?.stdin ?? "").includes('"kind":"Secret"') });
        return d.cluster.kubectl(args, options);
      },
    });
    assert.equal(record.run.complete, true, record.run.error ?? "");
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  assert.ok(seen.length && seen.every((s) => s.claim), "the claim, and no record yet, for every kubectl call");
  assert.equal(seen.filter((s) => s.secret).length, 1, "the one that made the Secret among them");
});

test("a command's Secret is deleted after a partial create or a failed proxy start, before any sandbox exists; its receipt never holds the token", async () => {
  for (const failAt of ["secret", "owner", "pod"]) {
    const token = mint(`failure-${failAt}`);
    const { spec } = receipt(token);
    const d = deps();
    let creates = 0;
    const record = await runOnce(spec, {
      ...d.deps,
      kubectl: async (args, options) => {
        const answer = await d.cluster.kubectl(args, options);
        if (args[0] === "create") creates++;
        if ((failAt === "secret" && args[0] === "create" && creates === 1) ||
            (failAt === "owner" && args[0] === "get" && args[1] === "configmap") ||
            (failAt === "pod" && args[0] === "create" && creates === 2)) {
          return { ...answer, status: 1, stderr: `invalid value ${token}` };
        }
        return answer;
      },
    });
    assert.equal(record.run.status, "failed", failAt);
    assert.match(record.run.error ?? "", /invalid value \[token\]/);
    assert.ok(created(d.cluster.calls).some((o) => o.kind === "Secret"), failAt);
    assert.ok(!created(d.cluster.calls).some((o) => o.kind === "Sandbox"), failAt);
    assert.ok(d.cluster.calls.some((c) => c.args[0] === "delete" && c.args.includes(`/api/v1/namespaces/${NS.egress}/secrets/pabcdef012345`)), failAt);
    assert.equal(record.cleanup.status, "verified-absent", failAt);
    assert.deepEqual(d.cluster.objects, [], failAt);
    assert.deepEqual(readReceipt(spec.out).record, record);
    for (const file of written(spec.out)) assert.ok(!fs.readFileSync(file, "latin1").includes(token), file);
    assert.ok(!d.progress.join("\n").includes(token), failAt);
  }
});

test("status lists a claimed run's intranet Secret among its objects left, never the token; reconcile deletes it with the rest", async () => {
  const token = mint("j-1");
  const { root } = receipt(token);
  const deadline = START + 30 * 60_000;
  const claim: Claim = { schema: "blacksand.claim/1", key: KEY, request_sha256: "0".repeat(64), run_id: "aaaaaaaaaaaa", claimed_at: new Date(START).toISOString(), deadline: new Date(deadline).toISOString() };
  assert.equal(takeClaim(receiptDir(root, KEY), claim), true);
  const names = runNames("aaaaaaaaaaaa");
  const live = [
    ...proxyObjects({ names, image: PROXY_IMAGE, files: { "proxy.ts": "", "config.json": "{}" }, route: null, tokens: { wiki: token }, deadlineSeconds: 600, deadline: deadline / 1000 }),
    ...sandboxObjects({ names, image: AGENT_IMAGE, toolsImage: null, tripwire: { image: PROXY_IMAGE, canary: { host: "10.43.0.10", port: 53 } }, inputs: {}, files: {}, env: {}, deadlineSeconds: 600, shutdownTime: claim.deadline, deadline: deadline / 1000 }),
  ] as Any[];
  const cluster = fakeCluster("", WORKSPACE, {}, live);
  const before = await receiptStatus(root, KEY, cluster.kubectl, deadline + 1000);
  assert.equal(before.state, "claimed");
  assert.ok(before.authority?.objects?.includes(`${NS.egress}/Secret/paaaaaaaaaaaa`), JSON.stringify(before.authority?.objects));
  assert.ok(!JSON.stringify(before).includes(token));
  assert.deepEqual((await reconcile(cluster.kubectl, deadline + 1000)).deleted, ["aaaaaaaaaaaa"]);
  assert.deepEqual((await receiptStatus(root, KEY, cluster.kubectl, deadline + 1000)).authority?.objects, []);
});

test("the CLI gives the command adapter --intranet and --intranet-token like any adapter", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-as-user-cli-"));
  fs.writeFileSync(path.join(dir, "intranet.json"), JSON.stringify({ endpoints: [{ name: "wiki", url: "https://wiki.example.internal", audience: "api://wiki", operations: [{ id: "page.get", method: "GET", path: "/pages/*" }] }] }));
  fs.writeFileSync(path.join(dir, "token"), `${mint("j-1")}\n`);
  const parsed = runSpec(["--agent", "command", "--argv", '["python3","-I","inputs/a.py"]', "--intranet", path.join(dir, "intranet.json"), "--intranet-token", `wiki=${path.join(dir, "token")}`, "--key", "k", "--receipts", dir]) as RunSpec;
  assert.ok(!("error" in parsed), JSON.stringify(parsed));
  assert.deepEqual([parsed.agent, parsed.intranet?.endpoints.map((e) => e.name), [...(parsed.intranet?.tokens.keys() ?? [])]], ["command", ["wiki"], ["wiki"]]);
});
