// The one bind helper (addendum v2 §1 "Unix binds"). Protects: a shared socket is 0660 in its connector group inside a 0750 leaf
// (2750 with setgid on Linux), a private one 0600 inside 0700; wrong owner, group, mode, special bits, ACLs, symlinks, writable
// ancestors and over-long paths refuse with `bind_unsafe`; the umask during bind is restrictive and restored; the result is verified
// after the bind; only the sole binder removes an owned stale socket after a refused connection; a live socket or any other file
// refuses; one unsafe bind closes the whole set; TLS is selected by `tls === true` and must match the server; non-loopback TCP is TLS.
// Breaks if any of these checks is dropped or loosened. Real binds follow the host's own platform rules and leaf modes, under a
// trusted root, so the suite asserts the same on Linux as on the Mac; the other platform's rules are injected where named.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import tls from "node:tls";

import { BindUnsafe, bindAll, bindHeld, checkSocketPath, realSystem, tlsPair, type BindSystem } from "../src/listen.ts";
import { SHARED_LEAF, testRoot } from "./test-root.ts";

const CERT = fs.readFileSync(new URL("./tls/server.pem", import.meta.url));
const KEY = fs.readFileSync(new URL("./tls/server.key", import.meta.url));
/** A group the test user belongs to that is not its primary one: the shared listener's connector group. */
const OTHER_GID = process.getgroups!().find((g) => g !== process.getgid!()) ?? process.getgid!();

/** A trusted temporary root (test-root.ts): real binds pass the ancestor rule on Linux as on the Mac. */
const root = (): string => testRoot("bsl-");

function leaf(base: string, name: string, mode: number, gid: number): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  fs.chownSync(dir, -1, gid);
  fs.chmodSync(dir, mode);
  return dir;
}

const unsafe = (pattern: RegExp) => (error: unknown) => error instanceof BindUnsafe && error.code === "bind_unsafe" && pattern.test(error.message);

const modeOf = (file: string) => fs.lstatSync(file).mode & 0o7777;

test("a shared socket is 0660 in the listener's group inside its shared leaf (0750, 2750 on Linux), reachable, and removed on close", async () => {
  const base = root();
  const socket = path.join(leaf(base, "cli-out", SHARED_LEAF, OTHER_GID), "s");
  const server = net.createServer((c) => c.end("hi"));
  const [bound] = await bindAll([{ id: "cli-out", server, at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: realSystem });
  assert.equal(modeOf(socket), 0o660);
  assert.equal(fs.lstatSync(socket).gid, OTHER_GID);
  const client = net.connect(socket);
  const [data] = await once(client, "data");
  assert.equal(String(data), "hi");
  client.destroy();
  await bound!.close();
  assert.equal(fs.existsSync(socket), false);
});

test("a private socket is 0600 in the binder's primary group inside a 0700 leaf", async () => {
  const base = root();
  const socket = path.join(leaf(base, "admin", 0o700, process.getgid!()), "s");
  const server = net.createServer();
  const [bound] = await bindAll([{ id: "admin", server, at: { socket, access: "private" }, tls: false }], { soleBinder: true });
  assert.equal(modeOf(socket), 0o600);
  assert.equal(fs.lstatSync(socket).gid, process.getgid!());
  await bound!.close();
});

test("the process umask does not widen the socket, and is restored after the bind", async () => {
  const base = root();
  const socket = path.join(leaf(base, "cli-out", SHARED_LEAF, OTHER_GID), "s");
  const previous = process.umask(0);
  try {
    const [bound] = await bindAll([{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: realSystem });
    assert.equal(modeOf(socket), 0o660);
    assert.equal(process.umask(0), 0, "the umask the bind found is back");
    await bound!.close();
  } finally {
    process.umask(previous);
  }
});

test("the umask during the bind is restrictive: 0117 shared, 0177 private", async () => {
  const masks: number[] = [];
  const base = root();
  const system: BindSystem = { ...realSystem, umask: (m) => (masks.push(m), process.umask(m)) };
  const shared = path.join(leaf(base, "a", SHARED_LEAF, OTHER_GID), "s");
  const priv = path.join(leaf(base, "b", 0o700, process.getgid!()), "s");
  const bound = await bindAll([
    { id: "a", server: net.createServer(), at: { socket: shared, access: "shared", gid: OTHER_GID }, tls: false },
    { id: "b", server: net.createServer(), at: { socket: priv, access: "private" }, tls: false },
  ], { soleBinder: true, system });
  assert.deepEqual([masks[0], masks[2]], [0o117, 0o177]);
  await Promise.all(bound.map((b) => b.close()));
});

test("a leaf with the wrong mode, any special bit, or a group or world bit refuses", async () => {
  // The other platform's shared mode is wrong here too (setgid is Linux's only).
  for (const mode of [0o770, 0o755, 0o751, 0o1750, 0o4750, SHARED_LEAF === 0o750 ? 0o2750 : 0o750]) {
    const base = root();
    const socket = path.join(leaf(base, "cli-out", mode, OTHER_GID), "s");
    await assert.rejects(bindAll([{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: realSystem }), unsafe(/mode/), mode.toString(8));
    assert.equal(fs.existsSync(socket), false);
  }
});

test("Linux shared leaves need setgid: 2750 binds, 0750 refuses", async () => {
  const linux: BindSystem = { ...realSystem, platform: "linux" };
  const base = root();
  const bad = path.join(leaf(base, "a", 0o750, OTHER_GID), "s");
  await assert.rejects(bindAll([{ id: "a", server: net.createServer(), at: { socket: bad, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: linux }), unsafe(/mode 0750, not 2750/));
  const good = path.join(leaf(base, "b", 0o2750, OTHER_GID), "s");
  const [bound] = await bindAll([{ id: "b", server: net.createServer(), at: { socket: good, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: linux });
  assert.equal(modeOf(good), 0o660);
  await bound!.close();
});

test("a leaf owned by another uid, or in another group, refuses", async () => {
  const base = root();
  const socket = path.join(leaf(base, "cli-out", SHARED_LEAF, OTHER_GID), "s");
  const spec = (gid: number) => [{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared" as const, gid }, tls: false }];
  const host: BindSystem = realSystem;
  await assert.rejects(bindAll(spec(OTHER_GID), { soleBinder: true, system: { ...host, uid: () => process.getuid!() + 1 } }), unsafe(/owned by uid|not root or the binder/));
  await assert.rejects(bindAll(spec(OTHER_GID + 100000), { soleBinder: true, system: host }), unsafe(/gid/));
  // A private leaf must be in the binder's primary group, not a connector's.
  const priv = path.join(leaf(base, "admin", 0o700, OTHER_GID), "s");
  if (OTHER_GID !== process.getgid!()) await assert.rejects(bindAll([{ id: "admin", server: net.createServer(), at: { socket: priv, access: "private" }, tls: false }], { soleBinder: true }), unsafe(/gid/));
});

test("symlinks refuse: as the leaf, as an ancestor, or at the socket path", async () => {
  const base = root();
  const real = leaf(base, "real", SHARED_LEAF, OTHER_GID);
  fs.symlinkSync(real, path.join(base, "link"));
  const host: BindSystem = realSystem;
  const at = (socket: string) => [{ id: "x", server: net.createServer(), at: { socket, access: "shared" as const, gid: OTHER_GID }, tls: false }];
  await assert.rejects(bindAll(at(path.join(base, "link", "s")), { soleBinder: true, system: host }), unsafe(/not a real directory/));
  fs.mkdirSync(path.join(real, "sub"), { mode: 0o750 });
  fs.chownSync(path.join(real, "sub"), -1, OTHER_GID);
  fs.chmodSync(path.join(real, "sub"), 0o750);
  await assert.rejects(bindAll(at(path.join(base, "link", "sub", "s")), { soleBinder: true, system: host }), unsafe(/not a real directory/));
  fs.symlinkSync("/nonexistent-target", path.join(real, "s"));
  await assert.rejects(bindAll(at(path.join(real, "s")), { soleBinder: true, system: host }), unsafe(/not a socket/));
});

test("an ancestor writable by group or others, or owned by someone else, refuses", async () => {
  const base = root();
  const mid = path.join(base, "mid");
  fs.mkdirSync(mid);
  fs.chmodSync(mid, 0o775);
  const socket = path.join(leaf(mid, "cli-out", SHARED_LEAF, OTHER_GID), "s");
  const host: BindSystem = realSystem;
  await assert.rejects(bindAll([{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: host }), unsafe(/writable by group or others/));
  fs.chmodSync(mid, 0o755);
  const owner = (file: string) => (file === mid ? { ...fs.lstatSync(file), uid: 4242, isDirectory: () => true, isSocket: () => false, isSymbolicLink: () => false } : realSystem.lstat(file));
  await assert.rejects(bindAll([{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: { ...host, lstat: owner } }), unsafe(/not root or the binder/));
});

test("an ACL on the leaf refuses (injected everywhere, real on Darwin)", async () => {
  const base = root();
  const dir = leaf(base, "cli-out", SHARED_LEAF, OTHER_GID);
  const socket = path.join(dir, "s");
  const spec = [{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared" as const, gid: OTHER_GID }, tls: false }];
  await assert.rejects(bindAll(spec, { soleBinder: true, system: { ...realSystem, acl: (f) => f === dir } }), unsafe(/ACL/));
  if (process.platform === "darwin") {
    execFileSync("/bin/chmod", ["+a", "everyone deny delete", dir]);
    try {
      await assert.rejects(bindAll(spec, { soleBinder: true, system: realSystem }), unsafe(/ACL/));
    } finally {
      execFileSync("/bin/chmod", ["-N", dir]); // the deny entry would keep the folder from being removed
    }
  }
});

test("the encoded path with its terminator must fit sun_path: 104 on Darwin, 108 on Linux", () => {
  const at = (bytes: number) => `/${"d".repeat(bytes - 4)}/s`; // "/" + dir + "/s" + NUL = bytes
  assert.doesNotThrow(() => checkSocketPath(at(104), "darwin"));
  assert.throws(() => checkSocketPath(at(105), "darwin"), unsafe(/105 bytes/));
  assert.doesNotThrow(() => checkSocketPath(at(108), "linux"));
  assert.throws(() => checkSocketPath(at(109), "linux"), unsafe(/109 bytes/));
  // Multibyte characters count as their UTF-8 bytes.
  assert.throws(() => checkSocketPath(`/${"é".repeat(51)}/s`, "darwin"), unsafe(/bytes/));
  for (const bad of ["relative/s", "/a/../b/s", "/a//b/s", "/s", "/a/b/"]) assert.throws(() => checkSocketPath(bad, "linux"), unsafe(/./), bad);
});

/** A socket left behind by a binder that died without closing it. */
async function staleSocket(socket: string): Promise<void> {
  const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, "SIGKILL"))`], { stdio: "ignore", env: {} });
  await once(child, "exit");
  assert.equal(fs.lstatSync(socket).isSocket(), true);
}

test("the sole binder removes its own stale socket after a refused connection; another binder may not", async () => {
  const base = root();
  const socket = path.join(leaf(base, "cli-out", SHARED_LEAF, OTHER_GID), "s");
  const host: BindSystem = realSystem;
  await staleSocket(socket);
  const spec = () => [{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared" as const, gid: OTHER_GID }, tls: false }];
  await assert.rejects(bindAll(spec(), { soleBinder: false, system: host }), unsafe(/only the fenced sole binder/));
  // A stale socket someone else owns stays.
  await assert.rejects(bindAll(spec(), { soleBinder: true, system: { ...host, uid: () => process.getuid!(), lstat: (f) => (f === socket ? { ...fs.lstatSync(f), uid: 4242, isSocket: () => true, isDirectory: () => false, isSymbolicLink: () => false } : realSystem.lstat(f)) } }), unsafe(/owned by uid 4242/));
  // Swapped between the probe and the removal: refused.
  let probes = 0;
  const swapping: BindSystem = { ...host, probe: async (s) => (probes++, realSystem.probe(s)), lstat: (f) => {
    const st = realSystem.lstat(f);
    return f === socket && st && probes > 0 ? { ...st, ino: st.ino + 1, isSocket: () => true, isDirectory: () => false, isSymbolicLink: () => false } : st;
  } };
  await assert.rejects(bindAll(spec(), { soleBinder: true, system: swapping }), unsafe(/changed while it was probed/));
  const [bound] = await bindAll(spec(), { soleBinder: true, system: host });
  assert.equal(modeOf(socket), 0o660);
  await bound!.close();
});

test("a live socket, or a file that is not a socket, refuses and stays", async () => {
  const base = root();
  const dir = leaf(base, "cli-out", SHARED_LEAF, OTHER_GID);
  const socket = path.join(dir, "s");
  const host: BindSystem = realSystem;
  const other = net.createServer();
  await new Promise<void>((resolve) => other.listen(socket, resolve));
  await assert.rejects(bindAll([{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: host }), unsafe(/is live/));
  assert.equal(fs.lstatSync(socket).isSocket(), true);
  await new Promise<void>((resolve) => other.close(() => resolve()));
  fs.writeFileSync(socket, "x");
  await assert.rejects(bindAll([{ id: "cli-out", server: net.createServer(), at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: host }), unsafe(/not a socket/));
  assert.equal(fs.readFileSync(socket, "utf8"), "x");
});

test("the socket is verified after the bind: a mode the chmod did not fix refuses and closes the server", async () => {
  const base = root();
  const socket = path.join(leaf(base, "cli-out", SHARED_LEAF, OTHER_GID), "s");
  const server = net.createServer();
  const lax: BindSystem = { ...realSystem, umask: (m) => process.umask(m === 0o117 ? 0o007 : m), chmod: () => undefined };
  await assert.rejects(bindAll([{ id: "cli-out", server, at: { socket, access: "shared", gid: OTHER_GID }, tls: false }], { soleBinder: true, system: lax }), unsafe(/mode 0770, not 0660/));
  assert.equal(server.listening, false);
});

test("one unsafe bind fails the entire set: sockets already bound are closed and removed", async () => {
  const base = root();
  const first = path.join(leaf(base, "a", SHARED_LEAF, OTHER_GID), "s");
  const second = path.join(leaf(base, "b", 0o755, OTHER_GID), "s");
  const a = net.createServer();
  await assert.rejects(bindAll([
    { id: "a", server: a, at: { socket: first, access: "shared", gid: OTHER_GID }, tls: false },
    { id: "b", server: net.createServer(), at: { socket: second, access: "shared", gid: OTHER_GID }, tls: false },
  ], { soleBinder: true, system: realSystem }), unsafe(/mode/));
  assert.equal(a.listening, false);
  assert.equal(fs.existsSync(first), false);
});

test("duplicate ids or socket paths in one set refuse before anything binds", async () => {
  const base = root();
  const socket = path.join(leaf(base, "a", SHARED_LEAF, OTHER_GID), "s");
  const at = { socket, access: "shared" as const, gid: OTHER_GID };
  await assert.rejects(bindAll([{ id: "a", server: net.createServer(), at, tls: false }, { id: "b", server: net.createServer(), at, tls: false }], { soleBinder: true }), unsafe(/appears twice/));
  await assert.rejects(bindAll([{ id: "a", server: net.createServer(), at: { host: "127.0.0.1", port: 0 }, tls: false }, { id: "a", server: net.createServer(), at: { host: "127.0.0.1", port: 0 }, tls: false }], { soleBinder: true }), unsafe(/appears twice/));
});

test("TLS is chosen by tls === true and must match the server, on Unix and TCP alike", async () => {
  const base = root();
  const socket = path.join(leaf(base, "cli-gw", SHARED_LEAF, OTHER_GID), "s");
  const host: BindSystem = realSystem;
  await assert.rejects(bindAll([{ id: "cli-gw", server: net.createServer(), at: { socket, access: "shared", gid: OTHER_GID }, tls: true }], { soleBinder: true, system: host }), unsafe(/is not TLS/));
  const secure = tls.createServer(tlsPair(CERT, KEY), (c) => c.end("tls"));
  await assert.rejects(bindAll([{ id: "cli-gw", server: secure, at: { host: "127.0.0.1", port: 0 }, tls: false }], { soleBinder: true }), unsafe(/is TLS/));
  const [bound] = await bindAll([{ id: "cli-gw", server: secure, at: { socket, access: "shared", gid: OTHER_GID }, tls: true }], { soleBinder: true, system: host });
  const client = tls.connect({ path: socket, ca: fs.readFileSync(new URL("./tls/ca.pem", import.meta.url)), servername: "localhost", checkServerIdentity: () => undefined });
  const [data] = await once(client, "data");
  assert.equal(String(data), "tls");
  client.destroy();
  await bound!.close();
});

test("tlsPair refuses a key that does not match its certificate", () => {
  const other = fs.readFileSync(new URL("./tls/server.key", import.meta.url));
  assert.doesNotThrow(() => tlsPair(CERT, other));
  assert.throws(() => tlsPair(CERT, Buffer.from("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n")), unsafe(/does not match/));
  assert.throws(() => tlsPair(CERT, KEY, Date.parse("1990-01-01T00:00:00Z")), unsafe(/not currently valid/));
});

test("TCP binds take an IP literal only, and a non-loopback TCP listener must be TLS", async () => {
  await assert.rejects(bindAll([{ id: "x", server: net.createServer(), at: { host: "localhost", port: 0 }, tls: false }], { soleBinder: true }), unsafe(/IP literal/));
  await assert.rejects(bindAll([{ id: "x", server: net.createServer(), at: { host: "0.0.0.0", port: 0 }, tls: false }], { soleBinder: true }), unsafe(/must be TLS/));
  const [bound] = await bindAll([{ id: "x", server: net.createServer(), at: { host: "127.0.0.1", port: 0 }, tls: false }], { soleBinder: true });
  assert.ok(bound!.port! > 0);
  await bound!.close();
});

test("RUN-F1 listen: bindHeld binds at once but serves late: requests and CONNECTs are held until open, a failed start removes its sockets", async () => {
  const base = root();
  const web = path.join(leaf(base, "web", 0o700, process.getgid!()), "s");
  const raw = path.join(leaf(base, "raw", 0o700, process.getgid!()), "s");
  const order: string[] = [];
  const server = http.createServer((q, r) => (order.push(q.url!), r.end("ok")));
  const plain = net.createServer((c) => c.end("raw"));
  const held = await bindHeld([{ id: "web", server, at: { socket: web, access: "private" }, tls: false }, { id: "raw", server: plain, at: { socket: raw, access: "private" }, tls: false }], { soleBinder: true });
  // A second binder finds the sockets live (bind_unsafe) even though nothing has been served yet.
  await assert.rejects(bindAll([{ id: "web", server: http.createServer(), at: { socket: web, access: "private" }, tls: false }], { soleBinder: true }), unsafe(/live/));
  const get = (target: string) => new Promise<string>((resolve, reject) => http.get({ socketPath: web, path: target, agent: false }, (r) => { let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => resolve(b)); }).on("error", reject));
  const answered = get("/first");
  const rawData = once(net.connect(raw), "data");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(order, [], "no handler runs before open");
  // A CONNECT on a server with no connect listener yet is held for the one attached before open (Node would destroy it otherwise).
  const tunnel = net.connect(web);
  tunnel.write("CONNECT a.example:443 HTTP/1.1\r\nHost: a.example:443\r\n\r\n");
  server.on("connect", (_q: http.IncomingMessage, c: net.Socket) => c.end("HTTP/1.1 200 OK\r\n\r\n"));
  held.open();
  assert.equal(await answered, "ok");
  assert.equal(String((await rawData)[0]), "raw");
  const [head] = await once(tunnel, "data");
  assert.match(String(head), /^HTTP\/1.1 200/);
  tunnel.destroy();
  assert.deepEqual(order, ["/first"]);
  await Promise.all(held.bound.map((b) => b.close()));

  // abandon: what was held is dropped, every bind closes and its socket goes.
  const again = http.createServer(() => assert.fail("never served"));
  const second = await bindHeld([{ id: "web", server: again, at: { socket: web, access: "private" }, tls: false }], { soleBinder: true });
  const dropped = new Promise<string>((resolve) => http.get({ socketPath: web, path: "/held", agent: false }).on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error")));
  await new Promise((r) => setTimeout(r, 50));
  await second.abandon();
  assert.equal(await dropped, "ECONNRESET");
  assert.equal(fs.existsSync(web), false);
});
