// The response guard's edges (S §6.3), beside the split-everywhere property
// tests in guard-property.test.ts. Protects: the flush catching a spelling
// that ends in an unfinished JSON escape; headersReflect checking every member
// of a list value; the scannable rules (no coding, one ASCII-compatible
// charset); the secret bounds applied at load and import; the refusal the
// gateway maps to 502 secret_in_response; and that a long near-match is
// copied at most once. Breaks if the copied guard or the bound changes.

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import { ASCII_CHARSETS, checkSecrets, GuardRefusal, guarded, headersReflect, isTokenEchoed, MAX_SECRETS, reflects, scannable } from "../src/guard.ts";

const SECRET = "sk-fixture/Key+\"\\%2fTail-0123456789";

/** Streams `chunks` through a guard; the output, or the error it failed with. */
async function stream(secrets: readonly string[], chunks: readonly string[]): Promise<{ out: string; error: unknown }> {
  const guard = guarded(secrets);
  const out: Buffer[] = [];
  guard.on("data", (b: Buffer) => out.push(b));
  const done = new Promise<unknown>((resolve) => {
    guard.once("end", () => resolve(null));
    guard.once("error", resolve);
  });
  for (const c of chunks) guard.write(Buffer.from(c, "latin1"));
  guard.end();
  return { error: await done, out: Buffer.concat(out).toString("latin1") };
}

test("a spelling that ends in an unfinished \\u escape is caught by the flush, not let through", async () => {
  // The secret's own last characters are a backslash, "u" and two hex digits: only once the body ends do they count as written.
  const secret = "abcdefghijklmnop\\u12";
  const body = "\\u0061bcdefghijklmnop\\u12";
  assert.equal(reflects(body, [secret]), true);
  const { error } = await stream([secret], [body.slice(0, 10), body.slice(10)]);
  assert.equal(isTokenEchoed(error), true);
  assert.equal((await stream([secret], ["\\u0061bcdefghijklmnop\\u1234"])).error, null, "a complete \\u1234 escape is another character");
});

test("headersReflect checks every member of a list value, as each would be sent", () => {
  assert.equal(headersReflect({ "x-request-id": ["fine", `id=${encodeURIComponent(SECRET)}`] }, [SECRET]), true);
  assert.equal(headersReflect({ "x-request-id": ["fine", "also-fine"], "content-length": 12 }, [SECRET]), false);
  assert.equal(headersReflect({ "request-id": Buffer.from(SECRET).toString("base64") }, [SECRET]), true);
});

test("a body is scannable only with no content coding, plain chunking at most and one ASCII-compatible charset", () => {
  const ok = (headers: Record<string, string>) => scannable(headers, ASCII_CHARSETS);
  assert.equal(ok({ "content-type": "application/json" }), true);
  assert.equal(ok({ "content-type": "text/event-stream; charset=utf-8", "transfer-encoding": "chunked" }), true);
  assert.equal(ok({ "content-type": "application/json", "content-encoding": "gzip" }), false);
  assert.equal(ok({ "content-type": "application/json", "transfer-encoding": "gzip, chunked" }), false);
  assert.equal(ok({ "content-type": "application/json; charset=utf-16" }), false);
  assert.equal(ok({ "content-type": "text/plain; charset=utf-8; charset=utf-16" }), false);
  assert.equal(scannable({ "content-type": "text/plain; charset=iso-8859-1" }, ["utf-8"]), false, "a caller can narrow the charsets");
});

test("guarded secrets are bounded: at most 32, each 16-16384 printable ASCII characters", () => {
  checkSecrets([]);
  checkSecrets(["a".repeat(16), "~".repeat(16384), SECRET]);
  assert.throws(() => checkSecrets(Array.from({ length: MAX_SECRETS + 1 }, (_, i) => `secret-number-${String(i).padStart(4, "0")}`)));
  assert.throws(() => checkSecrets(["a".repeat(15)]));
  assert.throws(() => checkSecrets(["a".repeat(16385)]));
  assert.throws(() => checkSecrets(["with a space inside"]));
  assert.throws(() => checkSecrets(["non-ascii-secret-é-value"]));
  assert.throws(() => checkSecrets(["line\nbreak-in-the-secret"]));
});

test("the guard's refusal is token-echoed, and nothing else counts as one", async () => {
  const { out, error } = await stream([SECRET], ['{"error":"', JSON.stringify(SECRET).slice(1, 9), JSON.stringify(SECRET).slice(9, -1), '"}']);
  assert.ok(error instanceof GuardRefusal);
  assert.equal(isTokenEchoed(error), true);
  assert.ok(!out.includes(SECRET.slice(0, 8)), "nothing from where the spelling began was released");
  assert.equal(isTokenEchoed(new Error("token-echoed")), false);
  assert.equal(isTokenEchoed(new GuardRefusal("other")), false);
});

test("an answer that keeps almost spelling a 16 KiB credential is copied at most once per byte", async (t) => {
  const credential = `${"a".repeat(16383)}b`;
  const input = Buffer.alloc(65536, "a");
  const concat = Buffer.concat;
  let copied = 0;
  t.mock.method(Buffer, "concat", (list: readonly Uint8Array[], length?: number) => {
    copied += list.reduce((n, b) => n + b.length, 0);
    return concat(list, length);
  });
  const guard = guarded([credential]);
  const out: Buffer[] = [];
  guard.on("data", (b: Buffer) => out.push(b));
  for (let i = 0; i < input.length; i++) guard.write(input.subarray(i, i + 1));
  guard.end();
  await once(guard, "end");
  t.mock.restoreAll();
  assert.ok(Buffer.concat(out).equals(input), "an answer that never spells the credential passes whole");
  assert.ok(copied <= 2 * input.length, `copied ${copied} bytes for ${input.length}`);
});

test("a snapshot holds its secrets to the last byte: changing the caller's array later changes nothing", async () => {
  const secrets = [SECRET];
  const guard = guarded(secrets);
  secrets.length = 0;
  const error = new Promise((resolve) => guard.once("error", resolve));
  guard.on("data", () => {});
  guard.end(Buffer.from(SECRET));
  assert.equal(isTokenEchoed(await error), true);
});
