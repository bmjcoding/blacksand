// The one DNS-name validator (addendum v2 §1 "Names"), shared by egress lists, run grants, both CONNECT parsers and fetch URLs, so
// a name one of them accepts is a name all of them accept and none of them rewrites.
//
//   isDnsName(name)                         canonical lowercase ASCII DNS name, or false
//   isPort(port)                            an integer 1–65535
//   parseConnectTarget(target, hostHeaders) the exact `name:port` of a CONNECT request line, with Host matching when present
//   parseFetchUrl(raw, maxBytes)            a canonical absolute `https://name/…` URL on the default port, checked raw first
//
// A DNS name here: 1–253 bytes; at least two labels of 1–63 `[a-z0-9-]` bytes that neither start nor end with `-`; the final
// label starts with a letter (so it is never numeric: `0177.0.0.1`, `0x7f.1`, `2130706433` and every other spelling WHATWG or
// inet_aton would read as an IPv4 number are refused); no reserved `??--` label (RFC 5891 R-LDH, so no `xn--` IDNA label that a
// parser could decode or rewrite); and WHATWG leaves it unchanged (`domainToASCII(name) === name`). No uppercase, IP literal,
// wildcard, trailing dot, userinfo, port, percent-encoding or Unicode. The raw text is checked before any URL parser sees it.
//
// Where protection ends: this is syntax only. Whether a name may be reached (lists, grants, protected and excluded hosts) and where
// it resolves to (transport.ts) are checked by their callers.
import { domainToASCII } from "node:url";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const FINAL = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DECIMAL_PORT = /^[1-9][0-9]{0,4}$/;

export function isDnsName(name: unknown): name is string {
  if (typeof name !== "string" || name.length < 3 || name.length > 253) return false;
  const labels = name.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l) && l.slice(2, 4) !== "--") || !FINAL.test(labels.at(-1)!)) return false;
  return domainToASCII(name) === name;
}

export function isPort(port: unknown): port is number {
  return Number.isSafeInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
}

/**
 * The `host:port` a CONNECT request line names (`request.url`): a DNS name and an explicit decimal port without leading zeros,
 * nothing else. When the request carries Host, there is exactly one and it is byte-for-byte the same authority. Null otherwise.
 */
export function parseConnectTarget(target: string, hostHeaders: readonly string[] | undefined): { host: string; port: number } | null {
  const colon = target.lastIndexOf(":");
  if (colon < 0) return null;
  const host = target.slice(0, colon);
  const portText = target.slice(colon + 1);
  if (!isDnsName(host) || !DECIMAL_PORT.test(portText)) return null;
  const port = Number(portText);
  if (!isPort(port)) return null;
  if (hostHeaders !== undefined && (hostHeaders.length !== 1 || hostHeaders[0] !== target)) return null;
  return { host, port };
}

/**
 * A fetch URL: `https://<DNS name><path and query>` within `maxBytes`, printable ASCII only, no userinfo, port, fragment or
 * backslash, and exactly the text WHATWG serializes it to (so no part is rewritten). The authority is checked raw, before parsing.
 * Returns the parsed URL, or null.
 */
export function parseFetchUrl(raw: unknown, maxBytes: number): URL | null {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > maxBytes || !/^[\x21-\x7e]+$/.test(raw)) return null;
  const m = /^https:\/\/([^/?#\\]+)(\/[^#\\]*)$/.exec(raw);
  if (!m || !isDnsName(m[1])) return null;
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.href !== raw || url.hostname !== m[1] || url.port !== "" || url.username !== "" || url.password !== "") return null;
  return url;
}
