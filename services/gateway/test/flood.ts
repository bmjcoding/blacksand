// Run `work` beside a flood of calls that must all be refused (the load test's killed run), counted rather than timed: the flood
// is refusing before `work` starts and keeps going until `work` ends and `minRefusals` is reached.
// It cannot hang or mask a failure (A3/N6, R5): any answer `refused` rejects, as does a lane's exception or more than
// `maxAttempts` calls, and the first such failure fails the whole run at once, during startup or while `work` is still running.
// Every lane is stopped and settled before it returns or throws: the first failure aborts the flood calls still in flight
// (round 3 F4), so a call that never answers can't hold cleanup, and the first error is the one reported.

export interface FloodOptions<T> {
  /** One flood call; resolves with its HTTP status. It must settle once `signal` aborts. */
  call: (signal: AbortSignal) => Promise<number>;
  refused: (status: number) => boolean;
  lanes: number;
  /** Refusals before `work` starts. */
  startAfter: number;
  minRefusals: number;
  maxAttempts: number;
  work: () => Promise<T>;
}

export async function besideFlood<T>(o: FloodOptions<T>): Promise<{ result: T; atStart: number; atEnd: number; refusals: number }> {
  let flooding = true;
  let stop = false;
  let refusals = 0;
  let attempts = 0;
  const abort = new AbortController();
  let reject!: (error: unknown) => void;
  const failed = new Promise<never>((_, r) => (reject = r));
  // The first failure wins; the aborts it causes in other lanes are not reported.
  const fail = (error: unknown): void => {
    if (abort.signal.aborted) return;
    stop = true;
    reject(error);
    abort.abort();
  };
  failed.catch(() => {});
  let underway!: () => void;
  const started = new Promise<void>((resolve) => (underway = resolve));
  const lane = async (): Promise<void> => {
    try {
      while (!stop && (flooding || refusals < o.minRefusals)) {
        if (++attempts > o.maxAttempts) throw new Error(`the flood made ${o.maxAttempts} attempts without finishing (${refusals} refusals)`);
        const status = await o.call(abort.signal);
        if (!o.refused(status)) throw new Error(`a flood call was answered ${status}, not refused`);
        refusals++;
        if (refusals >= o.startAfter) underway();
      }
    } catch (error) {
      fail(error);
    }
  };
  const lanes = Array.from({ length: o.lanes }, lane);
  try {
    await Promise.race([started, failed]);
    const atStart = refusals;
    const work = o.work();
    work.catch(() => {});
    const result = await Promise.race([work, failed]);
    const atEnd = refusals;
    flooding = false;
    await Promise.race([Promise.all(lanes), failed]);
    return { result, atStart, atEnd, refusals };
  } finally {
    stop = true;
    abort.abort();
    await Promise.allSettled(lanes);
  }
}
