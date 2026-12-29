import { Pilot2DError } from '../security/safe-io.mjs';
import { getBaseToneHexList } from '../schema/art-bible.mjs';

export function clamp01(v) {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export function clampByte(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

export function parseHexColor(hex) {
  if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(hex)) {
    throw new Pilot2DError(`Invalid hex color "${hex}" (expected #RRGGBB)`, 2, 'INVALID_COLOR');
  }
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

export function rgbToHex(r, g, b) {
  const toHex = (n) => clampByte(n).toString(16).padStart(2, '0').toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

// sRGB <-> Linear RGB (IEC 61966-2-1)
export function srgbToLinear(c8) {
  const v = clamp01(c8 / 255);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(lin) {
  const v = clamp01(lin);
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * (v ** (1 / 2.4)) - 0.055;
  return clampByte(s * 255);
}

/**
 * WCAG 2.x relative luminance in [0, 1].
 */
export function wcagLuminance(r, g, b) {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/**
 * WCAG 2.x contrast ratio in [1, 21].
 */
export function wcagContrastRatio(l1, l2) {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Standard sRGB -> HSL ({ h: [0,360), s: [0,1], l: [0,1] }).
 */
export function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) * 0.5;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rn) {
    h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
  } else if (max === gn) {
    h = ((bn - rn) / d + 2) * 60;
  } else {
    h = ((rn - gn) / d + 4) * 60;
  }
  return { h: (h + 360) % 360, s, l };
}

/**
 * Circular hue membership in degrees [0, 360).
 * Preserves exact [min, max] bounds in [0, 360] without collapsing 360 to 0:
 *  - [0, 360] (or span >= 360) matches all hues.
 *  - [10, 360] does NOT wrap and rejects hue 0.
 *  - [342, 12] wraps cleanly across 360/0.
 */
export function isHueInRangeDeg(hueDeg, rangeDeg) {
  const h = ((hueDeg % 360) + 360) % 360;
  const min = rangeDeg[0];
  const max = rangeDeg[1];
  if (!Number.isFinite(min) || !Number.isFinite(max)) return false;
  if (max - min >= 360 || (min === 0 && max === 360)) return true;
  if (min <= max) {
    return h >= min && h <= max;
  }
  // Wrap-around (e.g., [342, 12])
  return h >= min || h <= max;
}

/**
 * Shortest circular angular distance in degrees [0, 180].
 */
export function circularHueDistanceDeg(h1, h2) {
  const d = Math.abs((((h1 - h2) % 360) + 540) % 360 - 180);
  return d;
}

/**
 * Distance from hueDeg to a circular range [min, max] (0 if inside).
 */
export function hueDistanceToRangeDeg(hueDeg, rangeDeg) {
  if (isHueInRangeDeg(hueDeg, rangeDeg)) return 0;
  return Math.min(circularHueDistanceDeg(hueDeg, rangeDeg[0]), circularHueDistanceDeg(hueDeg, rangeDeg[1]));
}

// Linear RGB -> OKLab (Bjorn Ottosson matrices)
export function linearToOklab(rl, gl, bl) {
  const l = 0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl;
  const m = 0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl;
  const s = 0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  return [
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  ];
}

export function oklabToLinear(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

export function rgbToOklab(r, g, b) {
  return linearToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
}

export function oklabToRgb(L, a, b) {
  const [rl, gl, bl] = oklabToLinear(L, a, b);
  return [linearToSrgb(rl), linearToSrgb(gl), linearToSrgb(bl)];
}

export function oklabToOklch(L, a, b) {
  const C = Math.hypot(a, b);
  const h = C < 1e-6 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return [L, C, h];
}

export function oklchToOklab(L, C, hDeg) {
  const rad = (hDeg * Math.PI) / 180;
  return [L, C * Math.cos(rad), C * Math.sin(rad)];
}

export function oklabDistance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

// sRGB -> CIELAB (D65) for standard DeltaE76 checks
function labF(t) {
  return t > 0.008856451679 ? Math.cbrt(t) : 7.787037037 * t + 16 / 116;
}

export function rgbToLab(r, g, b) {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  const y = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl;
  const z = (0.0193339 * rl + 0.119192 * gl + 0.9503041 * bl) / 1.08883;
  const fx = labF(x);
  const fy = labF(y);
  const fz = labF(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function deltaE76(lab1, lab2) {
  return Math.hypot(lab1[0] - lab2[0], lab1[1] - lab2[1], lab1[2] - lab2[2]);
}

/**
 * Build a sorted piecewise-linear neutral ramp from artBible.baseTones.
 */
export function buildNeutralRamp(artBible) {
  const hexes = getBaseToneHexList(artBible);
  const stops = hexes
    .map((hex) => {
      const rgb = parseHexColor(hex);
      const lab = rgbToLab(rgb[0], rgb[1], rgb[2]);
      const oklab = rgbToOklab(rgb[0], rgb[1], rgb[2]);
      return { hex, rgb, lab, oklab };
    })
    .sort((a, b) => a.lab[0] - b.lab[0]);
  return stops;
}

/**
 * Project a CIELAB color onto the nearest segment of the piecewise-linear baseTones ramp.
 */
export function projectOntoNeutralRampLab(lab, ramp) {
  let bestDistSq = Infinity;
  let bestLab = ramp[0].lab;
  let bestRgb = ramp[0].rgb;
  let bestOklab = ramp[0].oklab;

  for (let i = 0; i < ramp.length - 1; i += 1) {
    const a = ramp[i].lab;
    const b = ramp[i + 1].lab;
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const vz = b[2] - a[2];
    const lenSq = vx * vx + vy * vy + vz * vz;
    let t = 0;
    if (lenSq > 1e-8) {
      t = clamp01(((lab[0] - a[0]) * vx + (lab[1] - a[1]) * vy + (lab[2] - a[2]) * vz) / lenSq);
    }
    const px = a[0] + t * vx;
    const py = a[1] + t * vy;
    const pz = a[2] + t * vz;
    const dSq = (lab[0] - px) ** 2 + (lab[1] - py) ** 2 + (lab[2] - pz) ** 2;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestLab = [px, py, pz];
      const ra = ramp[i].rgb;
      const rb = ramp[i + 1].rgb;
      bestRgb = [
        Math.round(ra[0] + t * (rb[0] - ra[0])),
        Math.round(ra[1] + t * (rb[1] - ra[1])),
        Math.round(ra[2] + t * (rb[2] - ra[2])),
      ];
      const oa = ramp[i].oklab;
      const ob = ramp[i + 1].oklab;
      bestOklab = [
        oa[0] + t * (ob[0] - oa[0]),
        oa[1] + t * (ob[1] - oa[1]),
        oa[2] + t * (ob[2] - oa[2]),
      ];
    }
  }
  return {
    deltaE: Math.sqrt(bestDistSq),
    lab: bestLab,
    rgb: bestRgb,
    oklab: bestOklab,
  };
}

/**
 * Sample the neutral ramp by normalized OKLab lightness L (mapped cleanly across dark..light stops).
 */
export function sampleNeutralRampByOklabL(L, ramp) {
  if (L <= ramp[0].oklab[0]) return ramp[0].oklab;
  const last = ramp[ramp.length - 1];
  if (L >= last.oklab[0]) return last.oklab;
  for (let i = 0; i < ramp.length - 1; i += 1) {
    const a = ramp[i].oklab;
    const b = ramp[i + 1].oklab;
    if (L >= a[0] && L <= b[0]) {
      const span = b[0] - a[0];
      const t = span > 1e-6 ? clamp01((L - a[0]) / span) : 0;
      return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
    }
  }
  return last.oklab;
}

/**
 * Build accent anchor records (supporting optional secondaryHex) from artBible.accents.
 */
export function buildAccentAnchors(artBible) {
  return (artBible.accents ?? []).map((accent) => {
    const primaryRgb = parseHexColor(accent.hex);
    const primaryOklab = rgbToOklab(primaryRgb[0], primaryRgb[1], primaryRgb[2]);
    const primaryLab = rgbToLab(primaryRgb[0], primaryRgb[1], primaryRgb[2]);
    const anchors = [{ rgb: primaryRgb, oklab: primaryOklab, lab: primaryLab }];
    if (accent.secondaryHex) {
      const secRgb = parseHexColor(accent.secondaryHex);
      anchors.push({
        rgb: secRgb,
        oklab: rgbToOklab(secRgb[0], secRgb[1], secRgb[2]),
        lab: rgbToLab(secRgb[0], secRgb[1], secRgb[2]),
      });
    }
    return {
      id: accent.id,
      hex: accent.hex,
      secondaryHex: accent.secondaryHex,
      hueRangeDeg: accent.hueRangeDeg,
      role: accent.role,
      maxFrameCoveragePct: accent.maxFrameCoveragePct,
      anchors,
    };
  });
}

/**
 * Find the matching accent entry for a pixel using HSL hue range membership (supports 360/0 wrap).
 * Returns the accent record or null.
 */
export function matchAccentByHue(r, g, b, accents) {
  const hsl = rgbToHsl(r, g, b);
  if (hsl.s < 0.08) return null;
  let best = null;
  let bestDist = Infinity;
  for (const acc of accents) {
    if (isHueInRangeDeg(hsl.h, acc.hueRangeDeg)) {
      const lab = rgbToLab(r, g, b);
      for (const anchor of acc.anchors) {
        const d = deltaE76(lab, anchor.lab);
        if (d < bestDist) {
          bestDist = d;
          best = acc;
        }
      }
    }
  }
  return best;
}
