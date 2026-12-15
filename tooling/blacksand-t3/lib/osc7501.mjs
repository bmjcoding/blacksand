// Parameterized OSC 7501 terminal status frame emitter (Rex / Verdict convention).
// Host fields only: never place untrusted upstream (guest) text in OSC frames.

const SEGMENT = /^[a-z0-9._-]{1,32}$/;
const STATE_VALUES = new Set(["running", "ok", "needs_fix", "waiting", "held", "error"]);
const MAX_FRAME_BYTES = 1024;

/** Strips control chars and OSC terminators from a host field value. */
function cleanValue(value, maxLen = 96) {
  return String(value ?? "")
    .replace(/[\x00-\x1f\x7f\u0080-\u009f;]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Validates an OSC 7501 segment (`app` or `id` component). */
export function isValidSegment(value) {
  return typeof value === "string" && SEGMENT.test(value);
}

/**
 * Formats an OSC 7501 status frame:
 *   ESC ] 7501 ; app=<app>;id=<app>/<segment>;state=<state>[;needs=<needs>][;title=<hostTitle>] BEL
 * Throws if `app` or `segment` fails the 32-char safe segment grammar.
 */
export function formatOsc7501({ app = "blacksand-t3", segment, state, needs = null, title = null }) {
  if (!isValidSegment(app)) throw new Error(`invalid OSC 7501 app segment: ${JSON.stringify(app)}`);
  if (!isValidSegment(segment)) throw new Error(`invalid OSC 7501 id segment: ${JSON.stringify(segment)}`);
  if (!STATE_VALUES.has(state)) throw new Error(`invalid OSC 7501 state: ${JSON.stringify(state)}`);
  const parts = [`app=${app}`, `id=${app}/${segment}`, `state=${state}`];
  if (needs) {
    const cleanNeeds = cleanValue(needs, 24);
    if (cleanNeeds) parts.push(`needs=${cleanNeeds}`);
  }
  if (title) {
    const cleanTitle = cleanValue(title, 96);
    if (cleanTitle) parts.push(`title=${cleanTitle}`);
  }
  const frame = `\x1b]7501;${parts.join(";")}\x07`;
  if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES) {
    throw new Error("OSC 7501 frame exceeds 1024 bytes");
  }
  return frame;
}

/** Emits an OSC 7501 frame only when `stream.isTTY` is true and OSC is not suppressed. */
export function emitOsc7501(fields, { stream = process.stderr, enabled = !process.env.NO_OSC7501 } = {}) {
  if (!enabled || !stream?.isTTY) return false;
  try {
    stream.write(formatOsc7501(fields));
    return true;
  } catch {
    return false;
  }
}
