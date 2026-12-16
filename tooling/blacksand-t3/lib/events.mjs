// The app and the build account run blacksand with --json and read
// `blacksand:event {...}` lines from stdout. That stdout is this process's own:
// child processes write theirs to stderr (lib/util.mjs run and runTail), and once
// events are on, only emit() can start a stdout line with EVENT_PREFIX. So
// nothing a build runs (upstream's scripts, npm, a compiler) can print an event.

import { log } from "./util.mjs";

export const EVENT_PREFIX = "blacksand:event ";

/**
 * The steps of an update, in order, each with how far through the update it
 * starts (percent). `build`: the build account's steps, the only ones it may
 * relay (relayProgress); the rest are the owner's alone. The weights are the
 * median times of a dozen recent builds' logs (state/update.out.log): device
 * tools ~30 s, dependencies ~10 s, typecheck ~10 s, building the app ~38 s, smoke
 * test ~22 s, the rest a few seconds each (fetching isn't timed there; ~12 s).
 * Checking the app for network calls is estimated at ~16 s: the logs time only
 * the before/after screenshots it replaces (~42 s), whose new-build side was
 * about half; it opens three pages where that opened five. ~2 minutes 36 s in
 * all. Each percentage is a step's start, so a long step holds steady until the
 * next. The app shows only these names (rule desktop/updater-file writes them
 * into BlacksandUpdater.ts, and the update-steps rules into the app's update state).
 */
export const STEPS = [
  { step: "fetching upstream", percent: 0 },
  { step: "verifying the pin", percent: 5 },
  { step: "applying strip rules", percent: 10, build: true },
  { step: "installing dependencies", percent: 15, build: true },
  { step: "typechecking", percent: 25, build: true },
  { step: "building the app", percent: 35, build: true },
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

/** Starts `step` (one of STEPS): a log line for the CLI, an event for the app. "fetching upstream" starts an update over. */
export function progress(step) {
  const event = stepEvent(step);
  if (!event) throw new Error(`not an update step: ${step}`);
  reached = event.percent;
  log(`update step: ${step} (${event.percent}%)`);
  emit(event);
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
