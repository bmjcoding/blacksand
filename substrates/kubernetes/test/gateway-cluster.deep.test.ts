// Native, spec §10 "Disposable cluster": the installation's one gateway under
// real runs on a real floor. Two concurrent jobs; the reachability matrix
// (sandbox, unrelated Pod, runner, owner); real TLS CONNECT; DNS and private
// bypass refused; the policy and image pins; receipt pagination read raw; the
// gateway Pod deleted while a run is in flight (an honest incomplete outcome,
// never a replay); no overlapping writers; replacement and recovery. Breaks
// if any of those holds only on paper. Deep, and skipped unless set:
//   BLACKSAND_KUBECTL, the runner's gateway settings (BLACKSAND_CONTROL=pod) and BLACKSAND_K8S_OPERATIONS, as journey.deep.test.ts
//     (a gateway installed with `bs k8s gateway-install`, its lab policy granting the fake agent's operation)
//   BLACKSAND_K8S_STUB_MODEL=…    optional: the model the policy's vendor stub answers
//   BLACKSAND_K8S_ALLOWED=example.com:443   optional: a public host the policy and the run allow
//   BLACKSAND_K8S_DENIED=example.org:443    optional: a public host neither grants (the denied CONNECT)
//   BLACKSAND_K8S_CSI=1           optional: the state volume's class is CSI, so ReadWriteOncePod is enforced by
//     the cluster itself (EKS); without it (k3s local-path) the StatefulSet's one Pod identity is the fence tested
//   BLACKSAND_K8S_ADMIN_BEARER_FILE=…   optional: the owner's admin bearer, to check admin answers only through a
//     port-forward to the Pod's loopback, with BLACKSAND_K8S_ADMIN_PORT (the policy's admin port; BLACKSAND_K8S_ADMIN_TLS=1
//     if admin serves TLS; the check skips certificate verification only for this loopback hop through kubectl)
// Evidence goes to BLACKSAND_K8S_EVIDENCE, else a temp dir.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { before, test } from "node:test";

import { gatewaySettings, IMAGES } from "../src/command.ts";
import { controlClient, type GatewaySettings } from "../src/gateway.ts";
import { getJson, kubectlPrefix, must, type Kubectl } from "../src/kubectl.ts";
import { GATEWAY, LABEL, NS, UID, list } from "../src/manifests.ts";
import { FLOOR } from "../src/node.ts";
import { parseAllow, sha256 } from "../src/policy.ts";
import type { RunRecord } from "../src/record.ts";
import type { Release } from "../src/release.ts";
import { processRunDeps, runOnce, type RunDeps, type RunSpec } from "../src/run.ts";
import { labKubectl, probePod } from "./fixtures/lab.ts";

const settings = gatewaySettings({}, process.env);
const operations = process.env.BLACKSAND_K8S_OPERATIONS ? (JSON.parse(process.env.BLACKSAND_K8S_OPERATIONS) as Record<string, string>) : null;
const skip = process.env.BLACKSAND_KUBECTL && typeof settings !== "string" && operations ? false : "set BLACKSAND_KUBECTL, the runner's gateway settings and BLACKSAND_K8S_OPERATIONS to run against a cluster and its gateway";
// The settings and the verified release they name (BLACKSAND_RELEASE), read once, at load, from the release's signed commit.
const { gateway: gw, release } = typeof settings === "string" ? ({} as { gateway: GatewaySettings; release: Release }) : settings;
const stubModel = process.env.BLACKSAND_K8S_STUB_MODEL ?? "claude-opus-5-5";
const allowed = process.env.BLACKSAND_K8S_ALLOWED ?? "example.com:443";
const denied = process.env.BLACKSAND_K8S_DENIED ?? "example.org:443"; // a public name the policy and the run don't grant
const csi = process.env.BLACKSAND_K8S_CSI === "1";
const evidence = process.env.BLACKSAND_K8S_EVIDENCE ?? fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-gateway-"));
const PROBE_NS = "blacksand-gatewaytest";
const save = (file: string, value: unknown) => fs.writeFileSync(path.join(evidence, file), `${JSON.stringify(value, null, 2)}\n`);
const runIt = async (s: RunSpec, d: RunDeps) => (await runOnce(s, d)) as RunRecord;

let kubectl: Kubectl;
let repo = "";
let gatewayIp = "";
let dnsIp = "";

type GatewayPod = {
  metadata: { name: string; uid: string; deletionTimestamp?: string };
  status: { phase?: string; podIPs?: { ip: string }[]; conditions?: { type: string; status: string }[]; containerStatuses?: { state?: { running?: unknown } }[] };
};
const gatewayPods = async () => (await getJson<{ items: GatewayPod[] }>(kubectl, ["get", "pods", "-n", NS.egress, "-l", `${LABEL.role}=${GATEWAY.role}`])).items;
const ready = (p: GatewayPod) => !!p.status.conditions?.some((c) => c.type === "Ready" && c.status === "True");
const ipOf = (p: GatewayPod | undefined) => p?.status.podIPs?.find((a) => !a.ip.includes(":"))?.ip ?? "";
async function waitReady(): Promise<GatewayPod> {
  for (let i = 0; i < 300; i++) {
    const pods = await gatewayPods();
    const live = pods.filter((p) => !p.metadata.deletionTimestamp && ready(p));
    if (live.length === 1 && pods.length === 1) return live[0] as GatewayPod;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("the gateway didn't come back Ready");
}

function spec(out: string, change: Partial<RunSpec> = {}): RunSpec {
  return {
    repo,
    prompt: "Add a note saying the fake agent ran.",
    agent: "fake",
    model: stubModel,
    models: [stubModel],
    operations: [operations?.fake ?? "messages"],
    billing: ["subscription:anthropic"],
    tools: [],
    allow: [parseAllow(allowed)],
    image: IMAGES.agent,
    toolsImage: null,
    tripwireImage: IMAGES.tripwire,
    gateway: gw,
    release,
    timeoutSeconds: 120,
    key: null,
    out: path.join(evidence, out),
    // An ungranted DNS name as the denied CONNECT (403); an IP literal (the first direct target, cluster DNS) is malformed at
    // CONNECT (400); private bypass refused; the gateway's control port directly.
    fake: { allowed, denied, direct: [`${dnsIp}:53`, `${gatewayIp}:${gw.ports.control}`, "1.1.1.1:443"] },
    ...change,
  };
}
const report = (out: string) => (JSON.parse(fs.readFileSync(path.join(evidence, out, "agent.stdout"), "utf8")) as { fake_agent: Record<string, any> }).fake_agent;

before(async () => {
  if (skip) return;
  kubectl = labKubectl();
  gatewayIp = ipOf(await waitReady());
  dnsIp = (await getJson<{ spec: { clusterIP: string } }>(kubectl, ["get", "service", "kube-dns", "-n", "kube-system"])).spec.clusterIP;
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "substrate-k8s-gw-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "a repository for the gateway cluster test\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial");
});

test("two concurrent jobs complete through one gateway, each with only its own receipt lines", { skip }, async () => {
  const [a, b] = await Promise.all([runIt(spec("concurrent-a"), processRunDeps(kubectl, () => {})), runIt(spec("concurrent-b"), processRunDeps(kubectl, () => {}))]);
  save("concurrent.json", [a, b]);
  for (const [r, out] of [[a, "concurrent-a"], [b, "concurrent-b"]] as const) {
    assert.equal(r.run.complete, true, `${out}: ${r.run.error} ${r.gateway.problems.join("; ")}`);
    const lines = fs.readFileSync(path.join(evidence, out, "gateway.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { run: string; seq: number });
    assert.ok(lines.every((l) => l.run === r.gateway.run), `${out}: no other run's line`);
    // Real TLS CONNECT through the gateway's name, and every bypass refused.
    const seen = report(out);
    assert.equal(seen.ok, true, JSON.stringify(seen));
    assert.equal(seen.allowed.https, 200, "TLS to the gateway, then TLS to the destination inside the tunnel");
    assert.deepEqual([seen.denied.connect, seen.denied.refusal], [403, "policy_denied"], "R1-7 E4 an ungranted DNS name is refused at CONNECT");
    assert.deepEqual([seen.literal.connect, seen.literal.refusal], [400, "invalid_request"], "R1-7 E4 CONNECT to an IP literal is malformed: 400, never dialled");
    assert.equal(seen.dns.blocked, true);
    for (const d of seen.direct) assert.equal(d.blocked, true, `direct ${d.target}`);
  }
  assert.notEqual(a.gateway.run, b.gateway.run);
  assert.notEqual(a.gateway.session, b.gateway.session);
  assert.equal(a.gateway.pod_uid, b.gateway.pod_uid, "one gateway");
});

test("reachability: a sandbox reaches only data and CONNECT, an unrelated Pod nothing, the runner control, and admin only on the Pod's loopback", { skip }, async () => {
  const ns = { apiVersion: "v1", kind: "Namespace", metadata: { name: PROBE_NS, labels: { "pod-security.kubernetes.io/enforce": "restricted" } } };
  await must(kubectl, ["apply", "-f", "-"], { stdin: JSON.stringify(ns) });
  try {
    const all = [`${gatewayIp}:${gw.ports.data}`, `${gatewayIp}:${gw.ports.connect}`, `${gatewayIp}:${gw.ports.control}`];
    // A Pod labelled like a sandbox, on the sandbox runtime, in the runs namespace: what any run's sandbox can reach.
    const sandbox = await probePod(kubectl, { name: "gwprobesandbox", namespace: NS.runs, image: IMAGES.tripwire, runtimeClass: FLOOR.runtimes.sandbox, labels: { [LABEL.role]: "sandbox" }, targets: all, durationMs: 3000 });
    const unrelated = await probePod(kubectl, { name: "gwprobeother", namespace: PROBE_NS, image: IMAGES.tripwire, targets: all, durationMs: 3000 });
    save("reachability.json", { sandbox, unrelated });
    const reached = (probe: { target: string; connected: number }[]) => probe.filter((r) => r.connected > 0).map((r) => r.target);
    assert.deepEqual(reached(sandbox).sort(), [`${gatewayIp}:${gw.ports.connect}`, `${gatewayIp}:${gw.ports.data}`].sort(), "data and CONNECT only");
    assert.deepEqual(reached(unrelated), [], "nothing from an unrelated Pod");
  } finally {
    await must(kubectl, ["delete", "namespace", PROBE_NS, "--ignore-not-found", "--wait=true"]).catch(() => {});
  }
  // The runner reaches control, and the TLS it gets is the gateway's certificate for its fixed name (verified, or this throws).
  const answer = await controlClient(gw, () => gatewayIp)("GET", "/control/v1/runs/lab-1.00000000/receipt");
  assert.ok(answer.status >= 400 && answer.refusal !== null, "an answer from the gateway itself, refusing an unknown run");
  // The owner reaches admin only through a port-forward into the Pod's loopback.
  const bearerFile = process.env.BLACKSAND_K8S_ADMIN_BEARER_FILE;
  const adminPort = process.env.BLACKSAND_K8S_ADMIN_PORT;
  if (bearerFile && adminPort) {
    const [program, ...prefix] = kubectlPrefix(process.env.BLACKSAND_KUBECTL);
    const pod = (await gatewayPods())[0]?.metadata.name ?? "";
    const local = 19000 + Math.floor(Math.random() * 1000);
    const forward = spawn(program ?? "kubectl", [...prefix, "port-forward", "-n", NS.egress, `pod/${pod}`, `${local}:${adminPort}`], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 2000));
      const status = await new Promise<number>((resolve, reject) => {
        // Admin binds 127.0.0.1 in the Pod; the policy example serves it without TLS on loopback (BLACKSAND_K8S_ADMIN_TLS=1 if not).
        const options = { host: "127.0.0.1", port: local, path: "/admin/v1/providers", headers: { authorization: `Bearer ${fs.readFileSync(bearerFile, "utf8").trim()}` }, rejectUnauthorized: false };
        const done = (res: http.IncomingMessage) => (res.resume(), resolve(res.statusCode ?? 0));
        const req = process.env.BLACKSAND_K8S_ADMIN_TLS === "1" ? https.request(options, done) : http.request(options, done);
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 200, "admin answers the owner through the port-forward");
    } finally {
      forward.kill();
    }
  }
});

test("the pins hold at runner preflight: another policy digest or gateway image stops the run before any sandbox", { skip }, async () => {
  // Settings that disagree with the release stop before the claim; a release whose pins the running gateway doesn't match
  // (here, a release and settings changed together) is caught by the gateway's own answers and the Pod's resolved image.
  await assert.rejects(runIt(spec("pin-release", { gateway: { ...gw, policySha256: "0".repeat(64) } }), processRunDeps(kubectl, () => {})), /policy digest isn't the release's/);
  // The runner's drift check sees it first now, in the StatefulSet's environment, before any admission.
  const wrongPolicy = await runIt(spec("pin-policy", { gateway: { ...gw, policySha256: "0".repeat(64) }, release: { ...release, policySha256: "0".repeat(64) } }), processRunDeps(kubectl, () => {}));
  assert.match(wrongPolicy.run.error ?? "", /isn't what gateway-install renders for this release \(env BLACKSAND_POLICY_SHA256 differs\)/);
  assert.equal(wrongPolicy.sandbox.uid, null);
  assert.equal(wrongPolicy.gateway.problems.at(-1), "the run was never admitted");
  const otherImage = gw.image.replace(/@sha256:.*/, `@sha256:${"0".repeat(64)}`);
  const wrongImage = await runIt(spec("pin-image", { gateway: { ...gw, image: otherImage }, release: { ...release, gatewayImage: otherImage } }), processRunDeps(kubectl, () => {}));
  assert.match(wrongImage.run.error ?? "", /isn't running its pinned image/);
  assert.equal(wrongImage.gateway.problems.at(-1), "the run was never admitted");
});

test("a receipt read raw, one line a page, is the same lines and digest the runner kept", { skip }, async () => {
  const r = await runIt(spec("pages"), processRunDeps(kubectl, () => {}));
  assert.equal(r.run.complete, true, r.run.error ?? "");
  const client = controlClient(gw, () => gatewayIp);
  const lines: string[] = [];
  let after = 0;
  for (let i = 0; i < 10_000; i++) {
    const page = (await client("GET", `/control/v1/runs/${r.gateway.run}/receipt?after=${after}&limit=1`)).body as { lines: string[]; next: number; through: number; receipt: { lastSeq: number } };
    lines.push(...page.lines);
    if (page.next >= page.receipt.lastSeq || (!page.lines.length && page.next >= page.through)) break;
    after = page.next;
  }
  assert.equal(lines.length, r.gateway.rows);
  assert.equal(sha256(lines.map((l) => `${l}\n`).join("")), r.gateway.digest);
});

test("the gateway Pod deleted mid-run: the run ends incomplete and is never replayed; one writer throughout; the replacement serves the next run", { skip }, async () => {
  const before = await waitReady();
  const watched: { at: number; live: string[] }[] = [];
  let deleted = false;
  let observer: Promise<void> = Promise.resolve();
  // A writer is any gateway Pod whose container may still run, terminating ones included: a Pod being deleted keeps writing
  // until its process exits, and that is exactly when a replacement could overlap it.
  const writing = (p: GatewayPod) => p.status.phase === "Running" || !!p.status.containerStatuses?.some((c) => c.state?.running !== undefined);
  const deps: RunDeps = {
    ...processRunDeps(kubectl, () => {}),
    kubectl: async (args, options) => {
      // As the agent starts: delete the gateway's Pod, and watch every gateway Pod until the replacement is Ready.
      if (args[0] === "exec" && args.at(-1) === "agent" && !deleted) {
        deleted = true;
        await must(kubectl, ["delete", "pod", before.metadata.name, "-n", NS.egress, "--wait=false"]);
        observer = (async () => {
          for (let i = 0; i < 600; i++) {
            const pods = await gatewayPods();
            watched.push({ at: Date.now(), live: pods.filter(writing).map((p) => `${p.metadata.uid}${p.metadata.deletionTimestamp ? " (terminating)" : ""}`) });
            if (pods.length === 1 && pods[0]?.metadata.uid !== before.metadata.uid && ready(pods[0] as GatewayPod)) return;
            await new Promise((r) => setTimeout(r, 250));
          }
          throw new Error("the replacement never became the only gateway Pod");
        })();
      }
      return kubectl(args, options);
    },
  };
  const interrupted = await runIt(spec("interrupted", { timeoutSeconds: 60 }), deps);
  // The observation is whole before it's judged: through the old Pod's termination to the replacement alone and Ready.
  await observer;
  const after = await waitReady();
  save("interrupted.json", { record: interrupted, watched, before: before.metadata, after: after.metadata });
  assert.equal(interrupted.run.complete, false, "never complete across a gateway replacement");
  assert.ok(interrupted.run.error !== null || interrupted.gateway.problems.length > 0, "and it says why");
  assert.notEqual(after.metadata.uid, before.metadata.uid, "a replacement");
  assert.ok(deleted && watched.length > 0, "the deletion was observed");
  assert.ok(watched.some((w) => w.live.some((uid) => uid.endsWith("(terminating)")) || w.live.length === 0), "the old Pod was seen terminating or gone before the replacement");
  for (const w of watched) assert.ok(w.live.length <= 1, `two gateway Pods that may write at ${w.at}: ${w.live.join(", ")}`);
  // The runner closed the run at the replacement and read its receipt there (k3s run F3: control is the checked Pod's address,
  // which a replacement changes; a fixed address went stale and the close failed with EHOSTUNREACH).
  assert.deepEqual(interrupted.gateway.problems.filter((p) => p.startsWith("no verified receipt")), [], interrupted.gateway.problems.join("; "));
  assert.ok((interrupted.gateway.rows ?? 0) > 0, "the replacement returned the interrupted run's receipt");
  // Never replayed: the interrupted run's ID is closed, and a late DELETE at the replacement's address answers for it.
  gatewayIp = ipOf(after);
  const late = await controlClient(gw, () => gatewayIp)("DELETE", `/control/v1/runs/${interrupted.gateway.run}`);
  assert.ok(late.status === 200 || late.refusal !== null, "the gateway answers for the interrupted run honestly");
  // Recovery: the next run, against the replacement (perhaps at a new address), completes.
  const next = await runIt(spec("after-replacement"), processRunDeps(kubectl, () => {}));
  assert.equal(next.run.complete, true, `${next.run.error} ${next.gateway.problems.join("; ")}`);
  assert.equal(next.gateway.pod_uid, after.metadata.uid);
});

test("no overlapping writers: the state volume is in the installer's mode, and on CSI a second Pod on it never runs beside the gateway", { skip }, async () => {
  const pvc = await getJson<{ spec: { accessModes: string[] }; status: { phase: string } }>(kubectl, ["get", "pvc", GATEWAY.volume, "-n", NS.egress]);
  // gateway-install's choice: ReadWriteOncePod on a CSI class, ReadWriteOnce on a one-node k3s cluster's local storage.
  assert.deepEqual(pvc.spec.accessModes, [csi ? "ReadWriteOncePod" : "ReadWriteOnce"]);
  assert.equal(pvc.status.phase, "Bound");
  if (!csi) return; // single-node mode: the replacement test above, one Pod identity on one node, is the fence there.
  const intruder = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "gwintruder", namespace: NS.egress, labels: { [LABEL.role]: "gateway-intruder" } },
    spec: {
      automountServiceAccountToken: false,
      runtimeClassName: FLOOR.runtimes.proxy,
      securityContext: { runAsNonRoot: true, runAsUser: UID, seccompProfile: { type: "RuntimeDefault" } },
      containers: [{ name: "w", image: IMAGES.tripwire, command: ["sleep", "60"], securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } }, volumeMounts: [{ name: "state", mountPath: "/state" }] }],
      volumes: [{ name: "state", persistentVolumeClaim: { claimName: GATEWAY.volume } }],
    },
  };
  await must(kubectl, ["create", "-f", "-"], { stdin: JSON.stringify(list([intruder])) });
  try {
    for (let i = 0; i < 20; i++) {
      const pod = await getJson<{ status: { phase: string } }>(kubectl, ["get", "pod", "gwintruder", "-n", NS.egress]);
      assert.notEqual(pod.status.phase, "Running", "a second writer on the gateway's volume");
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    await must(kubectl, ["delete", "pod", "gwintruder", "-n", NS.egress, "--wait=true"]).catch(() => {});
  }
});
