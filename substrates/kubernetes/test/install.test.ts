// The gateway's install against a scripted cluster: the verified release
// checked before anything is applied (policy bytes, the TLS Secret's CA, the
// image), the Pod's ports read from the policy's listeners, the state
// volume's mode chosen from the cluster (ReadWriteOncePod only on a driver
// verified for it, required on EKS; ReadWriteOnce only on k3s's local-path
// storage on one node), then the volume, policy and policies, the offline
// init on a new volume, and the StatefulSet last. Breaks if anything is
// applied past a mismatch, if k3s's local-path storage gets a claim it can't
// bind, if EKS or an unverified driver gets ReadWriteOncePod, if a multi-node
// cluster relies on a fence only a single node gives, or if the rendered
// ports aren't the policy's.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

import { installGateway, LOCAL_PATH_PROVISIONER, RWOP_VERIFIED, storageMode, type InstallOptions } from "../src/command.ts";
import { guarded, type Kubectl } from "../src/kubectl.ts";
import { GATEWAY, setupObjects, type GatewayInput } from "../src/manifests.ts";
import { FLOOR } from "../src/node.ts";
import { sha256 } from "../src/policy.ts";
import type { Release } from "../src/release.ts";
import { GATEWAY_IMAGE } from "./fixtures/fake-gateway.ts";

type Any = Record<string, any>;
const POLICY = fs.readFileSync(new URL("../../../services/gateway/policy.example.json", import.meta.url));
const CA = Buffer.from("-----BEGIN CERTIFICATE-----\nMIIBinstallation\n-----END CERTIFICATE-----\n");
const RELEASE: Release = { gatewayImage: GATEWAY_IMAGE, policySha256: sha256(POLICY), caSha256: sha256(CA), clients: {}, operations: {}, sha256: "e".repeat(64), commit: null };
const INSTALL: Omit<GatewayInput, "storageMode" | "ports"> = {
  name: "gateway.blacksand.example", image: GATEWAY_IMAGE, storageClass: "state", storage: "10Gi",
  policy: POLICY, tlsSecret: "gateway-tls", tokenSecret: "gateway-tokens", mcpToken: true, hooks: ["content_scan"], runnerCidr: "192.0.2.10/32", network: { resolvers: [], publicPorts: [443], internal: [] },
};
/** A CSI driver the tests treat as verified for ReadWriteOncePod (none is in RWOP_VERIFIED yet). */
const VERIFIED_DRIVER = "rwop.csi.example.com";
const VERIFIED: ReadonlyMap<string, string> = new Map([[VERIFIED_DRIVER, "a test's verified driver"]]);
const options = (change: Partial<InstallOptions> = {}): InstallOptions => ({ init: true, release: RELEASE, evidence: () => null, sleep: async () => {}, rwopDrivers: VERIFIED, ...change });

/**
 * A cluster that answers the installer: its floor (k3s or EKS), the class's provisioner (null: no such class), whether that
 * provisioner is a registered CSI driver, its nodes, the init's phase, and a kind whose lookup fails (not NotFound). Every
 * call goes through kubectl.ts's real argument guard first, as processKubectl's do: an argument a remote shell could split
 * fails here as it would on a cluster (k3s run F1: the CA's jsonpath argument passed a scripted kubectl and failed for real).
 */
function cluster(o: { eks?: boolean; provisioner?: string | null; registered?: boolean; nodes?: number; phase?: string; ca?: Buffer; secret?: unknown; failing?: string } = {}) {
  const calls: string[][] = [];
  const [sandboxClass, proxyClass] = setupObjects(o.eks ? "10.247.0.0/16" : undefined).filter((x) => x.kind === "RuntimeClass");
  const kubectl: Kubectl = guarded(async (args, opts) => {
    calls.push([...args, ...(opts?.stdin ? [String(opts.stdin)] : [])]);
    const answer = (value: unknown, status = 0) => ({ status, stdout: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)), stderr: status ? "NotFound" : "" });
    const [verb, kind, name] = args;
    if (verb !== "get") return answer("");
    if (kind === o.failing) return { status: 1, stdout: Buffer.alloc(0), stderr: "Unable to connect to the server: i/o timeout" };
    // `--ignore-not-found`: an absent object is empty output and success; without it, NotFound fails.
    const absent = () => (args.includes("--ignore-not-found") ? answer("") : answer("", 1));
    if (kind === "secret") return answer(o.secret ?? { data: { "ca.crt": (o.ca ?? CA).toString("base64"), "tls.crt": "Y2VydA==", "tls.key": "a2V5" } });
    if (kind === "runtimeclass") return answer(name === FLOOR.runtimes.sandbox ? sandboxClass : proxyClass);
    if (kind === "storageclass") {
      const provisioner = o.provisioner === undefined ? VERIFIED_DRIVER : o.provisioner;
      return provisioner === null ? absent() : answer({ metadata: { name }, provisioner });
    }
    if (kind === "csidriver") return o.registered === false ? absent() : answer({ metadata: { name } });
    if (kind === "nodes") return answer({ items: Array.from({ length: o.nodes ?? 1 }, (_, i) => ({ metadata: { name: `node-${i}` } })) });
    if (kind === "pod") return answer({ status: { phase: o.phase ?? "Succeeded" } });
    return answer("", 1);
  });
  const applied = () => calls.filter((c) => c[0] === "apply" || c[0] === "create").flatMap((c) => (JSON.parse(c.at(-1) ?? "{}") as { items: Any[] }).items);
  return { calls, kubectl, applied };
}

test("install: the release and the storage mode first; the volume, policy and policies; with init, the init waited for and deleted; the StatefulSet last", async () => {
  const ok = cluster();
  const report = await installGateway(ok.kubectl, INSTALL, options());
  const verbs = ok.calls.map((c) => c.slice(0, 2).join(" "));
  assert.deepEqual(verbs, ["get secret", "get runtimeclass", "get runtimeclass", "get storageclass", "get csidriver", "apply -f", "create -f", "get pod", "logs gateway-init", "delete pod", "apply -f", "rollout status"]);
  assert.deepEqual(ok.calls[0], ["get", "secret", "gateway-tls", "-n", "blacksand-egress", "-o", "json"], "the Secret as JSON: a jsonpath filter isn't a plain word");
  assert.doesNotMatch(report.join("\n"), /a2V5|Y2VydA==/, "nothing of the Secret but ca.crt is kept");
  assert.ok(!(ok.calls[5]?.at(-1) ?? "").includes('"StatefulSet"'), "no gateway before init");
  assert.ok((ok.calls[6]?.at(-1) ?? "").includes(`"name":"${GATEWAY.init}"`));
  assert.ok((ok.calls[10]?.at(-1) ?? "").includes('"StatefulSet"'));
  assert.deepEqual(ok.applied().find((x) => x.kind === "PersistentVolumeClaim")?.spec.accessModes, ["ReadWriteOncePod"]);
  assert.match(report.join("\n"), /ReadWriteOncePod \(CSI\)/);
  // Without --init (an existing volume): no init Pod at all.
  const again = cluster();
  await installGateway(again.kubectl, INSTALL, options({ init: false }));
  assert.deepEqual(again.calls.map((c) => c[0]).filter((v) => v !== "get"), ["apply", "apply", "rollout"]);
  // A failed init stops the install: its Pod deleted, and no StatefulSet.
  const failed = cluster({ phase: "Failed" });
  await assert.rejects(installGateway(failed.kubectl, INSTALL, options()), /initialization didn't succeed \(Failed\)/);
  assert.ok(!failed.applied().some((x) => x.kind === "StatefulSet"), "never a gateway on a volume init refused");
  assert.ok(failed.calls.some((c) => c[0] === "delete"));
});

// k3s run F1: the installer read the CA with a jsonpath argument, which kubectl.ts's guard refuses (it isn't a plain word), and
// these tests' scripted cluster skipped that guard, so only a real cluster saw it. Every call here now passes the real guard,
// and the Secret is read as JSON with only ca.crt kept. Breaks if an install argument isn't a plain word, or a Secret without
// ca.crt is taken for an installation CA.
test("install: the TLS Secret is read through the real argument guard; one without ca.crt stops it before anything is applied", async () => {
  await assert.rejects(cluster().kubectl(["get", "secret", "gateway-tls", "-o", "jsonpath={.data.ca\\.crt}"]), /isn't a plain word/, "the guard is the real one");
  const ok = cluster();
  await installGateway(ok.kubectl, INSTALL, options());
  assert.ok(ok.calls.some((c) => c[0] === "rollout"), "a whole install passes the guard");
  for (const secret of [{ data: { "tls.crt": "Y2VydA==", "tls.key": "a2V5" } }, {}]) {
    const c = cluster({ secret });
    await assert.rejects(installGateway(c.kubectl, INSTALL, options()), /the TLS Secret gateway-tls has no ca\.crt/);
    assert.deepEqual(c.applied(), []);
  }
});

// Item 32 (install half): the installer compared the policy file with a digest typed on its command line and checked
// nothing else. Now the verified release pins the policy bytes, the image and the installation CA, the policy must load for
// that image, and any mismatch stops the install before anything is applied. Breaks if a mismatch reaches `kubectl apply`.
test("install: policy bytes, the TLS Secret's CA, the image or a policy that doesn't load stop it before anything is applied", async () => {
  const cases: [Partial<Omit<GatewayInput, "storageMode">>, Parameters<typeof cluster>[0], RegExp][] = [
    [{ policy: Buffer.from(POLICY.toString().replace('"lab-claude"', '"lab-other"')) }, {}, /policy isn't the release's.*has SHA-256 .*not the pinned/],
    [{}, { ca: Buffer.from("another CA") }, /ca\.crt isn't the release's installation CA/],
    [{ image: GATEWAY_IMAGE.replace(/a{4}$/, "bbbb") }, {}, /gateway image isn't the release's/],
    [{ hooks: [] }, {}, /policy isn't the release's, or doesn't load for its gateway image: .*BLACKSAND_HOOK_CONTENT_SCAN_TOKEN/],
  ];
  for (const [change, state, problem] of cases) {
    const c = cluster({ ...state });
    await assert.rejects(installGateway(c.kubectl, { ...INSTALL, ...change }, options()), problem, problem.source);
    assert.deepEqual(c.applied(), [], `${problem.source}: nothing applied`);
    assert.ok(c.calls.every((x) => x[0] === "get"), "only reads");
  }
});

// Items 30 and 19 (F13): the installer always rendered ReadWriteOncePod, which k3s's local-path storage can't bind; then it took
// any registered CSI driver as proof of ReadWriteOncePod and any non-CSI class on one k3s node as local-path, and read every
// failed lookup as absence. Now `rwop` needs a driver verified for it (RWOP_VERIFIED, empty until one passes the cluster
// overlap test, so EKS stays refused) and registered here; `single-node` needs k3s's local-path provisioner on one node; a
// failed lookup is reported as one. Breaks if an unverified driver, another provisioner or a multi-node cluster is accepted,
// or a lookup error passes for a missing object.
test("the state volume's mode: ReadWriteOncePod only on a verified, registered driver; ReadWriteOnce only on one-node local-path", async () => {
  assert.equal(RWOP_VERIFIED.size, 0, "no driver is verified for ReadWriteOncePod yet: EKS installs stay refused");
  const mode = (o: Parameters<typeof cluster>[0], verified: ReadonlyMap<string, string> = VERIFIED) => storageMode(cluster(o).kubectl, "state", verified);
  assert.equal(await mode({}), "rwop");
  assert.equal(await mode({ eks: true, nodes: 4 }), "rwop");
  assert.equal(await mode({ provisioner: LOCAL_PATH_PROVISIONER, nodes: 1 }), "single-node");
  const refused: [Parameters<typeof cluster>[0], RegExp, ReadonlyMap<string, string>?][] = [
    // A registered CSI driver nobody verified for ReadWriteOncePod, on EKS and on k3s.
    [{ eks: true, provisioner: "ebs.csi.aws.com" }, /\(ebs\.csi\.aws\.com\) has no verified ReadWriteOncePod driver, which EKS requires \(verified: rwop\.csi\.example\.com\)/],
    [{ eks: true }, /has no verified ReadWriteOncePod driver, which EKS requires \(verified: none yet\)/, RWOP_VERIFIED],
    [{ provisioner: "example.com/shared", nodes: 1 }, /\(example\.com\/shared\) is neither k3s's rancher\.io\/local-path nor a driver verified/],
    [{ provisioner: "", nodes: 1 }, /\(no provisioner\) is neither/],
    [{ eks: true, provisioner: LOCAL_PATH_PROVISIONER }, /has no verified ReadWriteOncePod driver, which EKS requires/],
    [{ provisioner: LOCAL_PATH_PROVISIONER, nodes: 2 }, /local-path relies on the gateway's one Pod identity on a single node, but the cluster has 2 nodes/],
    // A verified driver that isn't installed in this cluster.
    [{ registered: false }, /its driver is verified for ReadWriteOncePod but isn't registered in this cluster/],
    // Absence and a failed lookup are different answers.
    [{ provisioner: null }, /storage class state doesn't exist/],
    [{ failing: "storageclass" }, /i\/o timeout/],
    [{ failing: "csidriver" }, /i\/o timeout/],
  ];
  for (const [state, problem, verified] of refused) await assert.rejects(mode(state, verified), problem, problem.source);
  // Whole installs: k3s local-path renders ReadWriteOnce; EKS without a verified driver applies nothing.
  const k3s = cluster({ provisioner: LOCAL_PATH_PROVISIONER, nodes: 1 });
  const report = await installGateway(k3s.kubectl, INSTALL, options({ init: false }));
  assert.deepEqual(k3s.applied().find((x) => x.kind === "PersistentVolumeClaim")?.spec.accessModes, ["ReadWriteOnce"]);
  assert.match(report.join("\n"), /ReadWriteOnce on the single node/);
  const eks = cluster({ eks: true, provisioner: "ebs.csi.aws.com" });
  await assert.rejects(installGateway(eks.kubectl, INSTALL, options({ rwopDrivers: RWOP_VERIFIED })), /which EKS requires/);
  assert.deepEqual(eks.applied(), []);
  // Before setup there's no floor to choose for: refused, nothing applied.
  const bare: Kubectl = guarded(async (args) => ({ status: args[1] === "secret" ? 0 : 1, stdout: Buffer.from(args[1] === "secret" ? JSON.stringify({ data: { "ca.crt": CA.toString("base64") } }) : ""), stderr: "NotFound" }));
  await assert.rejects(installGateway(bare, INSTALL, options()), /NotFound/);
});

// Item 20 (F16): the installer took the Pod's ports from its own flags and discarded the policy's listeners, so a policy whose
// control listened on 9445 installed with 9443 everywhere and was declared Ready on data alone. The ports now come from the
// policy, into the NetworkPolicies and the readiness probe, which checks control too. Breaks if a rendered port isn't the
// policy's, or if a listener the Pod's callers can't reach is installed.
test("install: the Pod's ports are the policy's listeners, in its NetworkPolicies and its readiness probe", async () => {
  const moved = Buffer.from(POLICY.toString().replace('"control": {"host":"0.0.0.0","port":9443,"tls":true}', '"control": {"host":"0.0.0.0","port":9445,"tls":true}'));
  assert.notEqual(moved.toString(), POLICY.toString());
  const c = cluster();
  const report = await installGateway(c.kubectl, { ...INSTALL, policy: moved }, options({ release: { ...RELEASE, policySha256: sha256(moved) } }));
  assert.match(report.join("\n"), /data 8080, CONNECT 3128, control 9445/);
  const ingress = c.applied().find((x) => x.kind === "NetworkPolicy" && x.metadata.name === "gateway-ingress");
  assert.deepEqual(ingress?.spec.ingress[1].ports, [{ protocol: "TCP", port: 9445 }]);
  const probe = c.applied().find((x) => x.kind === "StatefulSet")?.spec.template.spec.containers[0].readinessProbe.exec.command[2] as string;
  assert.match(probe, /port: 9445, servername/);
  assert.match(probe, /port: 8080, path: "\/healthz"/);
  // Control on loopback: the runner could never reach it. Refused before anything is applied.
  const loopback = Buffer.from(POLICY.toString().replace('"control": {"host":"0.0.0.0","port":9443,"tls":true}', '"control": {"host":"127.0.0.1","port":9443,"tls":true}'));
  const refused = cluster();
  await assert.rejects(installGateway(refused.kubectl, { ...INSTALL, policy: loopback }, options({ release: { ...RELEASE, policySha256: sha256(loopback) } })), /control listener isn't TLS on 0\.0\.0\.0/);
  assert.deepEqual(refused.applied(), []);
});
