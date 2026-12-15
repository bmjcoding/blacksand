// Strict JSON (S §6.2, §3.1): the one parser every trusted input goes through.

import assert from "node:assert/strict";
import { test } from "node:test";

import { JsonError, parseStrictJson } from "../src/json.ts";

const opts = { maxBytes: 1024, maxDepth: 8 };
const parse = (text: string | Uint8Array, o = opts) => parseStrictJson(typeof text === "string" ? Buffer.from(text, "utf8") : text, o);
const refuses = (text: string | Uint8Array, code: string, o = opts) =>
  assert.throws(
    () => parse(text, o),
    (error: unknown) => error instanceof JsonError && error.code === code,
    `expected ${code} for ${typeof text === "string" ? text : "bytes"}`,
  );

// Protects: ordinary JSON reads exactly as JSON.parse reads it.
// Breaks if: an escape, number form, whitespace or nesting is decoded differently.
test("valid JSON reads as JSON.parse reads it", () => {
  for (const text of ['{"a":[1,-2.5e3,0,true,false,null],"b":{"c":"x\\n\\u00e9\\ud83d\\ude00\\/"}}', " [ ] ", '"plain"', "-0", "1E+2", '{"":""}', "\t\r\n7\n"]) {
    assert.deepEqual(parse(text), JSON.parse(text));
  }
});

// Protects: a duplicate key cannot pass as "last one wins" at any depth, including one spelled with escapes.
// Breaks if: the parser compares raw key text, or checks only the top level.
test("a duplicate key is refused at any depth and in any spelling", () => {
  refuses('{"a":1,"a":2}', "duplicate_key");
  refuses('{"x":[{"b":1,"c":{"d":1,"d":1}}]}', "duplicate_key");
  refuses('{"a":1,"\\u0061":2}', "duplicate_key");
  refuses('{"__proto__":1,"__proto__":2}', "duplicate_key");
});

// Protects: `__proto__` is an ordinary key and never changes a prototype (no pollution through parsed input).
// Breaks if: keys are set by assignment.
test("__proto__ is just a key", () => {
  const value = parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}') as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.deepEqual(Object.keys(value), ["__proto__", "constructor"]);
  assert.deepEqual(value["__proto__"], { polluted: true });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(value, JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}'));
});

// Protects: the encoding rules: fatal UTF-8, no byte order mark, no lone surrogate escapes.
// Breaks if: the decoder replaces bad bytes, strips a BOM, or a \u escape yields an unpaired surrogate.
test("bad UTF-8, a BOM and lone surrogate escapes are refused", () => {
  refuses(Uint8Array.from([0x22, 0xff, 0x22]), "invalid_utf8");
  refuses(Uint8Array.from([0x22, 0xed, 0xa0, 0x80, 0x22]), "invalid_utf8"); // a surrogate encoded in UTF-8
  refuses(Uint8Array.from([0xef, 0xbb, 0xbf, 0x31]), "invalid_utf8");
  refuses('"\\ud800"', "invalid_request");
  refuses('"\\udc00"', "invalid_request");
  refuses('"\\ud800\\u0041"', "invalid_request");
  refuses('"\\ud800x"', "invalid_request");
});

// Protects: the size and depth bounds, checked before work grows with the input.
// Breaks if: the byte limit is checked after decoding or is off by one, or depth counts differently from the documented rule.
test("size and depth bounds", () => {
  assert.equal(parse("12345", { maxBytes: 5, maxDepth: 0 }), 12345);
  refuses("123456", "payload_too_large", { maxBytes: 5, maxDepth: 0 });
  assert.deepEqual(parse("[[1]]", { maxBytes: 64, maxDepth: 2 }), [[1]]);
  refuses("[[[1]]]", "too_deep", { maxBytes: 64, maxDepth: 2 });
  refuses('{"a":{"b":{}}}', "too_deep", { maxBytes: 64, maxDepth: 2 });
  refuses("[]", "too_deep", { maxBytes: 64, maxDepth: 0 });
  refuses("[".repeat(100_000), "too_deep", { maxBytes: 200_000, maxDepth: 64 });
});

// Protects: RFC 8259 syntax: nothing JSON.parse would reject passes, and the forms it accepts but we refuse are refused.
// Breaks if: the parser is lenient about trailing data, leading zeros, control characters, infinities or bare words.
test("syntax outside RFC 8259 is refused", () => {
  for (const text of ["", " ", "{", '{"a"}', '{"a":1,}', "[1,]", "[1 2]", "01", "1.", ".5", "+1", "1e", "-", "NaN", "Infinity", "1e400", "-1e400", "tru", "nul", '"a', '"\u0001"', '"\\x"', '"\\u12"', "{} {}", "1 2", "{'a':1}", '{"a":1}x']) {
    refuses(text, "invalid_request");
  }
});
