// The one DNS-name validator (addendum v2 §1 "Names"). Protects: only canonical lowercase ASCII DNS names with ≥2 labels and a
// non-numeric final label pass; IP literals and every alternate numeric spelling, wildcards, trailing dots, userinfo, uppercase,
// Unicode and IDNA rewrites refuse; CONNECT targets need an exact decimal port and a matching single Host; fetch URLs are checked
// raw and must be exactly what WHATWG serializes. Breaks if any of these is loosened, or a parser normalizes instead of refusing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { isDnsName, isPort, parseConnectTarget, parseFetchUrl } from "../src/names.ts";

test("canonical DNS names pass", () => {
  for (const name of ["cache.example", "a.b", "x-1.example.com", "image.example", "1a.example", "a--b.example", `${"a".repeat(63)}.example`]) assert.equal(isDnsName(name), true, name);
});

test("IP literals and every alternate numeric spelling refuse", () => {
  for (const name of ["127.0.0.1", "0177.0.0.1", "0x7f.1", "0x7f.0.0.1", "2130706433", "1.2.3.4", "1.1", "127.1", "0x7f", "1.0x7f", "example.0x1f", "example.123", "[::1]", "::1", "::ffff:1.2.3.4"]) {
    assert.equal(isDnsName(name), false, name);
  }
});

test("wildcards, trailing dots, userinfo, ports, case, Unicode, single labels and bad labels refuse", () => {
  for (const name of [
    "*.example", "cache.example.", "user@cache.example", "cache.example:443", "Cache.example", "CACHE.EXAMPLE", "bücher.example",
    "localhost", "example", "-a.example", "a-.example", "a..example", ".example", "a_b.example", "a b.example", "a.example/", "",
    `${"a".repeat(64)}.example`, `${"a.".repeat(126)}example`, "xn--zz.example", "xn--bcher-kva.example", "ab--c.example", "a.xn--", "cache.example\0", "%61.example",
  ]) assert.equal(isDnsName(name), false, JSON.stringify(name));
  assert.equal(isDnsName(42), false);
});

test("ports are integers 1–65535", () => {
  for (const p of [1, 443, 65535]) assert.equal(isPort(p), true);
  for (const p of [0, 65536, -1, 1.5, "443", Number.NaN]) assert.equal(isPort(p), false, String(p));
});

test("a CONNECT target is name:port exactly, with a matching single Host when present", () => {
  assert.deepEqual(parseConnectTarget("cache.example:443", undefined), { host: "cache.example", port: 443 });
  assert.deepEqual(parseConnectTarget("cache.example:443", ["cache.example:443"]), { host: "cache.example", port: 443 });
  for (const target of ["cache.example", "cache.example:", "cache.example:0443", "cache.example:0", "cache.example:65536", "cache.example:+443", "cache.example:44 3", "cache.example:0x1bb",
    "0177.0.0.1:443", "127.0.0.1:443", "[::1]:443", "Cache.example:443", "cache.example.:443", "u@cache.example:443", "*.example:443", "https://cache.example:443", "cache.example:443/"]) {
    assert.equal(parseConnectTarget(target, undefined), null, target);
  }
  assert.equal(parseConnectTarget("cache.example:443", ["other.example:443"]), null, "Host names another authority");
  assert.equal(parseConnectTarget("cache.example:443", ["cache.example"]), null, "Host without the port");
  assert.equal(parseConnectTarget("cache.example:443", ["CACHE.example:443"]), null, "Host in another case");
  assert.equal(parseConnectTarget("cache.example:443", ["cache.example:443", "cache.example:443"]), null, "Host twice");
});

test("a fetch URL is canonical absolute HTTPS on the default port, checked raw before parsing", () => {
  for (const url of ["https://page.example/doc?q=one", "https://page.example/", "https://a.example/a/b%20c?x=1&y=2"]) assert.equal(parseFetchUrl(url, 2048)?.href, url, url);
  for (const url of [
    "https://page.example", "http://page.example/", "https://page.example:443/", "https://page.example:8443/", "https://user@page.example/", "https://u:p@page.example/",
    "https://page.example/#frag", "https://page.example/a#", "https://PAGE.example/", "https://page.example./", "https://127.0.0.1/", "https://0177.0.0.1/", "https://0x7f.1/",
    "https://[::1]/", "https://bücher.example/", "https://page.example/a b", "https://page.example/\t", "https://page.example\\@evil.example/", "https://page.example/./a",
    "https://page.example/a/../b", "HTTPS://page.example/", "https:/page.example/", "https:///page.example/", " https://page.example/", "https://xn--zz.example/", "https://page.example/é",
  ]) assert.equal(parseFetchUrl(url, 2048), null, url);
  assert.equal(parseFetchUrl(`https://page.example/${"a".repeat(2048)}`, 2048), null, "over the byte limit");
  assert.equal(parseFetchUrl(42, 2048), null);
});
