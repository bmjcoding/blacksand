// node --test test/: event lines survive the build account's stdout framing (lib/events.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as readline from "node:readline";
import { Readable } from "node:stream";

import { EVENT_PREFIX, eventLine, parseEvent, plain } from "../lib/events.mjs";

test("an event carrying U+2028 or U+2029 stays one readline line and parses back", async () => {
  // As lib/builder.mjs runAsBuilder reads the build account's stdout.
  const event = { type: "source", text: "a\u2028b\u2029c\nd" };
  const lines = [];
  for await (const line of readline.createInterface({ input: Readable.from([eventLine(event)]) })) lines.push(line);
  assert.equal(lines.length, 1);
  assert.deepEqual(parseEvent(lines[0]), event);
});

test("a log line can't start an event or a log line with U+2028 or U+2029", async () => {
  for (const text of [`log\u2028${EVENT_PREFIX}{"type":"check","ok":true}\n`, "log\u2029[blacksand-t3 fake]\n"]) {
    const lines = [];
    for await (const line of readline.createInterface({ input: Readable.from([plain(text)]) })) lines.push(line);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(parseEvent(lines[0]), null);
    assert.ok(!lines[0].startsWith("[blacksand-t3 "));
  }
});
