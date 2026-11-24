// What a site does to run one job: a disposable VM with no key, a read-only
// input and a size-capped output, gone after its deadline. tart.ts and ec2.ts
// are the two kinds; tests use a fake.

import type { Platform, Size } from "./table.ts";

export interface GuestRun {
  /** 16 hex digits, unique to this run. */
  id: string;
  platform: Platform;
  size: Size;
  /** When it's killed, in ms. */
  deadline: number;
  /** A folder the guest reads (job.json, source.bundle, needs/, and its secret when granted). */
  input: string;
  /** A private scratch folder for this run, deleted after it. */
  work: string;
  outputBytes: number;
}

export interface Returned {
  /** The guest's output archive, or null when it was killed or left none. */
  archive: Buffer | null;
  timedOut: boolean;
  /** Which image it ran. */
  image: string;
}

/** Room for one guest, held from before its input is built until it ends. */
export interface Claim {
  slot: number;
  release(): void;
}

export interface Guests {
  /** Room for a guest of this platform and size now, beside those running, or null. */
  claim(platform: Platform, size: Size): Claim | null;
  /** Runs one guest, in the room `claim` holds, to its end; throws when it couldn't be started, which is no result at all. */
  run(run: GuestRun, claim: Claim, now: () => number): Promise<Returned>;
  /** Kills and deletes guests past their deadline, or (`all`) every one, as a launcher starting up does. */
  reap(now: number, all: boolean): Promise<void>;
  /** The platforms this site can start a guest of now, on evidence (the Mac site's heartbeat names them). */
  canStart(): Promise<Platform[]>;
}
