// The one bind helper (addendum v2 §1 "Unix binds"; fixture `unix`, `modes`): every listener of every role (gateway, egress,
// signer) binds through here, so a socket is never wider than its rule for any instant and never served before it is checked.
//
// API (small on purpose):
//   bindAll(specs, { soleBinder, system? }) → Bound[]   bind a role's whole listener set, or none: one unsafe bind closes them all
//   bindHeld(specs, { soleBinder, system? }) → Held     bindAll before any state is touched, serving nothing until `open()`
//   tlsPair(cert, key) → TlsPair                          a certificate and key that match, for a listener with `tls === true`
//   BindUnsafe (code "bind_unsafe")                        every refusal; the role exits 1 `bind_unsafe` before readiness
//   Bound.close()                                          close the server, remove its socket only if it is still the one bound
//
// Unix rules, checked before the bind and again on the socket after it:
// - The path is absolute and normalized, its UTF-8 bytes plus the terminator fit the platform's `sun_path` (Darwin 104, Linux 108),
//   and the socket sits directly in its leaf directory. No component is a symlink.
// - Every ancestor of the leaf is a real directory owned by root or the binder and writable by neither group nor others (root
//   provisions them).
// - The leaf is a binder-owned directory. Shared (a connector group): group = the listener's numeric gid, mode 0750 on Darwin and
//   2750 on Linux (setgid required there, so the socket inherits the group); socket 0660 in that group. Private: leaf 0700 in the
//   binder's primary group, socket 0600. Any other mode or special bit refuses, as does an ACL where one can be seen (`ls -ld`).
// - The socket is created under a restrictive umask (restored before `listen` returns, so concurrent binds never see each other's),
//   then its type, owner, group and exact mode are verified, and the leaf is checked again.
// - A leftover socket is removed only by the fenced sole binder (`soleBinder: true`), only when it is a socket the binder owns, only
//   after a connection to it is refused, and only if it is unchanged (same device and inode) between the probe and the removal. A
//   live socket, anything else at the path, or another binder refuses.
// TCP: an IP literal host, never a name; a non-loopback TCP listener must be TLS. TLS on either kind is selected solely by
// `tls === true`, and the server must then be a `tls.Server` (and must not be one otherwise).
//
// Where protection ends: these checks see the file system as it is at bind time. Root, or the owner of the binder's uid, can still
// change modes later; the checks see standard mode bits and `ls -ld`'s ACL mark only (no xattr API in Node). `system` makes the
// platform and every identity and stat call injectable, so the Linux rules are tested on a Mac.
import { execFileSync } from "node:child_process";
import { X509Certificate, createPrivateKey } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

export class BindUnsafe extends Error {
  readonly code = "bind_unsafe";
  constructor(message: string) {
    super(message);
    this.name = "BindUnsafe";
  }
}

export interface TlsPair {
  cert: Buffer;
  key: Buffer;
}

/** A socket in a leaf a connector group may enter (0660 in 0750/2750), or one only the binder may use (0600 in 0700). */
export type UnixAt = { socket: string; access: "shared"; gid: number } | { socket: string; access: "private" };
export type TcpAt = { host: string; port: number };

export interface BindSpec {
  /** The listener's id, for messages and readiness. */
  id: string;
  server: net.Server;
  at: UnixAt | TcpAt;
  /** True exactly when the policy says `tls === true`; `server` must then be a `tls.Server`. */
  tls: boolean;
}

export interface Bound {
  id: string;
  socket: string | null;
  port: number | null;
  close(): Promise<void>;
}

export interface StatLike {
  uid: number;
  gid: number;
  mode: number;
  dev: number;
  ino: number;
  isDirectory(): boolean;
  isSocket(): boolean;
  isSymbolicLink(): boolean;
}

/** The platform and every call the checks make. `realSystem` is the process itself. */
export interface BindSystem {
  platform: "darwin" | "linux";
  uid(): number;
  /** The binder's primary gid. */
  gid(): number;
  lstat(file: string): StatLike | null;
  chmod(file: string, mode: number): void;
  unlink(file: string): void;
  umask(mask: number): number;
  /** Whether `file` carries an ACL; null when it cannot be seen. */
  acl(file: string): boolean | null;
  /** Connect to a Unix socket: "refused" when nothing listens, "live" when something answers, "other" for anything else. */
  probe(socket: string): Promise<"refused" | "live" | "other">;
}

const SUN_PATH = { darwin: 104, linux: 108 } as const;

function aclMark(file: string, platform: BindSystem["platform"]): boolean | null {
  try {
    // Absolute path, no PATH lookup, empty environment. Darwin's `ls -lde` lists each ACL entry on its own " N: …" line (its "+"
    // mark is hidden behind "@" when the file also has extended attributes); GNU `ls -ld` marks an ACL with "+" after the mode.
    if (platform === "darwin") return /\n *\d+: /.test(execFileSync("/bin/ls", ["-lde", file], { encoding: "utf8", timeout: 5000, env: {} }));
    return execFileSync("/bin/ls", ["-ld", file], { encoding: "utf8", timeout: 5000, env: {} }).charAt(10) === "+";
  } catch {
    return null;
  }
}

function probeSocket(socket: string): Promise<"refused" | "live" | "other"> {
  return new Promise((resolve) => {
    const s = net.connect(socket);
    const done = (answer: "refused" | "live" | "other"): void => {
      s.destroy();
      resolve(answer);
    };
    s.setTimeout(2000, () => done("other"));
    s.once("connect", () => done("live"));
    s.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED" ? "refused" : "other"));
  });
}

const PLATFORM: BindSystem["platform"] = process.platform === "linux" ? "linux" : "darwin";

export const realSystem: BindSystem = {
  platform: PLATFORM,
  uid: () => process.getuid!(),
  gid: () => process.getgid!(),
  lstat: (file) => {
    try {
      return fs.lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  chmod: (file, mode) => fs.chmodSync(file, mode),
  unlink: (file) => fs.unlinkSync(file),
  umask: (mask) => process.umask(mask),
  acl: (file) => aclMark(file, PLATFORM),
  probe: probeSocket,
};

/** A certificate and private key that match and are valid now; throws BindUnsafe otherwise. */
export function tlsPair(cert: Buffer, key: Buffer, now = Date.now()): TlsPair {
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(cert);
    if (!x509.checkPrivateKey(createPrivateKey(key))) throw new Error("mismatch");
  } catch {
    throw new BindUnsafe("the TLS key does not match its certificate");
  }
  if (Date.parse(x509.validFrom) > now || Date.parse(x509.validTo) <= now) throw new BindUnsafe("the TLS certificate is not currently valid");
  return { cert, key };
}

const octal = (mode: number): string => (mode & 0o7777).toString(8).padStart(4, "0");

/** A shared leaf's mode: 0750, with setgid on Linux so the socket inherits the connector group (2750). */
export const SHARED_LEAF_MODE: Readonly<Record<BindSystem["platform"], number>> = { darwin: 0o750, linux: 0o2750 };

/** Every ancestor of `leaf` is a real directory owned by root or the binder and not group- or other-writable; throws BindUnsafe. */
export function checkAncestors(leaf: string, sys: BindSystem): void {
  const uid = sys.uid();
  for (let dir = path.dirname(leaf); ; dir = path.dirname(dir)) {
    const st = sys.lstat(dir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new BindUnsafe(`${dir} is not a real directory`);
    if (st.uid !== 0 && st.uid !== uid) throw new BindUnsafe(`${dir} is owned by uid ${st.uid}, not root or the binder`);
    if (st.mode & 0o022) throw new BindUnsafe(`${dir} is writable by group or others (${octal(st.mode)})`);
    if (dir === path.dirname(dir)) return;
  }
}

function expected(at: UnixAt, sys: BindSystem): { gid: number; leafMode: number; socketMode: number; umask: number } {
  if (at.access === "private") return { gid: sys.gid(), leafMode: 0o700, socketMode: 0o600, umask: 0o177 };
  return { gid: at.gid, leafMode: SHARED_LEAF_MODE[sys.platform], socketMode: 0o660, umask: 0o117 };
}

function checkLeaf(leaf: string, want: ReturnType<typeof expected>, sys: BindSystem): StatLike {
  const st = sys.lstat(leaf);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new BindUnsafe(`${leaf} is not a real directory`);
  if (st.uid !== sys.uid()) throw new BindUnsafe(`${leaf} is owned by uid ${st.uid}, not the binder (${sys.uid()})`);
  if (st.gid !== want.gid) throw new BindUnsafe(`${leaf} has gid ${st.gid}, not ${want.gid}`);
  if ((st.mode & 0o7777) !== want.leafMode) throw new BindUnsafe(`${leaf} has mode ${octal(st.mode)}, not ${octal(want.leafMode)}`);
  if (sys.acl(leaf) === true) throw new BindUnsafe(`${leaf} carries an ACL`);
  return st;
}

function checkSocket(socket: string, want: ReturnType<typeof expected>, sys: BindSystem): StatLike {
  const st = sys.lstat(socket);
  if (!st || !st.isSocket()) throw new BindUnsafe(`${socket} is not a socket after the bind`);
  if (st.uid !== sys.uid()) throw new BindUnsafe(`${socket} is owned by uid ${st.uid}`);
  if (st.gid !== want.gid) throw new BindUnsafe(`${socket} has gid ${st.gid}, not ${want.gid}`);
  if ((st.mode & 0o7777) !== want.socketMode) throw new BindUnsafe(`${socket} has mode ${octal(st.mode)}, not ${octal(want.socketMode)}`);
  if (sys.acl(socket) === true) throw new BindUnsafe(`${socket} carries an ACL`);
  return st;
}

/** The path rules that need no file system: absolute, normalized, socket directly in its leaf, within `sun_path`. */
export function checkSocketPath(socket: string, platform: BindSystem["platform"]): void {
  if (!path.isAbsolute(socket) || path.normalize(socket) !== socket || socket.endsWith("/")) throw new BindUnsafe(`${socket} is not an absolute, normalized path`);
  if (path.dirname(socket) === "/") throw new BindUnsafe(`${socket} needs its own leaf directory`);
  const bytes = Buffer.byteLength(socket, "utf8") + 1;
  if (bytes > SUN_PATH[platform]) throw new BindUnsafe(`${socket} takes ${bytes} bytes with its terminator, over ${platform}'s ${SUN_PATH[platform]}`);
}

/**
 * `checkSocketPath` for every supported platform at once, i.e. the stricter `sun_path`: offline validation (`validate --kind`, the
 * bundle) does not know the host a policy will run on. Bind and connector paths alike; throws BindUnsafe.
 */
export function checkSocketPathAnywhere(socket: string): void {
  for (const platform of Object.keys(SUN_PATH) as BindSystem["platform"][]) checkSocketPath(socket, platform);
}

async function removeStale(socket: string, sys: BindSystem, soleBinder: boolean): Promise<void> {
  const before = sys.lstat(socket);
  if (!before) return;
  if (!before.isSocket() || before.isSymbolicLink()) throw new BindUnsafe(`${socket} exists and is not a socket`);
  if (!soleBinder) throw new BindUnsafe(`${socket} exists and only the fenced sole binder may remove it`);
  if (before.uid !== sys.uid()) throw new BindUnsafe(`${socket} is a socket owned by uid ${before.uid}`);
  const answer = await sys.probe(socket);
  if (answer !== "refused") throw new BindUnsafe(answer === "live" ? `${socket} is live: another binder holds it` : `${socket} could not be probed`);
  const after = sys.lstat(socket);
  if (!after || after.dev !== before.dev || after.ino !== before.ino || !after.isSocket()) throw new BindUnsafe(`${socket} changed while it was probed`);
  sys.unlink(socket);
}

function listenNow(server: net.Server, start: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(new BindUnsafe(`bind failed: ${error.message}`));
    server.once("error", onError);
    server.once("listening", () => {
      server.off("error", onError);
      resolve();
    });
    start();
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
}

async function bindUnix(spec: BindSpec & { at: UnixAt }, sys: BindSystem, soleBinder: boolean): Promise<Bound> {
  const { socket } = spec.at;
  checkSocketPath(socket, sys.platform);
  const leaf = path.dirname(socket);
  const want = expected(spec.at, sys);
  checkAncestors(leaf, sys);
  checkLeaf(leaf, want, sys);
  await removeStale(socket, sys, soleBinder);
  // The bind syscall happens inside listen(); the umask goes back before it returns, so no other file sees it.
  await listenNow(spec.server, () => {
    const previous = sys.umask(want.umask);
    try {
      spec.server.listen(socket);
    } finally {
      sys.umask(previous);
    }
  });
  let st: StatLike;
  try {
    sys.chmod(socket, want.socketMode);
    st = checkSocket(socket, want, sys);
    checkLeaf(leaf, want, sys);
  } catch (error) {
    await closeServer(spec.server);
    throw error instanceof BindUnsafe ? error : new BindUnsafe(`${socket}: ${(error as Error).message}`);
  }
  return {
    id: spec.id,
    socket,
    port: null,
    async close() {
      await closeServer(spec.server);
      // Node removes its own socket file on close; anything at the path now is another file and stays.
      const now = sys.lstat(socket);
      if (now && now.isSocket() && now.dev === st.dev && now.ino === st.ino) sys.unlink(socket);
    },
  };
}

async function bindTcp(spec: BindSpec & { at: TcpAt }): Promise<Bound> {
  const { host, port } = spec.at;
  const family = net.isIP(host);
  if (family === 0) throw new BindUnsafe(`${spec.id}: TCP host ${host} must be an IP literal`);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new BindUnsafe(`${spec.id}: port ${port} is not a port`);
  const loopback = family === 4 ? host.startsWith("127.") : host === "::1";
  if (!loopback && !spec.tls) throw new BindUnsafe(`${spec.id}: a non-loopback TCP listener must be TLS`);
  await listenNow(spec.server, () => spec.server.listen(port, host));
  return { id: spec.id, socket: null, port: (spec.server.address() as net.AddressInfo).port, close: () => closeServer(spec.server) };
}

/**
 * Bind every spec, in order, or none: the first unsafe bind closes those already bound (removing their sockets) and throws
 * BindUnsafe. Ids, socket paths and TCP addresses must be unique within the set.
 */
export async function bindAll(specs: readonly BindSpec[], o: { soleBinder: boolean; system?: BindSystem }): Promise<Bound[]> {
  const sys = o.system ?? realSystem;
  const seen = new Set<string>();
  for (const spec of specs) {
    // Port 0 (a test's ephemeral port) is the one address that may repeat.
    const address = "socket" in spec.at ? `unix:${spec.at.socket}` : spec.at.port === 0 ? null : `tcp:${spec.at.host}:${spec.at.port}`;
    for (const key of [`id:${spec.id}`, ...(address ? [address] : [])]) {
      if (seen.has(key)) throw new BindUnsafe(`${spec.id}: ${key} appears twice`);
      seen.add(key);
    }
    if ((spec.server instanceof tls.Server) !== spec.tls) throw new BindUnsafe(`${spec.id}: tls is ${spec.tls} but the server ${spec.tls ? "is not" : "is"} TLS`);
  }
  const bound: Bound[] = [];
  try {
    for (const spec of specs) bound.push("socket" in spec.at ? await bindUnix(spec as BindSpec & { at: UnixAt }, sys, o.soleBinder) : await bindTcp(spec as BindSpec & { at: TcpAt }));
  } catch (error) {
    await Promise.all(bound.map((b) => b.close().catch(() => undefined)));
    throw error instanceof BindUnsafe ? error : new BindUnsafe((error as Error).message);
  }
  return bound;
}

/** A role's binds made before its state is touched, serving nothing until `open()`. */
export interface Held {
  bound: Bound[];
  /** The role is ready: deliver what was held, in order, and serve from now on. */
  open(): void;
  /** A later startup step failed: drop what was held and every connection, close every bind and remove its socket. */
  abandon(): Promise<void>;
}

/** Events that start work: requests on HTTP(S) servers, connections on plain net servers. Connections are accepted meanwhile. */
const HTTP_WORK = new Set(["request", "checkContinue", "checkExpectation", "connect", "upgrade"]);

/**
 * Bind early, serve late (run fix F1): bind the whole set through `bindAll` before the role reads or writes any state, so a live
 * copy is never taken over (its sockets refuse the bind, `bind_unsafe`) and two starts at once leave exactly one bound, with no
 * lock file. Until `open()`, every event that starts work is held in order: connections are still accepted and count against
 * each server's own budgets (`maxConnections`, the per-source counts, header and handshake timeouts), but no handler runs, so
 * handlers may use state the role opens after the bind. A CONNECT held on a server that has no `connect` listener yet is
 * delivered to the one attached by `open()`; anything nobody listens for at `open()` is destroyed.
 */
export async function bindHeld(specs: readonly BindSpec[], o: { soleBinder: boolean; system?: BindSystem }): Promise<Held> {
  let state: "held" | "open" | "dropped" = "held";
  type Emit = (this: net.Server, event: string | symbol, ...args: unknown[]) => boolean;
  const held: { server: net.Server; emit: Emit; event: string; args: unknown[] }[] = [];
  const placeholders: { server: net.Server; listener: () => void }[] = [];
  const restore: (() => void)[] = [];
  const socketOf = (event: string, args: unknown[]): net.Socket => (event === "connection" ? args[0] : event === "connect" || event === "upgrade" ? args[1] : (args[0] as http.IncomingMessage).socket) as net.Socket;
  const isHttp = (server: net.Server): server is http.Server | https.Server => server instanceof http.Server || server instanceof https.Server;
  for (const { id, server } of specs) if (!isHttp(server) && server instanceof tls.Server) throw new BindUnsafe(`${id}: a plain TLS server cannot be held (use https or net)`);
  for (const { server } of specs) {
    const work = isHttp(server) ? HTTP_WORK : new Set(["connection"]);
    const emit = server.emit as Emit;
    server.emit = function (this: net.Server, event: string | symbol, ...args: unknown[]): boolean {
      if (typeof event !== "string" || !work.has(event) || state === "open") return emit.call(this, event, ...args);
      if (state === "dropped") return (socketOf(event, args).destroy(), true);
      held.push({ server: this, emit, event, args });
      return true;
    } as net.Server["emit"];
    restore.push(() => void (server.emit = emit as net.Server["emit"]));
    // Node destroys a CONNECT before emitting it when no listener exists: hold it for the one the role attaches before open().
    if (isHttp(server) && server.listenerCount("connect") === 0) {
      const listener = (): void => undefined;
      server.on("connect", listener);
      placeholders.push({ server, listener });
    }
  }
  let bound: Bound[];
  try {
    bound = await bindAll(specs, o);
  } catch (error) {
    state = "dropped";
    for (const r of restore) r();
    throw error;
  }
  return {
    bound,
    open() {
      if (state !== "held") return;
      state = "open";
      for (const { server, listener } of placeholders) server.off("connect", listener);
      for (const r of restore) r();
      for (const h of held.splice(0)) if (h.server.listenerCount(h.event) === 0 || !h.emit.call(h.server, h.event, ...h.args)) socketOf(h.event, h.args).destroy();
    },
    async abandon() {
      if (state === "held") state = "dropped";
      for (const h of held.splice(0)) socketOf(h.event, h.args).destroy();
      for (const { server } of specs) if (isHttp(server)) server.closeAllConnections();
      await Promise.all(bound.map((b) => b.close().catch(() => undefined)));
    },
  };
}
