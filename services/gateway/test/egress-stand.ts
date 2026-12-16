// A standing-egress test stand: a real egress on real Unix sockets in a temporary root (leaf directories provisioned as root would,
// each in its own group the test user belongs to), a loopback echo upstream, and resolver, dial and interface doubles so the
// fixture's inert names (`cache.example:443`) reach the stand-in without external traffic. Each stand is independent.
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { test as nodeTest, type TestContext, type TestOptions } from "node:test";

import { startEgress, type Egress, type EgressOptions } from "../src/egress.ts";
import { initEgressState } from "../src/egress-state.ts";
import { parseEgressPolicy } from "../src/egress-policy.ts";
import { realSystem } from "../src/listen.ts";
import { dial, type AddressRules } from "../src/transport.ts";
import { FIXTURE } from "./contract.ts";
import { unflushedFs } from "./fixture.ts";
import { SHARED_LEAF, testRoot } from "./test-root.ts";

/** Groups the test user is in, other than its primary: one per connector. */
export const GROUPS = process.getgroups!().filter((g) => g !== process.getgid!());

/** A stand needs more supplementary groups than the test user has (a precondition, see CONTRIBUTING; round 1 E1). */
export class TooFewGroups extends Error {
  constructor(need: number) {
    super(`needs ${need} supplementary groups (see CONTRIBUTING)`);
  }
}

/**
 * node:test's `test` for files that build stands: a test whose stand needs more supplementary groups than the user has skips with
 * that reason instead of failing. Every other error still fails the test.
 */
export function test(name: string, ...rest: [fn: (t: TestContext) => unknown] | [options: TestOptions, fn: (t: TestContext) => unknown]): Promise<void> {
  const [options, fn] = rest.length === 1 ? [{}, rest[0]] : rest;
  return nodeTest(name, options, async (t) => {
    try {
      await fn(t);
    } catch (error) {
      if (!(error instanceof TooFewGroups)) throw error;
      t.skip(error.message);
    }
  });
}
export const VOLUME = "a".repeat(64);
export const darwin = { ...realSystem, platform: process.platform === "linux" ? ("linux" as const) : ("darwin" as const) };

export function tempRoot(): string {
  return testRoot("bse-");
}

/** A leaf directory as root provisions it: binder-owned, the connector's group, 0750 (2750 on Linux). */
export function leaf(root: string, id: string, gid: number): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  fs.chownSync(dir, -1, gid);
  fs.chmodSync(dir, SHARED_LEAF);
  return path.join(dir, "s");
}

export function stateDir(root: string): string {
  const dir = path.join(root, "state");
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

export interface PolicyShape {
  mode: "scratch" | "production";
  listeners?: string[];
  lists?: Record<string, { host: string; port: number }[]>;
  blocked?: string[];
  limits?: Partial<Record<string, number>>;
  log?: { segmentBytes: number; segments: number };
  suspend?: Partial<{ heartbeatMs: number; ackMs: number; leaseMs: number }>;
  webFetch?: Partial<Record<string, number>>;
  excludedHosts?: string[];
  /** Production: the installation volume (default VOLUME); a real gateway's channel needs its own state's. */
  volume?: string;
}

const LIST_OF: Record<string, string> = { "build-out": "build", "cli-out": "cli", "apps-out": "apps" };
const CALLER_OF: Record<string, string> = { "build-out": "build", "cli-out": "vm", "apps-out": "apps" };

/** The egress policy JSON for `shape`, with sockets under `root` (leaves created). */
export function policyJson(root: string, shape: PolicyShape): Record<string, unknown> {
  const ids = shape.listeners ?? (shape.mode === "scratch" ? ["build-out", "cli-out", "apps-out"] : ["cli-out", "apps-out"]);
  const lists = shape.lists ?? Object.fromEntries(ids.map((id) => [LIST_OF[id]!, FIXTURE.lists[LIST_OF[id]!]]));
  const need = ids.length + (shape.mode === "production" ? 2 : 0); // a connector group per listener, plus suspend and fetch
  if (GROUPS.length < need) throw new TooFewGroups(need);
  let g = 0;
  const gid = (): number => GROUPS[g++]!;
  const listeners = Object.fromEntries(ids.map((id) => {
    const at = gid();
    return [id, { socket: leaf(root, id, at), gid: at, caller: CALLER_OF[id]!, list: LIST_OF[id]! }];
  }));
  const base = {
    version: 1, mode: shape.mode, uid: process.getuid!(), listeners, lists,
    network: { resolver: ["192.0.2.53"], protectedCidrs: ["198.51.100.0/24"], excludedHosts: shape.excludedHosts ?? ["model.example"] },
    limits: { connections: 64, perListener: 16, acceptsPerMinute: 60, headersMs: 3000, connectMs: 5000, idleMs: 30000, totalMs: 180000, tunnelBytes: 67108864, ...shape.limits },
    log: shape.log ?? { segmentBytes: 8388608, segments: 4 },
  };
  if (shape.mode === "scratch") return { ...base, scratchState: { ...FIXTURE.scratchState, blocked: shape.blocked ?? [] } };
  const suspendGid = gid();
  const fetchGid = gid();
  return {
    ...base,
    suspend: {
      socket: leaf(root, "suspend", suspendGid), gid: suspendGid, volume: shape.volume ?? VOLUME, heartbeatMs: 1000, ackMs: 2000, leaseMs: 5000, ...shape.suspend,
      paths: { cli: "cli-out", sandbox: "cli-out", apps: ids.includes("apps-out") ? "apps-out" : null, remote: null },
    },
    webFetch: { socket: leaf(root, "fetch", fetchGid), gid: fetchGid, urlBytes: 2048, responseBytes: 131072, perRunPerMinute: 6, perIssuerPerMinute: 30, inflight: 4, totalMs: 10000, ...shape.webFetch },
  };
}

export function writePolicy(root: string, json: Record<string, unknown>, name = "policy.json"): { file: string; sha256: string } {
  const file = path.join(root, name);
  const bytes = Buffer.from(JSON.stringify(json));
  fs.writeFileSync(file, bytes);
  return { file, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** A loopback echo upstream that counts connections. */
export async function echoUpstream() {
  let connections = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((s) => {
    connections++;
    open.add(s);
    s.on("error", () => {});
    s.once("close", () => open.delete(s));
    s.on("data", (d) => s.write(d));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as net.AddressInfo).port,
    get connections() {
      return connections;
    },
    open,
    close: () => new Promise<void>((r) => (open.forEach((s) => s.destroy()), server.close(() => r()))),
  };
}

export interface Stand {
  root: string;
  state: string;
  json: Record<string, unknown>;
  file: string;
  sha256: string;
  egress: Egress;
  upstream: Awaited<ReturnType<typeof echoUpstream>>;
  /** Resolver answers by name (default: 127.0.0.1 for any name). */
  answers: Map<string, string[]>;
  /** The injected interface inventory (default: no interfaces besides loopback). */
  interfaces: NetworkInterfaceInfo[];
  socket(id: string): string;
  reports: string[];
  restart(json?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

/** Start an egress for `shape` (scratch seeded with its pinned state, production initialized), or with `json` as given. */
export async function stand(shape: PolicyShape, extra: Partial<EgressOptions> = {}): Promise<Stand> {
  const root = tempRoot();
  const state = stateDir(root);
  const json = policyJson(root, shape);
  const upstream = await echoUpstream();
  const answers = new Map<string, string[]>();
  const interfaces: NetworkInterfaceInfo[] = [];
  const rules: AddressRules = { private: false, internalCidrs: [], protectedCidrs: (json.network as { protectedCidrs: string[] }).protectedCidrs, allowLoopback: true, interfaces: () => ({ en0: interfaces }) };
  const reports: string[] = [];
  const s: Stand = {
    root, state, json, file: "", sha256: "", upstream, answers, interfaces, reports,
    egress: null as unknown as Egress,
    socket: (id) => (id === "suspend" ? (s.json.suspend as { socket: string }).socket : id === "fetch" ? (s.json.webFetch as { socket: string }).socket : (s.json.listeners as Record<string, { socket: string }>)[id]!.socket),
    async restart(next = s.json) {
      await s.egress?.close();
      s.json = next;
      const written = writePolicy(root, next, `policy-${Math.random().toString(16).slice(2)}.json`);
      s.file = written.file;
      s.sha256 = written.sha256;
      const policy = parseEgressPolicy(fs.readFileSync(written.file));
      s.egress = await startEgress({
        policy, policySha256: written.sha256, stateDir: state, system: darwin, rules, fs: unflushedFs,
        resolve: async (host) => answers.get(host) ?? ["127.0.0.1"],
        dial: (address, _port, timeoutMs, signal, r) => dial(address, upstream.port, timeoutMs, signal, r),
        report: { ready: () => reports.push("ready"), unavailable: (code) => reports.push(code) },
        ...extra,
      });
    },
    async close() {
      await s.egress?.close();
      await upstream.close();
    },
  };
  if (shape.mode === "scratch") fs.writeFileSync(path.join(state, "scratch.json"), JSON.stringify(json.scratchState));
  else initEgressState(state, parseEgressPolicy(Buffer.from(JSON.stringify(json))), shape.volume ?? VOLUME, unflushedFs);
  try {
    await s.restart(json);
  } catch (error) {
    await upstream.close();
    throw error;
  }
  return s;
}

export interface Tunnel {
  status: number;
  head: string;
  socket: net.Socket;
  data(): Buffer;
  closed: Promise<void>;
}

/** Send a raw request on a Unix socket and read the response head. */
export function rawRequest(socketPath: string, text: string): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buf = Buffer.alloc(0);
    let tunnel: Tunnel | null = null;
    const closed = new Promise<void>((r) => socket.once("close", () => r()));
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (tunnel) return;
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = buf.subarray(0, end).toString("latin1");
      buf = buf.subarray(end + 4);
      tunnel = { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]), head, socket, data: () => buf, closed };
      resolve(tunnel);
    });
    socket.once("close", () => tunnel ?? reject(new Error(`closed without an answer: ${buf.toString("latin1")}`)));
    socket.write(text);
  });
}

export function connectVia(socketPath: string, target: string, headers: [string, string][] = [], extra = ""): Promise<Tunnel> {
  return rawRequest(socketPath, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${headers.map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${extra}`);
}

export const refusal = (t: Tunnel): string | undefined => /x-blacksand-refusal: ([a-z_-]+)/i.exec(t.head)?.[1];

export const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** A raw suspend-channel client: the hello, then `frame()` sends a line and `next()` reads one. */
export async function channel(socketPath: string) {
  const socket = net.connect(socketPath);
  socket.on("error", () => {});
  const queue: string[] = [];
  const waiters: ((line: string | null) => void)[] = [];
  let buf = "";
  let closed = false;
  socket.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    for (let at = buf.indexOf("\n"); at !== -1; at = buf.indexOf("\n")) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      const w = waiters.shift();
      if (w) w(line);
      else queue.push(line);
    }
  });
  socket.once("close", () => {
    closed = true;
    for (const w of waiters.splice(0)) w(null);
  });
  const next = (): Promise<Record<string, unknown> | null> =>
    new Promise((resolve) => {
      const line = queue.shift();
      if (line !== undefined) return resolve(JSON.parse(line));
      if (closed) return resolve(null);
      waiters.push((l) => resolve(l === null ? null : JSON.parse(l)));
    });
  const hello = (await next())!;
  return {
    socket,
    hello,
    get closed() {
      return closed;
    },
    send: (value: unknown) => socket.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`),
    next,
    close: () => socket.destroy(),
  };
}
