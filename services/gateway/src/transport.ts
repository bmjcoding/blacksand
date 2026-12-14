// One checked transport for every outbound connection of the gateway and of standing egress (S §6.5, addendum v2 §1 "Transport"
// and "On-link"): model operations, refresh, owner checks, JWKS, MCP, hooks, intranet, per-run CONNECT, standing CONNECT and fetch.
//
// - Resolve once, with the installation's own resolvers (never /etc/hosts or the ambient resolver), each lookup on its own
//   `Resolver`, cancelled with its pending A and AAAA queries when the caller's signal aborts (request abort or deadline). Both
//   families must answer: an address list or an explicit no-data (ENODATA); any other failure of either refuses the name. At least
//   one address, and every answer must be eligible. An IP literal in the gateway's own policy is checked as written.
// - Public IPv4 excludes every special-use range. Public IPv6 is `2000::/3` minus special use (`2001::/23`, `2001:db8::/32`,
//   `2002::/16`, `3fff::/20`); the IPv4 an IPv6 address can carry (6to4, Teredo) lies only in those excluded ranges, so raw and
//   embedded IPv4 are both public whenever the address is. Mapped, compatible, translated and NAT64 forms are never dialed, under
//   any rules; a site's own translation prefix belongs in `protectedCidrs`.
// - On-link: metadata, the host's own addresses, protected ranges, and (for public destinations) every directly attached prefix,
//   even a public one, are refused. The prefixes come from `os.networkInterfaces()` (or the injected inventory) plus the
//   installer's `protectedCidrs`; an inventory entry without a valid CIDR closes access (`addressAllowed` is false for all).
// - A private address passes only for an S §6.5 explicitly internal destination: RFC 1918 or ULA, inside a listed internal range,
//   and still never own, never-dialed or protected.
// - Recheck right before every numeric dial (`dial` and `checkedRequest` take the rules), and `EligibilityWatch` rechecks open
//   connections every poll so an interface change cuts both ends. Dial the checked number, keep the original name for TLS (SNI and
//   certificate check) and Host. No agent pool, no proxy environment, no second lookup, no redirects (Node's client follows none).
//
// Where it stops: names and paths are checked here; ports, peers and which resolvers a Pod can reach are enforced by NetworkPolicy.
// A resolver that lies can still pick among public addresses. The poll interval bounds how long an address that became on-link
// stays connected.
import { Resolver } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { getCACertificates } from "node:tls";

// One list per family: a single BlockList also matches IPv4 addresses against IPv4-mapped IPv6 rules, so ::ffff:0:0/96 would
// block every IPv4 address. (Started as a copy of the finite service proxy's lists, which stays as it is.)
const NON_PUBLIC_V4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NON_PUBLIC_V4.addSubnet(net, bits, "ipv4");
/** Global unicast IPv6. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
/** Special use inside 2000::/3: IETF protocol assignments (Teredo, benchmarking, ORCHID), documentation, 6to4. */
const SPECIAL_V6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) SPECIAL_V6.addSubnet(net, bits, "ipv6");
/** IPv6 forms that carry an IPv4 address for translation: never dialed. */
const TRANSLATED_V6 = new BlockList();
for (const [net, bits] of [["::", 96], ["::ffff:0:0", 96], ["::ffff:0:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48]] as const) TRANSLATED_V6.addSubnet(net, bits, "ipv6");

/** A public unicast address: IPv4 outside special use, IPv6 inside 2000::/3 outside special use. */
export function isPublic(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NON_PUBLIC_V4.check(address, "ipv4");
  if (family === 6) return GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6");
  return false;
}

/** Never dialed, whatever the rules: loopback, unspecified, link-local (cloud metadata included), multicast, broadcast and reserved. */
const NEVER_V4 = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) NEVER_V4.addSubnet(net, bits, "ipv4");
const NEVER_V6 = new BlockList();
for (const [net, bits] of [["::", 127], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["fd00:ec2::254", 128]] as const) NEVER_V6.addSubnet(net, bits, "ipv6");
/** The only private ranges a rule may open: RFC 1918 and ULA. */
const PRIVATE_V4 = new BlockList();
for (const [net, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) PRIVATE_V4.addSubnet(net, bits, "ipv4");
const PRIVATE_V6 = new BlockList();
PRIVATE_V6.addSubnet("fc00::", 7, "ipv6");

export interface CidrLists {
  v4: BlockList;
  v6: BlockList;
}

/** A pair of per-family lists (see the note on NON_PUBLIC_V4) for CIDRs such as "10.96.0.0/16"; throws on a malformed one. */
export function cidrLists(cidrs: readonly string[]): CidrLists {
  const v4 = new BlockList();
  const v6 = new BlockList();
  for (const cidr of cidrs) {
    const m = /^([0-9a-fA-F:.]+)\/(\d{1,3})$/.exec(cidr);
    const family = m ? isIP(m[1]!) : 0;
    const bits = m ? Number(m[2]) : -1;
    if (!m || family === 0 || bits > (family === 4 ? 32 : 128)) throw new Error(`not a CIDR: ${cidr}`);
    (family === 4 ? v4 : v6).addSubnet(m[1]!, bits, family === 4 ? "ipv4" : "ipv6");
  }
  return { v4, v6 };
}
const within = (lists: CidrLists, address: string) => (isIP(address) === 4 ? lists.v4.check(address, "ipv4") : lists.v6.check(address, "ipv6"));

/** The 16 bytes of an IPv6 address (dotted IPv4 tail included), or null. */
function v6Bytes(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let text = address.toLowerCase().replace(/%.*$/, "");
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[1]!.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, -dotted[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? (text.split("::") as [string, string]) : [text, null];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === null ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (groups.length !== 8) return null;
  return groups.flatMap((g) => {
    const n = parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
}

/**
 * The IPv4 address an IPv6 address carries in its last 32 bits when it is a mapped (::ffff:0:0/96), compatible (::/96),
 * translated (::ffff:0:0:0/96) or NAT64 (64:ff9b::/96) form; else the address itself. Used to compare such forms against
 * protected IPv4 addresses; the forms themselves are never dialed.
 */
export function embeddedV4(address: string): string {
  const b = v6Bytes(address);
  if (!b) return address;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const mapped = zero(0, 10) && b[10] === 0xff && b[11] === 0xff;
  const translated = zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12);
  const compatible = zero(0, 12) && !zero(12, 14);
  const nat64 = b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12);
  return mapped || translated || compatible || nat64 ? b.slice(12).join(".") : address;
}

/** The interface inventory: `os.networkInterfaces()` or a test's stand-in. */
export type Inventory = () => NodeJS.Dict<NetworkInterfaceInfo[]>;

/**
 * The host's own addresses and directly attached prefixes now (`skipInternal` leaves out loopback interfaces, for test stand-ins).
 * Throws when an entry has no valid CIDR: access then closes.
 */
export function onLink(inventory: Inventory = networkInterfaces, skipInternal = false): { own: Set<string>; attached: CidrLists } {
  const own = new Set<string>();
  const cidrs: string[] = [];
  for (const list of Object.values(inventory())) {
    for (const entry of list ?? []) {
      if (skipInternal && entry.internal) continue;
      const address = entry.address.toLowerCase().replace(/%.*$/, "");
      if (isIP(address) === 0 || typeof entry.cidr !== "string") throw new Error("the interface inventory has an entry without a valid address and CIDR");
      own.add(address);
      cidrs.push(entry.cidr.replace(/%[^/]*/, ""));
    }
  }
  return { own, attached: cidrLists(cidrs) };
}

export interface AddressRules {
  /** The destination is marked private (S §6.5): only then may an internal range pass. */
  private: boolean;
  /** Approved private ranges (RFC 1918 or ULA only; anything else listed opens nothing). */
  internalCidrs: readonly string[];
  /** Ranges never dialed: provider, token, infrastructure, scanner, gateway, management and translation networks. */
  protectedCidrs: readonly string[];
  /** The interface inventory (default `os.networkInterfaces`): tests inject interface changes here. */
  interfaces?: Inventory;
  /**
   * Test harnesses only: let 127.0.0.0/8 and ::1 through the never-list so loopback stand-ins can be dialed. server.ts and egress
   * build their rules from policy and never set this; every other never-dialed range stays refused.
   */
  allowLoopback?: true;
}

/** Whether one resolved or literal address may be dialed under `rules` now. A malformed rule or inventory throws. */
export function addressAllowed(address: string, rules: AddressRules): boolean {
  const family = isIP(address);
  if (family === 0 || address.includes("%")) return false;
  const a = address.toLowerCase();
  if (family === 6 && TRANSLATED_V6.check(a, "ipv6")) return false;
  const loopback = rules.allowLoopback === true && (family === 4 ? a.startsWith("127.") : a === "::1");
  if (!loopback && (family === 4 ? NEVER_V4.check(a, "ipv4") : NEVER_V6.check(a, "ipv6"))) return false;
  if (within(cidrLists(rules.protectedCidrs), a)) return false;
  // A loopback stand-in skips the host's own loopback interfaces (internal entries) but not any other attached prefix.
  const link = onLink(rules.interfaces, loopback);
  if (link.own.has(a)) return false;
  if (loopback || isPublic(a)) return !within(link.attached, a);
  const rfcPrivate = family === 4 ? PRIVATE_V4.check(a, "ipv4") : PRIVATE_V6.check(a, "ipv6");
  return rules.private && rfcPrivate && within(cidrLists(rules.internalCidrs), a);
}

/** `addressAllowed`, with a malformed inventory or rule read as "no". */
export function eligible(address: string, rules: AddressRules): boolean {
  try {
    return addressAllowed(address, rules);
  } catch {
    return false;
  }
}

/** Resolve a name to its A and AAAA answers. `signal` cancels the lookup, pending queries included. */
export type Resolve = (host: string, signal?: AbortSignal) => Promise<string[]>;

/** A lookup that did not give both families an answer or an explicit no-data, or was cancelled. */
export class ResolveFailed extends Error {}

/**
 * A resolver that asks only `servers` (the installation's listed resolvers), with a fresh `Resolver` per lookup: every A and AAAA
 * answer. Never /etc/hosts, never the ambient resolver. Each family must answer or say no-data (ENODATA); NXDOMAIN, SERVFAIL, a
 * timeout or a refused query of either family fails the lookup. An abort of `signal` cancels both pending queries.
 */
export function resolverFor(servers: readonly string[], o: { timeoutMs?: number } = {}): Resolve {
  if (servers.length === 0) throw new Error("at least one resolver is required");
  const options = o.timeoutMs === undefined ? {} : { timeout: o.timeoutMs, tries: 1 };
  new Resolver(options).setServers([...servers]); // malformed servers throw here, at load
  return async (host, signal) => {
    signal?.throwIfAborted();
    const resolver = new Resolver(options);
    resolver.setServers([...servers]);
    const onAbort = (): void => resolver.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
      signal?.throwIfAborted();
      const of = (r: PromiseSettledResult<string[]>): string[] => {
        if (r.status === "fulfilled") return r.value;
        if ((r.reason as NodeJS.ErrnoException)?.code === "ENODATA") return [];
        throw new ResolveFailed(`${host} did not resolve: ${(r.reason as NodeJS.ErrnoException)?.code ?? "error"}`);
      };
      return [...of(v4), ...of(v6)];
    } finally {
      signal?.removeEventListener("abort", onAbort);
      resolver.cancel();
    }
  };
}

/** The checked transport refused a destination: no answer, a failed lookup, or an answer the rules refuse. */
export class AddressRefused extends Error {
  readonly reason: "no-address" | "address-refused";
  constructor(reason: "no-address" | "address-refused") {
    super(reason);
    this.reason = reason;
  }
}

/**
 * The addresses `host` may be dialed at, IPv4 first. An IP literal (bracketed or not) is checked as written and never resolved. A
 * name is resolved once; a failed lookup or no answer is `no-address`, any answer the rules refuse is `address-refused`. An abort
 * of `signal` cancels the lookup and rejects with its reason.
 */
export async function resolveChecked(host: string, rules: AddressRules, resolve: Resolve, signal?: AbortSignal): Promise<string[]> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) {
    if (!eligible(bare, rules)) throw new AddressRefused("address-refused");
    return [bare];
  }
  let answers: string[];
  try {
    answers = await resolve(bare.toLowerCase().replace(/\.$/, ""), signal);
  } catch {
    signal?.throwIfAborted();
    throw new AddressRefused("no-address");
  }
  signal?.throwIfAborted();
  if (answers.length === 0) throw new AddressRefused("no-address");
  if (!answers.every((a) => eligible(a, rules))) throw new AddressRefused("address-refused");
  return [...answers.filter((a) => isIP(a) === 4), ...answers.filter((a) => isIP(a) === 6)];
}

/** The URL's hostname as TLS and Host carry it (brackets removed). */
export const tlsHost = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/**
 * A request to `url` sent to `address`, an address resolveChecked returned: the socket goes to that number only (the lookup
 * answers with it alone, after rechecking it against `rules` when given), while SNI, certificate check and Host keep the URL's
 * hostname. HTTPS, or plain HTTP only when the caller marks the destination internal. A fresh agent per request (agent: false), so
 * no pooled socket, and no proxy environment variable applies.
 */
/**
 * The roots a public fetch trusts (addendum §4; run fix F2): Node's bundled roots plus the host's system store (macOS keychain
 * trust settings, the Linux CA bundle). A TLS-inspection root installed on the host is then trusted too: keep inspection off on
 * the Builder. `system` is a test seam for the host store.
 */
export function publicRoots(system: () => readonly string[] = () => getCACertificates("system")): string[] {
  return [...new Set([...getCACertificates("bundled"), ...system()])];
}

export function checkedRequest(url: URL, o: { method: string; headers: http.OutgoingHttpHeaders; address: string; ca?: Buffer | readonly string[]; timeoutMs?: number; internal?: boolean; rules?: AddressRules }): http.ClientRequest {
  const family = isIP(o.address);
  if (family === 0) throw new Error("checkedRequest needs a checked numeric address");
  const secure = url.protocol === "https:";
  if (!secure && !(url.protocol === "http:" && o.internal === true)) throw new Error("cleartext only to an internal destination");
  const lookup: NonNullable<http.RequestOptions["lookup"]> = (_hostname, options, callback) => {
    // The recheck right before the dial: an interface change since resolution refuses here.
    if (o.rules && !eligible(o.address, o.rules)) return void (callback as (e: Error) => void)(new AddressRefused("address-refused"));
    if (typeof options === "object" && options.all) (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: o.address, family }]);
    else callback(null, o.address, family);
  };
  const host = tlsHost(url);
  const options: https.RequestOptions = {
    method: o.method,
    headers: o.headers,
    agent: false,
    lookup,
    ...(o.timeoutMs === undefined ? {} : { timeout: o.timeoutMs }),
    ...(secure && isIP(host) === 0 ? { servername: host } : {}),
    ...(secure && o.ca ? { ca: o.ca as Buffer | string[] } : {}),
  };
  return secure ? https.request(url, options) : http.request(url, options);
}

/**
 * A TCP connection to a checked numeric address (CONNECT tunnels), given up after `timeoutMs`. When `rules` are given the address
 * is rechecked right before the dial. `signal` (the run's or listener's cut) destroys a pending connect at once, so a cut leaves no
 * half-open socket waiting out the connect timeout.
 */
export function dial(address: string, port: number, timeoutMs: number, signal?: AbortSignal, rules?: AddressRules): Promise<Socket> {
  if (isIP(address) === 0) return Promise.reject(new Error("dial needs a checked numeric address"));
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (rules && !eligible(address, rules)) return Promise.reject(new AddressRefused("address-refused"));
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port, timeout: timeoutMs });
    const onAbort = (): void => void socket.destroy(signal!.reason instanceof Error ? signal!.reason : new Error("dial cut"));
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      signal?.removeEventListener("abort", onAbort);
      socket.setTimeout(0);
      socket.removeAllListeners("error");
      socket.removeAllListeners("timeout");
      resolve(socket);
    });
    socket.once("timeout", () => socket.destroy(new Error("connect timeout")));
    socket.once("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}

/**
 * Dial checked `addresses` in order until one connects (null when none does, or `signal` is cut). An address the pre-dial recheck
 * refuses rejects with AddressRefused and ends the attempt: the answer stopped being eligible (an on-link change between DNS and
 * dial), so it is the caller's 403 `policy_denied`, never a 502, and no further address of that answer is dialed.
 */
export async function dialFirst(addresses: readonly string[], port: number, timeoutMs: number, signal: AbortSignal, rules: AddressRules, dialer: typeof dial = dial): Promise<{ socket: Socket; address: string } | null> {
  for (const address of addresses) {
    if (signal.aborted) return null;
    const socket = await dialer(address, port, timeoutMs, signal, rules).catch((error: unknown) => {
      if (error instanceof AddressRefused) throw error;
      return null;
    });
    if (socket) return { socket, address };
  }
  return null;
}

/**
 * The local poll that keeps open connections eligible (addendum §1 "poll locally every second while tunnels or fetches are
 * active"): while at least one address is watched, every `pollMs` each watched address is checked against its rules with a fresh
 * interface inventory, and the `lost` callback of each that is no longer eligible runs once (the caller cuts both ends). No timer
 * runs while nothing is watched. `setInterval`/`clearInterval` are injectable for fake time.
 */
export class EligibilityWatch {
  readonly #pollMs: number;
  readonly #timers: { setInterval: typeof setInterval; clearInterval: typeof clearInterval };
  readonly #watched = new Set<{ address: string; rules: AddressRules; lost: () => void }>();
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(pollMs: number, timers: { setInterval: typeof setInterval; clearInterval: typeof clearInterval } = { setInterval, clearInterval }) {
    if (!Number.isSafeInteger(pollMs) || pollMs <= 0) throw new Error("pollMs must be a positive integer");
    this.#pollMs = pollMs;
    this.#timers = timers;
  }

  /** Watch `address`; returns the function that stops watching it. */
  watch(address: string, rules: AddressRules, lost: () => void): () => void {
    const entry = { address, rules, lost };
    this.#watched.add(entry);
    this.#timer ??= this.#timers.setInterval(() => this.poll(), this.#pollMs);
    return () => this.#remove(entry);
  }

  /** One poll now (the timer calls this). */
  poll(): void {
    for (const entry of [...this.#watched]) {
      if (eligible(entry.address, entry.rules)) continue;
      this.#remove(entry);
      entry.lost();
    }
  }

  get size(): number {
    return this.#watched.size;
  }

  #remove(entry: { address: string; rules: AddressRules; lost: () => void }): void {
    this.#watched.delete(entry);
    if (this.#watched.size === 0 && this.#timer !== null) {
      this.#timers.clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}
