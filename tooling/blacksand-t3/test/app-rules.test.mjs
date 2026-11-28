// node --test test/*.test.mjs: the app-facing rules stay where they belong (lib/rules.mjs, lib/features.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { inflateSync } from "node:zlib";

import { featureByName, featureIndex } from "../lib/features.mjs";
import { makeRules } from "../lib/rules.mjs";

const rules = makeRules({ updater: { node: "/usr/bin/node", launcher: "/opt/t3b/bin/t3", path: "/usr/bin" }, build: null });
const index = featureIndex(rules);
const byId = new Map(rules.map((rule) => [rule.id, rule]));
const file = (name) => fs.readFileSync(new URL(`../lib/files/${name}`, import.meta.url), "utf8");

test("privacy and supply-chain rules are strict", () => {
  for (const id of [
    "shared/csp-policy-file",
    "shared/csp-policy-export",
    "server/static-assets-csp",
    "desktop/protocol-csp",
    "web/csp-plugin-file",
    "web/no-npm-release-poll",
    "web/no-stock-manual-update-command",
    "provider/release-age-file",
    "provider/release-age-export",
    "provider/updates-minimum-age",
    "provider/updates-manual-reason",
    "server/provider-update-manual-reason",
    "acp-registry/installs-minimum-age",
    "acp-registry/no-prebuilt-binaries",
    "acp-registry/no-prebuilt-binaries-message",
  ]) {
    assert.ok(byId.has(id), `${id} exists`);
    assert.equal(index.get(id), undefined, `${id} must not be a feature rule`);
  }
});

test("the host update request is one feature, all or nothing", () => {
  const hosts = rules.filter((rule) => index.get(rule.id) === "host-update-requests").map((rule) => rule.id).sort();
  assert.deepEqual(hosts, [
    "client/self-update-blacksand-host-queued",
    "contracts/self-update-blacksand-host",
    "server/blacksand-host-update-file",
    "server/self-update-host-capability",
    "server/self-update-requests-host-build",
    "web/self-update-blacksand-host",
    "web/self-update-blacksand-host-requested-capsule",
    "web/self-update-blacksand-host-requested-results",
    "web/self-update-blacksand-host-requested-run",
    "web/self-update-blacksand-host-requested-settle",
    "web/self-update-blacksand-host-wording",
  ]);
  assert.equal(index.get("web/preview-pdf-viewer"), "pdf-preview");
  assert.equal(index.get("web/update-track-pinned"), "update-track-note");
  assert.equal(index.get("web/blacksand-interface-setting-search"), "interface-settings");
  assert.ok(featureByName("interface-settings").requires.includes("styles"), "the search items live in the styles' interface file");
});

test("one CSP: the page, the server's static files and the desktop protocol share it", () => {
  assert.match(file("blacksand-csp.ts"), /import \{ blacksandContentSecurityPolicy \} from "@t3tools\/shared\/blacksandCsp";/);
  const policy = file("blacksandCsp.ts");
  assert.doesNotMatch(policy, /"(?:https?|wss?):"/, "no scheme-wide sources");
  assert.match(policy, /"object-src 'none'"/);
  const header = (id) => byId.get(id).edits.flatMap((edit) => edit.alternatives?.map((shape) => shape.replace) ?? [edit.replace]).join("\n");
  assert.match(header("server/static-assets-csp"), /: BLACKSAND_T3_ASSET_CSP,\n/);
  assert.equal(byId.get("server/static-assets-csp").edits.length, 5, "import, granted files (renamed and wrapped), streamed headers and the read-whole-file fallback");
  // The page also gets upstream's frame-ancestors policy: both go in the one header.
  assert.equal((header("server/static-assets-csp").match(/\$\{BLACKSAND_T3_ASSET_CSP\}, \$\{SPA_FRAME_HEADERS\["Content-Security-Policy"\]\}/g) ?? []).length, 2);
  assert.match(header("server/static-assets-csp"), /blacksandGrantedFileCsp\(/);
  assert.match(header("desktop/protocol-csp"), /const contentSecurityPolicy = BLACKSAND_T3_ASSET_CSP;/);
});

test("host update markers are unguessable and created exclusively", () => {
  const host = file("blacksandHostUpdate.ts");
  assert.match(host, /NodeCrypto\.randomUUID\(\)/);
  assert.match(host, /flag: "wx"/);
  assert.doesNotMatch(host, /Date\.now\(\)/);
  const server = byId.get("server/self-update-requests-host-build").edits.map((edit) => edit.replace).join("\n");
  assert.match(server, /method: "blacksand-host" as const/, "a written marker is an accepted request, not a failure");
});

test("provider and ACP Registry installs keep to the release age", () => {
  const age = file("blacksandReleaseAge.ts");
  // The one rule for waiting: 24 hours, as every dependency (lib/gates.mjs MIN_AGE_DAYS), and no 3-day constant left.
  assert.match(age, /export const MIN_RELEASE_AGE_HOURS = 24;/);
  assert.doesNotMatch(age, /MIN_RELEASE_AGE_DAYS|= 3;/);
  // An edit fitting several upstream shapes carries each shape's replacement (lib/rules.mjs shapes).
  const provider = byId.get("provider/updates-minimum-age").edits.flatMap((edit) => edit.alternatives?.map((shape) => shape.replace) ?? [edit.replace]).join("\n");
  assert.match(provider, /--before=\$\{releaseAgeCutoff\(\)\}/);
  assert.match(provider, /--config\.minimum-release-age-strict=true/);
  const acp = byId.get("acp-registry/installs-minimum-age").edits.flatMap((edit) => edit.alternatives?.map((shape) => shape.replace) ?? [edit.replace]).join("\n");
  assert.match(acp, /--before=\$\{releaseAgeCutoff\(\)\}/);
  assert.match(acp, /"--exclude-newer", releaseAgeCutoff\(\)/);
});

test("installers that can't keep to the release age get Update to latest only, and ACP agents never run prebuilt binaries", () => {
  const provider = byId.get("provider/updates-minimum-age").edits;
  const ungated = provider.filter((edit) => typeof edit.replace === "string" && edit.replace.includes(" blacksandUngatedInstall(manual, "));
  assert.equal(ungated.length, 4, "each installer has one strict edit");
  for (const edit of ungated) {
    // Upstream's own install, unchanged, handed to the wrapper, which keeps it for Update to latest only.
    const [, start, label] = /^    (return |const capabilities = )blacksandUngatedInstall\(manual, "(Vite\+|bun|yarn|Volta)", makeProviderMaintenanceCapabilities\(\{\n/.exec(edit.replace) ?? [];
    assert.ok(label, edit.replace);
    const wrapped = edit.find
      .replace(`    ${start}makeProviderMaintenanceCapabilities({\n`, `    ${start}blacksandUngatedInstall(manual, "${label}", makeProviderMaintenanceCapabilities({\n`)
      .replace(/    \}\);\n$/, "    }));\n");
    assert.equal(edit.replace, wrapped);
    assert.match(edit.find, /      env: context\.env,\n/, "with the provider environment");
  }
  assert.equal(ungated.filter((edit) => edit.find.includes("lookupLatestVersion")).length, 2, "Vite+ and bun with their own version lookup");
  const text = provider.map((edit) => (typeof edit.replace === "string" && !ungated.includes(edit) ? edit.replace : "")).join("\n");
  // No gated update: the manual capabilities, with upstream's update only as latestUpdate.
  assert.match(text, /  return \{\n    \.\.\.manual,\n/);
  assert.match(text, /\.\.\.\(upstream\.update \? \{ latestUpdate: upstream\.update \} : \{\}\)/);
  assert.match(text, /Use Update to latest to update it now, or install it with npm or pnpm to have it updated automatically\./);
  assert.match(text, /!\/\^\(\?:npm-global:\|pnpm-global\$\)\/\.test\(/, "only npm and pnpm take a targeted install");
  assert.doesNotMatch(text, /bun-global|yarn-global|vite-plus-global/);
  const acp = byId.get("acp-registry/no-prebuilt-binaries").edits.map((edit) => edit.replace).join("\n");
  assert.match(acp, /input\.preference === "auto" \? \["npx", "uvx"\] : \[input\.preference\]/);
  assert.match(acp, /const BLACKSAND_PREBUILT_BINARIES: boolean = false;/);
  assert.match(acp, /if \(!BLACKSAND_PREBUILT_BINARIES\) \{\n\s+return yield\* new AcpRegistryError/);
});

test("the version stamp keeps changes and omissions without custom report or preview UI", () => {
  assert.doesNotMatch(rules.map((rule) => rule.id).join("\n"), /drift-report/);
  assert.equal(featureByName("drift-viewer"), undefined);
  assert.doesNotMatch(file("BlacksandBrand.tsx"), /DriftReport|NextBuild|previewBlacksandBuild|getBlacksandDriftReport|iframe|Dialog/);
  assert.match(file("BlacksandBrand.tsx"), /<LeftOut \/>/);
  assert.match(file("BlacksandBrand.tsx"), /title="Upstream"/);
  assert.match(file("BlacksandBrand.tsx"), /title="Blacksand"/);
});

test("the app is called T3 Code (blacksand) everywhere it shows its name, with no stage label", () => {
  const replaces = (id) => byId.get(id).edits.map((edit) => edit.replace).join("\n");
  assert.match(replaces("desktop/identity-app-id"), /if \(version\) return "T3 Code \(blacksand\)";/, "the .app, Dock and Finder name");
  assert.match(replaces("desktop/identity-app-id"), /"run\.blacksand\.t3"/, "the bundle ID stays");
  assert.match(replaces("desktop/identity-runtime-name"), /const APP_BASE_NAME = "T3 Code \(blacksand\)";/);
  assert.match(replaces("desktop/identity-runtime-name"), /displayName: APP_BASE_NAME,/, "menu bar, About, window title, Linux launcher");
  assert.match(replaces("desktop/identity-package-name"), /name: "blacksand-t3",/, "the Electron name and Keychain item stay");
  assert.match(replaces("web/branding-name"), /\?\? "T3 Code \(blacksand\)";/);
  assert.match(replaces("web/branding-title"), /^<title>T3 Code \(blacksand\)<\/title>$/);
  assert.equal(replaces("web/branding-display-name"), "  return input.baseName;\n");
});

test("the sidebar logo is upstream's T3 Code with a muted, smaller blacksand centred under it", () => {
  for (const id of ["web/blacksand-wordmark", "web/blacksand-stage-art"]) assert.ok(!byId.has(id), `${id} is gone`);
  const [column, name] = byId.get("web/blacksand-sidebar-name").edits;
  assert.match(column.replace, /^ {4}<span className="inline-flex min-w-0 flex-col items-center">\n {4}<span className="inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight">\n$/, "upstream's mark, in a centred column");
  // Upstream's Code, an expression marked untranslated copy.
  assert.equal(
    name.find,
    '        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}\n        {"Code"}\n      </span>\n    </span>\n',
    "after upstream's muted Code, under its mark",
  );
  assert.match(name.replace, /text-\[10px\] leading-none font-normal tracking-\[0\.1em\]", onBackdrop \? "text-white\/55" : "text-muted-foreground\/70"\)\}>\n {8}blacksand\n {6}<\/span>\n {4}<\/span>\n$/);
  assert.equal(index.get("web/blacksand-sidebar-name"), "wordmark");
  assert.doesNotMatch(file("BlacksandBrand.tsx"), /Wordmark|Redacted|BLACKOUT/);
  assert.doesNotMatch(file("blacksand.css"), /t3b-wordmark|t3b-redacted/);
  assert.doesNotMatch(file("blacksandInterface.ts"), /wordmark|redact/i);
});

test("nightly's stage art is the desert night, called Blacksand artwork, with the mark as it is", async () => {
  for (const id of ["web/blacksand-night-sky-file", "web/blacksand-night-sky", "web/blacksand-artwork-label"]) assert.equal(index.get(id), "night-sky", id);
  assert.ok(featureByName("night-sky").requires.includes("styles"), "its fade loads with the styles");
  assert.equal(byId.get("web/blacksand-night-sky-file").file, "apps/web/src/components/BlacksandNightSky.tsx");
  const [, header, button] = byId.get("web/blacksand-night-sky").edits;
  assert.equal(header.replace, '  return variant === "nightly" ? <BlacksandNightSky /> : <DevBlueprintArt />;\n', "dev keeps upstream's blueprint");
  assert.equal(button.replace, '  return variant === "nightly" ? <BlacksandNightSky compact /> : <DevBlueprintArt compact />;\n', "the send button's fill too");
  assert.deepEqual(byId.get("web/blacksand-artwork-label").edits, [{ find: '"Nightly artwork"', replace: '"Blacksand artwork"', count: 4 }], "every place the dropdown names it");
  // the mark is the brand's, the one the app icon shows: its path unaltered, smoked
  const sky = file("BlacksandNightSky.tsx");
  const mark = byId.get("web/blacksand-night-sky-mark");
  assert.equal(index.get("web/blacksand-night-sky-mark"), "night-sky");
  assert.equal(mark.file, "apps/web/src/components/blacksandMark.ts");
  const brand = file("brand/mark-on-dark.svg");
  const generated = JSON.parse(mark.content.match(/export const BLACKSAND_MARK = (\{.*\}) as const;\n$/)[1]);
  assert.equal(generated.d, brand.match(/<path [^>]* d="([^"]+)"\/>/)[1], "the brand's path");
  assert.deepEqual(generated.box, { x: 7, y: 8, width: 36, height: 32 }, "the box its path covers in the 48-unit viewBox");
  assert.deepEqual(generated.body, { x: 7, y: 8, width: 33, height: 32 }, "its body: the bracket and square, without the bar");
  // centred on the two-line label wherever the label is: its body's middle at the label's start
  // (the sidebar's --workspace-titlebar-content-left, 90 / zoom + 40 px on macOS) plus half the
  // label's 57.8px width; its 42px from 5px down, centred on the label's box (y 12..40)
  assert.match(sky, /const MARK_TRANSFORM = `translate\(0 \$\{5 \* U\}\) scale\(\$\{MARK_SCALE\}\) translate\(\$\{-\(BLACKSAND_MARK\.body\.x \+ BLACKSAND_MARK\.body\.width \/ 2\)\} \$\{-BLACKSAND_MARK\.box\.y\}\)`;/);
  assert.match(sky, /const MARK_ACROSS = \{ transform: `translateX\(calc\(\(var\(--workspace-titlebar-content-left, 130px\) \+ \$\{57\.8 \/ 2\}px\) \* \$\{U\}\)\)` \};/);
  assert.equal(sky.split("style={MARK_ACROSS}").length, 3, "the mark, its glow and the stars' mask all move with it");
  assert.match(sky, /const MARK_HEIGHT = 42;/);
  assert.equal(generated.bridge, "M30.5 21.75h12.5v4.5h-12.5Z", "its bridge bar: the subpath reaching furthest right");
  const { GLOW } = await import("../lib/icon-backdrop.mjs");
  assert.ok(["halo", "bridge"].includes(GLOW) && generated.glow === GLOW, "the sky wears the icon's glow");
  assert.match(sky, /\[BLACKSAND_MARK\.glow\];/, "picked by the one GLOW constant, not set again here");
  assert.match(sky, /import \{ BLACKSAND_MARK \} from "\.\/blacksandMark";/);
  assert.match(sky, /const MARK_FILL = "#0b0b0c";\nconst MARK_OPACITY = 0\.9;\n/, "smoked: a near-black shape set into the sky, not a light");
  assert.match(sky, /const MARK_EDGE = \{ color: "#ffffff", opacity: 0\.1, width: 0\.4 \};/, "with a faint lighter edge");
  assert.doesNotMatch(sky, /dangerouslySetInnerHTML/, "drawn as a path, not injected markup");
  assert.doesNotMatch(sky, /<animate|@keyframes|requestAnimationFrame/, "static");
  assert.equal(sky.split("<feGaussianBlur").length, 2, "one blur: the mark's glow");
  assert.doesNotMatch(sky, /--stage-fade|--app-chrome-background|useBlacksandInterface/, "night in every theme; the dropdown is its only switch");
  const css = file("blacksand.css");
  assert.match(css, /\.sidebar-stage-backdrop:has\(> \[data-stage-art="blacksand"\]\) \{\n {2}--t3b-sky-fade: linear-gradient\(\n {4}to bottom,\n {4}black 0%,\n {4}black 63%,/, "it fades into the chrome, from under the far ridge");
  assert.match(css, /mask-image: var\(--t3b-sky-fade\);\n {2}-webkit-mask-image: var\(--t3b-sky-fade\);/);
});

test("the send button is upstream's: no ring, no composer glow, only a marker the version card avoids", () => {
  assert.deepEqual(byId.get("web/blacksand-send-button").edits, [{ find: 'type={showResume ? "button" : "submit"}', replace: 'type={showResume ? "button" : "submit"}\n      data-t3b-send=""' }]);
  assert.equal(index.get("web/blacksand-send-button"), "send-button-marker");
  assert.equal(featureByName("send-button"), undefined);
  assert.match(file("BlacksandBrand.tsx"), /\[data-t3b-send\]/, "what the marker is for");
  const css = file("blacksand.css");
  assert.doesNotMatch(css, /t3b-send|composer-shell|--chat-composer-outline/);
  assert.doesNotMatch(file("blacksandInterface.ts"), /\n {2}(send|sky): \{/);
});

test("the app icon is upstream's T3 with the blacksand backdrop behind it", async () => {
  const backdrop = await import("../lib/icon-backdrop.mjs");
  for (const id of ["desktop/app-icon-badge", "desktop/app-icon-badge-layer", "desktop/app-icon-backdrop-logo"]) assert.ok(!byId.has(id), `${id} is gone`);
  for (const id of ["rim", "face", "sand", "etch", "stream"]) assert.ok(!byId.has(`desktop/app-icon-backdrop-${id}`), `the triangle's ${id} layer is gone`);
  const assets = rules.filter((rule) => rule.id.startsWith("desktop/app-icon-backdrop-") && rule.kind === "write");
  assert.deepEqual(assets.map((rule) => rule.file.replace("assets/prod/app-icon.icon/Assets/", "")).sort(), ["blacksand-dune.svg", "blacksand-glow.png", "blacksand-mark.svg", "blacksand-sky.svg"]);
  const glowPng = byId.get("desktop/app-icon-backdrop-glow").content;
  assert.ok(Buffer.isBuffer(glowPng) && glowPng.subarray(1, 4).toString() === "PNG", "the glow: a PNG rendered by scripts/backdrop-icons.mjs, since Icon Composer won't blur an SVG");
  // the mark layer is the brand's path, only placed, smoked as in the sidebar
  const brand = file("brand/mark-on-dark.svg").match(/<path fill="(#[0-9a-f]{6})" d="([^"]+)"\/>/);
  const layer = byId.get("desktop/app-icon-backdrop-mark").content;
  assert.match(layer, new RegExp(`<path transform="translate\\(\\S+ \\S+\\) scale\\(\\S+\\)" fill="#0b0b0c" fill-opacity="0\\.9" stroke="#ffffff" stroke-opacity="0\\.08" stroke-width="0\\.12" stroke-linejoin="miter" d="${brand[2]}"/>`));
  // its body (the bracket and square, 7..40 x 8..40) centred on upstream's T3, whose ink spans
  // 101..901 x 282..766 in the icon; its base on the dune's ridge, not sunk into it
  assert.deepEqual(backdrop.BRAND_MARK.body, { x: 7, y: 8, width: 33, height: 32 });
  const [tx, ty, scale] = backdrop.MARK_TRANSFORM.match(/^translate\((\S+) (\S+)\) scale\((\S+)\)$/).slice(1).map(Number);
  assert.ok(Math.abs(tx + 23.5 * scale - 501) < 0.05 && Math.abs(ty + 24 * scale - 524) < 0.05, "the body centred on the T3 at (501, 524)");
  assert.ok(Math.abs(36 * scale - 680) < 0.05, "680 points wide, bar included");
  assert.ok(ty + 40 * scale <= 830, "its base on the ridge (the crest's top is at about 828)");
  for (const part of Object.values(backdrop.BACKDROP_ASSETS)) if (typeof part === "string") assert.doesNotMatch(part, /<filter|<animate|<image|<script/, "no SVG layer asks Icon Composer for a blur");
  assert.match(backdrop.GLOW_SOURCE, /<feGaussianBlur stdDeviation="[\d.]+"\/>/);
  // Upstream's icon.json at v0.1.7-nightly.20261102.4093, abridged.
  const upstream = { fill: { solid: "display-p3:0.00000,0.00000,0.00000,1.00000" }, groups: [{ layers: [{ "image-name": "text.svg", name: "Text" }], translucency: { enabled: true, value: 0.5 } }], "supported-platforms": { squares: "shared" } };
  const icon = JSON.parse(byId.get("desktop/app-icon-backdrop-layers").transform(JSON.stringify(upstream, null, 2)));
  assert.equal(icon.groups.length, 1, "one group, as upstream's nightly icon does it");
  const layers = icon.groups[0].layers;
  assert.deepEqual(layers.map((layer) => layer["image-name"]), ["text.svg", "blacksand-glow.png", "blacksand-mark.svg", "blacksand-dune.svg", "blacksand-sky.svg"], "front to back: the T3 first, the glow over the mark");
  assert.deepEqual(layers[0], upstream.groups[0].layers[0], "upstream's T3 as it is");
  assert.deepEqual(layers.slice(1).map((layer) => layer.glass), [false, false, false, true], "only the sky is glass: no rim on the mark or its glow");
  const tint = (layer) => layer["fill-specializations"]?.find((s) => s.appearance === "tinted")?.value.solid ?? null;
  assert.equal(tint(layers.find((l) => l.name === "Blacksand mark")), "srgb:0.00000,0.00000,0.00000,0.50000", "tinted, the mark stays smoked: black at half strength, never lit");
  assert.equal(tint(layers.find((l) => l.name === "Blacksand glow")), "srgb:1.00000,1.00000,1.00000,0.20000", "tinted, the glow is a faint neutral white, never a bright blob");
  assert.equal(tint(layers.find((l) => l.name === "Blacksand dune")), "srgb:1.00000,1.00000,1.00000,0.12000");
  assert.deepEqual({ ...icon, groups: upstream.groups }, upstream, "the fill and everything else stays upstream's");
  assert.throws(() => byId.get("desktop/app-icon-backdrop-layers").transform("{}"), /no group with text\.svg/);
  const writes = rules.filter((rule) => rule.id.startsWith("desktop/app-icon-") && rule.kind === "write" && rule.overwrite).map((rule) => rule.file).sort();
  assert.deepEqual(writes, [
    "apps/web/public/apple-touch-icon.png",
    "apps/web/public/favicon-16x16.png",
    "apps/web/public/favicon-32x32.png",
    "apps/web/public/favicon.ico",
    "assets/nightly/nightly-macos-1024.png",
    "assets/nightly/nightly-universal-1024.png",
    "assets/nightly/nightly-web-apple-touch-180.png",
    "assets/nightly/nightly-web-favicon-16x16.png",
    "assets/nightly/nightly-web-favicon-32x32.png",
    "assets/nightly/nightly-web-favicon.ico",
    "assets/prod/black-macos-1024.png",
    "assets/prod/black-universal-1024.png",
    "assets/prod/t3-black-web-apple-touch-180.png",
    "assets/prod/t3-black-web-favicon-16x16.png",
    "assets/prod/t3-black-web-favicon-32x32.png",
    "assets/prod/t3-black-web-favicon.ico",
  ], "every icon a blacksand build shows: Dock, DMG, Linux, splash, browser tab");
  assert.ok(rules.filter((rule) => rule.id.startsWith("desktop/app-icon-")).every((rule) => index.get(rule.id) === "app-icon"), "looks only: one feature");
});

/** An 8-bit RGBA PNG's pixels, as scripts/backdrop-icons.mjs writes them. */
function pngPixels(png) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  assert.equal(png[24], 8);
  assert.equal(png[25], 6, "RGBA");
  const chunks = [];
  for (let p = 8; p < png.length;) {
    const n = png.readUInt32BE(p);
    if (png.toString("ascii", p + 4, p + 8) === "IDAT") chunks.push(png.subarray(p + 8, p + 8 + n));
    p += n + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * 4, out = Buffer.alloc(height * stride);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? row[x - 4] : 0, b = previous[x], c = x >= 4 ? previous[x - 4] : 0;
      const p = a + b - c, da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
      row[x] = (row[x] + (filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? (da <= db && da <= dc ? a : db <= dc ? b : c) : 0)) & 255;
    }
    row.copy(out, y * stride);
    previous = row;
  }
  return (x, y, channel = 0) => out[(y * width + x) * 4 + channel];
}

test("the flat icon's mark is smoked: its body darker than the sky beside it, not a black cut-out", async () => {
  const { MARK_TRANSFORM } = await import("../lib/icon-backdrop.mjs");
  const [tx, ty, scale] = MARK_TRANSFORM.match(/^translate\((\S+) (\S+)\) scale\((\S+)\)$/).slice(1).map(Number);
  // the macOS PNG's body is inset 100 of 1024 pixels; the mark's left bar is x 7..11.5, y 8..40,
  // sampled above, beside and below upstream's T3
  const flat = (v) => Math.round(100 + (v * 824) / 1024);
  const red = pngPixels(fs.readFileSync(new URL("../lib/files/backdrop-macos-1024.png", import.meta.url)));
  for (const my of [10, 30, 38]) {
    const y = flat(ty + my * scale), mark = red(flat(tx + 9.25 * scale), y), sky = red(flat(tx + 5 * scale), y);
    assert.ok(sky - mark >= 4, `at y ${y} the mark (${mark}) should be darker than the sky beside it (${sky}); rerender from an unmodified checkout`);
    assert.ok(mark >= 6 && mark <= 20, `at y ${y} the mark's body (${mark}) should be smoke: not black, and not lit by its glow`);
  }
});

test("the glow layer is the one GLOW names: a halo off the mark's edges, or its bridge lit", async () => {
  const { GLOW, MARK_TRANSFORM } = await import("../lib/icon-backdrop.mjs");
  const [tx, ty, scale] = MARK_TRANSFORM.match(/^translate\((\S+) (\S+)\) scale\((\S+)\)$/).slice(1).map(Number);
  const alpha = pngPixels(fs.readFileSync(new URL("../lib/files/icon-glow.png", import.meta.url)));
  const at = (mx, my) => alpha(Math.round(tx + mx * scale), Math.round(ty + my * scale), 3);
  // just outside the bracket's left edge (x 7), inside its left bar, and in the bridge bar's middle
  const [edge, body, bridge] = [at(6.5, 30), at(9.25, 30), at(36.75, 24)];
  if (GLOW === "halo") assert.ok(edge > 20 && body === 0, `halo: light past the edge (${edge}), none on the mark (${body}); rerun scripts/backdrop-icons.mjs after changing GLOW`);
  else assert.ok(bridge > 60 && edge < 5, `bridge: the bar lit (${bridge}), the bracket's edge not (${edge}); rerun scripts/backdrop-icons.mjs after changing GLOW`);
});

test("the old triangle mark is gone from the repo, every asset the build ships and every module it generates", async () => {
  // Path data unique to the retired triangle glow logo: its face, stream, hourglass and sand.
  const triangle = ["M512 138L968 878L56 878Z", "M512 138V726.77", "M384.97 471.98", "M493.47 623.37", "M530.53 623.37", "M290.37 0L290.37", "M290.37 425.86"];
  const shipped = [];
  for (const rule of rules) {
    if (rule.content !== undefined) shipped.push([rule.id, Buffer.from(rule.content).toString("latin1")]);
    for (const edit of rule.edits ?? []) if (typeof edit.replace === "string") shipped.push([rule.id, edit.replace]);
  }
  // Every file in the repo but this test (which names the paths), and what git and the build
  // keep out of it: dependencies, upstream's checkout, build output and local state.
  const repo = new URL("../../../", import.meta.url);
  const skip = new Set(["node_modules", ".git", "dist", "tooling/blacksand-t3/upstream", "tooling/blacksand-t3/build", "tooling/blacksand-t3/state"].map((p) => new URL(`${p}/`, repo).href));
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.isSymbolicLink()) return [];
    const url = new URL(e.isDirectory() ? `${e.name}/` : e.name, dir);
    return e.isDirectory() ? (skip.has(url.href) ? [] : walk(url)) : [url];
  });
  const files = walk(repo).filter((url) => url.href !== import.meta.url);
  assert.ok(files.some((url) => url.href.endsWith("/lib/files/brand/mark-on-dark.svg")) && files.some((url) => url.href.endsWith("/docs/assets/blacksand-lockup-on-dark.svg")), "the walk reaches lib/files and docs/assets");
  for (const url of files) shipped.push([url.pathname, fs.readFileSync(url).toString("latin1")]);
  const backdrop = await import("../lib/icon-backdrop.mjs");
  for (const [name, svg] of Object.entries(backdrop.BACKDROP_ASSETS)) if (typeof svg === "string") shipped.push([name, svg]);
  shipped.push(["GLOW_SOURCE", backdrop.GLOW_SOURCE]);
  const icon = { groups: [{ layers: [{ "image-name": "text.svg", name: "Text" }] }] };
  shipped.push(["icon.json", byId.get("desktop/app-icon-backdrop-layers").transform(JSON.stringify(icon))]);
  assert.ok(shipped.length > 100);
  for (const [where, text] of shipped) for (const d of triangle) assert.ok(!text.includes(d), `${where} still has the triangle's path ${d}`);
  for (const name of ["blacksand-mark.svg", "blacksand-mark-glow.svg", "blacksand-mark-glow-small.svg", "icon-stream.png"]) assert.ok(!fs.existsSync(new URL(`../lib/files/${name}`, import.meta.url)), `${name} is gone`);
  assert.ok(!fs.existsSync(new URL("blacksand-mark/", repo)), "the old logo package is gone");
});
