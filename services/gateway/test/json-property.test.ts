// Property tests (scripts/fuzz.ts: fixed seed fast, fresh seed deep) of the strict JSON parser.

import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { check } from "../../../scripts/fuzz.ts";
import { JsonError, parseStrictJson } from "../src/json.ts";

const opts = { maxBytes: 1 << 20, maxDepth: 64 };
const bytesOf = (text: string) => Buffer.from(text, "utf8");
const value = fc.jsonValue({ maxDepth: 4, stringUnit: "grapheme" });

// Protects: every JSON value reads back exactly as JSON.parse reads it (escapes, numbers, nesting, key order).
// Breaks if: the hand-written parser decodes any value differently from the platform.
test("any JSON value reads as JSON.parse reads it", (t) =>
  check(
    t,
    "fast",
    fc.property(value, (v) => {
      const text = JSON.stringify(v);
      assert.deepStrictEqual(parseStrictJson(bytesOf(text), opts), JSON.parse(text));
    }),
    { fast: 300, deep: 5000 },
  ));

// Escapes every character of a key, so the duplicate differs from the first spelling in raw text only.
const escaped = (key: string) => `"${Array.from({ length: key.length }, (_, i) => `\\u${key.charCodeAt(i).toString(16).padStart(4, "0")}`).join("")}"`;

// Protects: a duplicate key is refused wherever it sits and however it is spelled.
// Breaks if: duplicates are checked only at the top level or on raw key text.
test("an object with an injected duplicate key is refused at any depth", (t) =>
  check(
    t,
    "fast",
    fc.property(
      fc.dictionary(fc.string({ unit: "grapheme", maxLength: 6 }), value, { minKeys: 1, maxKeys: 5 }),
      fc.nat(),
      value,
      fc.boolean(),
      fc.array(fc.constantFrom("array", "object"), { maxLength: 4 }),
      (dict, pick, extra, escape, wrappers) => {
        const keys = Object.keys(dict);
        const key = keys[pick % keys.length] as string;
        const members = keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(dict[k])}`);
        members.splice(pick % (members.length + 1), 0, `${escape ? escaped(key) : JSON.stringify(key)}:${JSON.stringify(extra)}`);
        let text = `{${members.join(",")}}`;
        for (const w of wrappers) text = w === "array" ? `[1,${text}]` : `{"w":${text}}`;
        assert.throws(
          () => parseStrictJson(bytesOf(text), opts),
          (error: unknown) => error instanceof JsonError && error.code === "duplicate_key",
        );
      },
    ),
    { fast: 300, deep: 5000 },
  ));

// Protects: arbitrary bytes are either read exactly as JSON.parse reads them or refused with a JsonError, never another
// exception and never a different value.
// Breaks if: some input crashes the parser or reads differently from the platform.
test("arbitrary bytes are read as JSON.parse reads them or refused with a JsonError", (t) =>
  check(
    t,
    "fast",
    fc.property(fc.oneof(fc.uint8Array({ maxLength: 40 }), fc.string({ unit: fc.constantFrom(..."{}[]:,\"\\u0123456789.eE+-tfnrl ") , maxLength: 40 }).map(bytesOf)), (bytes) => {
      let got: unknown;
      try {
        got = parseStrictJson(bytes, opts);
      } catch (error) {
        assert.ok(error instanceof JsonError, String(error));
        return;
      }
      assert.deepStrictEqual(got, JSON.parse(Buffer.from(bytes).toString("utf8")));
    }),
    { fast: 1000, deep: 20000 },
  ));
