// The response guard (S §6.3), carried verbatim from
// the retired sandbox proxy (substrates/kubernetes/sandbox/proxy.ts at 6092e20): formComponent, the
// guard's refusal type, scannable, the spelling and credential matchers,
// reflects, headersReflect and guarded. The block between the two COPIED
// markers is that code unchanged: do not "improve" the matcher. What is added
// here sits outside the copy: the bound on the secrets a snapshot may hold
// (checkSecrets) and the test for the guard's own refusal (isTokenEchoed).
//
// Where the protection ends: it catches a routine upstream reflecting a
// credential it was sent (as written, URI or form percent-encoded, base64, any
// of those behind JSON escapes, split anywhere across chunks). It does not
// catch an upstream that encodes the credential deliberately some other way:
// that upstream already holds it.

import type * as http from "node:http";
import { Transform } from "node:stream";

// ---- COPIED from proxy.ts:253-259 (6092e20) ----
class Refusal extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

// ---- COPIED from proxy.ts:616 (6092e20) ----
const formComponent = (text: string) => new URLSearchParams({ v: text }).toString().slice(2);

// ---- COPIED from proxy.ts:632-843 (6092e20) ----
// ---- What goes back to the client: never a credential this proxy added ----
//
// A response is watched for each credential its request carried, spelled the
// ways a routine upstream echoes one: as written, percent-encoded (URI or
// form, hex digits in either case inside an encoded triplet, while the
// credential's own letters keep their case), base64, and any of those behind
// JSON escapes (\uXXXX and the short forms). Matching runs across chunk
// boundaries, and only bytes that could still begin a spelling are held back,
// so an answer that never spells one is never delayed. The body must be one
// the matcher can read as it is: a content coding, a transfer coding other
// than plain chunked (Node un-chunks but doesn't decompress), or a charset
// that doesn't write ASCII as itself (UTF-16 or UTF-32, which a client can ask
// for with Accept) is refused, as is a content type naming more than one
// charset. That covers what an endpoint does carelessly or a client can
// negotiate, not an upstream disguising a credential on purpose: it already
// holds the credential.

/** Charsets that write ASCII as itself. Service mode takes UTF-8 alone. */
const ASCII_CHARSETS = ["utf-8", "us-ascii", "iso-8859-1"] as const;

/** Whether a response's body can be matched as it arrives: no content coding, plain chunking at most, and at most one charset, one of `charsets`. */
function scannable(headers: http.IncomingHttpHeaders, charsets: readonly string[]): boolean {
  const type = String(headers["content-type"] ?? "").toLowerCase();
  const charset = /;\s*charset\s*=\s*"?([a-z0-9._-]+)"?\s*(?:;|$)/.exec(type)?.[1];
  const text = !type.includes("charset") || (type.split("charset").length === 2 && charset !== undefined && charsets.includes(charset));
  return text && /^(identity)?$/i.test(String(headers["content-encoding"] ?? "")) && /^(chunked)?$/i.test(String(headers["transfer-encoding"] ?? "").trim());
}

const JSON_ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const upperHex = (c: string) => (c >= "a" && c <= "f" ? c.toUpperCase() : c);

/**
 * One spelling's linear matcher (Knuth-Morris-Pratt). `step` takes the next character of the text, as written and as folded
 * (every hex letter up to two places after a "%" uppercased), with `before(k)`, the character as written k places before it,
 * and says whether the text now ends with the whole spelling; `matched` is how much of it the text ends with. A percent
 * encoding's spelling reads the folded text, so its triplets' hex digits match in either case while its literal letters keep
 * theirs. A "%" just before the spelling folds its first two characters too: those compare hex letters in either case, and a
 * whole match checks them again as written.
 */
function spellingMatcher(text: string, percent: boolean) {
  const same = (k: number, c: string) => (percent && k < 2 ? upperHex(c) === upperHex(text[k]!) : c === text[k]);
  const back = [0];
  for (let k = 1, j = 0; k < text.length; k++) {
    while (j > 0 && !same(j, text[k]!)) j = back[j - 1]!;
    if (same(j, text[k]!)) j++;
    back.push(j);
  }
  const begins = (before: (k: number) => string) => {
    const first = before(text.length - 1);
    const second = before(text.length - 2);
    return first === text[0] && (first === "%" ? upperHex(second) : second) === text[1];
  };
  let matched = 0;
  return {
    matched: () => matched,
    step(written: string, folded: string, before: (k: number) => string): boolean {
      const c = percent ? folded : written;
      while (matched > 0 && !same(matched, c)) matched = back[matched - 1]!;
      if (same(matched, c)) matched++;
      if (matched < text.length) return false;
      if (!percent || begins(before)) return true;
      matched = back[text.length - 1]!;
      return false;
    },
  };
}

/**
 * A matcher for the spellings of `secrets`, over text as written and as JSON-unescaped at once. `feed` takes text whose first
 * character is at an absolute offset and says whether a spelling is now complete; `end` says the same once an unfinished escape
 * counts as written; `pending` is the earliest offset a spelling still in progress began at (Infinity for none). Each character
 * costs a bounded number of steps per spelling (amortized), however long the credential.
 */
function credentialMatcher(secrets: readonly string[]) {
  const spellings = new Map<string, boolean>();
  for (const s of secrets.filter(Boolean)) {
    spellings.set(s, false);
    spellings.set(Buffer.from(s).toString("base64"), false);
    for (const encoded of [encodeURIComponent(s), formComponent(s)]) if (encoded !== s) spellings.set(encoded, encoded.includes("%"));
  }
  const longest = Math.max(2, ...[...spellings.keys()].map((text) => text.length));
  /** Every character a spelling can begin with: while no match is in progress, any other one moves nothing. */
  const firsts = new Set([...spellings.keys()].flatMap((text) => [text[0]!, text[0]!.toLowerCase(), text[0]!.toUpperCase()]));
  /** One view of the text: each spelling's matcher, and its last characters and their offsets, for where a partial match began. */
  const view = () => {
    const matchers = [...spellings].map(([text, percent]) => spellingMatcher(text, percent));
    const chars = new Array<string>(longest);
    const starts = new Array<number>(longest);
    let count = 0;
    let previous = "";
    let beforePrevious = "";
    let partial = false;
    const before = (k: number) => chars[(count - 1 - k) % longest]!;
    return {
      step(c: string, at: number): boolean {
        const folded = previous === "%" || beforePrevious === "%" ? upperHex(c) : c;
        beforePrevious = previous;
        previous = c;
        chars[count % longest] = c;
        starts[count++ % longest] = at;
        if (!partial && !firsts.has(c) && !firsts.has(folded)) return false;
        partial = false;
        for (const m of matchers) {
          if (m.step(c, folded, before)) return true;
          partial ||= m.matched() > 0;
        }
        return false;
      },
      earliest(): number {
        let matched = 0;
        for (const m of matchers) matched = Math.max(matched, m.matched());
        return matched ? starts[(count - matched) % longest]! : Infinity;
      },
    };
  };
  const written = view();
  const unescaped = view();
  let escaped = "";
  let escapedAt = 0;
  const flushEscape = () => {
    const pending = escaped;
    escaped = "";
    for (let j = 0; j < pending.length; j++) if (unescaped.step(pending[j]!, escapedAt + j)) return true;
    return false;
  };
  return {
    feed(text: string, at: number): boolean {
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!;
        const p = at + i;
        if (written.step(ch, p)) return true;
        if (!escaped) {
          if (ch === "\\") [escaped, escapedAt] = [ch, p];
          else if (unescaped.step(ch, p)) return true;
        } else if (escaped === "\\") {
          if (ch === "u") escaped += ch;
          else {
            escaped = "";
            const plain = JSON_ESCAPES[ch];
            if (plain !== undefined ? unescaped.step(plain, escapedAt) : unescaped.step("\\", escapedAt) || unescaped.step(ch, p)) return true;
          }
        } else if (/^[0-9a-f]$/i.test(ch)) {
          escaped += ch;
          if (escaped.length === 6) {
            const plain = String.fromCharCode(parseInt(escaped.slice(2), 16));
            escaped = "";
            if (unescaped.step(plain, escapedAt)) return true;
          }
        } else {
          // "\u" and fewer than four hex digits: those characters as written, then this one afresh.
          if (flushEscape()) return true;
          if (ch === "\\") [escaped, escapedAt] = [ch, p];
          else if (unescaped.step(ch, p)) return true;
        }
      }
      return false;
    },
    end: flushEscape,
    pending: () => Math.min(written.earliest(), unescaped.earliest(), escaped ? escapedAt : Infinity),
  };
}

/** Whether some text spells any of `secrets`. */
const reflects = (text: string, secrets: readonly string[]): boolean => {
  const matcher = credentialMatcher(secrets);
  return matcher.feed(text, 0) || matcher.end();
};

/** Whether any value of `headers` (each member of a list), as it would be sent, spells any of `secrets`. */
const headersReflect = (headers: http.OutgoingHttpHeaders, secrets: readonly string[]): boolean =>
  Object.values(headers).some((value) => [value ?? ""].flat().some((v) => reflects(String(v), secrets)));

/**
 * A response body on its way to the client, failed with "token-echoed" once it would spell one of `secrets`; only bytes that
 * could still begin one wait for the next chunk. Held bytes stay as the slices they arrived in, so each byte is copied at
 * most once, however long the credential.
 */
export function guarded(secrets: readonly string[]): Transform {
  const matcher = credentialMatcher(secrets);
  const held: (Buffer | undefined)[] = [];
  let first = 0; // index of the oldest held slice
  let heldAt = 0; // stream offset of the oldest held byte
  let heldBytes = 0;
  /** Takes the held bytes before stream offset `upTo`, in order. */
  const release = (upTo: number): Buffer | undefined => {
    const out: Buffer[] = [];
    while (heldAt < upTo) {
      const slice = held[first]!;
      const take = Math.min(slice.length, upTo - heldAt);
      out.push(slice.subarray(0, take));
      if (take === slice.length) held[first++] = undefined;
      else held[first] = slice.subarray(take);
      heldAt += take;
      heldBytes -= take;
    }
    if (first > 1024 && first * 2 > held.length) held.splice(0, first), (first = 0);
    return out.length === 0 ? undefined : out.length === 1 ? out[0] : Buffer.concat(out);
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const at = heldAt + heldBytes;
      if (matcher.feed(chunk.toString("latin1"), at)) return done(new Refusal("token-echoed"));
      held.push(chunk);
      heldBytes += chunk.length;
      done(null, release(Math.max(heldAt, Math.min(matcher.pending(), at + chunk.length))));
    },
    flush(done) {
      if (matcher.end()) return done(new Refusal("token-echoed"));
      done(null, release(heldAt + heldBytes));
    },
  });
}
// ---- end of COPIED code ----

export { ASCII_CHARSETS, formComponent, headersReflect, reflects, Refusal as GuardRefusal, scannable };

/** The most secrets one dispatch's snapshot may hold (S §6.3). */
export const MAX_SECRETS = 32;
const SECRET = /^[\x21-\x7e]{16,16384}$/;

/**
 * Refuses a secret list the guard is not meant to carry: more than 32, or one
 * that is not 16–16384 printable ASCII characters (S §6.3, checked at policy
 * load and grant import). The bound keeps one dispatch's matcher cost fixed;
 * a short secret would also match ordinary text.
 */
export function checkSecrets(secrets: readonly string[]): void {
  if (secrets.length > MAX_SECRETS) throw new Error(`at most ${MAX_SECRETS} guarded secrets`);
  for (const secret of secrets) if (typeof secret !== "string" || !SECRET.test(secret)) throw new Error("a guarded secret must be 16-16384 printable ASCII characters");
}

/** Whether `error` is the guard's own "a credential was about to be returned" refusal (mapped to 502 secret_in_response). */
export function isTokenEchoed(error: unknown): boolean {
  return error instanceof Refusal && error.reason === "token-echoed";
}
