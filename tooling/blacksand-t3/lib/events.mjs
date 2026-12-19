// The app and the build account run blacksand with --json and read
// `blacksand:event {...}` lines from stdout. That stdout is this process's own:
// child processes write theirs to stderr (lib/util.mjs run and runTail), and once
// events are on, only emit() can start a stdout line with EVENT_PREFIX. So
// nothing a build runs (upstream's scripts, npm, a compiler) can print an event.

import { log } from "./util.mjs";

export const EVENT_PREFIX = "blacksand:event ";

// The owner reports release and registry checks. Only the four steps marked
// build can come from the isolated worker. The app embeds these step names.
export const STEPS = [
  { step: "checking security advisories", percent: 0 },
  { step: "fetching upstream", percent: 4 },
  { step: "verifying the pin", percent: 5 },
  { step: "checking registry clock", percent: 6 },
  { step: "reading dependency lockfile", percent: 7 },
  { step: "verifying dependencies", percent: 8 },
  { step: "applying strip rules", percent: 30, build: true },
  { step: "installing dependencies", percent: 34, build: true },
  { step: "typechecking", percent: 39, build: true },
  { step: "building the app", percent: 45, build: true },
  { step: "scanning for forbidden endpoints", percent: 80 },
  { step: "checking the app for network calls", percent: 84 },
  { step: "signing", percent: 93 },
  { step: "staging", percent: 97 },
  { step: "installing", percent: 99 },
  { step: "done", percent: 100 },
];

const PERCENT = new Map(STEPS.map(({ step, percent }) => [step, percent]));
const BUILD_STEPS = new Set(STEPS.filter(({ build }) => build).map(({ step }) => step));

/**
 * readline (lib/builder.mjs runAsBuilder) ends a line at U+2028 and U+2029 as
 * well as \r and \n, so none reaches stdout raw: in an event (JSON leaves them
 * raw) one would split it into pieces that parse as nothing; in a log line
 * carrying upstream text, one would start a new line that could read as an event.
 */
const escapeSeparators = (text) => text.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** One event's stdout line. */
export const eventLine = (event) => `${EVENT_PREFIX}${escapeSeparators(JSON.stringify(event))}\n`;

let enabled = false;
/** The real stdout's write, once events have been on. */
let writeEvent = null;
/** How far this update has got: each of the owner's steps sets it, and a relayed step must pass it. */
let reached = -1;
/** Whether stdout is at the start of a line: the next write may begin one. */
let lineStart = true;

/**
 * `text`, written at the start of a line (`atStart`) or in the middle of one,
 * with a space before each line that starts with EVENT_PREFIX, or that ends
 * the text partway into it: the next write could finish the prefix. U+2028 and
 * U+2029 come out escaped, as text.
 */
export const plain = (text, atStart = true) =>
  escapeSeparators(text)
    .split(/(?<=[\r\n])/)
    .map((piece, i) => {
      const line = piece.replace(/[\r\n]$/, "");
      const risky = line.startsWith(EVENT_PREFIX) || (line === piece && line !== "" && EVENT_PREFIX.startsWith(line));
      return risky && (atStart || i > 0) ? ` ${piece}` : piece;
    })
    .join("");

export const enableEvents = (on) => {
  enabled = on;
  if (!on || writeEvent) return;
  // Log lines can carry a build's error output: none of their lines may read as
  // an event, however the writes split them.
  const write = process.stdout.write.bind(process.stdout);
  writeEvent = (event) => {
    lineStart = true;
    return write(eventLine(event));
  };
  process.stdout.write = (chunk, ...rest) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    const escaped = plain(text, lineStart);
    if (text) lineStart = /[\r\n]$/.test(text);
    return write(escaped, ...rest);
  };
};

export const emit = (event) => {
  if (enabled) writeEvent(event);
};

/** `step`'s progress event, or null for anything not in STEPS. */
export const stepEvent = (step) => (PERCENT.has(step) ? { type: "progress", percent: PERCENT.get(step), step } : null);

/** Dependencies advance by completed versions. Keep retries and fallback candidates monotonic. */
export function progress(step, counts) {
  const event = stepEvent(step);
  if (!event) throw new Error(`not an update step: ${step}`);
  if (step === "fetching upstream") reached = -1;
  let detail = "";
  if (step === "checking security advisories" && counts) {
    Object.assign(event, counts, { percent: Math.floor(4 * counts.completed / counts.total) });
    detail = " " + counts.completed + "/" + counts.total;
  }
  if (step === "verifying dependencies" && counts) {
    const { completed, total, cached } = counts;
    const span = PERCENT.get("applying strip rules") - event.percent - 1;
    // Reserve the final tick so a single slow request shows e.g. 116 of 117.
    event.percent += completed === total ? span : Math.floor((span - 1) * completed / Math.max(1, total - 1));
    if (event.percent <= reached && completed > 0 && completed < total) return;
    Object.assign(event, { completed, total, cached });
    detail = ` ${completed}/${total}, ${cached} cached`;
  }
  reached = event.percent = Math.max(reached, event.percent);
  log(`update step: ${step}${detail} (${event.percent}%)`);
  emit(event);
  return event;
}

/**
 * Passes on the build account's progress event; its log line already came
 * through with its output. Only a build step goes on, with STEPS' percent, and
 * only past every step so far: the account runs upstream's code, so it may not
 * say the update is signed, staged or done, or take it backwards.
 */
export function relayProgress(event) {
  const known = BUILD_STEPS.has(event?.step) ? stepEvent(event.step) : null;
  if (!known || known.percent <= reached) return;
  reached = known.percent;
  emit(known);
}

export function parseEvent(line) {
  if (!line.startsWith(EVENT_PREFIX)) return null;
  try {
    return JSON.parse(line.slice(EVENT_PREFIX.length));
  } catch {
    return null;
  }
}
