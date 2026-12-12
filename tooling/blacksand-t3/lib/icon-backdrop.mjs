// The app icon's backdrop: behind upstream's T3, a night sky with a few stars, a moonlit
// silver dune, and the blacksand mark (lib/files/brand/mark-on-dark.svg, the approved logo
// set's mark), smoked dark and glowing. One source for both forms of the icon:
//
// - the Liquid Glass icon: each part is a layer of upstream's Icon Composer bundle, behind
//   its T3 (rules desktop/app-icon-backdrop-*, BACKDROP_LAYERS below);
// - the flat PNGs (DMG volume, Linux, splash, browser tab): scripts/backdrop-icons.mjs draws
//   the same parts behind the T3 of upstream's PNGs.
//
// Coordinates are Icon Composer's: the icon's body is a 1024-point square, y down, and every
// part is a full-canvas image placed at scale 1, so the layers and the flat drawing line up.
// The glow is a blur, which Icon Composer doesn't draw from SVG (Xcode 27's actool and ictool
// soften it only slightly), so its layer is a PNG that scripts/backdrop-icons.mjs renders
// from GLOW_SOURCE (lib/files/icon-glow.png).

import * as fs from "node:fs";

/**
 * The mark's glow, in the icon and the sidebar's sky: "halo", light bleeding past its edges
 * as if lit from behind, or "bridge", its bridge bar lit like the old logo's sand stream.
 * After changing it, rerun scripts/backdrop-icons.mjs.
 */
export const GLOW = "halo";

const MARK_FILE = "lib/files/brand/mark-on-dark.svg";
const MARK_SVG = fs.readFileSync(new URL("./files/brand/mark-on-dark.svg", import.meta.url), "utf8");

/**
 * The mark as the brand draws it: one path, and the box it covers in the file's 48-unit
 * viewBox. Everything that shows the mark draws this path, only scaled, in its own color.
 * `bridge` is the path's subpath that reaches furthest right: the bar out of the bracket.
 * `body` is the box of the rest, the bracket and its square: the mark's visual body, which
 * the icon and the sidebar centre, so the bar reaches out past the centre as drawn.
 */
export const BRAND_MARK = (() => {
  const view = MARK_SVG.match(/viewBox="0 0 48 48"/);
  const paths = [...MARK_SVG.matchAll(/<path fill="(#[0-9a-f]{6})" d="([^"]+)"\/>/g)];
  if (!view || paths.length !== 1 || MARK_SVG.split("<path").length !== 2) throw new Error(`${MARK_FILE}: expected the brand's one-path mark in a 48-unit viewBox`);
  const d = paths[0][2];
  const parts = d.match(/M[^M]*/g);
  if (parts.join("") !== d) throw new Error(`${MARK_FILE}: expected subpaths that each start with an absolute M`);
  const right = (part) => pathBox(part).x + pathBox(part).width;
  const bridge = parts.reduce((a, b) => (right(b) > right(a) ? b : a));
  return { d, box: pathBox(d), body: pathBox(parts.filter((part) => part !== bridge).join("")), bridge, glow: GLOW };
})();

/** The box a path of straight lines covers (M, L, H, V and Z, absolute or relative). */
function pathBox(d) {
  const tokens = d.match(/[MLHVZmlhvz]|-?\d*\.?\d+/g) ?? [];
  let x = 0, y = 0, startX = 0, startY = 0, command = "";
  const xs = [], ys = [];
  for (let i = 0; i < tokens.length;) {
    if (/[A-Za-z]/.test(tokens[i])) command = tokens[i++];
    const rel = command === command.toLowerCase();
    const num = () => {
      const value = Number(tokens[i++]);
      if (!Number.isFinite(value)) throw new Error(`${MARK_FILE}: unexpected path data`);
      return value;
    };
    switch (command.toUpperCase()) {
      case "M": case "L": {
        const nx = num(), ny = num();
        x = rel ? x + nx : nx;
        y = rel ? y + ny : ny;
        if (command.toUpperCase() === "M") [startX, startY, command] = [x, y, rel ? "l" : "L"];
        break;
      }
      case "H": x = rel ? x + num() : num(); break;
      case "V": y = rel ? y + num() : num(); break;
      case "Z": [x, y, command] = [startX, startY, ""]; continue;
      default: throw new Error(`${MARK_FILE}: path command ${command} isn't a straight line`);
    }
    xs.push(x);
    ys.push(y);
  }
  const box = { x: Math.min(...xs), y: Math.min(...ys) };
  return { ...box, width: Math.max(...xs) - box.x, height: Math.max(...ys) - box.y };
}

// The mark, its body centred on upstream's T3: the glyph's ink in upstream's icon spans
// 101..901 x 282..766 points, centre (501, 524). 680 points wide, bar included, so its base
// rests on the dune's ridge as the sidebar's rests on the far ridge. Smoked: a
// near-black shape set into the sky, darker than the sky around it but not a hard cut-out,
// with a faint lighter edge so it still reads where the sky is darkest. The T3 stays the icon.
export const MARK = { centerX: 501, centerY: 524, width: 680, fill: "#0b0b0c", opacity: 0.9, edge: { color: "#ffffff", opacity: 0.08, width: 0.12 } };
const SCALE = MARK.width / BRAND_MARK.box.width;
const { body } = BRAND_MARK;
export const MARK_TRANSFORM =
  `translate(${round(MARK.centerX - (body.x + body.width / 2) * SCALE)} ${round(MARK.centerY - (body.y + body.height / 2) * SCALE)}) scale(${round(SCALE, 5)})`;

const svg = (body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">\n${body}\n</svg>\n`;

// The scene was drawn on the flat macOS PNG, whose body is inset 100 of 1024 pixels: this
// maps those coordinates onto the body.
const FROM_FLAT = `scale(${round(1024 / 824, 5)}) translate(-100 -100)`;

const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function stars() {
  const r = rng(7), out = [];
  for (let i = 0; out.length < 14 && i < 4000; i++) {
    const x = 110 + r() * 804, y = 110 + Math.pow(r(), 1.3) * 430;
    const rad = 2.2 + Math.pow(r(), 4) * 2.6, o = (0.35 + r() * 0.5) * (1 - (0.5 * (y - 110)) / 470);
    if (out.every(([px, py]) => Math.hypot(px - x, py - y) > 60)) out.push([x, y, rad, o]);
  }
  return `<g fill="#f4f4f5">${out.map(([x, y, rad, o]) => `<circle cx="${round(x, 1)}" cy="${round(y, 1)}" r="${round(rad)}" fill-opacity="${round(o)}"/>`).join("")}</g>`;
}

function ridge(base, amp, waves) {
  const pts = [];
  for (let x = 0; x <= 1024; x += 8) {
    let y = base;
    for (const [k, a, ph] of waves) {
      const t = (2 * Math.PI * k * x) / 1024 + ph;
      y -= amp * a * Math.sin(t + 0.55 * Math.sin(t)); // wind-shaped, as in the sidebar
    }
    pts.push(`${x} ${round(y, 1)}`);
  }
  return `M0 1024L${pts.join("L")}L1024 1024Z`;
}

const SKY =
  `<defs><linearGradient id="t3b-sky" x1="0" y1="100" x2="0" y2="760" gradientUnits="userSpaceOnUse">` +
  `<stop stop-color="#0d0d0f"/><stop offset=".3" stop-color="#121214"/><stop offset="1" stop-color="#2a2a2e"/></linearGradient></defs>\n` +
  `<g transform="${FROM_FLAT}"><rect x="-100" y="-100" width="1224" height="1224" fill="url(#t3b-sky)"/>${stars()}</g>`;
const DUNE =
  `<defs><linearGradient id="t3b-dune" x1="0" y1="775" x2="0" y2="1000" gradientUnits="userSpaceOnUse">` +
  `<stop stop-color="#a6a6ac"/><stop offset=".5" stop-color="#4c4c51"/><stop offset="1" stop-color="#1a1a1c"/></linearGradient></defs>\n` +
  `<g transform="${FROM_FLAT}"><path d="${ridge(815, 34, [[1, 1, 2.2], [2, 0.45, 0.6]])}" fill="url(#t3b-dune)"/></g>`;
const MARK_LAYER =
  `<path transform="${MARK_TRANSFORM}" fill="${MARK.fill}" fill-opacity="${MARK.opacity}"` +
  (MARK.edge ? ` stroke="${MARK.edge.color}" stroke-opacity="${MARK.edge.opacity}" stroke-width="${MARK.edge.width}" stroke-linejoin="miter"` : "") +
  ` d="${BRAND_MARK.d}"/>`;

// The glow, in the mark's units (one is 20 points here). A halo is the mark's silhouette in
// moonlit silver, blurred, and kept off the mark itself so the dark shape stays dark. A bridge
// is the bar blurred, with the bar itself lit (core) over the dark mark.
export const ICON_GLOW = {
  halo: { color: "#d4d4d8", blur: 0.9, opacity: 0.45, core: 0 },
  bridge: { color: "#e4e4e7", blur: 0.7, opacity: 0.8, core: 0.45 },
}[GLOW];
const glowPath = GLOW === "halo" ? BRAND_MARK.d : BRAND_MARK.bridge;
/** The glow alone, as SVG: what lib/files/icon-glow.png is rendered from. */
export const GLOW_SOURCE = svg(
  `<defs><filter id="bs-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${ICON_GLOW.blur}"/></filter>` +
    `<mask id="bs-glow-out" maskUnits="userSpaceOnUse" x="-48" y="-48" width="144" height="144"><rect x="-48" y="-48" width="144" height="144" fill="#fff"/><path d="${BRAND_MARK.d}" fill="#000"/></mask></defs>\n` +
    `<g transform="${MARK_TRANSFORM}"${GLOW === "halo" ? ' mask="url(#bs-glow-out)"' : ""}>` +
    `<path d="${glowPath}" fill="${ICON_GLOW.color}" fill-opacity="${ICON_GLOW.opacity}" filter="url(#bs-glow)"/>` +
    (ICON_GLOW.core ? `<path d="${glowPath}" fill="${ICON_GLOW.color}" fill-opacity="${ICON_GLOW.core}"/>` : "") +
    `</g>`,
);

/** Icon Composer images: SVG text, or the name of a PNG in lib/files. */
export const BACKDROP_ASSETS = {
  "blacksand-sky.svg": svg(SKY),
  "blacksand-dune.svg": svg(DUNE),
  "blacksand-mark.svg": svg(MARK_LAYER),
  "blacksand-glow.png": { png: "icon-glow.png" },
};

// A layer's fill under a system tint: white or black at a strength.
const solid = (white, alpha) => `srgb:${[white, white, white].map((c) => c.toFixed(5)).join(",")},${alpha.toFixed(5)}`;
const layer = (image, name, { glass = false, tinted = null } = {}) => ({
  glass,
  "image-name": image,
  name,
  position: { scale: 1, "translation-in-points": [0, 0] },
  ...(tinted === null ? {} : { "fill-specializations": [{ appearance: "tinted", value: { solid: tinted } }] }),
});

/**
 * After upstream's T3, front to back. Only the sky is glass; the mark and its glow aren't, so
 * no glass edge or specular rims them. Under a system tint the mark stays smoked, black at
 * half strength, and its glow drops to a faint neutral white: never a bright blob.
 */
export const BACKDROP_LAYERS = [
  layer("blacksand-glow.png", "Blacksand glow", { tinted: solid(1, 0.2) }),
  layer("blacksand-mark.svg", "Blacksand mark", { tinted: solid(0, 0.5) }),
  layer("blacksand-dune.svg", "Blacksand dune", { tinted: solid(1, 0.12) }),
  layer("blacksand-sky.svg", "Blacksand sky", { glass: true }),
];

/** Back to front, for the flat PNGs: SVG text. */
export const BACKDROP_FLAT = [svg(SKY), svg(DUNE), svg(MARK_LAYER), GLOW_SOURCE];

function round(value, digits = 2) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
