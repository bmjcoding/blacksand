// Property tests (fast tier, fixed seed: scripts/fuzz.ts) of the response
// guard carried from proxy.ts (S §6.3). Protects: every spelling a routine
// upstream echoes a credential in (as written, URI or form percent-encoding
// with hex digits in either case, base64, each behind JSON short escapes or
// \uXXXX escapes) is caught however the body is split into chunks; text that
// never spells a credential passes byte-identical and is never held back;
// a partial spelling holds back only itself. Breaks if the copied matcher is
// edited, or if guarded() releases bytes before the matcher has seen them.
//
// The guard's transform and flush are driven synchronously (they are the
// exact functions the stream runs), so every split point can be tried.

import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { check } from "../../../scripts/fuzz.ts";
import { formComponent, guarded, isTokenEchoed } from "../src/guard.ts";

/** Runs `chunks` through a fresh guard; the bytes it released after each chunk, the whole output and any error. */
function drive(secrets: readonly string[], chunks: readonly Buffer[]): { released: number[]; out: Buffer; error: unknown } {
  const guard = guarded(secrets);
  const out: Buffer[] = [];
  const released: number[] = [];
  let error: unknown = null;
  let total = 0;
  const take = (e: unknown, data?: unknown) => {
    if (e) error = e;
    if (data instanceof Buffer) (out.push(data), (total += data.length));
  };
  for (const chunk of chunks) {
    guard._transform(chunk, "latin1", take);
    released.push(total);
    if (error) return { released, out: Buffer.concat(out), error };
  }
  guard._flush(take);
  return { released, out: Buffer.concat(out), error };
}

const splitAt = (body: Buffer, cuts: readonly number[]) => {
  const points = [...new Set(cuts.map((c) => Math.min(body.length, c)))].sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  let from = 0;
  for (const p of points) if (p > from) (chunks.push(body.subarray(from, p)), (from = p));
  chunks.push(body.subarray(from));
  return chunks.filter((c) => c.length > 0);
};
const bytes = (body: Buffer) => [...body].map((_, i) => body.subarray(i, i + 1));

/** Secret characters: printable ASCII that every encoding writes differently, as S §6.3 bounds them. */
const SECRET_CHARS = [..."ABCXYZabcxyz0189", ..."/+=%\"\\_.-~!*'()&?#:@;$"];
const secretArb = fc.string({ unit: fc.constantFrom(...SECRET_CHARS), minLength: 16, maxLength: 40 });

const lowerTriplets = (t: string) => t.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase());
const mixedTriplets = (t: string, mask: readonly boolean[]) => {
  let i = 0;
  return t.replace(/%([0-9A-F])([0-9A-F])/g, (_x, a: string, b: string) => `%${mask[i++ % mask.length] ? a.toLowerCase() : a}${mask[i++ % mask.length] ? b : b.toLowerCase()}`);
};
const SPELLINGS = ["raw", "uri", "uri-lower", "uri-mixed", "form", "form-lower", "base64"] as const;
const spell = (kind: (typeof SPELLINGS)[number], s: string, mask: readonly boolean[]): string => {
  switch (kind) {
    case "raw": return s;
    case "uri": return encodeURIComponent(s);
    case "uri-lower": return lowerTriplets(encodeURIComponent(s));
    case "uri-mixed": return mixedTriplets(encodeURIComponent(s), mask.length ? mask : [true]);
    case "form": return formComponent(s);
    case "form-lower": return lowerTriplets(formComponent(s));
    case "base64": return Buffer.from(s).toString("base64");
  }
};
const unicode = (c: string, upper: boolean) => {
  const hex = c.charCodeAt(0).toString(16).padStart(4, "0");
  return `\\u${upper ? hex.toUpperCase() : hex}`;
};
const WRAPS = ["none", "json", "json-slash", "unicode", "unicode-upper", "unicode-some"] as const;
const wrap = (kind: (typeof WRAPS)[number], t: string, mask: readonly boolean[]): string => {
  switch (kind) {
    case "none": return t;
    case "json": return JSON.stringify(t).slice(1, -1);
    case "json-slash": return JSON.stringify(t).slice(1, -1).replace(/\//g, "\\/");
    case "unicode": return [...t].map((c) => unicode(c, false)).join("");
    case "unicode-upper": return [...t].map((c) => unicode(c, true)).join("");
    case "unicode-some": return [...t].map((c, i) => (mask[i % Math.max(1, mask.length)] ? unicode(c, i % 2 === 0) : JSON.stringify(c).slice(1, -1))).join("");
  }
};

/** Surrounding text: anything but a backslash (one just before the spelling would make its first character an escape, which is no longer that spelling). */
const fillerArb = fc.string({ unit: fc.constantFrom(..."{}[]:, \n\tdata\"event%AZaz09+/=-"), maxLength: 24 });
const caseArb = fc.record({
  secret: secretArb,
  spelling: fc.constantFrom(...SPELLINGS),
  wrapping: fc.constantFrom(...WRAPS),
  mask: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
  before: fillerArb,
  after: fillerArb,
  decoys: fc.array(secretArb, { maxLength: 2 }),
});

test("every spelling of a guarded secret is caught when the body is split at any one boundary, or into single bytes", (t) =>
  check(t, "fast", fc.property(caseArb, ({ secret, spelling, wrapping, mask, before, after, decoys }) => {
    const spelled = wrap(wrapping, spell(spelling, secret, mask), mask);
    const body = Buffer.from(`${before}${spelled}${after}`, "latin1");
    const secrets = [...decoys, secret];
    const splits = [bytes(body), [body], ...Array.from({ length: body.length - 1 }, (_, i) => splitAt(body, [i + 1]))];
    for (const chunks of splits) {
      const { out, error } = drive(secrets, chunks);
      assert.ok(isTokenEchoed(error), `${spelling}/${wrapping} split into ${chunks.length} chunks was not caught`);
      assert.ok(out.length < before.length + spelled.length, "the bytes released before the refusal never hold the whole spelling");
    }
  }), { fast: 150, deep: 3000 }));

/** Characters no spelling of SECRET_CHARS can contain or begin with (no letter, digit, %, +, /, =, \\, u or the secret's punctuation). */
const SAFE = [..." \t\n{}[],<>|^`"];

test("text that never spells a secret passes byte-identical, released as soon as it arrives", (t) =>
  check(t, "fast", fc.property(secretArb, fc.string({ unit: fc.constantFrom(...SAFE), maxLength: 200 }), fc.array(fc.nat(200), { maxLength: 6 }), (secret, text, cuts) => {
    const body = Buffer.from(text, "latin1");
    const chunks = splitAt(body, cuts);
    const { released, out, error } = drive([secret], chunks);
    assert.equal(error, null);
    assert.ok(out.equals(body), "byte-identical");
    let seen = 0;
    chunks.forEach((c, i) => {
      seen += c.length;
      assert.equal(released[i], seen, "nothing is held back when nothing could begin a spelling");
    });
  }), { fast: 200, deep: 5000 }));

test("a partial spelling at the end holds back only itself, and the flush releases it unrefused", (t) =>
  check(t, "fast", fc.property(secretArb, fc.constantFrom(...SPELLINGS), fc.string({ unit: fc.constantFrom(...SAFE), maxLength: 40 }), fc.nat(), (secret, spelling, text, cut) => {
    const spelled = spell(spelling, secret, [true]);
    const partial = spelled.slice(0, 1 + (cut % (spelled.length - 1)));
    const body = Buffer.from(`${text}${partial}`, "latin1");
    const { released, out, error } = drive([secret], [body]);
    assert.equal(error, null);
    assert.ok(released[0]! >= text.length, "the text before the partial spelling is released at once");
    assert.ok(out.equals(body), "the flush releases the held partial spelling");
  }), { fast: 200, deep: 5000 }));
