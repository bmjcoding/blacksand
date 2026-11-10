// Injected by blacksand. The nightly stage art: a monochrome desert night, with the
// blacksand mark faint in the sky above the dunes. It replaces upstream's
// NightlySkyArt wherever upstream draws it: the sidebar header, and the send button's
// fill. Settings -> Appearance -> Environment identification turns it on or off
// ("Blacksand artwork"). Static: no motion.
//
// Same frame as upstream's art: a 96-unit-tall viewBox, left-anchored and sliced, so a
// unit is 80/96 css px in the sidebar's 80px header box. Everything is placed in sky
// coordinates and never moves when the sidebar is resized. The scene is night in every
// theme; blacksand.css fades it into the chrome, light or dark, from under the far ridge.

import { useId } from "react";

import { BLACKSAND_MARK } from "./blacksandMark";

const VIEW_BOX = "0 0 8192 96";
const U = 96 / 80; // svg units per css px

// The mark: the brand's mark, the one the app icon shows (blacksandMark.ts, generated from
// lib/files/brand/mark-on-dark.svg): its path, unaltered. 42px tall, its top 5px down, so it
// is centred on the sidebar's two-line "T3 Code / blacksand" label (the 52px topbar centres
// the label's 28px box, y 12..40) and its base sits on the far ridge.
//
// Across, it follows the label rather than a fixed x: the label starts at
// --workspace-titlebar-content-left, which on macOS is 90 native points of traffic lights
// (90 / zoom css px) plus the sidebar toggle, so a fixed x is centred at one zoom only. The
// mark's body (the bracket and its square, not the bar) is centred on the label's middle:
// that start plus half the label's width, 57.8px (the wider line, "blacksand" at 10px, tracked
// 0.1em). The variable is set on the sidebar, an ancestor; 130px is its value at 100% on macOS.
//
// Smoked, as in the app icon: a near-black shape set into the sky, darker
// than the sky around it but not a hard cut-out, with a faint lighter edge so it still reads
// at the top, where the sky is darkest. It glows as the icon's mark does (BLACKSAND_MARK.glow,
// set by lib/icon-backdrop.mjs GLOW): a moonlit halo past its edges, kept off the mark, or
// its bridge bar lit.
const MARK_HEIGHT = 42;
const MARK_SCALE = (MARK_HEIGHT * U) / BLACKSAND_MARK.box.height;
const MARK_TRANSFORM = `translate(0 ${5 * U}) scale(${MARK_SCALE}) translate(${-(BLACKSAND_MARK.body.x + BLACKSAND_MARK.body.width / 2)} ${-BLACKSAND_MARK.box.y})`;
// a CSS transform on SVG moves it in the sky's own units: U per css px
const MARK_ACROSS = { transform: `translateX(calc((var(--workspace-titlebar-content-left, 130px) + ${57.8 / 2}px) * ${U}))` };
const MARK_FILL = "#0b0b0c";
const MARK_OPACITY = 0.9;
const MARK_EDGE = { color: "#ffffff", opacity: 0.1, width: 0.4 }; // in the mark's units: about half a css px
// in the mark's units, as MARK_EDGE: a blur of 1.8 is about 2.4 css px
const GLOW = {
  halo: { d: BLACKSAND_MARK.d, color: "#d4d4d8", blur: 1.8, opacity: 0.32, core: 0 },
  bridge: { d: BLACKSAND_MARK.bridge, color: "#e4e4e7", blur: 1.2, opacity: 0.5, core: 0.18 },
}[BLACKSAND_MARK.glow];

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Stars: plain dots, seeded, in a 300-unit tile. Denser high up, dimmer toward the horizon,
// at least 6px apart (wrapping across the tile) so no cluster reads as dirt.
const STAR_TILE = 300;
const STARS: ReadonlyArray<{ cx: number; cy: number; r: number; opacity: number }> = (() => {
  const random = mulberry32(7);
  const stars: Array<{ cx: number; cy: number; r: number; opacity: number }> = [];
  const gap = 6 * U;
  for (let tries = 0; stars.length < 24 && tries < 2000; tries++) {
    const cx = random() * STAR_TILE;
    const y = 3 + Math.pow(random(), 1.25) * 40;
    const r = 0.38 + Math.pow(random(), 4) * 0.4;
    const opacity = (0.4 + random() * 0.5) * (1 - (0.55 * y) / 46);
    const cy = y * U;
    const clear = stars.every((star) => {
      const dx = Math.abs(star.cx - cx);
      return Math.hypot(Math.min(dx, STAR_TILE - dx), star.cy - cy) >= gap;
    });
    if (clear) stars.push({ cx: round(cx), cy: round(cy), r: round(r), opacity: round(opacity) });
  }
  return stars;
})();

function round(value: number) {
  return Math.round(value * 100) / 100;
}

// Dunes: periodic ridges (each tiles seamlessly at its own period), base and amplitude
// in css px. The crest is lit by its fill gradient alone: no stroked rim.
// Three ranks, their crests shaped by the wind: a long windward slope, a sharper crest.
const SKEW = 0.55;
type Ridge = { period: number; base: number; amp: number; offset: number; waves: ReadonlyArray<[number, number, number]> };
const FAR: Ridge = { period: 384, base: 50, amp: 3.4, offset: 0, waves: [[1, 1, 0.4], [2, 0.55, 2.1], [3, 0.2, 0.9]] };
const MIDDLE: Ridge = { period: 480, base: 54.5, amp: 3.2, offset: -60, waves: [[1, 1, 1.2], [3, 0.35, 2.2]] };
const NEAR: Ridge = { period: 576, base: 59, amp: 4.2, offset: -120, waves: [[1, 1, 2.6], [2, 0.4, 0.3], [5, 0.1, 1.7]] };

function ridgePath({ period, base, amp, waves }: Ridge) {
  const points: string[] = [];
  for (let x = 0; x <= period; x += 2) {
    let y = base;
    for (const [k, a, phase] of waves) {
      const t = (2 * Math.PI * k * x) / period + phase;
      y -= amp * a * Math.sin(t + SKEW * Math.sin(t));
    }
    points.push(`${x} ${round(y * U)}`);
  }
  return `M0 96L${points.join("L")}L${period} 96Z`;
}
const FAR_PATH = ridgePath(FAR);
const MIDDLE_PATH = ridgePath(MIDDLE);
const NEAR_PATH = ridgePath(NEAR);

// the night is night in every theme; the backdrop fades it into the chrome, light or dark
const NIGHT = "#0d0d0e";

function DesertNightArt({ compact = false }: { compact?: boolean }) {
  const id = useId().replaceAll(":", "");
  const sky = `${id}-t3b-sky`;
  const stars = `${id}-t3b-stars`;
  const far = `${id}-t3b-far`;
  const farFill = `${id}-t3b-far-fill`;
  const middle = `${id}-t3b-middle`;
  const middleFill = `${id}-t3b-middle-fill`;
  const near = `${id}-t3b-near`;
  const nearFill = `${id}-t3b-near-fill`;
  const clear = `${id}-t3b-clear`;
  const glow = `${id}-t3b-glow`;
  const glowOut = `${id}-t3b-glow-out`;
  const horizon = round(((FAR.base - 2) * U) / 96);

  return (
    <svg
      data-stage-art="blacksand"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "96 0 8192 96" : VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        {/* never darker than the chrome; lightest at the horizon */}
        <linearGradient id={sky} x1="0" y1="0" x2="0" y2="96" gradientUnits="userSpaceOnUse">
          <stop stopColor="#0d0d0f" />
          <stop offset="0.3" stopColor="#121214" />
          <stop offset={horizon} stopColor="#1f1f22" />
          <stop offset="1" stopColor="#1f1f22" />
        </linearGradient>
        <pattern id={stars} width={STAR_TILE} height="96" patternUnits="userSpaceOnUse">
          <g fill="#f4f4f5">
            {STARS.map((star) => (
              <circle key={`${star.cx}-${star.cy}`} cx={star.cx} cy={star.cy} r={star.r} fillOpacity={star.opacity} />
            ))}
          </g>
        </pattern>
        {compact ? null : (
          <>
            <linearGradient id={farFill} x1="0" y1={round((FAR.base - FAR.amp * 1.6) * U)} x2="0" y2={round(NEAR.base * U)} gradientUnits="userSpaceOnUse">
              <stop stopColor="#3a3a3e" />
              <stop offset="0.4" stopColor="#1c1c1f" />
              <stop offset="1" stopColor="#0f0f10" />
            </linearGradient>
            <linearGradient id={middleFill} x1="0" y1={round((MIDDLE.base - MIDDLE.amp * 1.5) * U)} x2="0" y2={round((NEAR.base + 2) * U)} gradientUnits="userSpaceOnUse">
              <stop stopColor="#2a2a2e" />
              <stop offset="0.45" stopColor="#161618" />
              <stop offset="1" stopColor="#0e0e0f" />
            </linearGradient>
            <pattern id={middle} width={MIDDLE.period} height="96" x={MIDDLE.offset} patternUnits="userSpaceOnUse">
              <path d={MIDDLE_PATH} fill={`url(#${middleFill})`} />
            </pattern>
            <linearGradient id={nearFill} x1="0" y1={round((NEAR.base - NEAR.amp * 1.4) * U)} x2="0" y2={round((NEAR.base + 7) * U)} gradientUnits="userSpaceOnUse">
              <stop style={{ stopColor: `color-mix(in srgb, ${NIGHT} 80%, #4a4a50)` }} />
              <stop offset="0.55" style={{ stopColor: NIGHT }} />
              <stop offset="1" style={{ stopColor: NIGHT }} />
            </linearGradient>
            <pattern id={far} width={FAR.period} height="96" x={FAR.offset} patternUnits="userSpaceOnUse">
              <path d={FAR_PATH} fill={`url(#${farFill})`} />
            </pattern>
            <pattern id={near} width={NEAR.period} height="96" x={NEAR.offset} patternUnits="userSpaceOnUse">
              <path d={NEAR_PATH} fill={`url(#${nearFill})`} />
            </pattern>
            {/* no star shows through the mark */}
            <mask id={clear} maskUnits="userSpaceOnUse" x="0" y="0" width="8192" height="96">
              <rect width="8192" height="96" fill="#fff" />
              <g style={MARK_ACROSS}>
                <path transform={MARK_TRANSFORM} d={BLACKSAND_MARK.d} fill="#000" />
              </g>
            </mask>
            {/* the glow: blurred, and (a halo) kept off the mark, in the mark's own units */}
            <filter id={glow} x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation={GLOW.blur} />
            </filter>
            <mask id={glowOut} maskUnits="userSpaceOnUse" x="-48" y="-48" width="144" height="144">
              <rect x="-48" y="-48" width="144" height="144" fill="#fff" />
              <path d={BLACKSAND_MARK.d} fill="#000" />
            </mask>
          </>
        )}
      </defs>

      <rect width="100%" height="96" fill={`url(#${sky})`} />
      <rect width="100%" height="96" fill={`url(#${stars})`} mask={compact ? undefined : `url(#${clear})`} />
      {compact ? null : (
        <>
          <g style={MARK_ACROSS}>
            <path
              transform={MARK_TRANSFORM}
              d={BLACKSAND_MARK.d}
              fill={MARK_FILL}
              fillOpacity={MARK_OPACITY}
              stroke={MARK_EDGE.color}
              strokeOpacity={MARK_EDGE.opacity}
              strokeWidth={MARK_EDGE.width}
            />
            <g transform={MARK_TRANSFORM} mask={BLACKSAND_MARK.glow === "halo" ? `url(#${glowOut})` : undefined}>
              <path d={GLOW.d} fill={GLOW.color} fillOpacity={GLOW.opacity} filter={`url(#${glow})`} />
              {GLOW.core ? <path d={GLOW.d} fill={GLOW.color} fillOpacity={GLOW.core} /> : null}
            </g>
          </g>
          <rect width="100%" height="96" fill={`url(#${far})`} />
          <rect width="100%" height="96" fill={`url(#${middle})`} />
          <rect width="100%" height="96" fill={`url(#${near})`} />
        </>
      )}
    </svg>
  );
}

/** The nightly stage art. `compact` is the send button's fill: sky and stars only. */
export function BlacksandNightSky({ compact = false }: { compact?: boolean }) {
  return <DesertNightArt compact={compact} />;
}
