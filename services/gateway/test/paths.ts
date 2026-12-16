// A production-shaped gateway for the addendum §2–3 socket tests: policy v3 with one logical path per principal, as the fixture's
// `listeners` and `principals` name them. cli and sandbox share the TLS Unix data socket cli-gw and its control socket cli-control;
// apps uses the TLS loopback TCP data bind apps-gw and the control socket apps-control; remote uses the private Serve data socket
// serve-data (one configured login) and serve-control; the owner uses a private admin socket. Every socket sits in its own leaf
// under a fresh directory; ports, the gid and the login come from here, never from the code under test. A vendor stand-in serves
// the one `on` Claude route; `publisher` is the stand-in for standing egress's suspend channel.

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import type { GatewayConfig } from "../src/config.ts";
import { newRunId, newRunKey, runKeySha256, type Ed25519Authority, type RunGrants } from "../src/ed25519-jwt.ts";
import type { MintPost } from "../src/git-custody.ts";
import type { IssuerPublisher, IssuerSnapshot } from "../src/issuers.ts";
import type { BindSystem } from "../src/listen.ts";
import { contractSha256, validatePolicy, type GatewayPolicy } from "../src/policy.ts";
import { LOGIN_HEADER, startGateway, type GatewayServer } from "../src/server.ts";
import { IMAGE, LOAD, examplePolicy, noAclSystem, signer, stateDir, unflushedFs, type RawPolicy } from "./fixture.ts";
import { SHARED_LEAF, testRoot } from "./test-root.ts";
import { ADMIN, SETUP_A, TEST_CA, UA, freePorts, messagesStream, vendor, type Vendor, type VendorHandler } from "./stack.ts";

const tls = (name: string): Buffer => fs.readFileSync(new URL(`./tls/${name}`, import.meta.url));
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
export const LOGIN = "operator@example.invalid";
export const ISSUERS = ["cli", "sandbox", "apps", "remote"] as const;
export type Issuer = (typeof ISSUERS)[number];
export const PREFIX: Record<Issuer, string> = { cli: "cli-", sandbox: "sb-", apps: "app-", remote: "rem-" };
export const PATH_OF: Record<Issuer, string> = { cli: "cli-gw", sandbox: "cli-gw", apps: "apps-gw", remote: "serve-data" };
export const CONTROL_OF: Record<string, string> = { "cli-gw": "cli-control", "apps-gw": "apps-control", "serve-data": "serve-control" };
/** Each issuer's control bearer: distinct, and distinct from the owner's. */
export const BEARER: Record<Issuer, string> = Object.fromEntries(ISSUERS.map((iss) => [iss, `control-bearer-${iss}-0123456789abcdef0123`])) as Record<Issuer, string>;

export interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string; json: any }

/** A stand-in for the suspend channel: records every snapshot, ACKs unless told to drop, counts disconnects. */
export class FakePublisher implements IssuerPublisher {
  readonly published: IssuerSnapshot[] = [];
  closed = 0;
  disconnected = 0;
  ack = true;
  publish(snapshot: IssuerSnapshot): Promise<void> {
    this.published.push(structuredClone(snapshot));
    return this.ack ? Promise.resolve() : new Promise<void>(() => {});
  }
  disconnect(): void {
    this.disconnected++;
  }
  close(): void {
    this.closed++;
  }
}

export interface Paths {
  gateway: GatewayServer;
  vendor: Vendor;
  policy: GatewayPolicy;
  dir: string;
  stateDir: string;
  signers: Record<Issuer, Ed25519Authority>;
  publisher: FakePublisher | null;
  /** One request to `listener`'s bind (TLS where the policy says so). */
  call(listener: string, method: string, target: string, headers?: Record<string, string>, body?: unknown): Promise<Answer>;
  /** A control request with `iss`'s bearer, on `on` (default: the issuer's own control listener). */
  control(iss: Issuer, method: string, target: string, body?: unknown, on?: string): Promise<Answer>;
  admin(method: string, target: string, body?: unknown): Promise<Answer>;
  /** Admit a fresh run of `iss` on its own control listener. */
  admit(iss: Issuer, o?: { grants?: Partial<RunGrants>; deadline?: number; nowSeconds?: number }): Promise<Admitted>;
  /** POST a Messages request with `carrier` on `listener`. */
  messages(listener: string, carrier: string): Promise<Answer>;
  close(): Promise<void>;
}

export interface Admitted {
  iss: Issuer;
  runId: string;
  sessionId: string;
  deadline: number;
  runKey: string;
  token: string;
  /** Sign a newer token for the same run and its PUT body. */
  renewal(nowSeconds: number, grants?: RunGrants): { token: string; body: Record<string, unknown> };
}

export interface PathsOptions {
  handler?: VendorHandler;
  now?: () => number;
  /** Standing egress with this publisher stand-in, or "channel" for the service's own suspend channel (suspend.ts) on the
   *  socket `suspendSocket`; null (default) is the cluster's `standing: null`. */
  standing?: FakePublisher | "channel" | null;
  suspendSocket?: string;
  mutate?: (p: RawPolicy) => void;
  /** Reuse a state directory (a restart); a fresh one otherwise. */
  stateDir?: string;
  signers?: Record<Issuer, Ed25519Authority>;
  dir?: string;
  /** The stub App's mint call (Git tests); the service would mint through the checked transport. */
  gitPost?: MintPost;
  /** Bind system checks (default noAclSystem; pass realSystem to exercise real macOS ACL checks). */
  system?: BindSystem;
}

const BASE_GRANTS = (billing: string, models: string[], operations: string[]): RunGrants => ({ allowedTools: [], allowedModels: models, billing: [billing], operations, egress: [], intranet: [], creditFallback: false, repos: {} });
export const GRANTS: Record<Issuer, RunGrants> = {
  cli: BASE_GRANTS("subscription:anthropic", ["demo-model"], ["messages"]),
  sandbox: BASE_GRANTS("subscription:anthropic", ["demo-model"], ["messages"]),
  apps: BASE_GRANTS("subscription:openai", ["demo-codex"], []),
  remote: BASE_GRANTS("subscription:anthropic", ["demo-model"], ["messages"]),
};

/** A leaf directory: shared (the platform's 0750 or 2750, in the process's group) or private (0700). */
function leaf(root: string, name: string, shared: boolean): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.chownSync(dir, -1, process.getgid!());
  fs.chmodSync(dir, shared ? SHARED_LEAF : 0o700);
  return path.join(dir, "s");
}

export async function startPaths(o: PathsOptions = {}): Promise<Paths> {
  const v = await vendor(o.handler ?? ((_q, res) => messagesStream(res)));
  try {
    return await build(v, o);
  } catch (error) {
    await v.close();
    throw error;
  }
}

async function build(v: Vendor, o: PathsOptions): Promise<Paths> {
  const root = o.dir ?? testRoot("gwp-");
  const fresh = o.dir === undefined;
  const gid = process.getgid!();
  const sockets = {
    "cli-gw": path.join(root, "cli-gw", "s"), "cli-control": path.join(root, "cli-control", "s"), "apps-control": path.join(root, "apps-control", "s"),
    "serve-data": path.join(root, "serve-data", "s"), "serve-control": path.join(root, "serve-control", "s"), admin: path.join(root, "admin", "s"),
  };
  if (fresh) for (const [name, socket] of Object.entries(sockets)) void socket, leaf(root, name, name !== "serve-data" && name !== "admin");
  const [appsPort] = (await freePorts(1)) as [number];
  const state = o.stateDir ?? stateDir();
  const volume = (JSON.parse(fs.readFileSync(path.join(state, "volume.json"), "utf8")) as { volumeId: string }).volumeId;
  const signers = o.signers ?? (Object.fromEntries(ISSUERS.map((iss) => [iss, signer(iss)])) as Record<Issuer, Ed25519Authority>);
  const now = o.now ?? Date.now;

  const raw = examplePolicy();
  raw.qualifyIssuer = null;
  raw.adminSha256 = sha(ADMIN);
  raw.listeners = {
    "cli-gw": { planes: ["data"], socket: sockets["cli-gw"], gid, tls: true },
    "cli-control": { planes: ["control"], for: "cli-gw", socket: sockets["cli-control"], gid, tls: true },
    "apps-gw": { planes: ["data"], host: "127.0.0.1", port: appsPort, tls: true },
    "apps-control": { planes: ["control"], for: "apps-gw", socket: sockets["apps-control"], gid, tls: true },
    "serve-data": { planes: ["data"], socket: sockets["serve-data"], login: LOGIN },
    "serve-control": { planes: ["control"], for: "serve-data", socket: sockets["serve-control"], gid, tls: true },
    admin: { planes: ["admin"], socket: sockets.admin },
  };
  const lab = raw.principals.lab;
  delete lab.jwksUrl;
  raw.network.destinations = raw.network.destinations.filter((d: { host: string }) => d.host !== "issuer.example").map((d: { host: string; port: number }) => (d.host === "api.anthropic.com" ? { host: d.host, port: v.port } : d));
  raw.network.destinations.push({ host: "chatgpt.com", port: 443 });
  raw.principals = Object.fromEntries(ISSUERS.map((iss) => [iss, { ...structuredClone(lab), listener: PATH_OF[iss], prefix: PREFIX[iss], audience: signers[iss].audience, jwks: signers[iss].jwks(), controlSha256: sha(BEARER[iss]), grants: structuredClone(GRANTS[iss]) }]));
  const route = raw.providers.anthropic.routes.messages;
  delete route.fixtures;
  route.url = `https://api.anthropic.com:${v.port}/v1/messages?beta=true`;
  route.route = "off";
  // A second provider, so a status can show that an issuer sees only the providers its billing ceiling names.
  const transport = { host: { source: "authority", reason: "pinned destination" }, "accept-encoding": { source: "identity", reason: "scannable reply" } };
  raw.providers.openai = {
    acknowledgement: { mode: "chatgpt-cli-import-refresh-substitution", record: "owner-2026-12-12" }, credentials: [{ label: "main", kind: "chatgpt" }],
    models: ["demo-codex"], refresh: null, quotaCheck: { enabled: false },
    routes: { "codex-responses": { route: "off", class: "subscription", client: "codex", method: "POST", path: "/openai/v1/responses", url: "https://chatgpt.com/backend-api/codex/responses", requestBytes: 1048576, responseBytes: 8388608, pass: ["content-type"], betas: [], return: ["content-type"], qualified: null, add: { authorization: { source: "grantBearer", reason: "subscription authentication" }, ...transport, "content-length": { source: "bodyBytes", reason: "checked serialization" } } } },
  };
  raw.standing = o.standing ? { egressPolicySha256: "e".repeat(64), volume, suspend: { socket: o.suspendSocket ?? "/var/run/bs/suspend/s" }, heartbeatMs: 1000, ackMs: 2000, leaseMs: 5000, paths: { cli: "cli-out", sandbox: "cli-out", apps: "apps-out", remote: null } } : null;
  // The Claude route goes `on` with a qualification record for this contract and image, as a production policy holds it.
  const off = validatePolicy(structuredClone(raw), LOAD).routes.get("messages")!;
  route.route = "on";
  route.qualified = { date: "2026-12-13", version: "1.0.0", imageDigest: IMAGE, profileSha256: "f".repeat(64), contractSha256: contractSha256(off, null), artifact: "evidence/messages.md", sha256: "d".repeat(64) };
  o.mutate?.(raw);
  const policy = validatePolicy(raw, LOAD);

  const config: GatewayConfig = {
    policyFile: "/unused", policySha256: "f".repeat(64), stateDir: state, imageDigest: IMAGE, tls: { cert: tls("server.pem"), key: tls("server.key") },
    mcpToken: "mcp-upstream-token-for-tests-0001", hookTokens: new Map([["BLACKSAND_HOOK_CONTENT_SCAN_TOKEN", "hook-token-for-tests-00000000001"]]),
  };
  const loopback = { internalCidrs: [], protectedCidrs: [], allowLoopback: true as const };
  const publisher = o.standing instanceof FakePublisher ? o.standing : null;
  const gateway = await startGateway({
    config, policy, policySha256: "f".repeat(64), now, resolve: async () => ["127.0.0.1"], upstreamCa: TEST_CA, fs: unflushedFs, system: o.system ?? noAclSystem,
    rules: { public: { private: false, ...loopback }, internal: { private: true, ...loopback } }, ...(publisher ? { publisher: () => publisher } : {}),
    ...(o.gitPost ? { gitPost: o.gitPost } : {}),
  });

  const call: Paths["call"] = (listener, method, target, headers = {}, body) => {
    const bind = policy.binds.find((b) => b.listener === listener)!;
    const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const where = "socket" in bind.at ? { socketPath: bind.at.socket } : { host: "127.0.0.1", port: bind.at.port };
    const options: https.RequestOptions = {
      ...where, method, path: target, agent: false,
      headers: { ...headers, ...(text === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) }) },
      ...(bind.tls ? { ca: TEST_CA, servername: "gateway.test" } : {}),
    };
    return new Promise((resolve, reject) => {
      const req = (bind.tls ? https : http).request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        const done = (): void => {
          const b = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = b ? JSON.parse(b) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b, json });
        };
        res.on("end", done);
        res.on("error", done);
      });
      req.on("error", (error) => ((error as NodeJS.ErrnoException).code === "ECONNRESET" ? resolve({ status: 0, headers: {}, body: "<reset>", json: null }) : reject(error)));
      req.end(text);
    });
  };
  const paths: Paths = {
    gateway, vendor: v, policy, dir: root, stateDir: state, signers, publisher,
    call,
    control: (iss, method, target, body, on) => call(on ?? CONTROL_OF[PATH_OF[iss]]!, method, target, { authorization: `Bearer ${BEARER[iss]}` }, body),
    admin: (method, target, body) => call("admin", method, target, { authorization: `Bearer ${ADMIN}` }, body),
    async admit(iss, a = {}) {
      const nowS = a.nowSeconds ?? Math.floor(now() / 1000);
      const deadline = a.deadline ?? nowS + 1800;
      const runId = newRunId(PREFIX[iss], deadline);
      const sessionId = `${PREFIX[iss]}s${runKeySha256(newRunKey()).slice(0, 12)}`;
      const runKey = newRunKey();
      const grants = { ...GRANTS[iss], ...a.grants };
      const sign = (t: number, g: RunGrants = grants) => signers[iss].sign({ runId, sessionId, deadline, subject: "agent", grants: g, nowSeconds: t });
      const token = sign(nowS);
      const bodyOf = (t: string) => ({ token: t, runKeySha256: runKeySha256(runKey), deadline, delegations: {} });
      const put = await paths.control(iss, "PUT", `/control/v1/runs/${runId}`, bodyOf(token));
      if (put.status !== 200) throw Object.assign(new Error(`PUT ${iss} failed: ${put.body}`), { answer: put });
      return { iss, runId, sessionId, deadline, runKey, token, renewal: (t, g) => { const next = sign(t, g); return { token: next, body: bodyOf(next) }; } };
    },
    messages(listener, carrier) {
      const body = JSON.stringify({ model: "demo-model", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] });
      return call(listener, "POST", "/anthropic/v1/messages?beta=true", { authorization: `Bearer ${carrier}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "user-agent": UA, ...(listener === "serve-data" ? { [LOGIN_HEADER]: LOGIN } : {}) }, body);
    },
    async close() {
      await gateway.close();
      await v.close();
    },
  };
  return paths;
}

/** Import and activate one Claude login over the admin socket, so the `on` route can dispatch. */
export async function withLogin(p: Paths): Promise<void> {
  const expiresAt = new Date(Date.now() + 300 * 86_400_000).toISOString();
  const imported = await p.admin("POST", "/admin/v1/providers/anthropic/credentials", { label: "ultra-a", material: { token: SETUP_A, expiresAt } });
  if (imported.status !== 200) throw new Error(`import: ${imported.body}`);
  const erasure = { provisioningFilesAbsent: true, keyringEntriesAbsent: true, noOtherRefresher: true, freshCheckFoundNoLogin: true, checkedAt: new Date(Date.now() - 1000).toISOString() };
  const activated = await p.admin("POST", "/admin/v1/providers/anthropic/credentials/ultra-a/activate", erasure);
  if (activated.status !== 200) throw new Error(`activate: ${activated.body}`);
}
