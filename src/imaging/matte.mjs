import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pilot2DError, runExecFile } from '../security/safe-io.mjs';
import {
  clamp01,
  clampByte,
  parseHexColor,
  rgbToHex,
  rgbToOklab,
  oklabToRgb,
} from './color.mjs';
import { cloneImage, decodePng } from './png.mjs';

const SQRT3_255 = 255 * Math.sqrt(3);
const HEX_OPT_HASH_RE = /^#?([0-9a-fA-F]{6})$/;

export function getMattingVenvDir() {
  const override = process.env.PILOT2D_MATTING_VENV_DIR;
  if (typeof override === 'string' && override.trim().length > 0) {
    return override.trim();
  }
  return path.join(os.homedir(), '.cache', 'pilot2d', 'venv');
}

export function getMattingPythonPath() {
  const venv = getMattingVenvDir();
  return process.platform === 'win32'
    ? path.join(venv, 'Scripts', 'python.exe')
    : path.join(venv, 'bin', 'python');
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) * 0.5);
}

/**
 * Strictly validate and normalize an explicit key color string (`#RRGGBB` or `RRGGBB`).
 * Returns uppercase `#RRGGBB`.
 */
export function normalizeKeyColorHex(raw) {
  if (typeof raw !== 'string') {
    throw new Pilot2DError(`Invalid --key-color "${String(raw)}" (expected #RRGGBB or "auto")`, 2, 'INVALID_COLOR');
  }
  const trimmed = raw.trim();
  const match = trimmed.match(HEX_OPT_HASH_RE);
  if (!match) {
    throw new Pilot2DError(`Invalid --key-color "${raw}" (expected #RRGGBB or "auto")`, 2, 'INVALID_COLOR');
  }
  return `#${match[1].toUpperCase()}`;
}

function resolveKeyRgb(image, keyColor) {
  if (keyColor === undefined || keyColor === null || keyColor === '' || keyColor === 'auto') {
    return detectBorderKeyColor(image);
  }
  const hex = normalizeKeyColorHex(keyColor);
  return parseHexColor(hex);
}

function normalizeTolerance(tolerance, fallback = 0.14) {
  if (tolerance === undefined || tolerance === null) return fallback;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Pilot2DError(`Invalid tolerance "${tolerance}"`, 2, 'USAGE_ERROR');
  }
  return tolerance > 1 ? Math.min(1, tolerance / 255) : tolerance;
}

function normalizeFeather(feather, defaultPx = 18) {
  if (feather === undefined || feather === null) return defaultPx / 255;
  if (!Number.isFinite(feather) || feather < 0 || feather > 120) {
    throw new Pilot2DError('--feather must be a number in [0, 120]', 2, 'USAGE_ERROR');
  }
  return feather / 255;
}

/**
 * Unified perceptual OKLab + normalized RGB distance in [0, ~1.1].
 * Works consistently across neutral (#FFFFFF/#000000), muted (#8FA69A), and vivid keys (#FF00FF/#00FF00).
 */
export function computeKeyColorDistance(r, g, b, keyRgb, keyOk) {
  const ok = rgbToOklab(r, g, b);
  const dOk = Math.hypot(ok[0] - keyOk[0], ok[1] - keyOk[1], ok[2] - keyOk[2]);
  const dr = r - keyRgb[0];
  const dg = g - keyRgb[1];
  const db = b - keyRgb[2];
  const dRgb = Math.sqrt(dr * dr + dg * dg + db * db) / SQRT3_255;
  return {
    dist: 0.65 * dOk + 0.35 * dRgb,
    dOk,
    dRgb,
    ok,
  };
}

/**
 * Sample dominant border background color using coarse modal RGB binning across image borders/corners.
 * Resistant to sprites clipping a portion of an edge and handles muted sage/neutral/vivid keys alike.
 */
export function detectBorderKeyColor(image, borderPx = 6) {
  const { width, height, data } = image;
  const band = Math.max(1, Math.min(borderPx, Math.floor(Math.min(width, height) / 8) || 1));
  const buckets = new Map();
  const allR = [];
  const allG = [];
  const allB = [];

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (y >= band && y < height - band && x >= band && x < width - band) continue;
      const i = (y * width + x) * 4;
      if (data[i + 3] < 200) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      allR.push(r);
      allG.push(g);
      allB.push(b);
      const bucketKey = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let entry = buckets.get(bucketKey);
      if (!entry) {
        entry = { rs: [], gs: [], bs: [], count: 0 };
        buckets.set(bucketKey, entry);
      }
      entry.rs.push(r);
      entry.gs.push(g);
      entry.bs.push(b);
      entry.count += 1;
    }
  }

  let best = null;
  for (const entry of buckets.values()) {
    if (!best || entry.count > best.count) {
      best = entry;
    }
  }
  if (best && best.count >= Math.max(4, Math.floor(allR.length * 0.2))) {
    return [median(best.rs), median(best.gs), median(best.bs)];
  }
  if (allR.length > 0) {
    return [median(allR), median(allG), median(allB)];
  }
  return [0, 255, 0];
}

function lumaOf(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Suppress residual key-hue tint along the OKLab chroma direction of `keyOk`.
 */
function suppressOklabKeySpill(r, g, b, keyUa, keyUb, strength = 1.0, minCosSim = 0.55) {
  const ok = rgbToOklab(r, g, b);
  const c = Math.hypot(ok[1], ok[2]);
  if (c < 1e-5) return [r, g, b];
  const proj = ok[1] * keyUa + ok[2] * keyUb;
  if (proj <= 0) return [r, g, b];
  const cosSim = proj / c;
  if (cosSim < minCosSim) return [r, g, b];
  const remove = proj * clamp01(strength);
  return oklabToRgb(ok[0], ok[1] - remove * keyUa, ok[2] - remove * keyUb);
}

/**
 * Un-premultiply observed edge color C against background key K at estimated alpha `alphaF`.
 * Optionally blends softly toward local interior foreground `interiorRgb` at very low alpha
 * to prevent 8-bit quantization noise amplification.
 */
function decontaminateEdgeRgb(r, g, b, keyRgb, alphaF, interiorRgb = null) {
  const safeA = Math.max(0.15, alphaF);
  const bgMix = 1 - alphaF;
  let ur = clampByte((r - bgMix * keyRgb[0]) / safeA);
  let ug = clampByte((g - bgMix * keyRgb[1]) / safeA);
  let ub = clampByte((b - bgMix * keyRgb[2]) / safeA);
  if (interiorRgb && alphaF < 0.30) {
    const wInt = clamp01((0.30 - alphaF) / 0.25);
    ur = clampByte(ur * (1 - wInt) + interiorRgb[0] * wInt);
    ug = clampByte(ug * (1 - wInt) + interiorRgb[1] * wInt);
    ub = clampByte(ub * (1 - wInt) + interiorRgb[2] * wInt);
  }
  return [ur, ug, ub];
}

/**
 * Find the strongest local interior foreground color around (x, y) by averaging
 * adjacent opaque pixels that are further from the key color than the candidate pixel.
 */
function sampleLocalInteriorRgb(data, width, height, x, y, selfDist, keyRgb, keyOk, isBgFn) {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  let maxDist = selfDist;
  const y0 = Math.max(0, y - 2);
  const y1 = Math.min(height - 1, y + 2);
  const x0 = Math.max(0, x - 2);
  const x1 = Math.min(width - 1, x + 2);

  for (let ny = y0; ny <= y1; ny += 1) {
    for (let nx = x0; nx <= x1; nx += 1) {
      if (nx === x && ny === y) continue;
      const nIdx = ny * width + nx;
      if (isBgFn(nIdx)) continue;
      const pi = nIdx * 4;
      if (data[pi + 3] < 240) continue;
      const nd = computeKeyColorDistance(data[pi], data[pi + 1], data[pi + 2], keyRgb, keyOk).dist;
      if (nd > selfDist + 0.03) {
        sumR += data[pi];
        sumG += data[pi + 1];
        sumB += data[pi + 2];
        count += 1;
        if (nd > maxDist) maxDist = nd;
      }
    }
  }
  if (count === 0) return null;
  return {
    rgb: [sumR / count, sumG / count, sumB / count],
    dist: maxDist,
  };
}

/**
 * Project observed pixel C onto segment K -> F_in in normalized RGB space.
 * Returns { alpha, perpDist, segLen } or null if C is not a plausible AA blend between K and F_in.
 */
function projectBlendAlpha(r, g, b, keyRgb, interiorRgb) {
  const vx = (interiorRgb[0] - keyRgb[0]) / 255;
  const vy = (interiorRgb[1] - keyRgb[1]) / 255;
  const vz = (interiorRgb[2] - keyRgb[2]) / 255;
  const lenSq = vx * vx + vy * vy + vz * vz;
  const segLen = Math.sqrt(lenSq);
  if (segLen < 0.14) return null;
  const wx = (r - keyRgb[0]) / 255;
  const wy = (g - keyRgb[1]) / 255;
  const wz = (b - keyRgb[2]) / 255;
  const t = (wx * vx + wy * vy + wz * vz) / lenSq;
  if (t <= 0.03 || t >= 0.96) return null;
  const px = wx - t * vx;
  const py = wy - t * vy;
  const pz = wz - t * vz;
  const perpDist = Math.sqrt(px * px + py * py + pz * pz);
  return { alpha: t, perpDist, segLen };
}

/**
 * Count pixels with smooth semi-transparent alpha (`1 <= alpha <= 254`).
 */
export function countSemiTransparentEdgePixels(image) {
  const { data } = image;
  let count = 0;
  for (let i = 3; i < data.length; i += 4) {
    const a = data[i];
    if (a > 0 && a < 255) count += 1;
  }
  return count;
}

/**
 * Measure residual key-color chroma spill percentage among visible (alpha >= 64) pixels.
 * Uses OKLab chroma vector alignment (works for green, magenta, cyan, yellow, and arbitrary keys).
 */
export function measureChromaSpillPct(image, keyRgb) {
  const { width, height, data } = image;
  const keyOk = rgbToOklab(keyRgb[0], keyRgb[1], keyRgb[2]);
  const keyChroma = Math.hypot(keyOk[1], keyOk[2]);
  if (keyChroma <= 0.05) return 0;

  const keyUa = keyOk[1] / keyChroma;
  const keyUb = keyOk[2] / keyChroma;
  let visible = 0;
  let spilled = 0;
  const total = width * height;

  for (let i = 0; i < total * 4; i += 4) {
    if (data[i + 3] < 64) continue;
    visible += 1;
    const ok = rgbToOklab(data[i], data[i + 1], data[i + 2]);
    const c = Math.hypot(ok[1], ok[2]);
    if (c < 0.03) continue;
    const proj = ok[1] * keyUa + ok[2] * keyUb;
    if (proj <= 0) continue;
    const cosSim = proj / c;
    const projRatio = proj / keyChroma;
    if (cosSim >= 0.78 && projRatio >= 0.30) {
      spilled += 1;
    }
  }
  return visible > 0 ? (spilled / visible) * 100 : 0;
}

/**
 * Measure residual halo / fringe percentage along transparent-to-opaque boundaries.
 * Detects bright white/grey sticker halos on dark silhouettes, magenta fringes, and
 * un-decontaminated key-color bleeding along the 1px rim + semi-transparent band.
 */
export function measureResidualHaloPct(image, keyRgb) {
  const { width, height, data } = image;
  const keyOk = rgbToOklab(keyRgb[0], keyRgb[1], keyRgb[2]);
  const keyChroma = Math.hypot(keyOk[1], keyOk[2]);
  const keyLuma = lumaOf(keyRgb[0], keyRgb[1], keyRgb[2]);

  let edgeCount = 0;
  let haloCount = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      const pi = idx * 4;
      const a = data[pi + 3];
      if (a === 0) continue;

      let touchesTrans = a < 255;
      if (!touchesTrans) {
        if (x > 0 && data[pi - 1] < 255) touchesTrans = true;
        else if (x + 1 < width && data[pi + 7] < 255) touchesTrans = true;
        else if (y > 0 && data[pi - width * 4 + 3] < 255) touchesTrans = true;
        else if (y + 1 < height && data[pi + width * 4 + 3] < 255) touchesTrans = true;
      }
      if (!touchesTrans) continue;

      edgeCount += 1;
      const r = data[pi];
      const g = data[pi + 1];
      const b = data[pi + 2];
      const pxLuma = lumaOf(r, g, b);
      const pxOk = rgbToOklab(r, g, b);
      const pxChroma = Math.hypot(pxOk[1], pxOk[2]);
      const pxKeyDist = Math.hypot(pxOk[0] - keyOk[0], pxOk[1] - keyOk[1], pxOk[2] - keyOk[2]);

      // Sample adjacent deeper opaque interior pixel
      let minIntLuma = pxLuma;
      let maxIntLuma = pxLuma;
      let maxIntKeyDist = pxKeyDist;
      let hasInterior = false;
      for (let dy = -2; dy <= 2; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -2; dx <= 2; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) continue;
          const npi = (ny * width + nx) * 4;
          if (data[npi + 3] < 250) continue;
          const nl = lumaOf(data[npi], data[npi + 1], data[npi + 2]);
          const nok = rgbToOklab(data[npi], data[npi + 1], data[npi + 2]);
          const nd = Math.hypot(nok[0] - keyOk[0], nok[1] - keyOk[1], nok[2] - keyOk[2]);
          if (nl < minIntLuma) minIntLuma = nl;
          if (nl > maxIntLuma) maxIntLuma = nl;
          if (nd > maxIntKeyDist) maxIntKeyDist = nd;
          hasInterior = true;
        }
      }
      if (!hasInterior) continue;

      // Bright white/grey sticker halo against darker interior
      if (keyLuma > 200 && keyChroma < 0.06 && pxLuma > 215 && pxChroma < 0.06 && minIntLuma < 155) {
        haloCount += 1;
        continue;
      }
      // Dark sticker halo against brighter interior
      if (keyLuma < 40 && keyChroma < 0.06 && pxLuma < 30 && pxChroma < 0.06 && maxIntLuma > 120) {
        haloCount += 1;
        continue;
      }
      // Bright magenta fringe
      if (r > 190 && b > 190 && g < 110) {
        haloCount += 1;
        continue;
      }
      // Un-decontaminated key-color rim (covers muted sage #8FA69A and chromatic keys)
      if (pxKeyDist < 0.14 && maxIntKeyDist > 0.24) {
        haloCount += 1;
      }
    }
  }

  return edgeCount > 0 ? (haloCount / edgeCount) * 100 : 0;
}

/**
 * Perform RGB edge dilation (defringe) into transparent pixels for `iterations` pixels.
 */
export function dilateRgbEdges(image, iterations = 3) {
  const { width, height, data } = image;
  const count = width * height;
  const valid = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    if (data[i * 4 + 3] >= 128) valid[i] = 1;
  }
  let hasAnyValid = false;
  for (let i = 0; i < count; i += 1) {
    if (valid[i]) {
      hasAnyValid = true;
      break;
    }
  }
  if (!hasAnyValid) {
    for (let i = 0; i < count; i += 1) {
      if (data[i * 4 + 3] > 0) valid[i] = 1;
    }
  }

  let dilatedCount = 0;
  const nextValid = new Uint8Array(count);
  const nextRgb = new Uint8Array(count * 3);

  for (let pass = 0; pass < iterations; pass += 1) {
    nextValid.set(valid);
    let changed = false;
    for (let y = 0; y < height; y += 1) {
      const y0 = Math.max(0, y - 1);
      const y1 = Math.min(height - 1, y + 1);
      for (let x = 0; x < width; x += 1) {
        const idx = y * width + x;
        if (valid[idx]) continue;
        const x0 = Math.max(0, x - 1);
        const x1 = Math.min(width - 1, x + 1);
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let wSum = 0;
        for (let ny = y0; ny <= y1; ny += 1) {
          for (let nx = x0; nx <= x1; nx += 1) {
            const nIdx = ny * width + nx;
            if (!valid[nIdx]) continue;
            const diag = nx !== x && ny !== y ? 0.7071 : 1.0;
            const pi = nIdx * 4;
            sumR += data[pi] * diag;
            sumG += data[pi + 1] * diag;
            sumB += data[pi + 2] * diag;
            wSum += diag;
          }
        }
        if (wSum > 0) {
          nextValid[idx] = 1;
          nextRgb[idx * 3] = Math.round(sumR / wSum);
          nextRgb[idx * 3 + 1] = Math.round(sumG / wSum);
          nextRgb[idx * 3 + 2] = Math.round(sumB / wSum);
          changed = true;
          dilatedCount += 1;
        }
      }
    }
    if (!changed) break;
    for (let i = 0; i < count; i += 1) {
      if (nextValid[i] && !valid[i]) {
        const pi = i * 4;
        // Preserve alpha as-is (only fills RGB for defringing transparent/soft edges)
        data[pi] = nextRgb[i * 3];
        data[pi + 1] = nextRgb[i * 3 + 1];
        data[pi + 2] = nextRgb[i * 3 + 2];
        valid[i] = 1;
      }
    }
  }
  return dilatedCount;
}

/**
 * Mark pixels within `radius` (Manhattan distance) of any pixel where `mask[i] === 1`.
 */
function buildFrontierMask(mask, width, height, radius = 2) {
  const count = width * height;
  const dist = new Uint8Array(count);
  dist.fill(255);
  const queue = new Int32Array(count);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < count; i += 1) {
    if (mask[i]) {
      dist[i] = 0;
      queue[tail++] = i;
    }
  }
  while (head < tail) {
    const idx = queue[head++];
    const d = dist[idx];
    if (d >= radius) continue;
    const x = idx % width;
    const y = (idx - x) / width;
    const nd = d + 1;
    if (x > 0 && dist[idx - 1] > nd) {
      dist[idx - 1] = nd;
      queue[tail++] = idx - 1;
    }
    if (x + 1 < width && dist[idx + 1] > nd) {
      dist[idx + 1] = nd;
      queue[tail++] = idx + 1;
    }
    if (y > 0 && dist[idx - width] > nd) {
      dist[idx - width] = nd;
      queue[tail++] = idx - width;
    }
    if (y + 1 < height && dist[idx + width] > nd) {
      dist[idx + width] = nd;
      queue[tail++] = idx + width;
    }
  }
  return dist;
}

/**
 * Global soft chroma-key matting using perceptual OKLab + normalized RGB distance,
 * smooth anti-aliased alpha transitions, true un-premultiplied de-halo decontamination,
 * OKLab chromatic spill suppression, and RGB edge dilation.
 * Removes BOTH exterior AND enclosed hollow interior key regions (e.g. camera viewfinders).
 */
export function applyChromaMatte(image, options = {}) {
  const out = cloneImage(image);
  const { width, height, data } = out;
  const keyRgb = resolveKeyRgb(image, options.keyColor);
  const [kr, kg, kb] = keyRgb;
  const keyHex = rgbToHex(kr, kg, kb);
  const keyOk = rgbToOklab(kr, kg, kb);
  const keyChroma = Math.hypot(keyOk[1], keyOk[2]);
  const keyUa = keyChroma > 1e-6 ? keyOk[1] / keyChroma : 0;
  const keyUb = keyChroma > 1e-6 ? keyOk[2] / keyChroma : 0;
  const tInner = normalizeTolerance(options.tolerance, 0.14);
  const featherNorm = normalizeFeather(options.feather, 18);
  const tOuter = tInner + featherNorm;
  const edgeDilationPx = options.edgeDilationPx ?? 3;

  const total = width * height;
  const bgMask = new Uint8Array(total);
  const srcSnapshot = new Uint8Array(data);
  let transparentPixels = 0;

  // Pass 1: Identify definite background pixels globally (exterior + hollow interior cutouts)
  for (let i = 0; i < total; i += 1) {
    const pi = i * 4;
    const srcA = srcSnapshot[pi + 3];
    if (srcA === 0) {
      bgMask[i] = 1;
      transparentPixels += 1;
      continue;
    }
    const r = srcSnapshot[pi];
    const g = srcSnapshot[pi + 1];
    const b = srcSnapshot[pi + 2];
    const { dist, ok } = computeKeyColorDistance(r, g, b, keyRgb, keyOk);
    if (dist <= tInner) {
      data[pi + 3] = 0;
      bgMask[i] = 1;
      transparentPixels += 1;
      continue;
    }
    if (keyChroma > 0.05) {
      const c = Math.hypot(ok[1], ok[2]);
      const proj = ok[1] * keyUa + ok[2] * keyUb;
      const cosSim = c > 1e-6 && proj > 0 ? proj / c : 0;
      const projRatio = proj / keyChroma;
      if (
        (projRatio >= 0.66 && cosSim >= 0.84) ||
        (dist <= Math.max(tInner, 0.15) && cosSim >= 0.72)
      ) {
        data[pi + 3] = 0;
        bgMask[i] = 1;
        transparentPixels += 1;
      }
    }
  }

  // Pass 2: Soft anti-aliased edge band + un-premultiplied de-halo + spill suppression
  const frontierDist = buildFrontierMask(bgMask, width, height, 2);
  const isBgFn = (idx) => bgMask[idx] === 1;
  let semiTransparentEdgePixels = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      if (bgMask[idx]) continue;
      const pi = idx * 4;
      const r = srcSnapshot[pi];
      const g = srcSnapshot[pi + 1];
      const b = srcSnapshot[pi + 2];
      const srcA = srcSnapshot[pi + 3];
      const { dist, ok } = computeKeyColorDistance(r, g, b, keyRgb, keyOk);

      const c = Math.hypot(ok[1], ok[2]);
      const proj = keyChroma > 1e-6 ? ok[1] * keyUa + ok[2] * keyUb : 0;
      const cosSim = c > 1e-6 && proj > 0 ? proj / c : 0;
      const projRatio = keyChroma > 0.05 ? proj / keyChroma : 0;

      const fDist = frontierDist[idx];
      let alphaF = srcA / 255;
      let isSoft = false;
      let interior = null;

      // Distance ramp inside [tInner, tOuter]
      if (featherNorm > 0 && dist <= tOuter && (fDist <= 2 || keyChroma > 0.05)) {
        const rampA = clamp01((dist - tInner) / Math.max(tOuter - tInner, 1e-4));
        if (rampA < alphaF) {
          alphaF = rampA;
          isSoft = true;
        }
      }

      // Chromatic soft-fringe ramp for vivid keys (magenta, green, cyan, yellow, etc.)
      if (keyChroma > 0.05 && projRatio >= 0.16 && cosSim >= 0.72) {
        const t = clamp01((projRatio - 0.16) / (0.66 - 0.16));
        const chromaA = (srcA / 255) * (1 - t);
        if (chromaA < alphaF) {
          alphaF = chromaA;
          isSoft = true;
        }
      }

      // Exact linear AA coverage estimation along the 1px boundary touching background
      if (fDist === 1) {
        interior = sampleLocalInteriorRgb(srcSnapshot, width, height, x, y, dist, keyRgb, keyOk, isBgFn);
        if (interior) {
          const blend = projectBlendAlpha(r, g, b, keyRgb, interior.rgb);
          if (blend && blend.perpDist <= 0.075) {
            const projA = (srcA / 255) * clamp01(blend.alpha);
            if (projA < alphaF) {
              alphaF = projA;
              isSoft = true;
            }
          }
        }
      }

      if (isSoft) {
        const newA = clampByte(alphaF * 255);
        if (newA <= 8) {
          data[pi + 3] = 0;
          bgMask[idx] = 1;
          transparentPixels += 1;
          continue;
        }
        const effA = newA / 255;
        let [ur, ug, ub] = decontaminateEdgeRgb(r, g, b, keyRgb, effA, interior ? interior.rgb : null);
        if (keyChroma > 0.015) {
          [ur, ug, ub] = suppressOklabKeySpill(ur, ug, ub, keyUa, keyUb, 1.0, 0.50);
        }
        data[pi] = ur;
        data[pi + 1] = ug;
        data[pi + 2] = ub;
        data[pi + 3] = newA;
        if (newA > 0 && newA < 255) semiTransparentEdgePixels += 1;
        continue;
      }

      // Pass 3: Opaque boundary / reflected bounce spill suppression
      if (keyChroma > 0.015 && fDist <= 2 && cosSim >= 0.65 && proj > 0.015) {
        const strength = clamp01((cosSim - 0.60) * 2.5);
        const [dr, dg, db] = suppressOklabKeySpill(r, g, b, keyUa, keyUb, strength, 0.65);
        data[pi] = dr;
        data[pi + 1] = dg;
        data[pi + 2] = db;
      } else if (keyChroma > 0.05 && cosSim >= 0.65 && projRatio >= 0.12) {
        const strength = clamp01((cosSim - 0.60) * 2.5);
        const [dr, dg, db] = suppressOklabKeySpill(r, g, b, keyUa, keyUb, strength, 0.65);
        data[pi] = dr;
        data[pi + 1] = dg;
        data[pi + 2] = db;
      }
      if (data[pi + 3] > 0 && data[pi + 3] < 255) semiTransparentEdgePixels += 1;
    }
  }

  const edgeDilatedPixels = dilateRgbEdges(out, edgeDilationPx);
  const residualSpillPct = Number(measureChromaSpillPct(out, keyRgb).toFixed(3));
  const residualHaloPct = Number(measureResidualHaloPct(out, keyRgb).toFixed(3));

  return {
    image: out,
    meta: {
      mode: 'chroma',
      keyColor: keyHex,
      keyColorHex: keyHex,
      transparentPct: Number(((transparentPixels / total) * 100).toFixed(2)),
      softEdgePixels: semiTransparentEdgePixels,
      semiTransparentEdgePixels,
      edgeDilatedPixels,
      residualSpillPct,
      residualHaloPct,
    },
  };
}

/**
 * Exterior border-connected flood-fill matting using perceptual OKLab + normalized RGB distance.
 * Strictly preserves enclosed interior regions matching the key color (e.g. white veil, eyes, bowtie).
 * Computes smooth continuous anti-aliased alpha along the 1–2px exterior frontier with true
 * un-premultiplied de-halo color decontamination and chromatic spill suppression.
 */
export function applyFloodMatte(image, options = {}) {
  const out = cloneImage(image);
  const { width, height, data } = out;
  const keyRgb = resolveKeyRgb(image, options.keyColor);
  const keyHex = rgbToHex(keyRgb[0], keyRgb[1], keyRgb[2]);
  const keyOk = rgbToOklab(keyRgb[0], keyRgb[1], keyRgb[2]);
  const keyChroma = Math.hypot(keyOk[1], keyOk[2]);
  const keyUa = keyChroma > 1e-6 ? keyOk[1] / keyChroma : 0;
  const keyUb = keyChroma > 1e-6 ? keyOk[2] / keyChroma : 0;
  const tInner = normalizeTolerance(options.tolerance, 0.14);
  const featherNorm = normalizeFeather(options.feather, 18);
  const tOuter = tInner + featherNorm;
  const edgeDilationPx = options.edgeDilationPx ?? 3;
  const cleanPockets = Boolean(options.cleanPockets);

  const total = width * height;
  const visited = new Uint8Array(total);
  const srcSnapshot = new Uint8Array(data);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const isMatch = (idx) => {
    const pi = idx * 4;
    if (srcSnapshot[pi + 3] === 0) return true;
    const { dist } = computeKeyColorDistance(
      srcSnapshot[pi],
      srcSnapshot[pi + 1],
      srcSnapshot[pi + 2],
      keyRgb,
      keyOk,
    );
    return dist <= tInner;
  };

  const push = (x, y) => {
    const idx = y * width + x;
    if (visited[idx] || !isMatch(idx)) return;
    visited[idx] = 1;
    queue[tail++] = idx;
  };

  for (let x = 0; x < width; x += 1) {
    push(x, 0);
    push(x, height - 1);
  }
  for (let y = 0; y < height; y += 1) {
    push(0, y);
    push(width - 1, y);
  }

  let transparentPixels = 0;
  while (head < tail) {
    const idx = queue[head++];
    data[idx * 4 + 3] = 0;
    transparentPixels += 1;
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) push(x - 1, y);
    if (x + 1 < width) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y + 1 < height) push(x, y + 1);
  }

  // Optional enclosed flat key-color pocket removal (strictly gated to protect interior art/highlights)
  let cleanedPocketCount = 0;
  let cleanedPocketPixels = 0;
  if (cleanPockets) {
    const pocketTolerance = Math.min(tInner, 24 / 255);
    const maxMeanDist = Math.min(pocketTolerance, Math.max(tInner * 0.55, 12 / 255));
    const maxMeanRgbDist = 14;
    const maxPocketPixels = Math.floor(total * 0.25);
    const seen = new Uint8Array(total);
    const compQueue = new Int32Array(total);
    const distCache = new Float32Array(total);
    distCache.fill(-1);

    const getDist = (idx) => {
      let d = distCache[idx];
      if (d < 0) {
        const pi = idx * 4;
        d = computeKeyColorDistance(
          srcSnapshot[pi],
          srcSnapshot[pi + 1],
          srcSnapshot[pi + 2],
          keyRgb,
          keyOk,
        ).dist;
        distCache[idx] = d;
      }
      return d;
    };

    for (let start = 0; start < total; start += 1) {
      if (visited[start] || seen[start]) continue;
      if (srcSnapshot[start * 4 + 3] < 200) continue;
      if (getDist(start) > pocketTolerance) continue;

      let cHead = 0;
      let cTail = 0;
      seen[start] = 1;
      compQueue[cTail++] = start;
      let sumDist = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumR2 = 0;
      let sumG2 = 0;
      let sumB2 = 0;

      while (cHead < cTail) {
        const idx = compQueue[cHead++];
        const pi = idx * 4;
        const r = srcSnapshot[pi];
        const g = srcSnapshot[pi + 1];
        const b = srcSnapshot[pi + 2];
        sumDist += getDist(idx);
        sumR += r;
        sumG += g;
        sumB += b;
        sumR2 += r * r;
        sumG2 += g * g;
        sumB2 += b * b;

        const x = idx % width;
        const y = (idx - x) / width;
        const tryPush = (nIdx) => {
          if (visited[nIdx] || seen[nIdx]) return;
          if (srcSnapshot[nIdx * 4 + 3] < 200) return;
          if (getDist(nIdx) > pocketTolerance) return;
          seen[nIdx] = 1;
          compQueue[cTail++] = nIdx;
        };
        if (x > 0) tryPush(idx - 1);
        if (x + 1 < width) tryPush(idx + 1);
        if (y > 0) tryPush(idx - width);
        if (y + 1 < height) tryPush(idx + width);
      }

      if (cTail < 6 || cTail > maxPocketPixels) continue;
      const meanDist = sumDist / cTail;
      if (meanDist > maxMeanDist) continue;
      const meanR = sumR / cTail;
      const meanG = sumG / cTail;
      const meanB = sumB / cTail;
      const meanRgbDist = Math.hypot(meanR - keyRgb[0], meanG - keyRgb[1], meanB - keyRgb[2]);
      if (meanRgbDist > maxMeanRgbDist) continue;
      const stdR = Math.sqrt(Math.max(0, sumR2 / cTail - meanR * meanR));
      const stdG = Math.sqrt(Math.max(0, sumG2 / cTail - meanG * meanG));
      const stdB = Math.sqrt(Math.max(0, sumB2 / cTail - meanB * meanB));
      if (Math.max(stdR, stdG, stdB) > 14) continue;

      for (let i = 0; i < cTail; i += 1) {
        const pIdx = compQueue[i];
        visited[pIdx] = 1;
        data[pIdx * 4 + 3] = 0;
      }
      cleanedPocketCount += 1;
      cleanedPocketPixels += cTail;
      transparentPixels += cTail;
    }
  }

  // Smooth continuous AA alpha + true un-premultiplied de-halo along exterior 1-2px frontier (and cleared pockets)
  const frontierDist = buildFrontierMask(visited, width, height, 2);
  const isBgFn = (idx) => visited[idx] === 1;
  let semiTransparentEdgePixels = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      if (visited[idx]) continue;
      const pi = idx * 4;
      const srcA = srcSnapshot[pi + 3];
      if (srcA === 0) {
        transparentPixels += 1;
        continue;
      }
      const fDist = frontierDist[idx];
      if (fDist > 2) {
        if (srcA > 0 && srcA < 255) semiTransparentEdgePixels += 1;
        continue;
      }

      const r = srcSnapshot[pi];
      const g = srcSnapshot[pi + 1];
      const b = srcSnapshot[pi + 2];
      const { dist, ok } = computeKeyColorDistance(r, g, b, keyRgb, keyOk);

      let alphaF = srcA / 255;
      let isSoft = false;
      let interior = null;

      // Soft distance ramp on the exterior 1-2px frontier
      if (featherNorm > 0 && dist <= tOuter) {
        const rampA = clamp01((dist - tInner) / Math.max(tOuter - tInner, 1e-4));
        if (rampA < alphaF) {
          alphaF = rampA;
          isSoft = true;
        }
      }

      // Exact linear AA coverage estimation along the immediate 1px exterior frontier
      if (fDist === 1) {
        interior = sampleLocalInteriorRgb(srcSnapshot, width, height, x, y, dist, keyRgb, keyOk, isBgFn);
        if (interior) {
          const blend = projectBlendAlpha(r, g, b, keyRgb, interior.rgb);
          if (blend && blend.perpDist <= 0.075) {
            const projA = (srcA / 255) * clamp01(blend.alpha);
            if (projA < alphaF) {
              alphaF = projA;
              isSoft = true;
            }
          }
        }
      }

      if (isSoft) {
        const newA = clampByte(alphaF * 255);
        if (newA <= 8) {
          data[pi + 3] = 0;
          visited[idx] = 1;
          transparentPixels += 1;
          continue;
        }
        const effA = newA / 255;
        let [ur, ug, ub] = decontaminateEdgeRgb(r, g, b, keyRgb, effA, interior ? interior.rgb : null);
        if (keyChroma > 0.015) {
          [ur, ug, ub] = suppressOklabKeySpill(ur, ug, ub, keyUa, keyUb, 1.0, 0.50);
        }
        data[pi] = ur;
        data[pi + 1] = ug;
        data[pi + 2] = ub;
        data[pi + 3] = newA;
        if (newA > 0 && newA < 255) semiTransparentEdgePixels += 1;
        continue;
      }

      // Gentle chromatic spill suppression along opaque 2px exterior boundary band
      if (keyChroma > 0.015) {
        const c = Math.hypot(ok[1], ok[2]);
        const proj = ok[1] * keyUa + ok[2] * keyUb;
        const cosSim = c > 1e-6 && proj > 0 ? proj / c : 0;
        if (cosSim >= 0.72 && proj > 0.018) {
          const [dr, dg, db] = suppressOklabKeySpill(r, g, b, keyUa, keyUb, 0.9, 0.72);
          data[pi] = dr;
          data[pi + 1] = dg;
          data[pi + 2] = db;
        }
      }

      if (srcA > 0 && srcA < 255) semiTransparentEdgePixels += 1;
    }
  }

  const edgeDilatedPixels = dilateRgbEdges(out, edgeDilationPx);
  const residualSpillPct = Number(measureChromaSpillPct(out, keyRgb).toFixed(3));
  const residualHaloPct = Number(measureResidualHaloPct(out, keyRgb).toFixed(3));

  return {
    image: out,
    meta: {
      mode: 'flood',
      keyColor: keyHex,
      keyColorHex: keyHex,
      transparentPct: Number(((transparentPixels / total) * 100).toFixed(2)),
      softEdgePixels: semiTransparentEdgePixels,
      semiTransparentEdgePixels,
      edgeDilatedPixels,
      residualSpillPct,
      residualHaloPct,
      cleanedPocketCount,
      cleanedPocketPixels,
    },
  };
}

/**
 * Isolated AI matting via ~/.cache/pilot2d/venv running rembg (`shell: false`).
 */
export function applyAiMatte(image, inputFilePath, tempOutPath, options = {}) {
  const py = getMattingPythonPath();
  if (!fs.existsSync(py)) {
    throw new Pilot2DError(
      `Isolated matting venv not found at "${py}". Run "pilot2d setup matting --yes" to install it without polluting system Python.`,
      2,
      'MATTING_VENV_MISSING',
    );
  }
  const script = [
    'import sys',
    'from pathlib import Path',
    'from rembg import remove',
    'src = Path(sys.argv[1]).read_bytes()',
    'Path(sys.argv[2]).write_bytes(remove(src))',
  ].join('; ');
  runExecFile(py, ['-c', script, path.resolve(inputFilePath), path.resolve(tempOutPath)], {
    timeout: 180_000,
  });
  const matted = decodePng(fs.readFileSync(tempOutPath));
  const edgeDilatedPixels = dilateRgbEdges(matted, options.edgeDilationPx ?? 3);
  const total = matted.width * matted.height;
  let transparent = 0;
  for (let i = 3; i < matted.data.length; i += 4) {
    if (matted.data[i] === 0) transparent += 1;
  }
  const semiTransparentEdgePixels = countSemiTransparentEdgePixels(matted);
  return {
    image: matted,
    meta: {
      mode: 'ai',
      transparentPct: Number(((transparent / total) * 100).toFixed(2)),
      softEdgePixels: semiTransparentEdgePixels,
      semiTransparentEdgePixels,
      edgeDilatedPixels,
    },
  };
}

export function applyMatte(image, mode = 'chroma', options = {}) {
  switch (mode) {
    case 'chroma':
      return applyChromaMatte(image, options);
    case 'flood':
      return applyFloodMatte(image, options);
    case 'ai':
      return applyAiMatte(image, options.inputFilePath, options.tempOutPath, options);
    case 'none': {
      const out = cloneImage(image);
      const total = out.width * out.height;
      let transparent = 0;
      for (let i = 3; i < out.data.length; i += 4) {
        if (out.data[i] === 0) transparent += 1;
      }
      const semiTransparentEdgePixels = countSemiTransparentEdgePixels(out);
      return {
        image: out,
        meta: {
          mode: 'none',
          transparentPct: Number(((transparent / total) * 100).toFixed(2)),
          softEdgePixels: semiTransparentEdgePixels,
          semiTransparentEdgePixels,
        },
      };
    }
    default:
      throw new Pilot2DError(
        `Unknown matte mode "${mode}". Expected: chroma, flood, ai, or none`,
        2,
        'INVALID_MATTE_MODE',
      );
  }
}
