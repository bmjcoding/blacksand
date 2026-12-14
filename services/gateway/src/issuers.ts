// Durable issuer suspension, gateway side (addendum §3 steps 1–3, 5–7): the owner suspends or resumes one issuer on the admin
// plane; this module serializes those changes, applies them in the safe order and publishes the committed snapshot to standing
// egress.
//
// Suspend (a tightening, never held back): block in memory first (runs.ts cuts every run's carriers and open work, and calls
// the other planes' cut listeners), then write the journal row and sync it even when records fail, then record the evidence,
// durably end the issuer's admissions, then publish and wait for the matching ACK. An identical retry keeps its generation.
// Resume (a loosening): only the suspended row's generation; sync the intent, the new inactive row (with `priorGeneration` and
// `notBeforeIat`) and the completion before publishing; admission stays closed until the ACK. A retry naming the inactive row's
// `priorGeneration` republishes the current state without a change, even after a restart; any other generation is 409.
// A journal write that fails keeps the restriction, closes the publisher and fences recovery; a lost ACK disconnects and answers
// 503 `suspend_unavailable`. Unknown issuers are 404. With no standing egress (the cluster, `standing: null`) nothing is
// published: the suspension cuts per-run work locally.
//
// Where its protection ends: the gateway only blocks what passes through it and tells egress; egress enforces standing access
// itself (suspend.ts). A suspension is durable here once its row syncs; until egress acknowledges it, the caller is told 503 and
// egress cuts all production traffic on its own lease expiry.
import { Refusal } from "./http.ts";
import type { IssuerRow, Journal, SuspendReason } from "./journal.ts";
import { SUSPEND_REASONS } from "./journal.ts";
import type { GatewayPolicy } from "./policy.ts";
import type { RecordInput } from "./records.ts";
import type { RunRegistry } from "./runs.ts";

/** The longest cooldown after a suspension before a resumed issuer's fresh tokens are admitted (addendum §3 step 6). */
export const RESUME_COOLDOWN_SECONDS = 30;

/** What the gateway publishes: the highest row generation and every suspended issuer, sorted. */
export interface IssuerSnapshot {
  generation: number;
  suspended: string[];
}

/**
 * The one seam to standing egress's suspend channel (suspend.ts `SuspendPublisher`, wired in server.ts). `publish` sends the full
 * snapshot and resolves only after the matching ACK and egress's durable completion; it rejects on a bad or missing answer.
 * `disconnect` drops the stream after a lost ACK (the channel reconnects with backoff); `close` ends it for good (a failed
 * journal write fences recovery; shutdown).
 */
export interface IssuerPublisher {
  publish(snapshot: IssuerSnapshot): Promise<void>;
  disconnect(): void;
  close(): void;
  /** Connected with the current snapshot acknowledged (absent: as `publish` last answered). */
  ready?(): boolean;
}

/** The committed snapshot of a journal: its highest generation and its suspended issuers, sorted. */
export function snapshotOf(journal: Journal): IssuerSnapshot {
  return { generation: journal.generation, suspended: journal.issuers().filter((r) => r.suspended).map((r) => r.iss).sort() };
}

export interface IssuersOptions {
  policy: GatewayPolicy;
  runs: RunRegistry;
  journal: Journal;
  /** The ordered record writer (runs.write); `false` for a line that must try past the reserve. */
  write: (input: RecordInput, ordinary?: boolean) => unknown;
  /** Null with no standing egress. */
  publisher: IssuerPublisher | null;
}

export interface IssuerAnswer {
  iss: string;
  generation: number;
  suspended: boolean;
}

export class Issuers {
  readonly #o: IssuersOptions;
  #lock: Promise<unknown> = Promise.resolve();
  /** Suspensions queued or running, by issuer: a resume ahead of one in the queue never lifts its in-memory block. */
  readonly #suspending = new Map<string, number>();

  constructor(options: IssuersOptions) {
    this.#o = options;
  }

  /** The committed snapshot: the journal's highest generation and its suspended issuers. Never anything looser than the rows. */
  snapshot(): IssuerSnapshot {
    return snapshotOf(this.#o.journal);
  }

  /** Whether `iss` is blocked now: the check Git and fetch call before dispatch and after each wait. */
  blocked(iss: string): boolean {
    return this.#o.runs.issuerBlocked(iss);
  }

  #serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#lock.then(fn, fn);
    this.#lock = next.catch(() => {});
    return next;
  }

  #known(iss: string): void {
    if (!this.#o.policy.principals.has(iss)) throw new Refusal(404, "not_found", "Unknown issuer.");
  }

  /** Publish the committed snapshot, if there is a channel; a lost or bad ACK disconnects and answers 503. */
  /**
   * Whether standing egress has acknowledged a snapshot since this gateway started (always true without standing egress).
   * Admission stays closed until it has (round 1 ruling on A6): a gateway never admits work egress has not been told about.
   */
  get synced(): boolean {
    const p = this.#o.publisher;
    // The channel's own replay on connect counts too (suspend.ts acknowledges the committed snapshot it was started with).
    if (p !== null && !this.#synced && p.ready?.()) this.#synced = true;
    return p === null || this.#synced;
  }

  /** Whether the channel is up with the current snapshot acknowledged: the supervisor's readiness (main.ts). */
  channelReady(): boolean {
    const p = this.#o.publisher;
    return p === null || (this.synced && (p.ready?.() ?? true));
  }

  #synced = false;

  async #publish(): Promise<void> {
    const publisher = this.#o.publisher;
    if (!publisher) return;
    // Fenced (an unfinished loosening): the journal may be looser than the records, so nothing is published (addendum §3 step 2).
    if (this.#o.runs.stateBlocked()) {
      publisher.close();
      throw new Refusal(503, "state_unavailable", "The gateway's state is fenced: nothing is published until the owner recovers it.");
    }
    const standing = this.#o.policy.standing!;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        publisher.publish(this.snapshot()),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("ack timeout")), standing.ackMs);
        }),
      ]);
      this.#synced = true;
    } catch {
      publisher.disconnect();
      throw new Refusal(503, "suspend_unavailable", "Standing egress did not acknowledge the issuer snapshot.");
    } finally {
      clearTimeout(timer);
    }
  }

  /** Publish the committed snapshot once (startup, and after a reconnect). */
  sync(): Promise<void> {
    return this.#serialize(() => this.#publish());
  }

  /** POST /admin/v1/issuers/:iss/suspend {reason}. */
  suspend(iss: string, body: unknown): Promise<IssuerAnswer> {
    this.#known(iss);
    const reason = suspendReason(body);
    // Memory first, outside the queue: a suspension never waits behind another change to take effect.
    this.#o.runs.blockIssuer(iss);
    this.#suspending.set(iss, (this.#suspending.get(iss) ?? 0) + 1);
    const done = (): void => {
      const left = (this.#suspending.get(iss) ?? 1) - 1;
      if (left > 0) this.#suspending.set(iss, left);
      else this.#suspending.delete(iss);
    };
    return this.#serialize(async () => {
      this.#o.runs.blockIssuer(iss);
      const { row, changed, durable } = this.#o.journal.suspendIssuer(iss, reason);
      if (!durable) {
        // The restriction stays in force here; nothing is published and recovery is fenced.
        this.#fence();
        throw new Refusal(503, "state_unavailable", "The suspension is in force in memory but its journal row did not sync.");
      }
      if (changed) this.#evidence({ kind: "control", event: "issuer-suspend", iss, generation: row.generation, actor: "owner", reason });
      await this.#o.runs.endIssuerRuns(iss);
      await this.#publish();
      return { iss, generation: row.generation, suspended: true };
    }).finally(done);
  }

  /** Lift the in-memory block after a resume's ACK, unless a suspension of the issuer is queued behind it. */
  #unblock(iss: string): void {
    if (!this.#suspending.has(iss)) this.#o.runs.unblockIssuer(iss);
  }

  /** POST /admin/v1/issuers/:iss/resume {generation}. */
  resume(iss: string, body: unknown): Promise<IssuerAnswer> {
    this.#known(iss);
    const generation = resumeGeneration(body);
    return this.#serialize(async () => {
      // A loosening never runs over an unfinished or uncertain one (the admin plane checks too; this is the change itself).
      if (this.#o.runs.stateBlocked()) throw new Refusal(503, "state_unavailable", "Recover the gateway's state before a resume.");
      const row = this.#o.journal.issuer(iss);
      if (row?.suspended && row.generation === generation) {
        const resumed = this.#loosen(iss, row);
        await this.#publish();
        this.#unblock(iss);
        return { iss, generation: resumed.generation, suspended: false };
      }
      // A retry of a committed resume (also after a restart): republish the current state, change nothing.
      if (row && !row.suspended && row.priorGeneration === generation) {
        await this.#publish();
        this.#unblock(iss);
        return { iss, generation: row.generation, suspended: false };
      }
      throw new Refusal(409, "generation_conflict", "That is not the issuer's suspended generation.");
    });
  }

  /** Intent, the journal's new inactive row, then the completion: each synced before the next, the stricter state on failure. */
  #loosen(iss: string, row: IssuerRow): IssuerRow {
    try {
      this.#o.write({ kind: "control", event: "issuer-resume-intent", iss, generation: row.generation, actor: "owner" }, false);
    } catch {
      throw new Refusal(503, "records_unavailable", "The resume intent could not be recorded, so the issuer stays suspended.");
    }
    let resumed: IssuerRow;
    try {
      resumed = this.#o.journal.resumeIssuer(iss, row.generation, RESUME_COOLDOWN_SECONDS);
    } catch {
      if (this.#o.journal.blocked) {
        // The row may be on disk: leave the intent unpaired so startup refuses until `resolve-resume`, and fence now.
        this.#fence();
      } else {
        this.#evidence({ kind: "control", event: "issuer-resume-failed", iss, generation: row.generation, actor: "owner" });
      }
      throw new Refusal(503, "state_unavailable", "The resume could not be made durable, so the issuer stays suspended.");
    }
    try {
      this.#o.write({ kind: "control", event: "issuer-resume", iss, generation: resumed.generation, priorGeneration: row.generation, actor: "owner" }, false);
    } catch {
      // The journal is looser than the records say: no work until the owner pairs it offline.
      this.#fence();
      throw new Refusal(503, "state_unavailable", "The resume is on disk but its completion is not recorded: run resolve-resume.");
    }
    return resumed;
  }

  /** Fence recovery and close the channel: a fenced gateway never publishes (addendum §3 steps 2 and 7). */
  #fence(): void {
    this.#o.runs.fence();
    this.#o.publisher?.close();
  }

  #evidence(input: RecordInput): void {
    try {
      this.#o.write(input, false);
    } catch {
      // The journal row is the durable restriction; a record line that cannot be written does not lift it.
    }
  }
}

function suspendReason(body: unknown): SuspendReason {
  if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).join(",") !== "reason") throw new Refusal(400, "invalid_request", "The body is {reason}.");
  const reason = (body as { reason: unknown }).reason;
  if (typeof reason !== "string" || !(SUSPEND_REASONS as readonly string[]).includes(reason)) throw new Refusal(400, "invalid_request", `reason is one of ${SUSPEND_REASONS.join(", ")}.`);
  return reason as SuspendReason;
}

function resumeGeneration(body: unknown): number {
  if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).join(",") !== "generation") throw new Refusal(400, "invalid_request", "The body is {generation}.");
  const generation = (body as { generation: unknown }).generation;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) throw new Refusal(400, "invalid_request", "generation is a positive integer.");
  return generation;
}
