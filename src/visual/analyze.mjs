import {
  buildAccentAnchors,
  buildNeutralRamp,
  isHueInRangeDeg,
  oklabToOklch,
  projectOntoNeutralRampLab,
  rgbToHsl,
  rgbToLab,
  rgbToOklab,
  wcagContrastRatio,
  wcagLuminance,
} from '../imaging/color.mjs';
import { resizeBilinear } from '../imaging/png.mjs';

function percentileSorted(sortedArr, p) {
  if (sortedArr.length === 0) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.floor((sortedArr.length - 1) * p)));
  return sortedArr[idx];
}

/**
 * Compute Rec.709 0..255 luma variance across visible pixels (used for blank-frame detection).
 */
export function computeLuminanceVariance(image) {
  const { width, height, data } = image;
  const count = width * height;
  if (count === 0) return { mean: 0, variance: 0, stdDev: 0 };
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < count * 4; i += 4) {
    const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    sum += luma;
    sumSq += luma * luma;
  }
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  return {
    mean: Number(mean.toFixed(2)),
    variance: Number(variance.toFixed(2)),
    stdDev: Number(Math.sqrt(variance).toFixed(2)),
  };
}

/**
 * Analyze multi-accent OKLab/CIELAB palette compliance against art-bible.json.
 * - Neutral pixels are checked against the piecewise-linear baseTones ramp (`maxDeltaE`).
 * - Chromatic pixels inside ANY entry of `accents[].hueRangeDeg` (wrapping 360/0) are compliant.
 * - Chromatic pixels outside both baseTones ramp and all accent hue envelopes count as unauthorized chroma.
 */
export function analyzePaletteCompliance(image, artBible) {
  const { width, height, data } = image;
  const total = width * height;
  const ramp = buildNeutralRamp(artBible);
  const accents = buildAccentAnchors(artBible);
  const maxDeltaE = artBible.paletteGate?.maxDeltaE ?? 18;
  const minCompliantRatio = artBible.paletteGate?.minCompliantPixelRatio ?? 0.92;
  const maxUnauthorizedChromaPct = artBible.paletteGate?.forbiddenUnauthorizedChromaMaxPct ?? 3.0;

  let sampled = 0;
  let compliant = 0;
  let neutralCompliant = 0;
  let accentCompliant = 0;
  let unauthorizedChroma = 0;
  let deltaESum = 0;
  const accentCounts = new Map(accents.map((a) => [a.id, 0]));

  // Stride for very large images (> 1M pixels) keeps analysis fast (<150ms) and accurate
  const stride = total > 1_200_000 ? 2 : 1;

  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < 16) continue;
      sampled += 1;

      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lab = rgbToLab(r, g, b);
      const proj = projectOntoNeutralRampLab(lab, ramp);
      deltaESum += proj.deltaE;

      const hsl = rgbToHsl(r, g, b);
      const ok = rgbToOklab(r, g, b);
      const [, chroma] = oklabToOklch(ok[0], ok[1], ok[2]);

      const matchingAccent = hsl.s >= 0.12
        ? accents.find((acc) => isHueInRangeDeg(hsl.h, acc.hueRangeDeg))
        : null;

      if (proj.deltaE <= maxDeltaE) {
        compliant += 1;
        neutralCompliant += 1;
        // Count distinctly chromatic pixels even if close to ramp (e.g. muted warm lamp glow)
        if (matchingAccent && chroma >= 0.045 && hsl.s >= 0.22) {
          accentCounts.set(matchingAccent.id, (accentCounts.get(matchingAccent.id) ?? 0) + 1);
        }
      } else if (matchingAccent) {
        compliant += 1;
        accentCompliant += 1;
        accentCounts.set(matchingAccent.id, (accentCounts.get(matchingAccent.id) ?? 0) + 1);
      } else if (chroma >= 0.05 && hsl.s >= 0.16) {
        unauthorizedChroma += 1;
      }
    }
  }

  const compliantPixelRatio = sampled > 0 ? compliant / sampled : 0;
  const unauthorizedChromaPct = sampled > 0 ? (unauthorizedChroma / sampled) * 100 : 0;
  const avgDeltaE = sampled > 0 ? deltaESum / sampled : 0;

  const accentReport = accents.map((acc) => {
    const px = accentCounts.get(acc.id) ?? 0;
    const coveragePct = sampled > 0 ? (px / sampled) * 100 : 0;
    const maxPct = acc.maxFrameCoveragePct ?? 100;
    return {
      id: acc.id,
      hueRangeDeg: acc.hueRangeDeg,
      coveragePct: Number(coveragePct.toFixed(2)),
      maxFrameCoveragePct: maxPct,
      ok: coveragePct <= maxPct,
    };
  });

  return {
    sampledPixels: sampled,
    maxDeltaE,
    avgDeltaE: Number(avgDeltaE.toFixed(2)),
    compliantPixelRatio: Number(compliantPixelRatio.toFixed(4)),
    neutralCompliantRatio: Number((sampled > 0 ? neutralCompliant / sampled : 0).toFixed(4)),
    accentCompliantRatio: Number((sampled > 0 ? accentCompliant / sampled : 0).toFixed(4)),
    unauthorizedChromaPct: Number(unauthorizedChromaPct.toFixed(3)),
    minCompliantPixelRatio: minCompliantRatio,
    maxUnauthorizedChromaPct,
    accents: accentReport,
  };
}

/**
 * Compute WCAG relative luminance ROI contrast metrics (`internalContrast` & `figureGroundContrast`).
 */
export function analyzeRoiContrast(image, rois = [], minContrastRatio = 3.5) {
  const { width, height, data } = image;
  return rois.map((roi) => {
    const [rx, ry, rw, rh] = roi.rectNorm;
    const x0 = Math.max(0, Math.min(width - 1, Math.floor(rx * width)));
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(ry * height)));
    const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil((rx + rw) * width)));
    const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil((ry + rh) * height)));

    const insideLumas = [];
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const i = (y * width + x) * 4;
        insideLumas.push(wcagLuminance(data[i], data[i + 1], data[i + 2]));
      }
    }
    insideLumas.sort((a, b) => a - b);
    const p10 = percentileSorted(insideLumas, 0.10);
    const p50 = percentileSorted(insideLumas, 0.50);
    const p90 = percentileSorted(insideLumas, 0.90);
    const internalContrast = wcagContrastRatio(p90, p10);

    // Surrounding border ring (12% of smaller ROI dimension, min 12px)
    const ringPad = Math.max(12, Math.round(Math.min(x1 - x0, y1 - y0) * 0.12));
    const bx0 = Math.max(0, x0 - ringPad);
    const by0 = Math.max(0, y0 - ringPad);
    const bx1 = Math.min(width, x1 + ringPad);
    const by1 = Math.min(height, y1 + ringPad);

    const ringLumas = [];
    for (let y = by0; y < by1; y += 1) {
      for (let x = bx0; x < bx1; x += 1) {
        if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
        const i = (y * width + x) * 4;
        ringLumas.push(wcagLuminance(data[i], data[i + 1], data[i + 2]));
      }
    }
    ringLumas.sort((a, b) => a - b);
    const ringMedian = ringLumas.length > 0 ? percentileSorted(ringLumas, 0.50) : p50;
    const fgHi = wcagContrastRatio(p90, ringMedian);
    const fgLo = wcagContrastRatio(p10, ringMedian);
    const figureGroundContrast = Math.max(fgHi, fgLo);
    const effectiveContrast = Math.max(internalContrast, figureGroundContrast);

    return {
      id: roi.id,
      rectNorm: roi.rectNorm,
      rectPx: [x0, y0, x1 - x0, y1 - y0],
      lumaP10: Number(p10.toFixed(4)),
      lumaP50: Number(p50.toFixed(4)),
      lumaP90: Number(p90.toFixed(4)),
      ringLumaMedian: Number(ringMedian.toFixed(4)),
      internalContrast: Number(internalContrast.toFixed(2)),
      figureGroundContrast: Number(figureGroundContrast.toFixed(2)),
      effectiveContrast: Number(effectiveContrast.toFixed(2)),
      minContrastRatio,
      ok: effectiveContrast >= minContrastRatio,
    };
  });
}

/**
 * Compute normalized fraction of pixels differing between two frames (in [0, 1]).
 */
export function computeFrameDiffRatio(imgA, imgB, pixelDeltaThreshold = 16) {
  let a = imgA;
  let b = imgB;
  if (a.width !== b.width || a.height !== b.height) {
    const targetW = Math.min(a.width, b.width);
    const targetH = Math.min(a.height, b.height);
    if (a.width !== targetW || a.height !== targetH) a = resizeBilinear(a, targetW, targetH);
    if (b.width !== targetW || b.height !== targetH) b = resizeBilinear(b, targetW, targetH);
  }
  const total = a.width * a.height;
  if (total === 0) return 0;
  let changed = 0;
  for (let i = 0; i < total * 4; i += 4) {
    const meanDelta =
      (Math.abs(a.data[i] - b.data[i]) +
        Math.abs(a.data[i + 1] - b.data[i + 1]) +
        Math.abs(a.data[i + 2] - b.data[i + 2])) /
      3;
    if (meanDelta >= pixelDeltaThreshold) changed += 1;
  }
  return Number((changed / total).toFixed(4));
}

/**
 * Analyze a single frame image against optional art-bible, gate, and ROI specs.
 */
export function analyzeFrameImage(image, { artBible = null, gate = null, rois = [] } = {}) {
  const luma = computeLuminanceVariance(image);
  const nonBlankMinVariance = gate?.visual?.nonBlankMinVariance ?? 12.0;
  const roiMinContrast =
    gate?.visual?.roiMinContrastRatio ??
    artBible?.valueHierarchy?.interactiveRoiMinContrastRatio ??
    3.5;

  const result = {
    width: image.width,
    height: image.height,
    luminance: luma,
    nonBlank: luma.variance >= nonBlankMinVariance,
    nonBlankMinVariance,
  };

  if (artBible) {
    result.palette = analyzePaletteCompliance(image, artBible);
  }
  if (rois.length > 0) {
    result.rois = analyzeRoiContrast(image, rois, roiMinContrast);
  }
  return result;
}
