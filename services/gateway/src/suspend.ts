// Durable issuer suspension's channel between the gateway and standing egress (addendum v2 §3 steps 4–5; fixture `suspend`).
//
// Wire: one persistent Unix stream on egress's `suspend` socket, strict LF-terminated JSON lines of at most 64 KiB, one publisher.
//   egress → gateway  hello  {"v":1,"nonce","volume","generation","digest"}      fresh nonce, the persisted watermark
//   gateway → egress  frame  {"v":1,"nonce","volume","policySha256","generation","suspended":[iss…]}   replay, change, heartbeat
//   egress → gateway  ack    {"v":1,"nonce","generation","digest","applied":true}  after the frame is applied (and persisted)
// `digest` is lowercase SHA-256 of the compact UTF-8 JSON of only {"v":1,"volume":…,"generation":…,"suspended":[…]} in that order,
// issuer ids sorted (ASCII), no LF (`snapshotDigest`). `policySha256` is egress's own pinned policy digest, compared on every frame
// separately from `digest`, so a policy change alone keeps generation and digest.
//
// Egress side (`SuspendReceiver`; egress.ts binds the socket with listen.ts and hands it each connection):
// - One publisher at a time; a second connection is closed. The hello goes out at once; a valid frame must follow within the lease.
// - Every frame: exact keys, v 1, our nonce, our volume, our policy digest, unique issuer ids the policy knows. A lower generation
//   than the watermark (stale), or the same generation with another digest (equivocation), is a bad frame. Only the initialized null
//   digest accepts any set at its generation.
// - Apply: block first (`hooks.block` with the union of the old and new sets: newly suspended issuers' paths are cut and fetches
//   cancelled before anything else), persist a changed watermark before opening anything or replying, then narrow to the new set,
//   renew the lease, open permission and ACK. An identical heartbeat renews the lease without a disk write.
// - No cached permission at boot: closed until a snapshot applies on a live channel. A disconnect, bad frame or lease expiry
//   closes permission (`hooks.state(false, "suspend_unavailable")`, all production egress cut). A failed persist fences the
//   receiver until restart (`state_unavailable`): blocks stay, nothing is ACKed or opened again.
//
// Gateway side (`SuspendPublisher`, for worker C's admin suspend/resume):
//   const p = new SuspendPublisher({ socket, volume, policySha256: <egress pin>, heartbeatMs, ackMs,
//                                    snapshot: { generation, suspended }, backoff: { minMs, maxMs }, onState? });
//   p.start();                                  connect; on each hello, replay the current snapshot
//   await p.publish({ generation, suspended }); resolves only on the matching ACK within ackMs, else disconnects and rejects
//   p.ready()                                   connected and the current snapshot ACKed (gate admission on it)
//   await p.close();
// It heartbeats the current frame every heartbeatMs, disconnects when any ACK is overdue past ackMs or does not match, refuses a
// hello whose generation is ahead of its own (or equal with another digest: rollback or equivocation) and reconnects with backoff
// doubling from minMs to maxMs. A publish never lowers the generation, nor changes the set at the same generation.
// Where protection ends: the channel authenticates by file permission (the socket's group admits only the gateway's user) and by
// the pins in each frame; silent partition is detected only within the lease.
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import type { SuspendConfig } from "./egress-policy.ts";
import type { Watermark } from "./egress-state.ts";
import { parseStrictJson } from "./json.ts";

export const FRAME_BYTES = 64 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;

export interface Snapshot {
  generation: number;
  suspended: readonly string[];
}

/** The digest of a snapshot: SHA-256 hex of compact `{"v":1,"volume","generation","suspended"}` with ids sorted. */
export function snapshotDigest(volume: string, generation: number, suspended: readonly string[]): string {
  const sorted = [...suspended].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify({ v: 1, volume, generation, suspended: sorted }), "utf8").digest("hex");
}

/** Split a stream into LF lines of at most `maxBytes` (LF included); `bad` on an overlong line. */
function lines(socket: net.Socket, maxBytes: number, line: (text: Buffer) => void, bad: () => void): void {
  let buffered = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (let at = buffered.indexOf(0x0a); at !== -1; at = buffered.indexOf(0x0a)) {
      if (at + 1 > maxBytes) return bad();
      const one = buffered.subarray(0, at);
      buffered = buffered.subarray(at + 1);
      line(one);
      if (socket.destroyed) return;
    }
    if (buffered.length >= maxBytes) bad();
  });
}

function parseLine(text: Buffer, keys: readonly string[]): Record<string, unknown> | null {
  try {
    const value = parseStrictJson(text, { maxBytes: FRAME_BYTES, maxDepth: 2 });
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const got = Object.keys(value).sort().join(",");
    return got === [...keys].sort().join(",") && (value as Record<string, unknown>).v === 1 ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const send = (socket: net.Socket, value: unknown): void => void socket.write(`${JSON.stringify(value)}\n`);

// ---- egress side ----

export interface ReceiverHooks {
  /** Cut pending and open work on every path any of `suspended` uses, and cancel those issuers' fetches. Called before persisting. */
  block(suspended: ReadonlySet<string>): void;
  /** Permission opened (a snapshot applied on a live channel) or closed (with the code new work is refused with). */
  state(open: boolean, code: "suspend_unavailable" | "state_unavailable" | null): void;
}

export class SuspendReceiver {
  readonly #config: SuspendConfig;
  readonly #policySha256: string;
  readonly #persist: (watermark: Watermark) => void;
  readonly #hooks: ReceiverHooks;
  #watermark: Watermark;
  #suspended = new Set<string>();
  #publisher: { socket: net.Socket; nonce: string } | null = null;
  #lease: NodeJS.Timeout | undefined;
  #open = false;
  #fenced = false;

  constructor(o: { config: SuspendConfig; policySha256: string; watermark: Watermark; persist: (watermark: Watermark) => void; hooks: ReceiverHooks }) {
    this.#config = o.config;
    this.#policySha256 = o.policySha256;
    this.#watermark = o.watermark;
    this.#persist = o.persist;
    this.#hooks = o.hooks;
  }

  get open(): boolean {
    return this.#open;
  }

  get fenced(): boolean {
    return this.#fenced;
  }

  /** The issuers currently blocked (the last applied set, or the union while one is being applied). */
  get suspended(): ReadonlySet<string> {
    return this.#suspended;
  }

  get generation(): number {
    return this.#watermark.generation;
  }

  /** A new connection on the suspend socket. */
  accept(socket: net.Socket): void {
    socket.on("error", () => socket.destroy());
    if (this.#publisher || this.#fenced) return void socket.destroy();
    const nonce = randomBytes(16).toString("hex");
    const publisher = { socket, nonce };
    this.#publisher = publisher;
    socket.once("close", () => this.#drop(publisher));
    this.#renew(publisher);
    lines(socket, FRAME_BYTES, (text) => this.#frame(publisher, text), () => this.#drop(publisher));
    const w = this.#watermark;
    send(socket, { v: 1, nonce, volume: w.volume, generation: w.generation, digest: w.digest });
  }

  /** Close the channel and permission (shutdown). */
  close(): void {
    if (this.#publisher) this.#drop(this.#publisher);
    clearTimeout(this.#lease);
  }

  #renew(publisher: { socket: net.Socket; nonce: string }): void {
    clearTimeout(this.#lease);
    this.#lease = setTimeout(() => this.#drop(publisher), this.#config.leaseMs);
  }

  #drop(publisher: { socket: net.Socket; nonce: string }, code: "suspend_unavailable" | "state_unavailable" = "suspend_unavailable"): void {
    if (this.#publisher !== publisher) return;
    this.#publisher = null;
    clearTimeout(this.#lease);
    publisher.socket.destroy();
    this.#open = false;
    this.#hooks.state(false, this.#fenced ? "state_unavailable" : code);
  }

  #frame(publisher: { socket: net.Socket; nonce: string }, text: Buffer): void {
    if (this.#publisher !== publisher) return;
    const f = parseLine(text, ["v", "nonce", "volume", "policySha256", "generation", "suspended"]);
    const w = this.#watermark;
    const ids = Array.isArray(f?.suspended) ? (f!.suspended as unknown[]) : null;
    const valid = f !== null && f.nonce === publisher.nonce && f.volume === w.volume && f.policySha256 === this.#policySha256
      && Number.isSafeInteger(f.generation) && (f.generation as number) >= 0 && ids !== null
      && ids.every((id) => typeof id === "string" && this.#config.paths.has(id)) && new Set(ids).size === ids.length;
    if (!valid) return this.#drop(publisher);
    const generation = f.generation as number;
    const suspended = ids as string[];
    const digest = snapshotDigest(w.volume, generation, suspended);
    if (generation < w.generation) return this.#drop(publisher);
    if (generation === w.generation && w.digest !== null && w.digest !== digest) return this.#drop(publisher);
    // Block first: the union, so a newly suspended issuer is cut before anything is written or opened.
    const next = new Set(suspended);
    this.#suspended = new Set([...this.#suspended, ...next]);
    this.#hooks.block(this.#suspended);
    if (generation !== w.generation || digest !== w.digest) {
      const watermark: Watermark = { ...w, generation, digest };
      try {
        this.#persist(watermark);
      } catch {
        this.#fenced = true;
        return this.#drop(publisher, "state_unavailable");
      }
      this.#watermark = watermark;
    }
    this.#suspended = next;
    this.#renew(publisher);
    if (!this.#open) {
      this.#open = true;
      this.#hooks.state(true, null);
    }
    send(publisher.socket, { v: 1, nonce: publisher.nonce, generation, digest, applied: true });
  }
}

// ---- gateway side ----

export interface PublisherOptions {
  /** Egress's suspend socket. */
  socket: string;
  volume: string;
  /** Egress's pinned policy digest (the gateway's `standing` pin). */
  policySha256: string;
  heartbeatMs: number;
  ackMs: number;
  /** The committed snapshot at boot. */
  snapshot: Snapshot;
  backoff: { minMs: number; maxMs: number };
  /** Readiness changes (ready() true/false). */
  onState?: (ready: boolean) => void;
  /** Test seam: how to open the stream. */
  connect?: (socket: string) => net.Socket;
}

interface Outstanding {
  generation: number;
  digest: string;
  timer: NodeJS.Timeout;
}

interface Waiter {
  generation: number;
  digest: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class SuspendPublisher {
  readonly #o: PublisherOptions;
  #current: { generation: number; suspended: string[]; digest: string };
  #socket: net.Socket | null = null;
  #nonce: string | null = null;
  #outstanding: Outstanding[] = [];
  #waiters: Waiter[] = [];
  #acked: { generation: number; digest: string } | null = null;
  #heartbeat: NodeJS.Timeout | undefined;
  #retry: NodeJS.Timeout | undefined;
  #attempts = 0;
  #closed = false;
  #ready = false;

  constructor(o: PublisherOptions) {
    if (!(o.heartbeatMs > 0 && o.heartbeatMs < o.ackMs)) throw new Error("needs 0 < heartbeatMs < ackMs");
    if (!HEX64.test(o.volume) || !HEX64.test(o.policySha256)) throw new Error("volume and policySha256 are 64 lowercase hex digits");
    this.#o = o;
    this.#current = this.#snapshot(o.snapshot);
  }

  start(): void {
    if (this.#closed || this.#socket || this.#retry) return;
    this.#connect();
  }

  ready(): boolean {
    return this.#ready;
  }

  /** Make `snapshot` current and resolve when egress ACKs it within ackMs; otherwise disconnect and reject. */
  publish(snapshot: Snapshot): Promise<void> {
    const next = this.#snapshot(snapshot);
    if (next.generation < this.#current.generation) return Promise.reject(new Error("a publish never lowers the generation"));
    if (next.generation === this.#current.generation && next.digest !== this.#current.digest) return Promise.reject(new Error("the set changed without a new generation"));
    this.#current = next;
    this.#setReady();
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        generation: next.generation, digest: next.digest, resolve, reject,
        timer: setTimeout(() => {
          this.#waiters = this.#waiters.filter((w) => w !== waiter);
          this.#disconnect();
          reject(new Error("egress did not acknowledge the snapshot in time"));
        }, this.#o.ackMs),
      };
      this.#waiters.push(waiter);
      if (this.#socket && this.#nonce) this.#sendCurrent();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#disconnect();
    for (const w of this.#waiters) (clearTimeout(w.timer), w.reject(new Error("the publisher closed")));
    this.#waiters = [];
  }

  #snapshot(s: Snapshot): { generation: number; suspended: string[]; digest: string } {
    if (!Number.isSafeInteger(s.generation) || s.generation < 0) throw new Error("generation is a non-negative integer");
    if (new Set(s.suspended).size !== s.suspended.length) throw new Error("suspended issuers are unique");
    const suspended = [...s.suspended].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { generation: s.generation, suspended, digest: snapshotDigest(this.#o.volume, s.generation, suspended) };
  }

  #setReady(): void {
    const ready = this.#socket !== null && this.#acked !== null && this.#acked.generation === this.#current.generation && this.#acked.digest === this.#current.digest;
    if (ready === this.#ready) return;
    this.#ready = ready;
    this.#o.onState?.(ready);
  }

  #connect(): void {
    this.#retry = undefined;
    const socket = (this.#o.connect ?? ((p: string) => net.connect(p)))(this.#o.socket);
    this.#socket = socket;
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      if (this.#socket === socket) this.#disconnect();
    });
    lines(socket, FRAME_BYTES, (text) => this.#line(socket, text), () => this.#disconnect());
  }

  #line(socket: net.Socket, text: Buffer): void {
    if (this.#socket !== socket) return;
    if (this.#nonce === null) {
      const hello = parseLine(text, ["v", "nonce", "volume", "generation", "digest"]);
      const ok = hello !== null && typeof hello.nonce === "string" && NONCE.test(hello.nonce) && hello.volume === this.#o.volume
        && Number.isSafeInteger(hello.generation) && (hello.generation as number) >= 0 && (hello.digest === null || (typeof hello.digest === "string" && HEX64.test(hello.digest)));
      // Egress ahead of us (or equivocal at our generation) means our state was rolled back: publish nothing.
      const ahead = ok && ((hello.generation as number) > this.#current.generation || (hello.generation === this.#current.generation && hello.digest !== null && hello.digest !== this.#current.digest));
      if (!ok || ahead) return this.#disconnect();
      this.#nonce = hello.nonce as string;
      this.#sendCurrent();
      this.#heartbeat = setInterval(() => this.#sendCurrent(), this.#o.heartbeatMs);
      return;
    }
    const ack = parseLine(text, ["v", "nonce", "generation", "digest", "applied"]);
    const head = this.#outstanding[0];
    if (!ack || !head || ack.nonce !== this.#nonce || ack.applied !== true || ack.generation !== head.generation || ack.digest !== head.digest) return this.#disconnect();
    clearTimeout(head.timer);
    this.#outstanding.shift();
    this.#attempts = 0;
    this.#acked = { generation: head.generation, digest: head.digest };
    for (const w of this.#waiters.filter((x) => x.generation === head.generation && x.digest === head.digest)) {
      clearTimeout(w.timer);
      w.resolve();
    }
    this.#waiters = this.#waiters.filter((x) => !(x.generation === head.generation && x.digest === head.digest));
    this.#setReady();
  }

  #sendCurrent(): void {
    if (!this.#socket || !this.#nonce) return;
    const c = this.#current;
    const timer = setTimeout(() => this.#disconnect(), this.#o.ackMs);
    this.#outstanding.push({ generation: c.generation, digest: c.digest, timer });
    send(this.#socket, { v: 1, nonce: this.#nonce, volume: this.#o.volume, policySha256: this.#o.policySha256, generation: c.generation, suspended: c.suspended });
  }

  #disconnect(): void {
    const socket = this.#socket;
    this.#socket = null;
    this.#nonce = null;
    this.#acked = null;
    clearInterval(this.#heartbeat);
    for (const o of this.#outstanding) clearTimeout(o.timer);
    this.#outstanding = [];
    socket?.destroy();
    this.#setReady();
    if (this.#closed || this.#retry) return;
    const delay = Math.min(this.#o.backoff.maxMs, this.#o.backoff.minMs * 2 ** this.#attempts);
    this.#attempts++;
    this.#retry = setTimeout(() => this.#connect(), delay);
  }
}
