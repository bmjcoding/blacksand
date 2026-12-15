// Properties of the version and pin parsers every trust decision rests on
// (lib/semver.mjs, lib/pin.mjs, lib/overrides.mjs), on generated inputs:
// SemVer precedence is a total order, ranges agree with themselves, a pin is
// exactly its documented shape, and an accepted security override names a real
// package and a newer fix in its line.

import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { check, type Tier } from "../../../scripts/fuzz.ts";
import { parseOverrides } from "../lib/overrides.mjs";
import { compareRefs, isReleaseTag, validatePin } from "../lib/pin.mjs";
import { compareVersions, inRange, lineFloor, parseVersion, satisfies } from "../lib/semver.mjs";

const num = fc.oneof(fc.constantFrom("0", "1", "2", "10"), fc.bigInt({ min: 0n, max: 10n ** 25n }).map(String));
const ident = fc.oneof(num, fc.constantFrom("alpha", "beta", "rc", "x-1", "a-", "-"), fc.stringMatching(/^[0-9A-Za-z-]{1,6}$/).filter((s) => !/^0\d/.test(s)));
const version = fc
  .record({ major: num, minor: num, patch: num, pre: fc.array(ident, { maxLength: 3 }), build: fc.array(fc.stringMatching(/^[0-9A-Za-z-]{1,4}$/), { maxLength: 2 }) })
  .map(({ major, minor, patch, pre, build }) => `${major}.${minor}.${patch}${pre.length ? `-${pre.join(".")}` : ""}${build.length ? `+${build.join(".")}` : ""}`);
const sign = (n: number) => Math.sign(n);

/** Text near a version: the edits a typo or a hostile file makes. */
const nearVersion = fc.tuple(version, fc.constantFrom("", "v", "=", " ", "01.", "-", "+", ".0", "x")).map(([v, edit]) => (edit === "" ? v : edit === "v" || edit === "=" || edit === " " ? `${edit}${v}` : edit === "01." ? `01.${v}` : `${v}${edit}`));

const NIGHTLY = (n: number) => `v0.1.${n}-nightly.20260${(n % 9) + 1}1${n % 10}.${n}`;
const ref = fc.oneof(
  fc.tuple(fc.nat(3), fc.nat(9), fc.nat(9)).map(([a, b, c]) => ({ channel: "stable", ref: `v${a}.${b}.${c}` })),
  fc.nat(20).map((n) => ({ channel: "nightly", ref: NIGHTLY(n) })),
  fc.tuple(fc.nat(3), fc.nat(9), fc.integer({ min: 1, max: 28 }), fc.nat(5)).map(([a, b, d, n]) => ({ channel: "preview", ref: `v${a}.${b}.0-preview.202611${String(d).padStart(2, "0")}.${n}` })),
);
const sha = fc.stringMatching(/^[0-9a-f]{40}$/);

/** A pin.json validatePin must accept: version 1 (exact pins) or version 2 (explicit modes). */
const pinV1 = fc
  .record({
    channels: fc.uniqueArray(fc.tuple(ref, sha, fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), { maxLength: 2 })), { maxLength: 3, selector: ([r]) => r.channel }),
  })
  .map(({ channels }) => ({
    version: 1 as const,
    channels: Object.fromEntries(channels.map(([r, s, leftOut]) => [r.channel, { ref: r.ref, sha: s, evaluatedAt: "2026-10-31T00:00:00.000Z", leftOut }])),
  }));

const pinV2 = fc
  .record({
    channels: fc.uniqueArray(
      fc.tuple(
        ref,
        sha,
        fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), { maxLength: 2 }),
        fc.constantFrom("pinned", "floating", "held", "disabled"),
      ),
      { maxLength: 3, selector: ([r]) => r.channel },
    ),
  })
  .map(({ channels }) => ({
    version: 2 as const,
    channels: Object.fromEntries(
      channels.map(([r, s, leftOut, mode]) => {
        const release = { ref: r.ref, sha: s, evaluatedAt: "2026-10-31T00:00:00.000Z", leftOut };
        if (mode === "pinned") return [r.channel, { mode: "pinned", ...release }];
        if (mode === "floating") return [r.channel, { mode: "floating", floor: release }];
        if (mode === "held") return [r.channel, { mode: "held", reason: "emergency hold", floor: release }];
        return [r.channel, { mode: "disabled", reason: "channel disabled" }];
      }),
    ),
  }));

const pin = fc.oneof(pinV1, pinV2);

/** One edit that must be refused by validatePin. */
const breakPin = fc.constantFrom<[string, (p: any) => void]>(
  ["an unknown key", (p) => (p.extra = true)],
  ["legacy deviceTools key", (p) => (p.deviceTools = [])],
  ["version 3", (p) => (p.version = 3)],
  ["channels as a list", (p) => (p.channels = [])],
  ["an unknown channel", (p) => (p.channels.beta = p.version === 2 ? { mode: "disabled" } : { ref: "v1.0.0", sha: "0".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] })],
  ["a stable ref on nightly", (p) => (p.channels.nightly = p.version === 2 ? { mode: "pinned", ref: "v1.0.0", sha: "0".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] } : { ref: "v1.0.0", sha: "0".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] })],
  ["a leading zero", (p) => (p.channels.stable = p.version === 2 ? { mode: "pinned", ref: "v01.0.0", sha: "0".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] } : { ref: "v01.0.0", sha: "0".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] })],
  ["a date that doesn't exist", (p) => (p.channels.nightly = p.version === 2 ? { mode: "floating", floor: { ref: "v0.1.0-nightly.20260230.1", sha: "0".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] } } : { ref: "v0.1.0-nightly.20260230.1", sha: "0".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] })],
  ["a short commit", (p) => (p.channels.stable = p.version === 2 ? { mode: "pinned", ref: "v1.0.0", sha: "abc1234", evaluatedAt: "2026-10-31", leftOut: [] } : { ref: "v1.0.0", sha: "abc1234", evaluatedAt: "2026-10-31", leftOut: [] })],
  ["an uppercase commit", (p) => (p.channels.stable = p.version === 2 ? { mode: "pinned", ref: "v1.0.0", sha: "A".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] } : { ref: "v1.0.0", sha: "A".repeat(40), evaluatedAt: "2026-10-31", leftOut: [] })],
  ["a bad evaluation date", (p) => (p.channels.stable = p.version === 2 ? { mode: "pinned", ref: "v1.0.0", sha: "0".repeat(40), evaluatedAt: "soon", leftOut: [] } : { ref: "v1.0.0", sha: "0".repeat(40), evaluatedAt: "soon", leftOut: [] })],
  ["floating without floor", (p) => ((p.version = 2), (p.channels = { nightly: { mode: "floating" } }))],
  ["unknown v2 mode", (p) => ((p.version = 2), (p.channels = { nightly: { mode: "auto" } }))],
  ["held without reason", (p) => ((p.version = 2), (p.channels = { nightly: { mode: "held" } }))],
);

export function define(tier: Tier) {
  test("SemVer: precedence is a total order, ignores build metadata, and a prerelease sorts before its release", (t) =>
    check(
      t,
      tier,
      fc.property(version, version, version, (a, b, c) => {
        assert.equal(compareVersions(a, a), 0);
        assert.equal(sign(compareVersions(a, b)) + sign(compareVersions(b, a)), 0, "antisymmetric");
        const [x, y, z] = [a, b, c].sort(compareVersions) as [string, string, string];
        assert.ok(compareVersions(x, y) <= 0 && compareVersions(y, z) <= 0 && compareVersions(x, z) <= 0);
        const plain = a.split("+")[0] as string;
        assert.equal(compareVersions(a, `${plain}+zz`), 0);
        if (plain.includes("-")) assert.ok(compareVersions(plain, plain.split("-")[0] as string) < 0);
        assert.ok(compareVersions(lineFloor(plain), plain) <= 0 || plain.includes("-"));
      }),
      { fast: 1000, deep: 100_000 },
    ));

  test("SemVer: text near a version parses only when it is one, and then reads back exactly", (t) =>
    check(
      t,
      tier,
      fc.property(nearVersion, (text) => {
        const parsed = parseVersion(text);
        if (!parsed) return;
        const back = `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease.length ? `-${parsed.prerelease.join(".")}` : ""}${parsed.build ? `+${parsed.build}` : ""}`;
        assert.equal(back, text.replace(/^v/, ""));
        for (const part of [parsed.major, parsed.minor, parsed.patch, ...parsed.prerelease.filter((id: string) => /^\d+$/.test(id))]) assert.ok(part === "0" || !part.startsWith("0"), text);
      }),
      { fast: 1000, deep: 100_000 },
    ));

  test("npm ranges: for a release, installing (satisfies) and being affected (inRange) agree; a caret holds its own version", (t) =>
    check(
      t,
      tier,
      fc.property(version, version, fc.constantFrom("^", "~", ">=", "<=", ">", "<", "=", ""), (v, bound, op) => {
        const release = v.split(/[-+]/)[0] as string;
        const range = `${op}${bound.split("+")[0]}`;
        assert.equal(satisfies(release, range), inRange(release, range), `${release} ${range}`);
        assert.ok(satisfies(release, `^${release}`) && satisfies(release, `~${release}`) && satisfies(release, `${release} - ${release}`));
        assert.ok(inRange(v, `>=${v}`) && !inRange(v, `<${v}`));
      }),
      { fast: 1000, deep: 100_000 },
    ));

  test("pin.json: every well-formed pin is accepted and reads back unchanged; each malformed edit is refused", (t) =>
    check(
      t,
      tier,
      fc.property(pin, breakPin, (p, [, edit]) => {
        assert.deepEqual(validatePin(JSON.parse(JSON.stringify(p))), p);
        for (const entry of Object.values(p.channels) as Array<{ ref?: string; floor?: { ref: string } }>) {
          const r = entry.ref ?? entry.floor?.ref;
          if (!r) continue;
          assert.ok(isReleaseTag(r), r);
          assert.equal(compareRefs(r, r), 0);
        }
        const broken = structuredClone(p);
        edit(broken);
        assert.throws(() => validatePin(broken), /pin\.json is invalid/);
      }),
      { fast: 500, deep: 50_000 },
    ));

  test("security overrides: an accepted entry is name@version with a newer fix in the same line", (t) =>
    check(
      t,
      tier,
      fc.property(
        fc.array(
          fc.record({
            name: fc.constantFrom("lodash", "@s/pkg", "", "@s", "UPPER", "a b"),
            at: fc.constantFrom("@", "", "@@"),
            found: fc.oneof(version, nearVersion, fc.constantFrom("1.2.3", "0.3.1")),
            fix: fc.oneof(version, nearVersion),
            advisories: fc.oneof(fc.constant(["GHSA-2222-3333-4444"]), fc.constant([]), fc.constant(["not an id"])),
          }),
          { maxLength: 3 },
        ),
        (entries) => {
          const next = (v: string, fix: string) => (fix.length % 2 && /^\d+\.\d+\.\d+$/.test(v) ? v.replace(/\d+$/, (n) => String(BigInt(n) + 1n)) : fix);
          const overrides = entries.map((e) => ({ selector: `${e.name}${e.at}${e.found}`, version: next(e.found, e.fix), advisories: e.advisories }));
          let accepted;
          try {
            accepted = parseOverrides(JSON.stringify({ overrides }));
          } catch {
            return;
          }
          for (const o of accepted) {
            const at = o.selector.lastIndexOf("@");
            const [name, found] = [o.selector.slice(0, at), o.selector.slice(at + 1)];
            assert.ok(at > 0 && /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name), `selector ${o.selector} names no package`);
            assert.ok(parseVersion(found) && parseVersion(o.version) && !found.startsWith("v") && !o.version.startsWith("v"), o.selector);
            assert.ok(lineFloor(found) === lineFloor(o.version) && compareVersions(o.version, found) > 0, `${o.selector} -> ${o.version}`);
          }
        },
      ),
      { fast: 1000, deep: 100_000 },
    ));
}
