// The objects as plain data: the floor's RuntimeClasses and node script, a
// run's sandbox (locked down, its inputs read-only, its only name the
// gateway's), and the gateway's install (one StatefulSet on its own retained
// ReadWriteOncePod volume, explicit offline init, policies from the same port
// inputs). Breaks if a sandbox gains a Secret, a route or DNS, if the gateway
// gains a Service, a writable root, an API token or an initContainer, or if a
// port leaves the floor's pair.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as tls from "node:tls";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DEADLINE, GATEWAY, GATEWAY_UID, LABEL, NS, TRIPWIRE_SCRIPT, assertPinned, gatewayDrift, gatewayInitObjects, gatewayObjects, hookEnv, readinessScript, runNames, sandboxObjects, sandboxPolicy, setupObjects, type GatewayInput } from "../src/manifests.ts";
import { FLOOR, FLOOR_FILES, FLOOR_ID, nodeSetupScript } from "../src/node.ts";
import { sha256 } from "../src/policy.ts";
import { AGENT_IMAGE, GATEWAY_IMAGE } from "./fake-cluster.ts";

type Any = Record<string, any>;

const names = runNames("abcdef012345");
const tripwire = { image: AGENT_IMAGE, canary: { host: "10.43.0.10", port: 53 } };
const gateway = { name: "gateway.blacksand.example", ip: "10.247.1.9" };
const base = { names, image: AGENT_IMAGE, toolsImage: null, tripwire, gateway, inputs: { prompt: "p" }, env: { HOME: "/home/agent" }, deadlineSeconds: 900, shutdownTime: "2026-11-01T01:00:00.000Z", deadline: 1793500000 };
const sandbox = sandboxObjects(base) as Any[];
const byKind = (objects: Any[], kind: string) => objects.find((o) => o.kind === kind) as Any;
const POLICY = Buffer.from('{"version":2}\n');
const install: GatewayInput = {
  name: "gateway.blacksand.example",
  image: GATEWAY_IMAGE,
  ports: { data: 8080, connect: 3128, control: 9443 },
  storageClass: "csi-rwop",
  storage: "10Gi",
  storageMode: "rwop",
  policy: POLICY,
  tlsSecret: "gateway-tls",
  tokenSecret: "gateway-tokens",
  mcpToken: true,
  hooks: ["content_scan"],
  runnerCidr: "192.0.2.10/32",
  network: { resolvers: ["10.96.0.10"], publicPorts: [443], internal: [{ cidr: "10.96.0.0/16", ports: [8080] }] },
};
const objects = gatewayObjects(install) as Any[];
const named = (name: string) => objects.find((o) => o.metadata.name === name) as Any;

test("run names have no hyphens, so EKS's policy agent can't group two runs together", () => {
  assert.deepEqual(names, { id: "abcdef012345", sandbox: "sabcdef012345" });
  assert.throws(() => runNames("run-1"), /12 hex/);
  for (const o of sandbox) assert.ok(!o.metadata.name.includes("-"), o.metadata.name);
});

test("an image is accepted only when pinned by digest", () => {
  assert.equal(assertPinned(AGENT_IMAGE), AGENT_IMAGE);
  for (const image of ["node:24", "docker.io/library/node:24", "docker.io/library/node:24@sha256:abc", "node@sha256:" + "a".repeat(64)]) assert.throws(() => assertPinned(image), /pinned/, image);
});

test("sandbox and gateway Pods run under the floor's RuntimeClasses, which schedule only onto nodes with this floor", () => {
  assert.equal(byKind(sandbox, "Sandbox").spec.podTemplate.spec.runtimeClassName, FLOOR.runtimes.sandbox);
  assert.equal(named(GATEWAY.name).spec.template.spec.runtimeClassName, FLOOR.runtimes.proxy);
  const classes = (setupObjects() as Any[]).filter((o) => o.kind === "RuntimeClass");
  assert.deepEqual(classes.map((c) => [c.metadata.name, c.handler, c.scheduling.nodeSelector]), [
    [FLOOR.runtimes.sandbox, FLOOR.runtimes.sandbox, { [FLOOR.label]: FLOOR_ID }],
    [FLOOR.runtimes.proxy, FLOOR.runtimes.proxy, { [FLOOR.label]: FLOOR_ID }],
  ]);
});

test("the floor drops everything from the sandbox bridge but TCP 3128 and 8080 to the gateway's range, and nothing reaches the node", () => {
  const nft = FLOOR_FILES["/etc/blacksand/egress-floor.nft"] ?? "";
  const forward = nft.slice(nft.indexOf("chain forward"), nft.indexOf("chain input"));
  assert.deepEqual(forward.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("iifname") || l.startsWith("oifname")), [
    `iifname "${FLOOR.sandboxBridge}" ip daddr ${FLOOR.proxyRange} tcp dport { 3128, 8080 } accept`,
    `iifname "${FLOOR.sandboxBridge}" counter drop`,
    `oifname "${FLOOR.sandboxBridge}" ct state established,related accept`,
    `oifname "${FLOOR.sandboxBridge}" counter drop`,
  ]);
  assert.match(nft, new RegExp(`chain input \\{[^}]*iifname "${FLOOR.sandboxBridge}" counter drop`));
  assert.match(nft, /table bridge blacksand \{[^]*meta ibrname "bsbx0" counter drop/, "no sandbox-to-sandbox frames on the bridge");
  assert.match(FLOOR_FILES["/etc/cni/blacksand/sandbox/10-blacksand.conflist"] ?? "", /"ipMasq": false/, "no NAT out of the sandbox range");
  assert.match(FLOOR_FILES["/etc/systemd/system/blacksand-egress-floor.service"] ?? "", /RequiredBy=k3s\.service/, "k3s doesn't start without it");
});

test("the node script installs exactly the floor's files and labels the node with their digest", () => {
  const script = nodeSetupScript();
  for (const [file, content] of Object.entries(FLOOR_FILES)) assert.ok(script.includes(`cat > '${file}' <<'BLACKSAND_EOF'\n${content}BLACKSAND_EOF\n`), file);
  assert.match(script, new RegExp(`label --overwrite "\\$node" ${FLOOR.label}=${FLOOR_ID}`));
  assert.match(FLOOR_ID, /^[0-9a-f]{16}$/);
});

test("the sandbox Pod runs as a non-root user, with nothing to escalate to and a deadline of its own", () => {
  const pod = byKind(sandbox, "Sandbox").spec.podTemplate.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  assert.equal(pod.restartPolicy, "Never");
  assert.equal(pod.activeDeadlineSeconds, 900);
  assert.equal(pod.hostNetwork, undefined);
  assert.equal(pod.securityContext.runAsNonRoot, true);
  const [container] = pod.containers;
  assert.deepEqual(container.securityContext, {
    runAsNonRoot: true,
    runAsUser: 1000,
    runAsGroup: 1000,
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
    seccompProfile: { type: "RuntimeDefault" },
  });
});

test("the tripwire only reports: it always exits 0, sees no inputs, and runs no agent code", () => {
  const [init] = byKind(sandbox, "Sandbox").spec.podTemplate.spec.initContainers;
  assert.equal(init.name, "tripwire");
  assert.equal(init.image, tripwire.image);
  assert.equal(init.volumeMounts, undefined);
  assert.doesNotMatch(TRIPWIRE_SCRIPT, /exit\(1\)|exitCode/);
});

test("the sandbox writes only to its own empty workspace, scratch and HOME; its inputs are read-only", () => {
  const pod = byKind(sandbox, "Sandbox").spec.podTemplate.spec;
  assert.deepEqual(pod.volumes.map((v: Any) => [v.name, Object.keys(v).find((k) => k !== "name")]), [["workspace", "emptyDir"], ["scratch", "emptyDir"], ["home", "emptyDir"], ["inputs", "configMap"]]);
  assert.deepEqual(pod.containers[0].volumeMounts, [
    { name: "workspace", mountPath: "/workspace" },
    { name: "scratch", mountPath: "/tmp" },
    { name: "home", mountPath: "/home/agent" },
    { name: "inputs", mountPath: "/run/blacksand/inputs", readOnly: true },
  ]);
});

test("a tools image is mounted read-only, by digest, and only when given", () => {
  const tools = "blacksand.local/agent-tools@sha256:" + "1".repeat(64);
  const withTools = byKind(sandboxObjects({ ...base, toolsImage: tools }) as Any[], "Sandbox").spec.podTemplate.spec;
  assert.deepEqual(withTools.volumes.at(-1), { name: "tools", image: { reference: tools, pullPolicy: "IfNotPresent" } });
  assert.deepEqual(withTools.containers[0].volumeMounts.at(-1), { name: "tools", mountPath: "/opt/agent-tools", readOnly: true });
  assert.throws(() => sandboxObjects({ ...base, toolsImage: "blacksand.local/agent-tools:latest" }), /pinned/);
  assert.ok(!JSON.stringify(sandbox).includes("agent-tools"));
});

test("no Secret reaches the sandbox: no secret volume, no env from a Secret", () => {
  const text = JSON.stringify(sandbox);
  assert.ok(!text.includes("secret"));
  assert.ok(!text.includes("valueFrom"));
});

test("the sandbox has no DNS: its one name is the gateway's, mapped to the checked Pod IP", () => {
  const pod = byKind(sandbox, "Sandbox").spec.podTemplate.spec;
  assert.deepEqual(pod.hostAliases, [{ ip: "10.247.1.9", hostnames: ["gateway.blacksand.example"] }]);
  assert.throws(() => sandboxObjects({ ...base, gateway: { name: gateway.name, ip: "gateway.example" } }), /isn't an IPv4 address/);
  assert.ok(!sandbox.some((o) => o.kind === "NetworkPolicy"), "no per-run policy: the install's sandbox-egress holds every sandbox");
});

test("every object a run creates carries the run label and its deadline, so teardown and reconciliation find all of it", () => {
  for (const o of sandbox) {
    assert.equal(o.metadata.labels[LABEL.run], "abcdef012345", `${o.kind}/${o.metadata.name}`);
    assert.equal(o.metadata.annotations[DEADLINE], "1793500000", `${o.kind}/${o.metadata.name}`);
  }
  assert.equal(byKind(sandbox, "Sandbox").spec.podTemplate.metadata.labels[LABEL.run], "abcdef012345");
  assert.equal(byKind(sandbox, "Sandbox").spec.shutdownPolicy, "Delete");
});

test("setup puts both namespaces under the restricted Pod Security level, with default-deny both ways", () => {
  const objects = setupObjects() as Any[];
  const namespaces = objects.filter((o) => o.kind === "Namespace");
  assert.deepEqual(namespaces.map((n) => n.metadata.name), [NS.runs, NS.egress]);
  for (const n of namespaces) assert.equal(n.metadata.labels["pod-security.kubernetes.io/enforce"], "restricted");
  assert.deepEqual(objects.filter((o) => o.kind === "NetworkPolicy").map((p) => [p.metadata.namespace, p.spec.policyTypes]), [
    [NS.runs, ["Ingress", "Egress"]],
    [NS.egress, ["Ingress", "Egress"]],
  ]);
});

test("the gateway is one StatefulSet replica on its own retained ReadWriteOncePod volume, and no Service", () => {
  assert.deepEqual(objects.map((o) => `${o.kind}/${o.metadata.namespace}/${o.metadata.name}`), [
    `PersistentVolumeClaim/${NS.egress}/gateway-state`,
    `ConfigMap/${NS.egress}/gateway-policy`,
    `StatefulSet/${NS.egress}/gateway`,
    `NetworkPolicy/${NS.egress}/gateway-ingress`,
    `NetworkPolicy/${NS.egress}/gateway-egress`,
    `NetworkPolicy/${NS.runs}/sandbox-egress`,
  ]);
  assert.ok(!objects.some((o) => o.kind === "Service"), "no Service IP: sandboxes reach the checked Pod IP");
  const pvc = named(GATEWAY.volume).spec;
  assert.deepEqual(pvc, { accessModes: ["ReadWriteOncePod"], storageClassName: "csi-rwop", resources: { requests: { storage: "10Gi" } } });
  const set = named(GATEWAY.name).spec;
  assert.equal(set.replicas, 1);
  assert.deepEqual(set.selector, { matchLabels: { [LABEL.role]: "gateway" } });
  assert.deepEqual(set.persistentVolumeClaimRetentionPolicy, { whenDeleted: "Retain", whenScaled: "Retain" });
  assert.equal(set.volumeClaimTemplates, undefined, "its own named claim, never a template's");
  assert.deepEqual(set.template.spec.volumes[0], { name: "state", persistentVolumeClaim: { claimName: "gateway-state" } });
  assert.equal(set.template.spec.initContainers, undefined, "never init in an initContainer");
  // The policy's exact bytes, so the digest the gateway checks is the release's.
  assert.deepEqual(named(GATEWAY.policy).binaryData, { "policy.json": POLICY.toString("base64") });
});

// The second supported storage mode (S §1.2): on a one-node k3s cluster's local storage the claim is ReadWriteOnce (local-path
// can't do ReadWriteOncePod) and the StatefulSet's one Pod identity is the fence. Breaks if the volume ignores the chosen mode,
// so k3s's local-path claim never binds, or if a mode other than the two is rendered.
test("the state volume's access mode is the installer's chosen one: ReadWriteOncePod, or ReadWriteOnce on a single node", () => {
  const pvcOf = (mode: GatewayInput["storageMode"]) => (gatewayObjects({ ...install, storageMode: mode }) as Any[]).find((o) => o.kind === "PersistentVolumeClaim")?.spec.accessModes;
  assert.deepEqual(pvcOf("rwop"), ["ReadWriteOncePod"]);
  assert.deepEqual(pvcOf("single-node"), ["ReadWriteOnce"]);
  assert.throws(() => gatewayObjects({ ...install, storageMode: "shared" as never }), /storage mode/);
});

test("the gateway runs as its own user: read-only root, no API token, no capabilities, policy and keys mounted read-only", () => {
  const pod = named(GATEWAY.name).spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.restartPolicy, "Always");
  assert.equal(pod.securityContext.runAsUser, GATEWAY_UID);
  assert.notEqual(GATEWAY_UID, 1000, "no sandbox runs as it");
  const [c] = pod.containers;
  assert.deepEqual(c.securityContext, { runAsNonRoot: true, runAsUser: GATEWAY_UID, runAsGroup: GATEWAY_UID, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } });
  assert.deepEqual(c.volumeMounts, [
    { name: "state", mountPath: "/var/lib/blacksand" },
    { name: "policy", mountPath: "/etc/blacksand/policy", readOnly: true },
    { name: "tls", mountPath: "/etc/blacksand/tls", readOnly: true },
  ]);
  assert.equal(c.image, GATEWAY_IMAGE);
  assert.equal(c.command, undefined, "the image's own entrypoint, serving by default");
  assert.equal(c.args, undefined);
  assert.equal(c.ports, undefined);
});

// k3s run F2: the gateway Pod's fsGroup made the kubelet re-apply group rwX and setgid to the whole state volume at every
// mount, so the serving Pod found its state directory 2770 and refused to start. Breaks if the gateway Pod or its init loses
// fsGroupChangePolicy OnRootMismatch, or if a sandbox Pod gains it (they have no persistent volume).
test("the gateway's state volume keeps its modes across mounts: fsGroup is applied only while the volume root doesn't match", () => {
  for (const pod of [named(GATEWAY.name).spec.template.spec, (gatewayInitObjects(install) as Any[])[0]?.spec] as Any[]) {
    assert.deepEqual(pod.securityContext, { runAsNonRoot: true, runAsUser: GATEWAY_UID, runAsGroup: GATEWAY_UID, fsGroup: GATEWAY_UID, fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" } });
  }
  assert.equal(byKind(sandbox, "Sandbox").spec.podTemplate.spec.securityContext.fsGroupChangePolicy, undefined);
});

test("the gateway's environment is exactly the spec's inputs, its tokens by reference to their Secret", () => {
  const env = named(GATEWAY.name).spec.template.spec.containers[0].env as Any[];
  assert.deepEqual(env.map((e) => e.name), ["BLACKSAND_POLICY_FILE", "BLACKSAND_POLICY_SHA256", "BLACKSAND_STATE_DIR", "BLACKSAND_IMAGE_DIGEST", "BLACKSAND_TLS_CERT_FILE", "BLACKSAND_TLS_KEY_FILE", "BLACKSAND_UPSTREAM_MCP_TOKEN", "BLACKSAND_HOOK_CONTENT_SCAN_TOKEN"]);
  const value = (name: string) => env.find((e) => e.name === name) as Any;
  assert.equal(value("BLACKSAND_POLICY_SHA256").value, sha256(POLICY));
  assert.equal(value("BLACKSAND_IMAGE_DIGEST").value, `sha256:${"a".repeat(64)}`);
  assert.deepEqual(value("BLACKSAND_UPSTREAM_MCP_TOKEN").valueFrom, { secretKeyRef: { name: "gateway-tokens", key: "mcp-token" } });
  assert.deepEqual(value("BLACKSAND_HOOK_CONTENT_SCAN_TOKEN").valueFrom, { secretKeyRef: { name: "gateway-tokens", key: "hook-content_scan" } });
  assert.equal(hookEnv("a.b-c"), "BLACKSAND_HOOK_A_B_C_TOKEN");
  assert.throws(() => gatewayObjects({ ...install, hooks: ["a.b", "a-b"] }), /collide/);
  assert.throws(() => gatewayObjects({ ...install, tokenSecret: null }), /token Secret/);
});

// Fix 12: the runner's drift check compares the live StatefulSet with this rendering, so the rendering itself must pass it,
// with or without token references. Breaks if gatewayDrift and gatewayObjects stop agreeing, or if the check ignores the pins.
test("the gateway's own rendering passes the runner's drift check for its release, and only for its release", () => {
  const pins = { image: GATEWAY_IMAGE, policySha256: sha256(POLICY) };
  const setOf = (g: GatewayInput) => (gatewayObjects(g) as Any[]).find((o) => o.kind === "StatefulSet");
  assert.deepEqual(gatewayDrift(setOf(install), pins), []);
  assert.deepEqual(gatewayDrift(setOf({ ...install, tokenSecret: null, mcpToken: false, hooks: [] }), pins), []);
  assert.deepEqual(gatewayDrift(setOf({ ...install, hooks: ["content_scan", "pii.v2"] }), pins), []);
  assert.deepEqual(gatewayDrift(setOf(install), { ...pins, policySha256: "0".repeat(64) }), ["env BLACKSAND_POLICY_SHA256 differs"]);
  assert.deepEqual(gatewayDrift({}, pins), ["it has no container"]);
});

test("readiness is control's handshake and data's /healthz on loopback inside the Pod, over TLS verified for the gateway's name", () => {
  const probe = named(GATEWAY.name).spec.template.spec.containers[0].readinessProbe;
  assert.deepEqual(probe.exec.command.slice(0, 2), ["node", "-e"]);
  assert.equal(probe.exec.command[2], readinessScript("gateway.blacksand.example", { data: 8080, control: 9443 }, "/etc/blacksand/tls/ca.crt"), "the script the run below executes");
  assert.doesNotMatch(probe.exec.command[2] as string, /rejectUnauthorized/);
});

// Items 24 (F22, N4) and 20 (F16): the probe accepted only `status: "ok"`, so the low-space warning (`degraded`, still 200 and
// still serving) made the Pod NotReady and stopped every run; and it checked data alone, so a gateway whose control listener
// wasn't where the runner looks was Ready. This runs the generated script itself against loopback TLS listeners with the test
// CA. Breaks if `degraded` fails, if `unavailable` or a malformed reply passes, or if a missing control listener or a
// certificate for another name passes.
test("the generated readiness script: ok and degraded are ready; unavailable, a bad reply, no control or a wrong name are not", async (t) => {
  const tlsDir = new URL("../../../services/gateway/test/tls/", import.meta.url);
  const key = fs.readFileSync(new URL("server.key", tlsDir));
  const cert = fs.readFileSync(new URL("server.pem", tlsDir));
  const caFile = fileURLToPath(new URL("ca.pem", tlsDir));
  const servers: (https.Server | tls.Server)[] = [];
  const listen = (server: https.Server | tls.Server) => {
    servers.push(server);
    return new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  };
  /** A data listener answering /healthz with this reply. */
  const health = (status: number, body: string) =>
    listen(https.createServer({ key, cert }, (req, res) => res.writeHead(req.url === "/healthz" ? status : 404, { "content-type": "application/json" }).end(body)));
  const control = await listen(tls.createServer({ key, cert }, (socket) => socket.end()));
  t.after(() => servers.forEach((server) => server.close()));
  const ready = (data: number, o: { name?: string; control?: number } = {}) =>
    new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ["-e", readinessScript(o.name ?? "gateway.test", { data, control: o.control ?? control }, caFile)], { stdio: "ignore" });
      child.on("exit", (code) => resolve(code));
    });
  const bodies: [number, string, number][] = [
    [200, JSON.stringify({ status: "ok", records: "ok", guards: 1 }), 0],
    [200, JSON.stringify({ status: "degraded", records: "ok", guards: 1 }), 0],
    [503, JSON.stringify({ status: "unavailable", records: "failed", guards: 1 }), 1],
    [200, JSON.stringify({ status: "unavailable" }), 1],
    [200, "not json", 1],
    [200, JSON.stringify({ status: "OK" }), 1],
  ];
  const codes = await Promise.all(bodies.map(async ([status, body]) => ready(await health(status, body))));
  assert.deepEqual(codes, bodies.map(([, , code]) => code), "ok and degraded ready, the rest not");
  const ok = await health(200, JSON.stringify({ status: "ok" }));
  // Control isn't listening where the policy says: not ready, whatever data says.
  const closed = tls.createServer();
  const unused = await new Promise<number>((resolve) => closed.listen(0, "127.0.0.1", () => resolve((closed.address() as AddressInfo).port)));
  await new Promise((resolve) => closed.close(resolve));
  // The certificate isn't for this name: both connections verify the gateway's name, never the address.
  assert.deepEqual(await Promise.all([ready(ok, { control: unused }), ready(ok, { name: "gateway.blacksand.example" }), ready(ok)]), [1, 1, 0], "no control listener; a certificate for another name; the same, healthy");
});

test("the gateway's init is an explicit one-shot Pod on the same volume, never a container in the StatefulSet", () => {
  const pod = (gatewayInitObjects(install) as Any[])[0] as Any;
  assert.equal(pod.kind, "Pod");
  assert.equal(pod.metadata.name, GATEWAY.init);
  assert.equal(pod.metadata.labels[LABEL.role], GATEWAY.initRole, "not the gateway's selector: nothing reaches it");
  assert.equal(pod.spec.restartPolicy, "Never");
  assert.equal(pod.spec.containers[0].command, undefined);
  assert.deepEqual(pod.spec.containers[0].args, ["init"], "the image's entrypoint, with init its one argument");
  assert.deepEqual(pod.spec.volumes[0], { name: "state", persistentVolumeClaim: { claimName: "gateway-state" } });
  assert.ok(!JSON.stringify(pod).includes("secretKeyRef") && !JSON.stringify(pod).includes("gateway-tls"), "no tokens or keys for init");
});

test("sandboxes reach only the gateway's data and CONNECT ports, the runner only control, and nothing reaches admin", () => {
  const toGateway = { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": NS.egress } }, podSelector: { matchLabels: { [LABEL.role]: "gateway" } } };
  assert.deepEqual(named("sandbox-egress").spec, { podSelector: { matchLabels: { [LABEL.role]: "sandbox" } }, policyTypes: ["Egress"], egress: [{ to: [toGateway], ports: [{ protocol: "TCP", port: 3128 }, { protocol: "TCP", port: 8080 }] }] });
  assert.deepEqual(named("sandbox-egress"), sandboxPolicy(install.ports), "the run's preflight renders the same");
  const ingress = named("gateway-ingress").spec.ingress as Any[];
  assert.deepEqual(ingress, [
    { from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": NS.runs } }, podSelector: { matchLabels: { [LABEL.role]: "sandbox" } } }], ports: [{ protocol: "TCP", port: 3128 }, { protocol: "TCP", port: 8080 }] },
    { from: [{ ipBlock: { cidr: "192.0.2.10/32" } }], ports: [{ protocol: "TCP", port: 9443 }] },
  ]);
  assert.ok(!JSON.stringify(objects).includes("9001"), "no admin port anywhere: the policy binds it to loopback or a socket");
});

test("the gateway reaches only its resolvers, public addresses on the listed ports, and the approved internal ranges", () => {
  const egress = named("gateway-egress").spec.egress as Any;
  assert.deepEqual(egress[0], { to: [{ ipBlock: { cidr: "10.96.0.10/32" } }], ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] });
  assert.equal(egress[1].to[0].ipBlock.cidr, "0.0.0.0/0");
  for (const cidr of ["10.0.0.0/8", "169.254.0.0/16", "127.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]) assert.ok(egress[1].to[0].ipBlock.except.includes(cidr), cidr);
  assert.deepEqual(egress[1].ports, [{ protocol: "TCP", port: 443 }]);
  assert.deepEqual(egress[2], { to: [{ ipBlock: { cidr: "10.96.0.0/16" } }], ports: [{ protocol: "TCP", port: 8080 }] });
});

test("ports and names are inputs: the floor's pair is required, three distinct ports, and the rest checked", () => {
  const bad: [Partial<GatewayInput>, RegExp][] = [
    [{ ports: { data: 8443, connect: 3128, control: 9443 } }, /must be the floor's/],
    [{ ports: { data: 8080, connect: 3128, control: 8080 } }, /distinct/],
    [{ name: "Gateway_1" }, /DNS name/],
    [{ storage: "lots" }, /storage/],
    [{ runnerCidr: "0.0.0.0" }, /malformed/],
    [{ image: "registry.example.com/gateway:latest" }, /pinned/],
  ];
  for (const [change, error] of bad) assert.throws(() => gatewayObjects({ ...install, ...change }), error);
});
