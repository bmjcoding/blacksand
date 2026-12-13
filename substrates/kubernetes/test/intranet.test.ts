// The service proxy's endpoint routing, as pure functions: a request target
// parses to an endpoint, a path of plain segments and a query, or nothing; a
// template matches exactly; and the backend URL never leaves the endpoint's
// configured origin and base path. Service endpoints are exercised end to end
// by service.deep.test.ts. Breaks if a target could reach another path.

import assert from "node:assert/strict";
import { test } from "node:test";

import { intranetTarget, intranetUrl, matchTemplate, type IntranetEndpoint } from "../sandbox/proxy.ts";

test("intranet targets parse to an endpoint, a path of plain segments and a query, and nothing else does", () => {
  assert.deepEqual(intranetTarget("/intranet/wiki/a/b/"), { name: "wiki", path: "/a/b/", query: null });
  assert.deepEqual(intranetTarget("/intranet/wiki/?"), { name: "wiki", path: "/", query: "" });
  assert.deepEqual(intranetTarget("/intranet/w-2/a-b?x=%20&y=/z?"), { name: "w-2", path: "/a-b", query: "x=%20&y=/z?" }, "a query may carry escapes; what it means is the endpoint's");
  assert.deepEqual(intranetTarget("/intranet/wiki/..."), { name: "wiki", path: "/...", query: null }, "three dots is a name, not a step up");
  for (const bad of ["/intranet/wiki/..", "/intranet/wiki/../", "/intranet/wiki/.?x", "/intranet/wiki/a/%2E", "/intranet/wiki/%25", "/intranet/wiki/a%2", "/intranet/wiki/a b", "/intranet/wiki/aé", "/intranet/wiki/a?b#c", "/intranet/wiki/a?b c", "/intranet/9wiki/a", "/intranet/wiki/a;b",
    // No escape at all in a path: a proxy or server in front of the endpoint decodes it before routing (..%3b reads as ..;, then ..).
    "/intranet/wiki/..%3b/admin", "/intranet/wiki/..%3B/admin", "/intranet/wiki/a%20b", "/intranet/wiki/%41"]) {
    assert.equal(intranetTarget(bad), null, bad);
  }
});

test("path templates: literal segments, * for exactly one, a last ** for the rest, and a literal trailing slash", () => {
  const cases: [string, string, boolean][] = [
    ["/a/*", "/a/b", true],
    ["/a/*", "/a/", false],
    ["/a/*", "/a/b/c", false],
    ["/a/*/c", "/a/b/c", true],
    ["/a/**", "/a", true],
    ["/a/**", "/a/b/c/", true],
    ["/a/**", "/ab", false],
    ["/a/", "/a/", true],
    ["/a/", "/a", false],
    ["/a", "/a/", false],
    ["/", "/", true],
    ["/**/b", "/x/b", false],
  ];
  for (const [template, p, expected] of cases) assert.equal(matchTemplate(template, p), expected, `${template} ${p}`);
});

test("the backend URL is the endpoint's origin and base path then the checked path, or nothing", () => {
  const endpoint: IntranetEndpoint = { name: "wiki", origin: "https://wiki.example.internal", base_path: "/base", ca_file: null, operations: [], private: false, auth: { kind: "public" } };
  assert.equal(intranetUrl(endpoint, "/rest/x", "q=1").href, "https://wiki.example.internal/base/rest/x?q=1");
  assert.equal(intranetUrl({ ...endpoint, base_path: "" }, "/", null).href, "https://wiki.example.internal/");
  for (const bad of [{ origin: "https://wiki.example.internal/" }, { origin: "https://user@wiki.example.internal" }, { base_path: "/a/../b" }, { base_path: "//attacker.example" }]) {
    assert.throws(() => intranetUrl({ ...endpoint, ...bad }, "/x", null), /origin|base path/, JSON.stringify(bad));
  }
  assert.throws(() => intranetUrl(endpoint, "/a/../../x", null), /isn't the checked path/, "a path the URL would rewrite is never sent");
});
