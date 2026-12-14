// A signer laid out the way dotfiles installs one, inside a temporary root: the policy (pinned by digest), the signing key and
// control bearer at 0600, the 0700 state directory, the connector-group token directory and socket leaf, and a TLS control
// stand-in on a Unix socket. Identities are the test process's own (its uid, and the group its temporary root carries).

import { SHARED_LEAF, testRoot } from "./test-root.ts";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createEd25519Authority, type RunGrants } from "../src/ed25519-jwt.ts";
import { BEARER, PINS, SERVER_NAME, controlStandIn, type Put, type StandIn } from "./control-stand-in.ts";

export const GRANTS: RunGrants = { allowedTools: ["web_fetch"], allowedModels: [], billing: [], operations: [], egress: [], intranet: [], repos: {}, creditFallback: false };
// The host's shared-leaf mode and a trusted root (test-root.ts): Linux's /tmp fails the binder's ancestor rule (round 1 A13).
const SHARED = SHARED_LEAF;

export interface SignerLayout {
  root: string;
  gid: number;
  policyFile: string;
  policySha256: string;
  policy: Record<string, any>;
  stateDir: string;
  tokenRoot: string;
  socket: string;
  keyFile: string;
  gateway: StandIn;
  /** Rewrite the policy with `change` applied; returns the new digest. */
  rewrite(change: (p: Record<string, any>) => void): string;
  cleanup(): Promise<void>;
}

export async function signerLayout(o: { reply?: (put: Put, n: number, res: http.ServerResponse) => boolean | void; policy?: (p: Record<string, any>) => void } = {}): Promise<SignerLayout> {
  const root = testRoot("bs-sig-");
  const gid = fs.statSync(root).gid;
  const dir = (name: string, mode: number): string => {
    const d = path.join(root, name);
    fs.mkdirSync(d);
    fs.chmodSync(d, mode);
    return d;
  };
  const leaf = dir("leaf", SHARED);
  const tokenRoot = dir("tokens", SHARED);
  const stateDir = dir("state", 0o700);
  const data = dir("data", 0o700);
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const keyFile = path.join(data, "key");
  fs.writeFileSync(keyFile, pem, { mode: 0o600 });
  const controlFile = path.join(data, "control");
  fs.writeFileSync(controlFile, `${BEARER}\n`, { mode: 0o600 });
  const caFile = path.join(root, "ca.pem");
  fs.copyFileSync(new URL("./tls/ca.pem", import.meta.url), caFile);
  const authority = createEd25519Authority({ issuer: "cli", audience: "fixture.cli", privateKeyPem: pem });
  const gateway = await controlStandIn(authority, o.reply, { socket: path.join(root, "control.sock") });
  const policy: Record<string, any> = {
    version: 1, uid: process.getuid!(), issuer: "cli", listener: "cli-gw", audience: "fixture.cli", prefix: "cli-",
    socket: path.join(leaf, "s"), gid, controlSocket: gateway.socket, gateway: "https://127.0.0.1:9443", caFile, gatewayServerName: SERVER_NAME,
    gatewayPolicySha256: PINS.policySha256, gatewayImageDigest: PINS.imageDigest, keyFile, controlFile, tokenRoot,
    startsPerMinute: 4, defaultProfile: "docs",
    profiles: { docs: { limits: { runSeconds: 1800, calls: 20, gitCalls: 2 }, grants: GRANTS }, wide: { limits: { runSeconds: 600 }, grants: { ...GRANTS, allowedTools: [] } } },
  };
  o.policy?.(policy);
  const policyFile = path.join(root, "signer.json");
  const layout: SignerLayout = {
    root, gid, policyFile, policySha256: "", policy, stateDir, tokenRoot, socket: policy.socket, keyFile, gateway,
    rewrite(change) {
      change(policy);
      const bytes = Buffer.from(JSON.stringify(policy));
      fs.writeFileSync(policyFile, bytes);
      layout.policySha256 = createHash("sha256").update(bytes).digest("hex");
      layout.socket = policy.socket;
      return layout.policySha256;
    },
    async cleanup() {
      await gateway.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  layout.rewrite(() => undefined);
  return layout;
}

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: any;
}

/** One request to the signer's socket; the whole answer. */
export function rpc(socket: string, route: string, body: unknown, o: { method?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({ socketPath: socket, path: route, method: o.method ?? "POST", headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)), ...o.headers } }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

export interface Started {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The first line (200) or the refusal body. */
  line: any;
  /** Resolves when the signer ends the held connection. */
  ended: Promise<void>;
  /** Drop the connection (launcher loss). */
  drop(): void;
}

/** POST /v1/start and read its first JSON line, leaving the connection held as blacksand-run does. */
export function start(socket: string, body: unknown = {}): Promise<Started> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ socketPath: socket, path: "/v1/start", method: "POST", headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } }, (res) => {
      let text = "";
      let done = false;
      let endedResolve!: () => void;
      const ended = new Promise<void>((r) => (endedResolve = r));
      res.on("end", endedResolve);
      res.on("close", endedResolve);
      res.on("data", (c: Buffer) => {
        text += c.toString();
        if (!done && res.statusCode === 200 && text.includes("\n")) {
          done = true;
          resolve({ status: 200, headers: res.headers, line: JSON.parse(text.slice(0, text.indexOf("\n"))), ended, drop: () => req.destroy() });
        }
      });
      res.on("end", () => {
        if (!done) resolve({ status: res.statusCode ?? 0, headers: res.headers, line: text ? JSON.parse(text) : null, ended, drop: () => req.destroy() });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

// The real setTimeout, taken when this module loads: a test's mock timers replace the global later, and until() still waits on time.
const realSetTimeout = globalThis.setTimeout;

/** Wait until `ok()` holds: polls every 5 ms on real time (mock timers included), for up to 10 s (round 1 E3). */
export async function until(ok: () => boolean, what = "condition"): Promise<void> {
  const end = performance.now() + 10_000;
  while (!ok()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => realSetTimeout(r, 5));
  }
}
