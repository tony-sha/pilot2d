import {
  buildAccentAnchors,
  buildNeutralRamp,
  clampByte,
  isHueInRangeDeg,
  oklabDistance,
  oklabToOklch,
  oklabToRgb,
  rgbToHsl,
  rgbToOklab,
  sampleNeutralRampByOklabL,
} from './color.mjs';
import { cloneImage } from './png.mjs';

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

/**
 * Apply art-bible palette calibration to an RGBA8 image.
 * Supports:
 *  - monochrome-accent: smoothly maps neutral/unauthorized-hue pixels onto baseTones ramp
 *    while preserving ANY accent whose HSL hue falls inside accents[].hueRangeDeg.
 *  - harmonize: soft OKLab pull toward nearest anchor (base ramp or accent).
 *  - quantize: nearest-anchor OKLab quantization with optional Bayer 4x4 dithering.
 */
export function applyPaletteCalibration(image, artBible, options = {}) {
  const out = cloneImage(image);
  const { width, height, data } = out;
  const mode = artBible.colorMode ?? 'monochrome-accent';
  const ramp = buildNeutralRamp(artBible);
  const accents = buildAccentAnchors(artBible);
  const dither = options.dither ?? false;
  const harmonizeStrength = options.harmonizeStrength ?? 0.35;

  const accentPixelCounts = new Map(accents.map((a) => [a.id, 0]));
  let visiblePixels = 0;
  let neutralizedPixels = 0;

  // Build flat anchor list for harmonize/quantize
  const allAnchors = [];
  for (const stop of ramp) {
    allAnchors.push({ rgb: stop.rgb, oklab: stop.oklab });
  }
  for (const acc of accents) {
    for (const anchor of acc.anchors) {
      allAnchors.push({ rgb: anchor.rgb, oklab: anchor.oklab });
    }
  }

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      if (a < 16) continue;
      visiblePixels += 1;

      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const hsl = rgbToHsl(r, g, b);
      const ok = rgbToOklab(r, g, b);
      const [, chroma] = oklabToOklch(ok[0], ok[1], ok[2]);

      if (mode === 'monochrome-accent') {
        const matched = hsl.s >= 0.14 && chroma >= 0.04
          ? accents.find((acc) => isHueInRangeDeg(hsl.h, acc.hueRangeDeg))
          : null;

        if (matched) {
          accentPixelCounts.set(matched.id, (accentPixelCounts.get(matched.id) ?? 0) + 1);
          // Preserve chromatic accent cleanly
          continue;
        }

        // Near-neutral pixels already close to base ramp: gently pull toward neutral ramp hue/chroma
        if (chroma < 0.05) {
          const targetOk = sampleNeutralRampByOklabL(ok[0], ramp);
          const pull = 0.25;
          const [nr, ng, nb] = oklabToRgb(
            ok[0],
            ok[1] * (1 - pull) + targetOk[1] * pull,
            ok[2] * (1 - pull) + targetOk[2] * pull,
          );
          data[i] = nr;
          data[i + 1] = ng;
          data[i + 2] = nb;
          continue;
        }

        // Unauthorized hue: smoothly desaturate onto the baseTones neutral ramp preserving luminance
        const targetOk = sampleNeutralRampByOklabL(ok[0], ramp);
        const [nr, ng, nb] = oklabToRgb(ok[0], targetOk[1], targetOk[2]);
        data[i] = nr;
        data[i + 1] = ng;
        data[i + 2] = nb;
        neutralizedPixels += 1;
      } else if (mode === 'harmonize') {
        let nearest = allAnchors[0];
        let bestD = Infinity;
        for (const anchor of allAnchors) {
          const d = oklabDistance(ok, anchor.oklab);
          if (d < bestD) {
            bestD = d;
            nearest = anchor;
          }
        }
        const [nr, ng, nb] = oklabToRgb(
          ok[0] * (1 - harmonizeStrength * 0.25) + nearest.oklab[0] * (harmonizeStrength * 0.25),
          ok[1] * (1 - harmonizeStrength) + nearest.oklab[1] * harmonizeStrength,
          ok[2] * (1 - harmonizeStrength) + nearest.oklab[2] * harmonizeStrength,
        );
        data[i] = nr;
        data[i + 1] = ng;
        data[i + 2] = nb;
      } else if (mode === 'quantize') {
        let dr = r;
        let dg = g;
        let db = b;
        if (dither) {
          const bias = (BAYER_4X4[y & 3][x & 3] / 16 - 0.5) * 20;
          dr = clampByte(r + bias);
          dg = clampByte(g + bias);
          db = clampByte(b + bias);
        }
        const dOk = rgbToOklab(dr, dg, db);
        let nearest = allAnchors[0];
        let bestD = Infinity;
        for (const anchor of allAnchors) {
          const d = oklabDistance(dOk, anchor.oklab);
          if (d < bestD) {
            bestD = d;
            nearest = anchor;
          }
        }
        data[i] = nearest.rgb[0];
        data[i + 1] = nearest.rgb[1];
        data[i + 2] = nearest.rgb[2];
      }
    }
  }

  const accentStats = accents.map((acc) => {
    const px = accentPixelCounts.get(acc.id) ?? 0;
    return {
      id: acc.id,
      pixels: px,
      coveragePct: visiblePixels > 0 ? Number(((px / visiblePixels) * 100).toFixed(2)) : 0,
    };
  });

  return {
    image: out,
    meta: {
      mode,
      visiblePixels,
      neutralizedPixels,
      accents: accentStats,
    },
  };
}
