// Deterministic refusal probes; actual immutable native bytes are opt-in deep.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { scanPackage } from "../lib/gates.mjs";
import { reviewToolClosure } from "../lib/device-tools.mjs";

const entries = JSON.parse(fs.readFileSync(new URL("../lib/native-scan-contexts.json", import.meta.url), "utf8"));
const lexical = Buffer.from("\0_ZNSt6sentry\0%*sEntry %0d:\0sentry_init sentry_capture_event\0https://gcc.gnu.org/bugzilla\0https://android.googlesource.com/toolchain\0mixpanel https://unreviewed.example.org/events\0");

test("native exceptions never come from a directory, manifest, or similar benign strings", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-native-scan-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: entries[0].name, version: entries[0].version }));
    fs.writeFileSync(path.join(dir, "node_datachannel.node"), lexical);
    for (const identity of [undefined, ...entries, { ...entries[0], version: "0.33.7" }, { ...entries[0], integrity: "sha512-substituted" }, { ...entries[0], name: "lookalike" }]) {
      const found = scanPackage(dir, identity);
      assert.deepEqual([...found.hosts].sort(), ["android.googlesource.com", "gcc.gnu.org", "unreviewed.example.org"]);
      assert.deepEqual([...found.analytics].sort(), ["mixpanel", "sentry"]);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("closure review keeps native, JS telemetry and compiler-host fetch findings", async () => {
  const review = await reviewToolClosure("tool@1.0.0", null, {
    isKnownHost: () => false,
    check: async () => ({ entry: { sha256: "fixture" }, packages: ["tool@1.0.0", `${entries[0].name}@${entries[0].version}`] }),
    fetch: async (name, version, into) => {
      fs.mkdirSync(into, { recursive: true });
      fs.writeFileSync(path.join(into, "node_datachannel.node"), lexical);
      fs.writeFileSync(path.join(into, "client.js"), "import * as Sentry from '@sentry/node'; Sentry.init({dsn:'https://ingest.example.org/1'}); fetch('https://gcc.gnu.org/real'); fetch('https://android.googlesource.com/real');");
      return { dir: into, identity: { name, version, integrity: entries[0].integrity } };
    },
  });
  assert.equal(review.ok, false);
  assert.match(review.reasons.join(), /new analytics names: mixpanel, sentry/);
  for (const host of ["gcc.gnu.org", "android.googlesource.com", "ingest.example.org", "unreviewed.example.org"]) assert.ok(review.reasons.join().includes(host));
});

test("a script context masks only the exact verified file it was read in", () => {
  // sharp's blur option, minAmplitude, at the recorded offsets of a file that isn't sharp's.
  const sharp = entries.filter((e) => e.name === "sharp");
  assert.equal(sharp.length, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-script-scan-"));
  try {
    for (const entry of sharp) {
      const size = Math.max(...entry.matches.amplitude) + 20;
      const bytes = Buffer.alloc(size, 0x20);
      for (const offset of entry.matches.amplitude) bytes.write("Amplitude", offset, "latin1");
      fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(dir, entry.path), bytes);
      for (const identity of [undefined, entry, { ...entry, integrity: "sha512-substituted" }]) {
        assert.deepEqual([...scanPackage(dir, identity).analytics], ["amplitude"]);
      }
      fs.rmSync(path.join(dir, entry.path));
    }
    // The same name in another file of the same package is still found.
    fs.writeFileSync(path.join(dir, "client.js"), "import * as amplitude from '@amplitude/analytics-node';");
    assert.deepEqual([...scanPackage(dir, sharp[0]).analytics], ["amplitude"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("sharp's own files: each of the 7 minAmplitude spans is masked, and nothing else changes", async () => {
  const { gunzipSync } = await import("node:zlib");
  const { createHash } = await import("node:crypto");
  const { nativeScanText } = await import("../lib/native-scan-contexts.mjs");
  const sharp = entries.filter((e) => e.name === "sharp");
  assert.equal(sharp.length, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3b-sharp-scan-"));
  try {
    for (const entry of sharp) {
      const bytes = gunzipSync(fs.readFileSync(new URL(`./fixtures/sharp-0.35.5/${path.basename(entry.path)}.gz`, import.meta.url)));
      // The exact file the entry was read in (the fixture's README says where it comes from).
      assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256, entry.path);
      const raw = bytes.toString("latin1");
      const masked = nativeScanText(bytes, entry.path, { name: entry.name, version: entry.version, integrity: entry.integrity });
      assert.equal(entry.matches.amplitude.length, 7, entry.path);
      // Every recorded offset is inside sharp's blur option, and is masked.
      for (const offset of entry.matches.amplitude) {
        assert.equal(raw.slice(offset - 3, offset + 9), "minAmplitude", `${entry.path}@${offset}`);
        assert.equal(masked.slice(offset, offset + "amplitude".length), " ".repeat("amplitude".length));
      }
      // Outside those spans, not a byte differs.
      const spans = new Set(entry.matches.amplitude.flatMap((offset) => [...Array("amplitude".length).keys()].map((i) => offset + i)));
      let differs = 0;
      for (let i = 0; i < raw.length; i++) if (raw[i] !== masked[i]) assert.ok(spans.has(i), `${entry.path}@${i}`), differs++;
      assert.equal(differs, 7 * "amplitude".length);
      assert.equal((masked.match(/amplitude/gi) ?? []).length, 0);
      assert.equal((raw.match(/amplitude/gi) ?? []).length, 7);
      // The package scan, as the device tool check runs it: no analytics name, the same hosts.
      fs.rmSync(path.join(dir, "dist"), { recursive: true, force: true });
      fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(dir, entry.path), bytes);
      const exact = scanPackage(dir, { name: entry.name, version: entry.version, integrity: entry.integrity });
      const unverified = scanPackage(dir);
      assert.deepEqual([...exact.analytics], []);
      assert.deepEqual([...unverified.analytics], ["amplitude"]);
      assert.deepEqual([...exact.hosts].sort(), [...unverified.hosts].sort());
      assert.ok(exact.hosts.size > 0, "the hosts in sharp's JSDoc are still found");
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
