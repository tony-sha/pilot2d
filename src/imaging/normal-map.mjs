import { clampByte } from './color.mjs';
import { createImage } from './png.mjs';

export const NORMAL_MAP_MIN_Z = 0.56;
export const DEFAULT_NORMAL_VOLUME = 0.65;
export const DEFAULT_NORMAL_DETAIL = 0.35;
export const DEFAULT_NORMAL_STRENGTH = 2.2;
export const DEFAULT_NORMAL_BEVEL_PX = 24;

/**
 * Exact 2-pass Euclidean Distance Transform (Felzenszwalb-Huttenlocher 1D squared EDT, O(W*H))
 * returning Float32Array of Euclidean distance from nearest pixel where mask[i] === 0.
 */
export function euclideanDistanceInside(mask, width, height) {
  const INF = 1e20;
  const f = new Float64Array(Math.max(width, height));
  const d = new Float64Array(Math.max(width, height));
  const v = new Int32Array(Math.max(width, height));
  const z = new Float64Array(Math.max(width, height) + 1);
  const grid = new Float32Array(width * height);

  for (let i = 0; i < width * height; i += 1) {
    grid[i] = mask[i] ? INF : 0;
  }

  const edt1d = (len) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < len; q += 1) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k -= 1;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k += 1;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q += 1) {
      while (z[k + 1] < q) k += 1;
      const dx = q - v[k];
      d[q] = dx * dx + f[v[k]];
    }
  };

  // Pass 1: columns
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      f[y] = grid[y * width + x];
    }
    edt1d(height);
    for (let y = 0; y < height; y += 1) {
      grid[y * width + x] = d[y];
    }
  }

  // Pass 2: rows
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      f[x] = grid[row + x];
    }
    edt1d(width);
    for (let x = 0; x < width; x += 1) {
      grid[row + x] = Math.sqrt(d[x]);
    }
  }

  return grid;
}

/**
 * Compute quality metrics from an encoded RGBA8 tangent-space normal map
 * paired with its source sprite alpha mask.
 */
export function analyzeNormalMap(normalImage, sourceImage) {
  const { width, height, data } = normalImage;
  const srcData = sourceImage?.data ?? null;
  const total = width * height;
  let insidePixels = 0;
  let transparentPixels = 0;
  let transparentNeutralCount = 0;
  let unitNormalCount = 0;
  let nonFlatCount = 0;
  let minZ = 1.0;
  let sumZ = 0;

  for (let i = 0; i < total; i += 1) {
    const pi = i * 4;
    const srcAlpha = srcData ? srcData[pi + 3] : data[pi + 3];
    const r = data[pi];
    const g = data[pi + 1];
    const b = data[pi + 2];

    const nx = (r / 255) * 2 - 1;
    const ny = (g / 255) * 2 - 1;
    const nz = (b / 255) * 2 - 1;
    const len = Math.hypot(nx, ny, nz);

    // 8-bit quantization introduces <= ~0.0068 vector length error; 0.025 catches any broken normal.
    if (Math.abs(len - 1.0) <= 0.025) {
      unitNormalCount += 1;
    }

    if (srcAlpha === 0) {
      transparentPixels += 1;
      if (r === 128 && g === 128 && b === 255) {
        transparentNeutralCount += 1;
      }
    } else if (srcAlpha >= 16) {
      insidePixels += 1;
      if (nz < minZ) minZ = nz;
      sumZ += nz;
      if (Math.abs(r - 128) > 3 || Math.abs(g - 128) > 3) {
        nonFlatCount += 1;
      }
    }
  }

  return {
    width,
    height,
    insidePixels,
    transparentPixels,
    minZ: insidePixels > 0 ? Number(minZ.toFixed(4)) : 1.0,
    meanZ: insidePixels > 0 ? Number((sumZ / insidePixels).toFixed(4)) : 1.0,
    unitNormalPct: total > 0 ? Number(((unitNormalCount / total) * 100).toFixed(2)) : 100,
    transparentNeutralPct:
      transparentPixels > 0
        ? Number(((transparentNeutralCount / transparentPixels) * 100).toFixed(2))
        : 100,
    nonFlatPct: insidePixels > 0 ? Number(((nonFlatCount / insidePixels) * 100).toFixed(2)) : 0,
  };
}

/**
 * Clamp slope (gx, gy) and build exact unit-length normal (nx, ny, nz) with nz >= minZ.
 */
function normalizeWithMinZ(rawNx, rawNy, minZ = NORMAL_MAP_MIN_Z) {
  let nx = Number.isFinite(rawNx) ? rawNx : 0;
  let ny = Number.isFinite(rawNy) ? rawNy : 0;
  const maxTanLen = Math.sqrt(Math.max(0, 1 - minZ * minZ)) / minZ;
  const tanLen = Math.hypot(nx, ny);
  if (tanLen > maxTanLen && tanLen > 0) {
    const scale = maxTanLen / tanLen;
    nx *= scale;
    ny *= scale;
  }
  const nz = 1.0;
  const invLen = 1 / Math.hypot(nx, ny, nz);
  return [nx * invLen, ny * invLen, nz * invLen];
}

/**
 * Generate a P8 volume + interior-clamped micro-relief tangent-space normal map.
 * - Uses Felzenszwalb-Huttenlocher exact Euclidean Distance Transform with spherical dome profile:
 *   h_vol(d) = sqrt(1 - (1 - min(d / R, 1))^2)
 * - Uses interior-clamped 3x3 Sobel gradients on premultiplied interior luminance
 *   so silhouette edges never inject black/white halo spikes.
 * - Encodes neutral RGB(128, 128, 255) everywhere alpha < 16 while preserving exact source alpha.
 */
export function generateVolumeNormalMap(image, options = {}) {
  const { width, height, data } = image;
  const volume = Number.isFinite(options.volume) ? Math.max(0, Math.min(2, options.volume)) : DEFAULT_NORMAL_VOLUME;
  const detail = Number.isFinite(options.detail) ? Math.max(0, Math.min(2, options.detail)) : DEFAULT_NORMAL_DETAIL;
  const strength = Number.isFinite(options.strength)
    ? Math.max(0.1, Math.min(8.0, options.strength))
    : DEFAULT_NORMAL_STRENGTH;
  const bevelPx = Number.isFinite(options.bevelPx)
    ? Math.max(2, Math.min(128, Math.round(options.bevelPx)))
    : DEFAULT_NORMAL_BEVEL_PX;
  const invertY = Boolean(options.invertY ?? options.convention === 'directx');
  const preserveAlpha = options.preserveAlpha !== undefined ? Boolean(options.preserveAlpha) : true;
  const minZClamp = Number.isFinite(options.minZ)
    ? Math.max(0.56, Math.min(0.99, options.minZ))
    : NORMAL_MAP_MIN_Z;

  const total = width * height;
  const mask = new Uint8Array(total);
  const luma = new Float32Array(total);
  let hasTransparent = false;

  for (let i = 0; i < total; i += 1) {
    const pi = i * 4;
    const a = data[pi + 3];
    if (a < 16) {
      mask[i] = 0;
      luma[i] = 0;
      hasTransparent = true;
    } else {
      mask[i] = 1;
      const af = a / 255;
      // Premultiplied interior luminance
      luma[i] = ((0.2126 * data[pi] + 0.7152 * data[pi + 1] + 0.0722 * data[pi + 2]) / 255) * af;
    }
  }

  // Exact Euclidean distance transform from transparent exterior inward
  const dist = volume > 0 && hasTransparent ? euclideanDistanceInside(mask, width, height) : null;
  const volH = new Float32Array(total);
  if (dist) {
    const invR = 1 / bevelPx;
    for (let i = 0; i < total; i += 1) {
      if (!mask[i]) continue;
      const t = Math.min(1, dist[i] * invR);
      const u = 1 - t;
      // Spherical dome profile: sqrt(1 - (1 - min(d/R, 1))^2)
      volH[i] = Math.sqrt(Math.max(0, 1 - u * u));
    }
  }

  const out = createImage(width, height, [128, 128, 255, preserveAlpha ? 0 : 255]);

  const sampleClampedInteriorLuma = (x, y, centerLuma) => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    const idx = cy * width + cx;
    return mask[idx] ? luma[idx] : centerLuma;
  };

  const sampleVol = (x, y) => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    return volH[cy * width + cx];
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      const pi = idx * 4;
      const srcA = data[pi + 3];

      if (srcA < 16) {
        out.data[pi] = 128;
        out.data[pi + 1] = 128;
        out.data[pi + 2] = 255;
        out.data[pi + 3] = preserveAlpha ? srcA : 255;
        continue;
      }

      // Volume dome gradient via 3x3 Sobel
      let gxV = 0;
      let gyV = 0;
      if (dist) {
        const v00 = sampleVol(x - 1, y - 1);
        const v10 = sampleVol(x, y - 1);
        const v20 = sampleVol(x + 1, y - 1);
        const v01 = sampleVol(x - 1, y);
        const v21 = sampleVol(x + 1, y);
        const v02 = sampleVol(x - 1, y + 1);
        const v12 = sampleVol(x, y + 1);
        const v22 = sampleVol(x + 1, y + 1);
        gxV = ((v20 + 2 * v21 + v22) - (v00 + 2 * v01 + v02)) / 8;
        gyV = ((v02 + 2 * v12 + v22) - (v00 + 2 * v10 + v20)) / 8;
      }

      // Interior-clamped 3x3 Sobel on premultiplied luminance
      let gxL = 0;
      let gyL = 0;
      if (detail > 0) {
        const cL = luma[idx];
        const l00 = sampleClampedInteriorLuma(x - 1, y - 1, cL);
        const l10 = sampleClampedInteriorLuma(x, y - 1, cL);
        const l20 = sampleClampedInteriorLuma(x + 1, y - 1, cL);
        const l01 = sampleClampedInteriorLuma(x - 1, y, cL);
        const l21 = sampleClampedInteriorLuma(x + 1, y, cL);
        const l02 = sampleClampedInteriorLuma(x - 1, y + 1, cL);
        const l12 = sampleClampedInteriorLuma(x, y + 1, cL);
        const l22 = sampleClampedInteriorLuma(x + 1, y + 1, cL);
        gxL = ((l20 + 2 * l21 + l22) - (l00 + 2 * l01 + l02)) / 8;
        gyL = ((l02 + 2 * l12 + l22) - (l00 + 2 * l10 + l20)) / 8;
      }

      const gx = (gxV * volume * bevelPx * 0.14 + gxL * detail * 2.2) * strength;
      const gy = (gyV * volume * bevelPx * 0.14 + gyL * detail * 2.2) * strength;

      // OpenGL (+Y up): top edge (gy > 0) points up (+Y => G > 128).
      // Quantize OpenGL G first so DirectX invertY satisfies g_gl + g_dx === 255 on every opaque pixel.
      const [nx, ny, nz] = normalizeWithMinZ(-gx, gy, minZClamp);
      const gGl = clampByte(Math.round((ny * 0.5 + 0.5) * 255));

      out.data[pi] = clampByte(Math.round((nx * 0.5 + 0.5) * 255));
      out.data[pi + 1] = invertY ? 255 - gGl : gGl;
      out.data[pi + 2] = clampByte(Math.round((nz * 0.5 + 0.5) * 255));
      out.data[pi + 3] = preserveAlpha ? srcA : 255;
    }
  }

  const metrics = analyzeNormalMap(out, image);

  return {
    image: out,
    meta: {
      profile: 'dome',
      convention: invertY ? 'directx' : 'opengl',
      volume,
      detail,
      strength,
      bevelPx,
      invertY,
      preserveAlpha,
      ...metrics,
    },
  };
}

/**
 * Generate a tangent-space normal map from an RGBA8 sprite.
 * Preserves full backwards compatibility with legacy callers (`convention`, `sdfBevelPx`,
 * `microReliefWeight`) while supporting P8 dome options via `profile: 'dome'`.
 */
export function generateNormalMap(image, options = {}) {
  if (
    options.profile === 'dome' ||
    options.volume !== undefined ||
    options.detail !== undefined ||
    options.bevelPx !== undefined ||
    options.invertY !== undefined
  ) {
    return generateVolumeNormalMap(image, options);
  }

  const { width, height, data } = image;
  const convention = options.convention ?? 'opengl';
  const sdfBevelPx = Math.max(0, options.sdfBevelPx ?? 6);
  const microReliefWeight = Math.max(0, Math.min(1, options.microReliefWeight ?? 0.35));
  const ySign = convention === 'directx' ? -1 : 1;

  const total = width * height;
  const mask = new Uint8Array(total);
  const luma = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const pi = i * 4;
    const a = data[pi + 3];
    mask[i] = a >= 128 ? 1 : 0;
    luma[i] = (0.2126 * data[pi] + 0.7152 * data[pi + 1] + 0.0722 * data[pi + 2]) / 255;
  }

  const dist = sdfBevelPx > 0 ? euclideanDistanceInside(mask, width, height) : null;
  const bevelH = new Float32Array(total);
  if (dist) {
    for (let i = 0; i < total; i += 1) {
      if (!mask[i]) continue;
      const t = Math.min(1, dist[i] / sdfBevelPx);
      bevelH[i] = Math.sin(t * Math.PI * 0.5);
    }
  }

  const out = createImage(width, height, [128, 128, 255, 255]);
  const sampleH = (arr, x, y) => {
    const cx = x < 0 ? 0 : x >= width ? width - 1 : x;
    const cy = y < 0 ? 0 : y >= height ? height - 1 : y;
    return arr[cy * width + cx];
  };

  let nonFlatCount = 0;
  let insideCount = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      if (data[idx * 4 + 3] < 16) {
        continue; // Keep neutral (128, 128, 255, 255) outside sprite
      }
      insideCount += 1;

      let gxB = 0;
      let gyB = 0;
      if (dist) {
        gxB =
          (3 * sampleH(bevelH, x + 1, y - 1) +
            10 * sampleH(bevelH, x + 1, y) +
            3 * sampleH(bevelH, x + 1, y + 1)) -
          (3 * sampleH(bevelH, x - 1, y - 1) +
            10 * sampleH(bevelH, x - 1, y) +
            3 * sampleH(bevelH, x - 1, y + 1));
        gyB =
          (3 * sampleH(bevelH, x - 1, y + 1) +
            10 * sampleH(bevelH, x, y + 1) +
            3 * sampleH(bevelH, x + 1, y + 1)) -
          (3 * sampleH(bevelH, x - 1, y - 1) +
            10 * sampleH(bevelH, x, y - 1) +
            3 * sampleH(bevelH, x + 1, y - 1));
        gxB /= 32;
        gyB /= 32;
      }

      const gxL =
        ((3 * sampleH(luma, x + 1, y - 1) +
          10 * sampleH(luma, x + 1, y) +
          3 * sampleH(luma, x + 1, y + 1)) -
          (3 * sampleH(luma, x - 1, y - 1) +
            10 * sampleH(luma, x - 1, y) +
            3 * sampleH(luma, x - 1, y + 1))) /
        32;
      const gyL =
        ((3 * sampleH(luma, x - 1, y + 1) +
          10 * sampleH(luma, x, y + 1) +
          3 * sampleH(luma, x + 1, y + 1)) -
          (3 * sampleH(luma, x - 1, y - 1) +
            10 * sampleH(luma, x, y - 1) +
            3 * sampleH(luma, x + 1, y - 1))) /
        32;

      const bevelScale = 3.2;
      const reliefScale = 5.0 * microReliefWeight;
      const nx = -(gxB * bevelScale + gxL * reliefScale);
      const ny = -(gyB * bevelScale + gyL * reliefScale) * -ySign;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);

      const nr = clampByte((nx * invLen * 0.5 + 0.5) * 255);
      const ng = clampByte((ny * invLen * 0.5 + 0.5) * 255);
      const nb = clampByte((nz * invLen * 0.5 + 0.5) * 255);

      const pi = idx * 4;
      out.data[pi] = nr;
      out.data[pi + 1] = ng;
      out.data[pi + 2] = nb;
      out.data[pi + 3] = 255;

      if (Math.abs(nr - 128) > 3 || Math.abs(ng - 128) > 3) {
        nonFlatCount += 1;
      }
    }
  }

  return {
    image: out,
    meta: {
      convention,
      sdfBevelPx,
      microReliefWeight,
      insidePixels: insideCount,
      nonFlatPct: insideCount > 0 ? Number(((nonFlatCount / insideCount) * 100).toFixed(2)) : 0,
    },
  };
}
