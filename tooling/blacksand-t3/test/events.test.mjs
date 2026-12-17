// node --test test/: event lines survive the build account's stdout framing (lib/events.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as readline from "node:readline";
import { Readable } from "node:stream";

import { EVENT_PREFIX, eventLine, parseEvent, plain, progress, relayProgress } from "../lib/events.mjs";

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

test("dependency progress advances by whole percentages, with counts and no regressions on fallback", (t) => {
  t.mock.method(console, "log", () => {});
  progress("fetching upstream");
  for (const step of ["verifying the pin", "checking registry clock", "reading dependency lockfile"]) progress(step);
  relayProgress({ step: "signing", percent: 100 });
  const events = Array.from({ length: 118 }, (_, completed) =>
    progress("verifying dependencies", { completed, total: 117, cached: completed })).filter(Boolean);
  assert.deepEqual(events.map((e) => e.percent), Array.from({ length: 22 }, (_, i) => i + 8));
  assert.equal(events.at(-2).completed, 116);
  assert.equal(events.at(-1).cached, 117);
  assert.equal(progress("reading dependency lockfile").percent, 29);
  assert.equal(progress("verifying dependencies", { completed: 0, total: 0, cached: 0 }).percent, 29);
  relayProgress({ step: "typechecking", percent: 100 });
  assert.equal(progress("applying strip rules").percent, 39);
});
