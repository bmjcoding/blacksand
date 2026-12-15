// The service proxy's pure pieces (sandbox/proxy.ts): the backend URL table,
// which addresses count as public, and the response guard's cost. The proxy
// itself is exercised end to end in service mode by service.deep.test.ts.
// Breaks if a route's URL can leave its configured origin, a private address
// passes as public, or the guard copies held bytes more than once.

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import { backendUrl, guarded, isPublic, matchOperation, type Route } from "../sandbox/proxy.ts";

test("the backend URL is the configured origin and the operation's own path, or nothing", () => {
  const route: Route = { name: "anthropic", origin: "https://api.anthropic.com", base_path: "", header: "x-api-key", secret_file: "", models: [] };
  assert.equal(backendUrl(route, "").href, "https://api.anthropic.com/v1/messages");
  assert.equal(backendUrl({ ...route, base_path: "/base" }, "?beta=true").href, "https://api.anthropic.com/base/v1/messages?beta=true");
  for (const bad of [{ origin: "https://api.anthropic.com/" }, { origin: "https://user@api.anthropic.com" }, { base_path: "//evil.example" }, { base_path: "/a/../b" }, { base_path: "/.." }, { base_path: "/./x" }]) {
    assert.throws(() => backendUrl({ ...route, ...bad }, ""), /origin|base path/, JSON.stringify(bad));
  }
  assert.deepEqual(matchOperation("/anthropic/v1/messages?beta=true", [route])?.query, "?beta=true");
  assert.equal(matchOperation("/anthropic/v1/messages/", [route]), null);
  assert.equal(matchOperation("/anthropic//attacker.example/v1/messages", [route]), null);
});

test("non-public addresses are told apart from public ones, IPv4 and IPv6", () => {
  for (const address of ["10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.20.0.1", "192.168.1.1", "0.0.0.0", "::1", "::", "fd00:ec2::23", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::"]) {
    assert.equal(isPublic(address), false, address);
  }
  for (const address of ["1.1.1.1", "93.184.215.14", "2606:4700::1111"]) assert.equal(isPublic(address), true, address);
});

test("the response guard copies each held byte at most once, however long the credential", async (t) => {
  // A 16 KiB credential the answer keeps almost spelling, one byte per chunk: every byte stays a possible start for 16 KiB.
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
