// The CONNECT listener's tunnels (S §6.5 bullets 1–2, §2.1 carriers). server.ts makes the listener (TLS on every non-loopback
// hop) and answers any plain request 405; this file handles its 'connect' events.
//
// Order: Origin refused; exactly one `Proxy-Authorization: Basic` (no other carrier) whose canonical base64 (≤ 700 characters)
// decodes to `run:<run key>`; the live run; charge `tunnels` and `calls`; an exact `name:port` (names.ts: a DNS name, never an IP
// literal, explicit decimal port, matching Host when present) granted in the run's
// effective egress, never one of the policy's `protectedAuthorities` (provider, token, JWKS, MCP, hook, intranet, Git app or
// gateway listener); resolve once through the checked transport (the grant's private bit chooses the internal rules); a private
// grant is also refused when any address it resolved to is one the policy's `dialedHosts` resolve to now; sync `accept` naming
// only the approved host and port; recheck; dial the checked numeric address (rechecked against the rules right before the dial: a refused
// one is 403 `policy_denied` and no further address is dialed),
// cut at once by the run's signal; then tunnel.ts pumps: bytes both ways count against `tunnelBytes` from the first (the initial
// head included); idle (`capacity.idleMs`), connect (`capacity.connectMs`) and lifetime (`tunnelSeconds`) are bounded. A kill,
// close, expiry or narrowing past the grant cuts the tunnel. `end` records byte counts and milliseconds only. This file stays the
// per-run adapter (admission, charging, grants, records); standing egress (egress.ts) shares only names.ts, transport.ts and tunnel.ts.
// Where its protection ends: the tunnel is opaque. No TLS interception, so the guard never sees its bytes; the grant names the
// destination; what else the agent's host can reach is its VM's network to decide. The resolved-address check is by address, any port, at connect time:
// a public grant is not compared (public rules already refuse every internal address, and vendor CDN addresses are shared), and
// a name that changes its answers between this check and a destination's own later resolution is not caught.
import type http from "node:http";
import { type BlockList, isIP, type Socket } from "node:net";
import type { Gateway } from "./context.ts";
import type { EgressGrant } from "./ed25519-jwt.ts";
import { Refusal } from "./http.ts";
import { refusalOf, resultOf } from "./mcp.ts";
import { RecordsUnavailable } from "./records.ts";
import type { Attempt, Result, Run } from "./runs.ts";
import { parseConnectTarget } from "./names.ts";
import { AddressRefused, cidrLists, dialFirst, embeddedV4, resolveChecked } from "./transport.ts";
import { Tunnel, answerRefusal } from "./tunnel.ts";

export const PROXY_AUTH_MAX = 700;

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

/**
 * The addresses the gateway's own outbound destinations resolve to now (S §6.5 "check resolved addresses against protected
 * networks"): the loaded policy's `dialedHosts`, its one protected-destination derivation (routes that can be dispatched, the
 * refresh host of a provider with such a route, JWKS, MCP, hooks, intranet and the Git apps' origins). An `off` route is never
 * resolved, so a sandbox cannot make the gateway look up ungranted vendor hosts. Resolution is bounded by `capacity.connectMs`
 * and the run's cut. Throws when one gives no answer: an alias the gateway cannot tell apart from a protected destination is
 * refused, never guessed.
 */
export async function protectedAddresses(gw: Gateway, signal: AbortSignal): Promise<{ v4: BlockList; v6: BlockList }> {
  const hosts = [...gw.policy.dialedHosts];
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

/** The run-lookup refusals CONNECT answers as they are; every other one is the single 407. */
const PASSED: ReadonlySet<string> = new Set(["run_killed", "issuer_suspended", "state_unavailable"]);

const sameGrant = (a: EgressGrant, b: EgressGrant): boolean => a.host === b.host && a.port === b.port && a.private === b.private;

/** Handle CONNECT on `server`, a connect bind of logical path `path`: only keys of runs whose issuer uses that path resolve. */
export function attachConnect(gw: Gateway, server: http.Server, path: string): void {
  server.on("connect", (request: http.IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    void tunnel(gw, request, client, head, path);
  });
}

async function tunnel(gw: Gateway, request: http.IncomingMessage, client: Socket, head: Buffer, path: string): Promise<void> {
  let run: Run;
  try {
    if (request.headers.origin !== undefined) throw new Refusal(403, "origin_forbidden", "Browser origins may not call the gateway.");
    // The same blocked check as every other plane, before any carrier is read (S §8.1).
    if (!gw.records.healthy) throw new Refusal(503, "records_unavailable", "The gateway is not serving.");
    if (gw.runs.stateBlocked()) throw new Refusal(503, "state_unavailable", "The gateway is not serving until the owner recovers its state.");
    const key = connectKey(request);
    if (key === null) throw new Refusal(407, "proxy_auth_required", "CONNECT takes Proxy-Authorization: Basic run:<run key> only.");
    try {
      run = gw.runs.byRunKey(key, path);
    } catch (error) {
      // Killed runs read as killed, a suspended issuer (live or a denial-only hash after restart) as suspended (addendum §3 step
      // 3), a fenced state as unavailable; anything else about the key is one answer, so a caller learns nothing about other runs.
      throw error instanceof Refusal && PASSED.has(error.code) ? error : new Refusal(407, "proxy_auth_required", "No live run holds that key.");
    }
  } catch (error) {
    const refusal = error instanceof Refusal ? error : new Refusal(407, "proxy_auth_required", "Authentication failed.");
    gw.runs.deny(null, refusal.code, refusal.status, null);
    return answerRefusal(client, refusal);
  }

  const controller = new AbortController();
  const target = parseConnectTarget(request.url ?? "", request.headersDistinct.host);
  let grant: EgressGrant | undefined;
  let attempt: Attempt | null = null;
  let charged = false;
  let started = gw.now();
  const untrack = run.track({ abort: (reason) => controller.abort(reason), allowed: (e) => grant === undefined || e.grants.egress.some((g) => sameGrant(g, grant!)) });
  const pipe = new Tunnel(client, run.effective!.limits.tunnelBytes, ({ result, refusal, up, down }) => {
    // A client gone mid-lookup or mid-dial cancels that work, so no accept is recorded after the tunnel ended.
    if (!controller.signal.aborted) controller.abort(new Refusal(499, "cancel", "cut"));
    if (charged) gw.runs.releaseTunnel(run);
    let answer: Refusal | null = null;
    try {
      if (attempt) attempt.end(result as Result, { bytes_up: up, bytes_down: down, ms: gw.now() - started, ...(refusal ? { refusal: refusal.code } : {}) });
      else if (refusal && refusal.status !== 499) gw.runs.deny(run, refusal.code, refusal.status, "connect");
    } catch {
      if (refusal) answer = new Refusal(503, "records_unavailable", "The gateway cannot record this tunnel.");
    } finally {
      untrack();
    }
    return answer;
  });
  const close = (result: Result, refusal: Refusal | null): void => pipe.close(result, refusal);
  controller.signal.addEventListener("abort", () => {
    const reason = controller.signal.reason instanceof Refusal ? controller.signal.reason : new Refusal(499, "cancel", "cut");
    close(resultOf(reason), reason);
  }, { once: true });

  try {
    // S §6.1 step 3: the tunnel and its call are charged before anything else is looked at, refusals included.
    if (!gw.runs.charge(run, "tunnels")) throw new Refusal(429, "budget_exhausted", "The run has all the tunnels it may open.");
    charged = true;
    if (!target) throw new Refusal(400, "invalid_request", "CONNECT names host:port exactly.");
    grant = run.effective!.grants.egress.find((g) => g.host === target.host && g.port === target.port);
    // Rechecked at every connect against the loaded policy, though the policy already refused such grants at load.
    if (!grant || gw.policy.protectedAuthorities.has(`${target.host}:${target.port}`)) throw new Refusal(403, "policy_denied", "The run is not granted that destination.");
    const recheck = (): void => {
      gw.runs.assertLive(run);
      if (!gw.records.healthy) throw new RecordsUnavailable("records are unavailable");
      controller.signal.throwIfAborted();
      if (!run.effective!.grants.egress.some((g) => sameGrant(g, grant!))) throw new Refusal(403, "policy_denied", "A renewal narrowed the run past this tunnel.");
    };
    const rules = grant.private ? gw.rules.internal : gw.rules.public;
    let addresses: string[];
    try {
      addresses = await resolveChecked(target.host, rules, gw.resolve, controller.signal);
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
    // Each numeric dial rechecks its address against the rules (interfaces may have changed since resolution): a refused one is
    // 403 policy_denied and ends the attempt.
    let upstream: Socket | null;
    try {
      upstream = (await dialFirst(addresses, target.port, gw.policy.capacity.connectMs, controller.signal, rules))?.socket ?? null;
    } catch (error) {
      throw error instanceof AddressRefused ? new Refusal(403, "policy_denied", "The destination stopped being eligible.") : error;
    }
    if (pipe.finished) return void upstream?.destroy();
    if (!upstream) throw new Refusal(502, "upstream_error", "The destination could not be reached.");
    recheck();
    pipe.open(upstream, head, { idleMs: gw.policy.capacity.idleMs, lifetimeMs: limits.tunnelSeconds * 1000, bytes: limits.tunnelBytes });
  } catch (error) {
    const refusal = controller.signal.aborted && controller.signal.reason instanceof Refusal ? controller.signal.reason : refusalOf(error);
    close(resultOf(refusal), refusal);
  }
}
