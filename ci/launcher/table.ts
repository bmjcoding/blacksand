// The job table, ci/jobs.json: what each job is, read from a verified commit (repo.ts) and never from a branch. Each job names its trigger (refs and
// paths of a push, a timer, or neither: by hand only), platform, size, time limit, the jobs it needs, the outputs it must leave and at most one
// secret. The commands live in ci/run, which only a guest runs. Anything else is refused.

export const PLATFORMS = ["linux-x64", "linux-arm64", "macos-arm64"] as const;
export const SIZES = ["small", "large"] as const;
export type Platform = (typeof PLATFORMS)[number];
export type Size = (typeof SIZES)[number];

export interface Job {
  name: string;
  push: { refs: string[]; paths: string[] | null } | null;
  schedule: string | null;
  platform: Platform;
  size: Size;
  minutes: number;
  /** Jobs whose records this one waits for, under the same key; its own name, or "<job>@last", means that job's last outputs, and never waits. */
  needs: string[];
  /** Paths under the job's output folder it must leave, or it fails even when it exits 0. */
  outputs: string[];
  secret: string | null;
}

export type Table = Map<string, Job>;

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const PATTERN = /^[A-Za-z0-9._\-/*]{1,200}$/;
const OUTPUT = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._\-/]{1,200}$/;
const MAX_MINUTES = 720;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function only(value: Record<string, unknown>, keys: readonly string[], where: string) {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length) throw new Error(`${where}: unknown ${extra.join(", ")}`);
}

function strings(value: unknown, pattern: RegExp, where: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !pattern.test(item))) throw new Error(`${where}: not a list of allowed strings`);
  return [...new Set(value as string[])];
}

function job(name: string, value: unknown): Job {
  if (!NAME.test(name)) throw new Error(`job name ${JSON.stringify(name)} isn't allowed`);
  if (!isObject(value)) throw new Error(`${name}: not an object`);
  only(value, ["trigger", "platform", "size", "minutes", "needs", "outputs", "secret"], name);
  const trigger = value.trigger ?? {};
  if (!isObject(trigger)) throw new Error(`${name}: trigger isn't an object`);
  only(trigger, ["push", "schedule"], `${name}.trigger`);
  let push: Job["push"] = null;
  if (trigger.push !== undefined) {
    if (!isObject(trigger.push)) throw new Error(`${name}.trigger.push: not an object`);
    only(trigger.push, ["refs", "paths"], `${name}.trigger.push`);
    push = { refs: strings(trigger.push.refs, PATTERN, `${name}.trigger.push.refs`), paths: trigger.push.paths === undefined ? null : strings(trigger.push.paths, PATTERN, `${name}.trigger.push.paths`) };
  }
  let schedule: string | null = null;
  if (trigger.schedule !== undefined) {
    if (typeof trigger.schedule !== "string") throw new Error(`${name}.trigger.schedule: not a string`);
    parseCron(trigger.schedule);
    schedule = trigger.schedule;
  }
  if (!PLATFORMS.includes(value.platform as Platform)) throw new Error(`${name}: platform must be one of ${PLATFORMS.join(", ")}`);
  if (!SIZES.includes(value.size as Size)) throw new Error(`${name}: size must be one of ${SIZES.join(", ")}`);
  if (!Number.isInteger(value.minutes) || (value.minutes as number) < 1 || (value.minutes as number) > MAX_MINUTES) throw new Error(`${name}: minutes must be 1 to ${MAX_MINUTES}`);
  if (value.secret !== undefined && (typeof value.secret !== "string" || !NAME.test(value.secret))) throw new Error(`${name}: secret must be one name`);
  return {
    name,
    push,
    schedule,
    platform: value.platform as Platform,
    size: value.size as Size,
    minutes: value.minutes as number,
    needs: strings(value.needs ?? [], /^[a-z][a-z0-9-]{0,39}(?:@last)?$/, `${name}.needs`),
    outputs: strings(value.outputs ?? [], OUTPUT, `${name}.outputs`),
    secret: (value.secret as string | undefined) ?? null,
  };
}

/** The table in `text`, or an error naming what's wrong. `signed`: false for a repository whose history isn't signed, whose jobs may name no secret. */
export function parseTable(text: string, { signed }: { signed: boolean }): Table {
  const value: unknown = JSON.parse(text);
  if (!isObject(value) || value.version !== 1 || !isObject(value.jobs)) throw new Error("the job table needs version 1 and a jobs object");
  only(value, ["version", "jobs"], "the job table");
  const table: Table = new Map(Object.entries(value.jobs).map(([name, body]) => [name, job(name, body)]));
  for (const each of table.values()) {
    if (!signed && each.secret) throw new Error(`${each.name} names a secret, and this repository's history isn't signed`);
    for (const need of each.needs) if (!table.has(need.replace(/@last$/, ""))) throw new Error(`${each.name} needs ${need}, which isn't a job`);
  }
  // No job may wait on itself through another.
  // Each job's needs are walked once (`done`), so a dense table can't make this take exponential time.
  const done = new Set<string>();
  const visit = (name: string, seen: string[]): void => {
    for (const need of done.has(name) ? [] : (table.get(name)?.needs ?? [])) {
      if (need === name || need.endsWith("@last")) continue;
      if (seen.includes(need)) throw new Error(`a cycle in needs: ${[...seen, need].join(" -> ")}`);
      visit(need, [...seen, need]);
    }
    done.add(name);
  };
  for (const name of table.keys()) visit(name, [name]);
  return table;
}

/** The jobs `job` waits for under its key: not its own last outputs, nor another's ("<job>@last"). */
export const waitsOn = (job: Job) => job.needs.filter((need) => need !== job.name && !need.endsWith("@last"));

/** Whether `name` (a ref or a path) matches `pattern`: `*` within one segment, `**` across segments. */
export function matches(pattern: string, name: string): boolean {
  const source = pattern
    .split(/(\*\*\/?|\*)/)
    .map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`).test(name);
}

// A timer: five cron fields (minute, hour, day of month, month, day of week), in UTC.
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const DAY = 86_400_000;
/** How far back a timer's times are looked for: eight years and a day, so a leap day's are found too. */
const HORIZON = 8 * 366;

export function parseCron(text: string): { times: number[]; day(at: number): boolean } {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`timer ${JSON.stringify(text)} needs five fields`);
  const [minutes, hours, days, months, weekdays] = fields.map((field, i) => {
    const [low, high] = RANGES[i]!;
    const set = new Set<number>();
    for (const part of field.split(",")) {
      const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
      if (!match) throw new Error(`timer field ${JSON.stringify(field)} isn't understood`);
      const from = match[1] === "*" ? low : Number(match[2]);
      const to = match[1] === "*" ? high : match[3] !== undefined ? Number(match[3]) : match[4] ? high : from;
      const step = match[4] ? Number(match[4]) : 1;
      if (from < low || to > high || from > to || step < 1) throw new Error(`timer field ${JSON.stringify(field)} is out of range`);
      for (let n = from; n <= to; n += step) set.add(i === 4 && n === 7 ? 0 : n);
    }
    return set;
  }) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const either = fields[2] !== "*" && fields[4] !== "*";
  return {
    // Each time of day it names, in ms after midnight, ascending.
    times: [...hours].sort((a, b) => a - b).flatMap((hour) => [...minutes].sort((a, b) => a - b).map((minute) => hour * 3_600_000 + minute * 60_000)),
    // Standard cron: when both day fields are restricted, either may match.
    day(at) {
      const date = new Date(at);
      const [dayOk, weekdayOk] = [days.has(date.getUTCDate()), weekdays.has(date.getUTCDay())];
      return months.has(date.getUTCMonth() + 1) && (either ? dayOk || weekdayOk : dayOk && weekdayOk);
    },
  };
}

/** The latest time at or before `now` (ms) that `cron` names, to the minute, within HORIZON days; null when there's none. */
export function latestTime(cron: string, now: number): number | null {
  const { times, day } = parseCron(cron);
  for (let back = 0, today = Math.floor(now / DAY) * DAY; back <= HORIZON; back++) {
    const at = today - back * DAY;
    const latest = day(at) ? times.map((time) => at + time).filter((time) => time <= now).at(-1) : undefined;
    if (latest !== undefined) return latest;
  }
  return null;
}

/**
 * How long a site must keep records for `table`'s timers (ms): a timed run's record has to outlast its timer's
 * longest wait to the next time, plus the run, or the job runs again early. The wait is measured over eight years
 * and a day, so a yearly timer and a leap day's are bounded too; a timer that can't be bounded that way (it names
 * fewer than two times) makes the answer Infinity, which no site's window meets.
 */
export function keepNeeded(table: Table, now: number): number {
  let needed = 0;
  for (const job of table.values()) {
    if (!job.schedule) continue;
    const { times, day } = parseCron(job.schedule);
    let [last, gap]: [number | null, number] = [null, 0];
    for (let back = HORIZON, today = Math.floor(now / DAY) * DAY; back >= 0 && times.length; back--) {
      const at = today - back * DAY;
      if (!day(at)) continue;
      if (last !== null) gap = Math.max(gap, at + times[0]! - last);
      for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i]! - times[i - 1]!);
      last = at + times.at(-1)!;
    }
    needed = Math.max(needed, gap ? gap + job.minutes * 60_000 : Infinity);
  }
  return needed;
}
