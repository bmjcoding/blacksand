// Usage and quota, read from what the vendor already returns (S §7.1–§7.3).
//
// - sseEvents: an observe-only SSE parser. It sees the bytes the guard has
//   already passed and hands each complete event to a meter; it never changes,
//   delays or reframes the stream, so pings and framing reach the client as
//   sent. Each event is bounded; past the bound the tap stops (overflowed) and
//   the attempt's usage is unknown, never guessed.
// - messagesMeter / responsesMeter: usage, returned model and stop reason from
//   their protocol positions only (never a regex over the bytes). Only
//   numeric fields are kept, nested one level at most and bounded in count;
//   no inferred zeros; no observation is null.
// - normalize: the query-time view. A total that needs a missing operand is
//   null.
// - *Quota: passive observations from reply headers and error bodies. Nothing
//   here calls a vendor. Windows are reported as named, never added together.
// - claudePlanLimit: the only evidence that moves a Claude request to the
//   second login (S §7.3). Anything short of it is false.

import type { IncomingHttpHeaders } from "node:http";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

// ---- SSE ----

export interface SseEvent {
  event: string | null;
  data: string;
}
export interface SseTap {
  push(chunk: Buffer): void;
  end(): void;
  /** The bytes after the last complete frame (an unfinished event, or nothing), handed back once at the end. */
  rest(): Buffer;
  readonly overflowed: boolean;
}

/**
 * Parses an SSE byte stream split anywhere: LF, CRLF and CR line ends (a CR at
 * a chunk's end pairs with an LF at the next one's start), comment lines
 * ignored, multi-line data joined with LF, an event dispatched at its blank
 * line only if it had data. An event (its lines, comments included) larger
 * than `maxEventBytes` stops the tap for good. An event the stream ends
 * before completing is discarded, as the SSE standard says.
 */
export function sseEvents(onEvent: (e: SseEvent) => void, maxEventBytes: number, onFrame?: (raw: Buffer, event: SseEvent | null) => void): SseTap {
  let line: Buffer[] = [];
  /** The raw bytes of the frame in progress, from the end of the previous frame (for `onFrame`). */
  let frame: Buffer[] = [];
  let dispatched: SseEvent | null = null;
  let eventBytes = 0;
  let name: string | null = null;
  let data: string[] | null = null;
  let afterCR = false;
  let firstLine = true;
  let overflowed = false;
  let ended = false;

  /** Ends a line; true when it was the blank line that ends a frame. */
  const finishLine = (): boolean => {
    let text = Buffer.concat(line).toString("utf8");
    line = [];
    // The SSE standard ignores one U+FEFF at the very start of the stream; the raw frame bytes keep it.
    if (firstLine) {
      firstLine = false;
      if (text.startsWith("\uFEFF")) text = text.slice(1);
    }
    if (text === "") {
      dispatched = data ? { event: name, data: data.join("\n") } : null;
      if (dispatched) onEvent(dispatched);
      name = null;
      data = null;
      eventBytes = 0;
      return true;
    }
    if (text.startsWith(":")) return false;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") name = value;
    else if (field === "data") (data ??= []).push(value);
    return false;
  };
  /** Adds bytes to the current line; false once the event is over its bound. */
  const add = (piece: Buffer): boolean => {
    if (piece.length === 0) return true;
    eventBytes += piece.length;
    if (eventBytes > maxEventBytes) {
      overflowed = true;
      line = [];
      data = null;
      return false;
    }
    line.push(piece);
    return true;
  };

  return {
    push(chunk: Buffer) {
      if (overflowed || ended) return;
      let start = 0;
      let frameStart = 0;
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];
        if (byte !== 0x0a && byte !== 0x0d) {
          afterCR = false;
          continue;
        }
        if (byte === 0x0a && afterCR && i === start && line.length === 0) {
          // The LF of a CRLF whose CR ended the previous line.
          afterCR = false;
          start = i + 1;
          continue;
        }
        if (!add(chunk.subarray(start, i))) return;
        const blank = finishLine();
        afterCR = byte === 0x0d;
        start = i + 1;
        if (blank && onFrame) {
          // A frame ends at its blank line; a CRLF's LF that follows in the same chunk goes with it.
          let end = i + 1;
          if (byte === 0x0d && chunk[end] === 0x0a) end++;
          frame.push(chunk.subarray(frameStart, end));
          frameStart = end;
          const raw = Buffer.concat(frame);
          frame = [];
          onFrame(raw, dispatched);
        }
      }
      add(chunk.subarray(start));
      if (onFrame && frameStart < chunk.length) frame.push(chunk.subarray(frameStart));
    },
    end() {
      ended = true;
      line = [];
      data = null;
    },
    rest() {
      const raw = Buffer.concat(frame);
      frame = [];
      return raw;
    },
    get overflowed() {
      return overflowed;
    },
  };
}

// ---- Meters ----

export interface NativeUsage {
  basis: "messages" | "responses" | "cloudcode";
  native: Record<string, number | Record<string, number>>;
}
export interface Meter {
  /** One SSE event: its name and its parsed data. */
  event(name: string | null, json: unknown): void;
  /** A non-streamed JSON reply body, parsed. */
  json(body: unknown): void;
  usage(): NativeUsage | null;
  model(): string | null;
  stop(): string | null;
}

const FIELD = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_FIELDS = 32;
const MAX_NESTED = 16;
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
/** A short vendor label (model ID, stop reason): kept only if it is plain. */
const label = (v: unknown): string | null => (typeof v === "string" && /^[A-Za-z0-9._:/@+-]{1,128}$/.test(v) ? v : null);

/** Merges the numeric fields of `usage` into `into`: latest present value per field, one nested level, bounded. */
function mergeUsage(into: NativeUsage["native"], usage: unknown): boolean {
  if (!isObject(usage)) return false;
  let seen = false;
  for (const [key, value] of Object.entries(usage)) {
    if (!FIELD.test(key)) continue;
    const known = Object.hasOwn(into, key);
    if (!known && Object.keys(into).length >= MAX_FIELDS) continue;
    if (isCount(value)) {
      into[key] = value;
      seen = true;
    } else if (isObject(value)) {
      const prior = into[key];
      const nested: Record<string, number> = isObject(prior) ? prior : {};
      for (const [inner, n] of Object.entries(value)) {
        if (FIELD.test(inner) && isCount(n) && (Object.hasOwn(nested, inner) || Object.keys(nested).length < MAX_NESTED)) {
          nested[inner] = n;
          seen = true;
        }
      }
      if (Object.keys(nested).length) into[key] = nested;
    }
  }
  return seen;
}

function meter(basis: NativeUsage["basis"], onEvent: (type: string, json: Json, m: { usage(u: unknown): void; model(v: unknown): void; stop(v: unknown): void }) => void, onJson: (body: Json, m: { usage(u: unknown): void; model(v: unknown): void; stop(v: unknown): void }) => void): Meter {
  const native: NativeUsage["native"] = {};
  let observed = false;
  let returned: string | null = null;
  let stopped: string | null = null;
  const sink = {
    usage: (u: unknown) => void (mergeUsage(native, u) && (observed = true)),
    model: (v: unknown) => void (label(v) !== null && (returned = label(v))),
    stop: (v: unknown) => void (label(v) !== null && (stopped = label(v))),
  };
  return {
    event(name, json) {
      if (!isObject(json)) return;
      const type = name ?? (typeof json.type === "string" ? json.type : null);
      if (type !== null) onEvent(type, json, sink);
    },
    json(body) {
      if (isObject(body)) onJson(body, sink);
    },
    usage: () => (observed ? { basis, native: structuredClone(native) } : null),
    model: () => returned,
    stop: () => stopped,
  };
}

/**
 * Anthropic Messages (disjoint counters): `message_start.message.usage`, then
 * each cumulative `message_delta.usage`, latest present value per field; or
 * the JSON reply's `usage`. Model from `message_start.message.model` or the
 * JSON `model`; stop from `delta.stop_reason`, `stop_reason`, or "error".
 */
export function messagesMeter(): Meter {
  return meter(
    "messages",
    (type, json, m) => {
      if (type === "message_start" && isObject(json.message)) {
        m.usage(json.message.usage);
        m.model(json.message.model);
      } else if (type === "message_delta") {
        m.usage(json.usage);
        if (isObject(json.delta)) m.stop(json.delta.stop_reason);
      } else if (type === "error") m.stop("error");
    },
    (body, m) => {
      m.usage(body.usage);
      m.model(body.model);
      m.stop(body.type === "error" ? "error" : body.stop_reason);
    },
  );
}

/**
 * Responses (inclusive counters): the terminal `response.completed` or
 * `response.incomplete` event's `response.usage`, or the JSON reply's
 * `usage`. Model from `response.model` (any response event) or the JSON
 * `model`; stop from the response status, or "failed"/"error".
 */
export function responsesMeter(): Meter {
  return meter(
    "responses",
    (type, json, m) => {
      const response = isObject(json.response) ? json.response : null;
      if (response) m.model(response.model);
      if ((type === "response.completed" || type === "response.incomplete") && response) {
        m.usage(response.usage);
        m.stop(response.status);
      } else if (type === "response.failed") m.stop("failed");
      else if (type === "error") m.stop("error");
    },
    (body, m) => {
      m.usage(body.usage);
      m.model(body.model);
      m.stop(body.status);
    },
  );
}

export interface Normalized {
  inputTotal: number | null;
  uncachedInput: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  reasoning: number | null;
}

const at = (native: NativeUsage["native"], key: string, inner?: string): number | null => {
  const value = native[key];
  if (inner === undefined) return typeof value === "number" ? value : null;
  return isObject(value) && typeof value[inner] === "number" ? (value[inner] as number) : null;
};
const sum = (...values: (number | null)[]) => (values.every((v) => v !== null) ? values.reduce<number>((a, b) => a + (b as number), 0) : null);

/**
 * The query-time view of one attempt's usage. Messages: input total = input +
 * cache read + cache creation. Responses: input is inclusive, uncached =
 * input − cached, reasoning is part of output. A missing operand gives null.
 * Cloud Code's usage shape waits for §9 capture: all null.
 */
export function normalize(u: NativeUsage | null): Normalized {
  const none: Normalized = { inputTotal: null, uncachedInput: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null };
  if (u === null || u.basis === "cloudcode") return none;
  const n = u.native;
  if (u.basis === "messages") {
    const input = at(n, "input_tokens");
    const read = at(n, "cache_read_input_tokens");
    const write = at(n, "cache_creation_input_tokens");
    return { inputTotal: sum(input, read, write), uncachedInput: input, cacheRead: read, cacheWrite: write, output: at(n, "output_tokens"), reasoning: at(n, "thinking_tokens") ?? at(n, "output_tokens_details", "thinking_tokens") };
  }
  const input = at(n, "input_tokens");
  const cached = at(n, "input_tokens_details", "cached_tokens");
  return {
    inputTotal: input,
    uncachedInput: input !== null && cached !== null ? input - cached : null,
    cacheRead: cached,
    cacheWrite: at(n, "input_tokens_details", "cache_write_tokens") ?? at(n, "input_tokens_details", "cache_creation_tokens"),
    output: at(n, "output_tokens"),
    reasoning: at(n, "output_tokens_details", "reasoning_tokens"),
  };
}

// ---- Passive quota observations ----

export interface QuotaObservation {
  mode: "passive" | "read" | "check";
  source: string;
  window: string;
  status: "window" | "throttle" | "exhausted" | "credit" | "overage" | "unknown";
  value: number | null;
  unit: string | null;
  durationSeconds: number | null;
  resetRaw: string | null;
  resetUnit: string | null;
  resetAt: string | null;
  retrySeconds: number | null;
  class: string | null;
  observedAt: string;
}

/** A single header value, or null if absent or repeated. */
const one = (headers: IncomingHttpHeaders, name: string): string | null => {
  const v = headers[name];
  return typeof v === "string" ? v.trim() : null;
};
const finite = (text: string | null): number | null => (text !== null && /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : null);
const word = (text: string | null): string | null => (text !== null && /^[A-Za-z0-9 ._-]{1,64}$/.test(text) ? text : null);
/** A reset given in Unix seconds, kept raw and as an ISO instant. */
const unixReset = (raw: unknown): Pick<QuotaObservation, "resetRaw" | "resetUnit" | "resetAt"> => {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : null;
  const seconds = text !== null && /^\d{1,12}$/.test(text) ? Number(text) : null;
  if (text === null || text === "" || text.length > 64) return { resetRaw: null, resetUnit: null, resetAt: null };
  return { resetRaw: text, resetUnit: "unix-seconds", resetAt: seconds === null ? null : new Date(seconds * 1000).toISOString() };
};
const observation = (source: string, window: string, observedAt: string, rest: Partial<QuotaObservation>): QuotaObservation => ({
  mode: "passive", source, window, status: "window", value: null, unit: null, durationSeconds: null,
  resetRaw: null, resetUnit: null, resetAt: null, retrySeconds: null, class: null, observedAt, ...rest,
});

/** Whether an observation's reset has passed: its numbers no longer describe the window. */
export function isStale(o: QuotaObservation, nowMs: number): boolean {
  return o.resetAt !== null && Date.parse(o.resetAt) <= nowMs;
}

const CLAUDE = "anthropic-ratelimit-unified";
const CLAUDE_WINDOW = /^anthropic-ratelimit-unified-([a-z0-9_]{1,32})-(status|utilization|reset)$/;

/**
 * Claude's unified headers: one row per named window (status kept raw in
 * `class`, utilization as a fraction, reset in Unix seconds), the overall
 * status and reset as window "unified", the representative claim as window
 * "representative-claim", and extra usage as status "overage". Exhaustion is
 * decided by claudePlanLimit, never from these rows.
 */
export function claudeQuota(headers: IncomingHttpHeaders, observedAt: string): QuotaObservation[] {
  const windows = new Set<string>();
  for (const name of Object.keys(headers)) {
    const m = CLAUDE_WINDOW.exec(name);
    if (m && m[1] !== "overage") windows.add(m[1]!);
  }
  const out: QuotaObservation[] = [];
  for (const w of [...windows].sort()) {
    const value = finite(one(headers, `${CLAUDE}-${w}-utilization`));
    out.push(observation(CLAUDE, w, observedAt, { class: word(one(headers, `${CLAUDE}-${w}-status`)), value, unit: value === null ? null : "fraction", ...unixReset(one(headers, `${CLAUDE}-${w}-reset`)) }));
  }
  const overall = word(one(headers, `${CLAUDE}-status`));
  const overallReset = one(headers, `${CLAUDE}-reset`);
  if (overall !== null || overallReset !== null) out.push(observation(CLAUDE, "unified", observedAt, { class: overall, ...unixReset(overallReset) }));
  const claim = word(one(headers, `${CLAUDE}-representative-claim`));
  if (claim !== null) out.push(observation(CLAUDE, "representative-claim", observedAt, { class: claim }));
  const overage = word(one(headers, `${CLAUDE}-overage-status`));
  const overageReset = one(headers, `${CLAUDE}-overage-reset`);
  if (overage !== null || overageReset !== null) out.push(observation(CLAUDE, "overage", observedAt, { status: "overage", class: overage, ...unixReset(overageReset) }));
  return out;
}

const CODEX_WINDOW = /^x-([a-z0-9-]{1,64}?)-(primary|secondary)-(used-percent|window-minutes|reset-at)$/;

/**
 * Codex's headers: primary and secondary windows of the `codex` family and of
 * each named family (`<family>:primary`), percent used, window length and
 * reset as sent; the family's limit name in `class`; the active limit; credits
 * when both credit flags are present. A 429 (`status`) whose body has
 * `error.type: usage_limit_reached` adds an `exhausted` row with its
 * `error.resets_at`.
 */
export function codexQuota(headers: IncomingHttpHeaders, observedAt: string, errorBody?: unknown, status?: number): QuotaObservation[] {
  const windows = new Map<string, { family: string; which: string }>();
  for (const name of Object.keys(headers)) {
    const m = CODEX_WINDOW.exec(name);
    if (m) windows.set(`${m[1]}-${m[2]}`, { family: m[1]!, which: m[2]! });
  }
  const out: QuotaObservation[] = [];
  for (const [prefix, { family, which }] of [...windows].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const value = finite(one(headers, `x-${prefix}-used-percent`));
    const minutes = finite(one(headers, `x-${prefix}-window-minutes`));
    out.push(observation("x-codex", family === "codex" ? which : `${family}:${which}`, observedAt, {
      value, unit: value === null ? null : "percent",
      durationSeconds: minutes === null ? null : minutes * 60,
      class: word(one(headers, `x-${family}-limit-name`)),
      ...unixReset(one(headers, `x-${prefix}-reset-at`)),
    }));
  }
  const active = word(one(headers, "x-codex-active-limit"));
  if (active !== null) out.push(observation("x-codex", "active", observedAt, { class: active }));
  const has = one(headers, "x-codex-credits-has-credits");
  const unlimited = one(headers, "x-codex-credits-unlimited");
  if ((has === "true" || has === "false") && (unlimited === "true" || unlimited === "false")) {
    const balance = finite(one(headers, "x-codex-credits-balance"));
    out.push(observation("x-codex", "credits", observedAt, { status: "credit", value: balance, unit: balance === null ? null : "credits", class: unlimited === "true" ? "unlimited" : has === "true" ? "has-credits" : "no-credits" }));
  }
  if (status === 429 && isObject(errorBody) && isObject(errorBody.error) && errorBody.error.type === "usage_limit_reached") {
    out.push(observation("codex-error", "usage_limit", observedAt, { status: "exhausted", class: "usage_limit_reached", ...unixReset(errorBody.error.resets_at) }));
  }
  return out;
}

/** Codex's `codex.rate_limits` stream event: the same windows and credits, from their JSON positions. */
export function codexRateLimits(json: unknown, observedAt: string): QuotaObservation[] {
  if (!isObject(json) || json.type !== "codex.rate_limits") return [];
  const out: QuotaObservation[] = [];
  const limits = isObject(json.rate_limits) ? json.rate_limits : {};
  const name = word(typeof json.limit_name === "string" ? json.limit_name : typeof json.metered_limit_name === "string" ? json.metered_limit_name : null);
  for (const which of ["primary", "secondary"]) {
    const w = limits[which];
    if (!isObject(w)) continue;
    const value = typeof w.used_percent === "number" && Number.isFinite(w.used_percent) ? w.used_percent : null;
    const minutes = isCount(w.window_minutes) ? w.window_minutes : null;
    out.push(observation("codex.rate_limits", which, observedAt, { value, unit: value === null ? null : "percent", durationSeconds: minutes === null ? null : minutes * 60, class: name, ...unixReset(w.reset_at) }));
  }
  const credits = json.credits;
  if (isObject(credits) && typeof credits.has_credits === "boolean" && typeof credits.unlimited === "boolean") {
    const balance = finite(typeof credits.balance === "string" || typeof credits.balance === "number" ? String(credits.balance) : null);
    out.push(observation("codex.rate_limits", "credits", observedAt, { status: "credit", value: balance, unit: balance === null ? null : "credits", class: credits.unlimited ? "unlimited" : credits.has_credits ? "has-credits" : "no-credits" }));
  }
  return out;
}

/** Grok: `Retry-After` in whole seconds, retry advice only (not a plan reset). */
export function grokQuota(headers: IncomingHttpHeaders, observedAt: string): QuotaObservation[] {
  const raw = one(headers, "retry-after");
  if (raw === null || !/^\d{1,9}$/.test(raw)) return [];
  return [observation("retry-after", "retry", observedAt, { status: "throttle", retrySeconds: Number(raw) })];
}

/**
 * Positive plan-limit evidence on one Claude attempt (S §7.3): HTTP 429, a
 * body within `errorBytes` that is valid UTF-8 JSON of the Anthropic error
 * shape with `error.type: "rate_limit_error"`, a single
 * representative-claim header equal to a signed `claim`, and the requested
 * model in that entry's `models`. The overage claim never qualifies. Every
 * other case (a bare 429, a retry hint, `rejected` status on a 2xx,
 * utilization alone, any other error type) is false.
 */
export function claudePlanLimit(status: number, headers: IncomingHttpHeaders, body: Buffer, model: string, planWindowClaims: readonly { claim: string; models: readonly string[] }[], errorBytes: number): boolean {
  if (status !== 429 || body.length === 0 || body.length > errorBytes) return false;
  const claim = headers[`${CLAUDE}-representative-claim`];
  if (typeof claim !== "string" || /overage/i.test(claim)) return false;
  const entry = planWindowClaims.find((c) => c.claim === claim);
  if (!entry || !entry.models.includes(model)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return false;
  }
  return isObject(parsed) && parsed.type === "error" && isObject(parsed.error) && parsed.error.type === "rate_limit_error";
}
