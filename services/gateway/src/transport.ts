// One checked transport for every outbound connection (S §6.5): model
// operations, refresh, owner checks, JWKS, MCP, hooks, intranet and CONNECT.
//
// - Resolve once, with the installation's own resolvers (never /etc/hosts or
//   the ambient resolver), and check every answer; an IP literal is checked
//   as written. One failed answer refuses the name.
// - Public addresses only by default. A private address passes only when the
//   destination is marked private and the address is RFC 1918 or ULA and
//   inside a listed internal range. Loopback, unspecified, link-local,
//   cloud metadata, multicast, the gateway's own addresses and protected
//   ranges are always refused, in their IPv4-mapped and NAT64 forms too.
// - Dial the checked numeric address, keep the URL's hostname for TLS (SNI and
//   certificate check) and Host. No agent pool, no proxy environment, no
//   redirects (Node's client follows none).
//
// Where it stops: names and paths are checked here; ports, peers and which
// resolvers the Pod can reach are enforced by NetworkPolicy. A resolver that
// lies can still pick among public addresses.

import { Resolver } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";

// ---- COPIED from proxy.ts:392-412 (6092e20), isPublic and its block lists ----
// One list per family: a single BlockList also matches IPv4 addresses against
// IPv4-mapped IPv6 rules, so ::ffff:0:0/96 would block every IPv4 address.
const NON_PUBLIC_V4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NON_PUBLIC_V4.addSubnet(net, bits, "ipv4");
// IPv6, including the forms that embed an IPv4 address (mapped, NAT64, 6to4, Teredo).
const NON_PUBLIC_V6 = new BlockList();
for (const [net, bits] of [
  ["::", 127], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) NON_PUBLIC_V6.addSubnet(net, bits, "ipv6");

export function isPublic(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NON_PUBLIC_V4.check(address, "ipv4");
  if (family === 6) return !NON_PUBLIC_V6.check(address, "ipv6");
  return false;
}
// ---- end of COPIED code ----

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

/** A pair of per-family lists (see the note on NON_PUBLIC_V4) for CIDRs such as "10.96.0.0/16"; throws on a malformed one. */
export function cidrLists(cidrs: readonly string[]): { v4: BlockList; v6: BlockList } {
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
const within = (lists: { v4: BlockList; v6: BlockList }, address: string) => (isIP(address) === 4 ? lists.v4.check(address, "ipv4") : lists.v6.check(address, "ipv6"));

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

/** The IPv4 address inside an IPv4-mapped (::ffff:0:0/96) or NAT64 (64:ff9b::/96) address; else the address itself. */
export function embeddedV4(address: string): string {
  const b = v6Bytes(address);
  if (!b) return address;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const mapped = zero(0, 10) && b[10] === 0xff && b[11] === 0xff;
  const nat64 = b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12);
  return mapped || nat64 ? b.slice(12).join(".") : address;
}

/** The gateway's own interface addresses: dialing one would reach the gateway itself. */
function ownAddresses(): Set<string> {
  return new Set(Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address.toLowerCase().replace(/%.*$/, ""))));
}

export interface AddressRules {
  /** The destination is marked private (S §6.5): only then may an internal range pass. */
  private: boolean;
  /** Approved private ranges (RFC 1918 or ULA only; anything else listed opens nothing). */
  internalCidrs: readonly string[];
  /** Ranges never dialed: provider, token, infrastructure, scanner, gateway and management networks. */
  protectedCidrs: readonly string[];
  /**
   * Test harnesses only: let 127.0.0.0/8 and ::1 through the never-list so loopback stand-ins can be dialed. server.ts builds
   * its rules from the policy and never sets this; every other never-dialed range stays refused.
   */
  allowLoopback?: true;
}

/**
 * Whether one resolved or literal address may be dialed under `rules`. An
 * IPv4-mapped or NAT64 address is judged as the IPv4 address it carries.
 */
export function addressAllowed(address: string, rules: AddressRules): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  const plain = embeddedV4(address.toLowerCase());
  const plainFamily = isIP(plain);
  const loopback = rules.allowLoopback === true && (plainFamily === 4 ? plain.startsWith("127.") : plain === "::1");
  if (!loopback && (plainFamily === 4 ? NEVER_V4.check(plain, "ipv4") : NEVER_V6.check(plain, "ipv6"))) return false;
  if (within(cidrLists(rules.protectedCidrs), plain)) return false;
  if (loopback) return true;
  const own = ownAddresses();
  if (own.has(plain) || own.has(address.toLowerCase())) return false;
  if (isPublic(plain)) return true;
  const rfcPrivate = plainFamily === 4 ? PRIVATE_V4.check(plain, "ipv4") : PRIVATE_V6.check(plain, "ipv6");
  return rules.private && rfcPrivate && within(cidrLists(rules.internalCidrs), plain);
}

export type Resolve = (host: string) => Promise<string[]>;

/**
 * A resolver that asks only `servers` (the installation's listed resolvers):
 * every A and AAAA answer. Never /etc/hosts, never the ambient resolver.
 * A family with no answer contributes none; both failing gives [].
 */
export function resolverFor(servers: readonly string[], o: { timeoutMs?: number } = {}): Resolve {
  if (servers.length === 0) throw new Error("at least one resolver is required");
  const resolver = new Resolver(o.timeoutMs === undefined ? {} : { timeout: o.timeoutMs, tries: 1 });
  resolver.setServers([...servers]);
  return async (host) => {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return [...(v4.status === "fulfilled" ? v4.value : []), ...(v6.status === "fulfilled" ? v6.value : [])];
  };
}

/** The checked transport refused a destination: no answer, or an answer the rules refuse. */
export class AddressRefused extends Error {
  readonly reason: "no-address" | "address-refused";
  constructor(reason: "no-address" | "address-refused") {
    super(reason);
    this.reason = reason;
  }
}

/**
 * The addresses `host` may be dialed at, IPv4 first. An IP literal (bracketed
 * or not) is checked as written and never resolved. A name is resolved once;
 * no answer, or any answer the rules refuse, refuses the name.
 */
export async function resolveChecked(host: string, rules: AddressRules, resolve: Resolve): Promise<string[]> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) {
    if (!addressAllowed(bare, rules)) throw new AddressRefused("address-refused");
    return [bare];
  }
  const answers = await resolve(bare.toLowerCase().replace(/\.$/, ""));
  if (answers.length === 0) throw new AddressRefused("no-address");
  if (!answers.every((a) => addressAllowed(a, rules))) throw new AddressRefused("address-refused");
  return [...answers.filter((a) => isIP(a) === 4), ...answers.filter((a) => isIP(a) === 6)];
}

/** The URL's hostname as TLS and Host carry it (brackets removed). */
export const tlsHost = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/**
 * A request to `url` sent to `address`, an address resolveChecked returned:
 * the socket goes to that number only (the lookup answers with it alone),
 * while SNI, certificate check and Host keep the URL's hostname. HTTPS, or
 * plain HTTP only when the caller marks the destination internal. A fresh
 * agent per request (agent: false), so no pooled socket, and no proxy
 * environment variable applies.
 */
export function checkedRequest(url: URL, o: { method: string; headers: http.OutgoingHttpHeaders; address: string; ca?: Buffer; timeoutMs?: number; internal?: boolean }): http.ClientRequest {
  const family = isIP(o.address);
  if (family === 0) throw new Error("checkedRequest needs a checked numeric address");
  const secure = url.protocol === "https:";
  if (!secure && !(url.protocol === "http:" && o.internal === true)) throw new Error("cleartext only to an internal destination");
  const lookup: NonNullable<http.RequestOptions["lookup"]> = (_hostname, options, callback) => {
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
    ...(secure && o.ca ? { ca: o.ca } : {}),
  };
  return secure ? https.request(url, options) : http.request(url, options);
}

/**
 * A TCP connection to a checked numeric address (CONNECT tunnels), given up after `timeoutMs`. `signal` (the run's cut) destroys
 * a pending connect at once, so a killed run leaves no half-open socket waiting out the connect timeout.
 */
export function dial(address: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  if (isIP(address) === 0) return Promise.reject(new Error("dial needs a checked numeric address"));
  if (signal?.aborted) return Promise.reject(signal.reason);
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
