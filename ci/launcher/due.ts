// What's due, worked out again on every pass from git, the clock and this site's records: no queue. A job
// that ran has a record; one that didn't, or whose launcher died first, is due again. A run's key is the
// tip's commit (a push: each watched ref its patterns match, and with paths only when one changed), the
// latest time its timer names (missed times collapse into one run), or "r-" and a request's name; a job
// that needs others runs under the same key once their records exist.

import { latestTime, matches, waitsOn, type Job, type Platform, type Table } from "./table.ts";

export interface RecordInfo {
  commit: string;
  ref: string;
  /** When the run ended, in ms; and whether it passed (only a passed run's outputs are a later run's last outputs). */
  ended: number;
  passed?: boolean;
}

/** job -> key -> its record. */
export type Records = Map<string, Map<string, RecordInfo>>;

export interface Request {
  id: string;
  job: string;
  ref: string | null;
}

export interface Due {
  job: Job;
  key: string;
  commit: string;
  ref: string;
  /** For a push job with paths: the commit its change is measured from, when known. */
  base: string | null;
}

export interface DueInput {
  table: Table;
  defaultRef: string;
  /** The commit the table was read from: timers run on it. */
  tableCommit: string;
  /** The default tip, when it passed the check on this pass (a malformed table there leaves tableCommit behind it). */
  verifiedTip: string | null;
  refs: ReadonlyMap<string, string>;
  now: number;
  records: Records;
  /** "job\0key" for each run this site has going. */
  running: ReadonlySet<string>;
  requests: readonly Request[];
  /** The platforms this site may run now. */
  platforms: ReadonlySet<Platform>;
  /** For a push job with paths: what changed at `tip` on `ref`, and since which commit; null files when that can't be told. */
  changed(job: Job, ref: string, tip: string): { base: string | null; files: string[] | null };
}

export const timerKey = (at: number) => `t${new Date(at).toISOString().replace(/[-:]/g, "").slice(0, 13)}Z`;
export const runId = (job: string, key: string) => `${job}\0${key}`;

export function dueWork(input: DueInput): Due[] {
  const { table, records, running } = input;
  const recorded = (job: string, key: string) => records.get(job)?.get(key) ?? null;
  const isRunning = (job: string, key: string) => running.has(runId(job, key));
  const candidates = new Map<string, Omit<Due, "job"> & { job: string }>();
  const add = (job: string, key: string, at: { commit: string; ref: string; base: string | null }) => {
    if (!candidates.has(runId(job, key))) candidates.set(runId(job, key), { job, key, ...at });
  };

  for (const job of table.values()) {
    if (job.push) {
      for (const [ref, tip] of input.refs) {
        if (!job.push.refs.some((pattern) => matches(pattern, ref)) || recorded(job.name, tip) || candidates.has(runId(job.name, tip))) continue;
        let base: string | null = null;
        if (job.push.paths) {
          const change = input.changed(job, ref, tip);
          const paths = job.push.paths;
          if (change.files && !change.files.some((file) => paths.some((pattern) => matches(pattern, file)))) continue;
          base = change.base;
        }
        add(job.name, tip, { commit: tip, ref, base });
      }
    }
    if (job.schedule) {
      const at = latestTime(job.schedule, input.now);
      if (at !== null) add(job.name, timerKey(at), { commit: input.tableCommit, ref: input.defaultRef, base: null });
    }
  }
  for (const request of input.requests) {
    const ref = request.ref ?? input.defaultRef;
    const tip = input.refs.get(ref);
    if (table.has(request.job) && tip) add(request.job, `r-${request.id}`, { commit: tip, ref, base: null });
  }
  // A record this site still keeps (Q7's keepDays) starts what needs it, on the commit it ran, until that job's own is kept too.
  for (const job of table.values()) {
    const first = waitsOn(job)[0];
    for (const [key, info] of first ? (records.get(first) ?? []) : []) add(job.name, key, { commit: info.commit, ref: info.ref, base: null });
  }
  // What a candidate needs, and hasn't got under its key, is a candidate too.
  for (let grew = true; grew; ) {
    grew = false;
    for (const each of [...candidates.values()]) {
      for (const need of waitsOn(table.get(each.job)!)) {
        if (recorded(need, each.key) || isRunning(need, each.key) || candidates.has(runId(need, each.key))) continue;
        add(need, each.key, { commit: each.commit, ref: each.ref, base: null });
        grew = true;
      }
    }
  }

  const due: Due[] = [];
  const timerRunning = new Set([...running].filter((id) => id.split("\0")[1]?.startsWith("t")).map((id) => id.split("\0")[0]));
  for (const each of candidates.values()) {
    const job = table.get(each.job);
    if (!job || recorded(job.name, each.key) || isRunning(job.name, each.key) || !input.platforms.has(job.platform)) continue;
    const needs = waitsOn(job);
    if (needs.some((need) => !recorded(need, each.key))) continue;
    // One timed run of a job at a time: when it ends, the latest time is the one that's due.
    if (each.key.startsWith("t")) {
      if (timerRunning.has(job.name)) continue;
      timerRunning.add(job.name);
    }
    // It runs where what it needs ran, with that run's outputs under the key; but one with a secret on the default
    // branch (alerts) runs the verified tip now, the only commit its secret goes to (with none, the table's commit).
    const ran = needs.length ? recorded(needs[0]!, each.key) : null;
    const ref = ran?.ref ?? each.ref;
    due.push({ job, key: each.key, commit: ran && job.secret && ref === input.defaultRef ? (input.verifiedTip ?? input.tableCommit) : (ran?.commit ?? each.commit), ref, base: each.base });
  }
  return due;
}
