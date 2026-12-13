// The CONNECT listener's tunnels (S §6.5 bullets 1–2, §2.1 carriers). server.ts makes the listener (TLS on every non-loopback
// hop) and answers any plain request 405; this file handles its 'connect' events.
//
// Order: Origin refused; exactly one `Proxy-Authorization: Basic` (no other carrier) whose canonical base64 (≤ 700 characters)
// decodes to `run:<run key>`; the live run; charge `tunnels` and `calls`; an exact canonical `host:port` granted in the run's
// effective egress, never a provider, token, JWKS, MCP, hook, intranet or gateway listener destination; resolve once through
// the checked transport (the grant's private bit chooses the internal rules); a private grant is also refused when any address
// it resolved to is one a gateway destination (vendor, refresh, JWKS, MCP, hook, intranet) resolves to now; sync `accept` naming
// only the approved host and port; recheck; dial the checked numeric address, cut at once by the run's signal. Bytes both ways count against `tunnelBytes` from the first (the initial head
// included); idle (`capacity.idleMs`), connect (`capacity.connectMs`) and lifetime (`tunnelSeconds`) are bounded. A kill, close,
// expiry or narrowing past the grant cuts the tunnel. `end` records byte counts and milliseconds only.
// Where its protection ends: the tunnel is opaque. No TLS interception, so the guard never sees its bytes; the grant names the
// destination and NetworkPolicy enforces ports and peers. The resolved-address check is by address, any port, at connect time:
// a public grant is not compared (public rules already refuse every internal address, and vendor CDN addresses are shared), and
// a name that changes its answers between this check and a destination's own later resolution is not caught.
import type http from "node:http";
import { type BlockList, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Gateway } from "./context.ts";
import type { EgressGrant } from "./ed25519-jwt.ts";
import { Refusal } from "./http.ts";
import { refusalOf, resultOf } from "./mcp.ts";
import { RecordsUnavailable } from "./records.ts";
import type { Attempt, Result, Run } from "./runs.ts";
import { cidrLists, dial, embeddedV4, resolveChecked } from "./transport.ts";

export const PROXY_AUTH_MAX = 700;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const PORT = /^(?:[1-9][0-9]{0,4})$/;

/** The run key a CONNECT carries: exactly one `Proxy-Authorization: Basic <canonical base64 of run:<key>>` and no other carrier. */
export function connectKey(request: http.IncomingMessage): string | null {
  const values = request.headersDistinct["proxy-authorization"];
  if (!values || values.length !== 1 || request.headers.authorization !== undefined || request.headers["x-api-key"] !== undefined) return null;
  const m = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(values[0]!);
  if (!m || m[1]!.length > PROXY_AUTH_MAX) return null;
  const decoded = Buffer.from(m[1]!, "base64");
  // Node's decoder skips what it does not understand: encoding again shows whether the text was canonical base64.
  if (decoded.toString("base64") !== m[1]) return null;
  const text = decoded.toString("latin1");
  const key = /^run:([0-9a-f]{64})$/.exec(text);
  return key ? key[1]! : null;
}

/** `host:port` exactly as a grant spells it: a lowercase name with no trailing dot, or a dotted IPv4 / bracketed IPv6 literal. */
export function connectTarget(target: string): { host: string; port: number } | null {
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]+):([0-9]+)$/.exec(target);
  if (!m || !PORT.test(m[2]!)) return null;
  const port = Number(m[2]);
  if (port > 65535) return null;
  const raw = m[1]!;
  const host = raw.startsWith("[") ? raw.slice(1, -1) : raw;
  if (raw.startsWith("[") ? isIP(host) !== 6 : !(HOST.test(host) || isIP(host) === 4)) return null;
  return { host, port };
}

/** Destinations a tunnel may never reach, whatever a grant says (S §6.5): every one the gateway itself calls or listens on. */
export function protectedAuthorities(gw: Gateway): Set<string> {
  const policy = gw.policy;
  const of = (u: string): string => {
    const url = new URL(u);
    return `${url.hostname.replace(/^\[|\]$/g, "")}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
  };
  const out = new Set<string>();
  for (const route of policy.routes.values()) out.add(of(route.url));
  for (const provider of policy.providers.values()) if (provider.refresh) out.add(of(provider.refresh.url));
  for (const hook of policy.hooks.values()) out.add(of(hook.url));
  if (policy.mcp) out.add(of(policy.mcp.url));
  for (const endpoint of policy.intranet.values()) out.add(of(`${endpoint.origin}/`));
  for (const principal of policy.principals.values()) if (principal.jwksUrl) out.add(of(principal.jwksUrl));
  for (const l of Object.values(policy.listeners)) if ("port" in l) out.add(`${l.host}:${l.port}`);
  return out;
}

/**
 * The addresses the gateway's own outbound destinations resolve to now (S §6.5 "check resolved addresses against protected
 * networks"): routes that can be dispatched (not `off`), the refresh URL of a provider with such a route, JWKS hosts, MCP, hooks
 * and intranet origins. An `off` route is never resolved, so a sandbox cannot make the gateway look up ungranted vendor hosts.
 * Resolution is bounded by `capacity.connectMs` and the run's cut. Throws when one gives no answer: an alias the gateway cannot
 * tell apart from a protected destination is refused, never guessed.
 */
export async function protectedAddresses(gw: Gateway, signal: AbortSignal): Promise<{ v4: BlockList; v6: BlockList }> {
  const policy = gw.policy;
  const live = [...policy.routes.values()].filter((r) => r.route !== "off");
  const liveProviders = new Set(live.map((r) => r.provider));
  const urls = [
    ...live.map((r) => r.url),
    ...[...policy.providers.values()].flatMap((p) => (p.refresh && liveProviders.has(p.provider) ? [p.refresh.url] : [])),
    ...[...policy.hooks.values()].map((h) => h.url),
    ...(policy.mcp ? [policy.mcp.url] : []),
    ...[...policy.intranet.values()].map((e) => `${e.origin}/`),
    ...[...policy.principals.values()].flatMap((p) => (p.jwksUrl ? [p.jwksUrl] : [])),
  ];
  const hosts = [...new Set(urls.map((u) => new URL(u).hostname.replace(/^\[|\]$/g, "")))];
  let timer: NodeJS.Timeout | undefined;
  const bounded = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("protected destinations did not resolve in time")), gw.policy.capacity.connectMs);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  try {
    const answers = await Promise.race([
      Promise.all(hosts.map(async (host) => {
        if (isIP(host)) return [host];
        const found = await gw.resolve(host);
        if (found.length === 0) throw new Error(`no answer for ${host}`);
        return found;
      })),
      bounded,
    ]);
    return cidrLists(answers.flat().map((a) => embeddedV4(a.toLowerCase())).map((a) => `${a}/${isIP(a) === 4 ? 32 : 128}`));
  } finally {
    clearTimeout(timer);
  }
}

const sameGrant = (a: EgressGrant, b: EgressGrant): boolean => a.host === b.host && a.port === b.port && a.private === b.private;

export function attachConnect(gw: Gateway, server: http.Server): void {
  server.on("connect", (request: http.IncomingMessage, client: Duplex, head: Buffer) => {
    client.on("error", () => client.destroy());
    void tunnel(gw, request, client as Socket, head);
  });
}

function answer(client: Duplex, refusal: Refusal): void {
  if (client.destroyed) return;
  const challenge = refusal.status === 407 ? 'Proxy-Authenticate: Basic realm="blacksand"\r\n' : "";
  client.end(`HTTP/1.1 ${refusal.status} ${refusal.code}\r\n${challenge}x-blacksand-refusal: ${refusal.code}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, () => client.destroy());
}

async function tunnel(gw: Gateway, request: http.IncomingMessage, client: Socket, head: Buffer): Promise<void> {
  let run: Run;
  try {
    if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call the gateway.");
    // The same blocked check as every other plane, before any carrier is read (S §8.1).
    if (!gw.records.healthy) throw new Refusal(503, "records_unavailable", "The gateway is not serving.");
    if (gw.runs.stateBlocked()) throw new Refusal(503, "state_unavailable", "The gateway is not serving until the owner recovers its state.");
    const key = connectKey(request);
    if (key === null) throw new Refusal(407, "proxy_auth_required", "CONNECT takes Proxy-Authorization: Basic run:<run key> only.");
    try {
      run = gw.runs.byRunKey(key);
    } catch (error) {
      // Killed runs read as killed; anything else about the key is one answer, so a caller learns nothing about other runs.
      throw error instanceof Refusal && error.code === "run_killed" ? error : new Refusal(407, "proxy_auth_required", "No live run holds that key.");
    }
  } catch (error) {
    const refusal = error instanceof Refusal ? error : new Refusal(407, "proxy_auth_required", "Authentication failed.");
    gw.runs.deny(null, refusal.code, refusal.status, null);
    return answer(client, refusal);
  }

  const controller = new AbortController();
  const target = connectTarget(request.url ?? "");
  let grant: EgressGrant | undefined;
  let attempt: Attempt | null = null;
  let charged = false;
  let finished = false;
  let established = false;
  let upstream: Socket | null = null;
  let up = 0;
  let down = 0;
  let started = gw.now();
  let idle: NodeJS.Timeout | undefined;
  let lifetime: NodeJS.Timeout | undefined;
  const untrack = run.track({ abort: (reason) => controller.abort(reason), allowed: (e) => grant === undefined || e.grants.egress.some((g) => sameGrant(g, grant!)) });
  const close = (result: Result, refusal: Refusal | null): void => {
    if (finished) return;
    finished = true;
    clearTimeout(idle);
    clearTimeout(lifetime);
    upstream?.destroy();
    if (charged) gw.runs.releaseTunnel(run);
    try {
      if (attempt) attempt.end(result, { bytes_up: up, bytes_down: down, ms: gw.now() - started, ...(refusal ? { refusal: refusal.code } : {}) });
      else if (refusal && refusal.status !== 499) gw.runs.deny(run, refusal.code, refusal.status, "connect");
    } catch {
      if (refusal) refusal = new Refusal(503, "records_unavailable", "The gateway cannot record this tunnel.");
    }
    untrack();
    // Before the 200 a refusal is answered; after it the only signal left is the cut.
    if (refusal && !established) answer(client, refusal);
    else client.destroy();
  };
  controller.signal.addEventListener("abort", () => {
    const reason = controller.signal.reason instanceof Refusal ? controller.signal.reason : new Refusal(499, "cancel", "cut");
    close(resultOf(reason), reason);
  }, { once: true });
  client.once("close", () => close(established ? "ok" : "cancel", null));

  try {
    // S §6.1 step 3: the tunnel and its call are charged before anything else is looked at, refusals included.
    if (!gw.runs.charge(run, "tunnels")) throw new Refusal(429, "budget_exhausted", "The run has all the tunnels it may open.");
    charged = true;
    if (!target) throw new Refusal(400, "invalid_request", "CONNECT names host:port exactly.");
    grant = run.effective!.grants.egress.find((g) => g.host === target.host && g.port === target.port);
    // Rechecked at every connect against the loaded policy, though the policy already refused such grants at load.
    if (!grant || protectedAuthorities(gw).has(`${target.host}:${target.port}`)) throw new Refusal(403, "policy_denied", "The run is not granted that destination.");
    const recheck = (): void => {
      gw.runs.assertLive(run);
      if (!gw.records.healthy) throw new RecordsUnavailable("records are unavailable");
      controller.signal.throwIfAborted();
      if (!run.effective!.grants.egress.some((g) => sameGrant(g, grant!))) throw new Refusal(403, "policy_denied", "A renewal narrowed the run past this tunnel.");
    };
    let addresses: string[];
    try {
      addresses = await resolveChecked(target.host, grant.private ? gw.rules.internal : gw.rules.public, gw.resolve);
    } catch {
      controller.signal.throwIfAborted();
      throw new Refusal(403, "policy_denied", "The destination did not resolve to an allowed address.");
    }
    if (grant.private) {
      const taken = await protectedAddresses(gw, controller.signal).catch(() => null);
      controller.signal.throwIfAborted();
      const hits = (a: string): boolean => {
        const plain = embeddedV4(a.toLowerCase());
        return isIP(plain) === 4 ? taken!.v4.check(plain, "ipv4") : taken!.v6.check(plain, "ipv6");
      };
      if (!taken || addresses.some(hits)) throw new Refusal(403, "policy_denied", "The destination resolves to an address the gateway itself calls.");
    }
    recheck();
    // Accept before dialing: the line names the approved host and port only.
    attempt = gw.runs.accept(run, "call", { operation: "connect", opKind: "tunnel", host: grant.host, port: grant.port, private: grant.private }, { inputBytes: 0, outputTokens: null, model: false });
    started = gw.now();
    const limits = run.effective!.limits;
    for (const address of addresses) {
      if (finished) return;
      upstream = await dial(address, target.port, gw.policy.capacity.connectMs, controller.signal).catch(() => null);
      if (upstream) break;
    }
    if (finished) return void upstream?.destroy();
    if (!upstream) throw new Refusal(502, "upstream_error", "The destination could not be reached.");
    recheck();
    const socket = upstream;
    socket.on("error", () => close("error", null));
    socket.once("close", () => close("ok", null));
    const touch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => close("timeout", null), gw.policy.capacity.idleMs);
    };
    touch();
    lifetime = setTimeout(() => close("timeout", null), limits.tunnelSeconds * 1000);
    // Bytes are counted before they are forwarded, so the cap is never crossed on the wire.
    const within = (n: number): boolean => up + down + n <= limits.tunnelBytes;
    if (head.length) {
      if (!within(head.length)) return close("limit", null);
      up += head.length;
    }
    established = true;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.write(head);
    client.on("data", (chunk: Buffer) => {
      if (finished) return;
      if (!within(chunk.length)) return close("limit", null);
      up += chunk.length;
      touch();
      if (!socket.write(chunk)) client.pause();
    });
    socket.on("data", (chunk: Buffer) => {
      if (finished) return;
      if (!within(chunk.length)) return close("limit", null);
      down += chunk.length;
      touch();
      if (!client.write(chunk)) socket.pause();
    });
    socket.on("drain", () => client.resume());
    client.on("drain", () => socket.resume());
    client.on("end", () => socket.end());
    socket.on("end", () => client.end());
  } catch (error) {
    const refusal = controller.signal.aborted && controller.signal.reason instanceof Refusal ? controller.signal.reason : refusalOf(error);
    close(resultOf(refusal), refusal);
  }
}
