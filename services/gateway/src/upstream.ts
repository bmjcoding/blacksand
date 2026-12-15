// One checked upstream exchange: resolve once through the policy's resolvers, refuse any answer outside the address rules, dial the
// checked numeric address with the original TLS name and Host, send the checked body, and wait for the response head within the
// connect and total bounds. An abort destroys the request at once. Nothing here retries or follows a redirect.
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { Readable } from "node:stream";
import type { AddressRules, Resolve } from "./transport.ts";
import { checkedRequest, resolveChecked } from "./transport.ts";

export class UpstreamFailure extends Error {
  /** `unsent`: nothing reached the upstream (resolution, connect, TLS). `sent`: bytes went out, so the outcome is unknown. */
  readonly stage: "unsent" | "sent";
  readonly timeout: boolean;
  constructor(stage: "unsent" | "sent", timeout: boolean, message: string) {
    super(message);
    this.stage = stage;
    this.timeout = timeout;
  }
}

export interface ExchangeOptions {
  method: string;
  headers: OutgoingHttpHeaders;
  /** The checked body, or a stream the caller has bounded (Git's pack, never buffered); a stream error fails the exchange. */
  body: Buffer | null | Readable;
  rules: AddressRules;
  resolve: Resolve;
  signal: AbortSignal;
  connectMs: number;
  /** The whole exchange's bound, from now: also the bound on waiting for the response head. */
  totalMs: number;
  ca?: Buffer | undefined;
  /** An internal cluster destination the policy marks so: the only case cleartext HTTP is allowed. */
  internal?: boolean;
  /** Called after resolution, before any byte is sent: the last authority recheck. Throwing stops the exchange unsent. */
  beforeSend?: () => void;
}

export async function exchange(url: URL, o: ExchangeOptions): Promise<{ response: IncomingMessage; destroy: () => void; sentAt: number }> {
  o.signal.throwIfAborted();
  // One absolute bound from here: resolution, connect, send and the response head all fit inside it.
  const deadline = Date.now() + o.totalMs;
  let addresses: string[];
  let late: NodeJS.Timeout | undefined;
  try {
    addresses = await Promise.race([
      resolveChecked(url.hostname.replace(/^\[|\]$/g, ""), o.rules, o.resolve, o.signal),
      new Promise<never>((_, reject) => (late = setTimeout(() => reject(new UpstreamFailure("unsent", true, "resolution ran past the time bound")), o.totalMs))),
    ]);
  } catch (error) {
    if (error instanceof UpstreamFailure) throw error;
    throw new UpstreamFailure("unsent", false, "the destination did not resolve to an allowed address");
  } finally {
    clearTimeout(late);
  }
  o.signal.throwIfAborted();
  o.beforeSend?.();
  return new Promise((resolve, reject) => {
    let sent = false;
    let settled = false;
    // The address is checked once more right before the dial (addendum §1 On-link: "recheck immediately before each numeric dial").
    const request = checkedRequest(url, { method: o.method, headers: o.headers, address: addresses[0]!, rules: o.rules, ...(o.ca ? { ca: o.ca } : {}), ...(o.internal ? { internal: true } : {}), timeoutMs: o.connectMs });
    const fail = (timeout: boolean, message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(total);
      clearTimeout(connect);
      o.signal.removeEventListener("abort", onAbort);
      request.destroy();
      reject(new UpstreamFailure(sent ? "sent" : "unsent", timeout, message));
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(total);
      clearTimeout(connect);
      request.destroy();
      reject(o.signal.reason);
    };
    const connect = setTimeout(() => fail(true, "connect timed out"), o.connectMs);
    const total = setTimeout(() => fail(true, "the upstream did not answer in time"), Math.max(1, deadline - Date.now()));
    o.signal.addEventListener("abort", onAbort, { once: true });
    request.on("socket", (socket) => {
      const ready = (): void => {
        clearTimeout(connect);
        sent = true;
      };
      socket.once("secureConnect", ready);
      if (url.protocol === "http:") socket.once("connect", ready);
    });
    request.on("error", () => fail(false, "the upstream connection failed"));
    request.on("response", (response) => {
      if (settled) return void response.destroy();
      settled = true;
      clearTimeout(total);
      clearTimeout(connect);
      o.signal.removeEventListener("abort", onAbort);
      const destroy = (): void => {
        response.destroy();
        request.destroy();
      };
      o.signal.addEventListener("abort", destroy, { once: true });
      resolve({ response, destroy, sentAt: Date.now() });
    });
    if (o.body instanceof Readable) {
      o.body.once("error", () => fail(false, "the request body was cut"));
      o.body.pipe(request);
    } else request.end(o.body ?? undefined);
  });
}

/** Read a whole response body of at most `maxBytes`, within `idleMs` between chunks and `totalMs` in all. Null when larger. */
export function readAll(response: IncomingMessage, maxBytes: number, idleMs: number, totalMs: number = idleMs): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let idle = setTimeout(() => done(new UpstreamFailure("sent", true, "the upstream went silent")), idleMs);
    const whole = setTimeout(() => done(new UpstreamFailure("sent", true, "the reply ran past the time bound")), totalMs);
    const done = (error: Error | null, value?: Buffer | null): void => {
      clearTimeout(idle);
      clearTimeout(whole);
      response.off("data", onData).off("end", onEnd).off("error", onError).off("aborted", onError);
      if (error) {
        response.destroy();
        reject(error);
      } else resolve(value ?? null);
    };
    const onData = (chunk: Buffer): void => {
      clearTimeout(idle);
      idle = setTimeout(() => done(new UpstreamFailure("sent", true, "the upstream went silent")), idleMs);
      total += chunk.length;
      if (total > maxBytes) {
        // Settle first: destroying emits `aborted` at once, which would otherwise read as a cut reply.
        done(null, null);
        return void response.destroy();
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => done(null, Buffer.concat(chunks));
    const onError = (): void => done(new UpstreamFailure("sent", false, "the upstream reply was cut"));
    response.on("data", onData).on("end", onEnd).on("error", onError).on("aborted", onError);
  });
}
