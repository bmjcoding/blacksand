// The one CONNECT pump (addendum v2 §1 "Bounds and audit"), shared by the gateway's per-run CONNECT adapter (connect.ts) and
// standing egress (egress.ts). Each caller admits, resolves, checks and dials; this file owns both sockets from accept to close.
//
//   const t = new Tunnel(client, earlyBytes, (end) => { …account…; return replacementRefusal | null });
//   t.refuse(refusal)                 before the 200: answer the refusal (407 with its challenge) and close
//   t.open(upstream, head, limits)    count the initial head first, write the 200, forward the head, pump both ways
//   t.close(result)                   cut both ends at any time (kill, suspension, lost eligibility, shutdown)
//
// - Both sockets are tracked from the start: the client from construction (read from then on, so a disconnect during the caller's
//   lookup or dial is seen at once; bytes sent before the 200 are held, bounded, and forwarded after the head), the upstream from
//   `open` (a tunnel already closed destroys an upstream handed to it). Either side's close, error or end ends the other.
// - Bytes both ways, the initial head and early bytes included, count against one combined cap before they are forwarded, so the cap is never
//   crossed on the wire. Idle and lifetime timers cut. Writes respect backpressure (a full side pauses the other).
// - Finalizes once: timers cleared, both ends destroyed, `onEnd` called exactly once with the result, the refusal (if any), byte
//   counts and whether the 200 went out. Before the 200 a refusal is answered (status, `x-blacksand-refusal`, empty body); after it
//   the only signal left is the cut.
// Where protection ends: the tunnel is opaque. Nothing here sees, interprets or constrains the bytes (TLS stays end to end).
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Refusal } from "./http.ts";

export interface TunnelLimits {
  idleMs: number;
  lifetimeMs: number;
  /** Combined bytes both ways, the initial head included. */
  bytes: number;
}

export interface TunnelEnd {
  result: string;
  refusal: Refusal | null;
  up: number;
  down: number;
  established: boolean;
}

/** Answer a refusal on a raw CONNECT socket before any 200: status line, the code header, no body, then close. */
export function answerRefusal(client: Duplex, refusal: Refusal): void {
  if (client.destroyed) return;
  const challenge = refusal.status === 407 ? 'Proxy-Authenticate: Basic realm="blacksand"\r\n' : "";
  client.end(`HTTP/1.1 ${refusal.status} ${refusal.code}\r\n${challenge}x-blacksand-refusal: ${refusal.code}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, () => client.destroy());
}

export class Tunnel {
  readonly #client: Socket;
  readonly #onEnd: (end: TunnelEnd) => Refusal | null | void;
  #upstream: Socket | null = null;
  #finished = false;
  #established = false;
  #up = 0;
  #down = 0;
  #idle: NodeJS.Timeout | undefined;
  #lifetime: NodeJS.Timeout | undefined;
  #early: Buffer[] = [];
  #earlyBytes = 0;
  #onEarly: (chunk: Buffer) => void;

  /**
   * Track `client` from now. Bytes it sends before the 200 are held (at most `earlyBytes`, else the tunnel closes with "limit") and
   * forwarded after the head, counted like it; reading them is also what lets a disconnect during lookup or dial be seen at once.
   */
  constructor(client: Socket, earlyBytes: number, onEnd: (end: TunnelEnd) => Refusal | null | void) {
    this.#client = client;
    this.#onEnd = onEnd;
    client.on("error", () => this.close("error"));
    client.once("close", () => this.close(this.#established ? "ok" : "cancel"));
    client.once("end", () => {
      if (!this.#established) this.close("cancel");
    });
    client.on("data", this.#onEarly = (chunk: Buffer) => {
      this.#earlyBytes += chunk.length;
      if (this.#earlyBytes > earlyBytes) return this.close("limit");
      this.#early.push(chunk);
    });
  }

  get finished(): boolean {
    return this.#finished;
  }

  get established(): boolean {
    return this.#established;
  }

  /** Before the 200: answer `refusal` and finish. After it, the same as a cut. */
  refuse(refusal: Refusal, result = "refused"): void {
    this.close(result, refusal);
  }

  /** Start forwarding through `upstream`, a dialed, checked connection. */
  open(upstream: Socket, head: Buffer, limits: TunnelLimits): void {
    if (this.#finished) return void upstream.destroy();
    this.#upstream = upstream;
    const client = this.#client;
    upstream.on("error", () => this.close("error"));
    upstream.once("close", () => this.close("ok"));
    const touch = (): void => {
      clearTimeout(this.#idle);
      this.#idle = setTimeout(() => this.close("timeout"), limits.idleMs);
    };
    const within = (n: number): boolean => this.#up + this.#down + n <= limits.bytes;
    touch();
    this.#lifetime = setTimeout(() => this.close("timeout"), limits.lifetimeMs);
    client.off("data", this.#onEarly);
    const first = Buffer.concat([head, ...this.#early]);
    this.#early = [];
    if (!within(first.length)) return this.close("limit");
    this.#up += first.length;
    this.#established = true;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (first.length) upstream.write(first);
    client.on("data", (chunk: Buffer) => {
      if (this.#finished) return;
      if (!within(chunk.length)) return this.close("limit");
      this.#up += chunk.length;
      touch();
      if (!upstream.write(chunk)) client.pause();
    });
    upstream.on("data", (chunk: Buffer) => {
      if (this.#finished) return;
      if (!within(chunk.length)) return this.close("limit");
      this.#down += chunk.length;
      touch();
      if (!client.write(chunk)) upstream.pause();
    });
    upstream.on("drain", () => client.resume());
    client.on("drain", () => upstream.resume());
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
  }

  /** Finish once: cut both ends and report. */
  close(result: string, refusal: Refusal | null = null): void {
    if (this.#finished) return;
    this.#finished = true;
    clearTimeout(this.#idle);
    clearTimeout(this.#lifetime);
    this.#upstream?.destroy();
    let answer = refusal;
    try {
      answer = this.#onEnd({ result, refusal, up: this.#up, down: this.#down, established: this.#established }) ?? refusal;
    } finally {
      if (answer && !this.#established) answerRefusal(this.#client, answer);
      else this.#client.destroy();
    }
  }
}
