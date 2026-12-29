import { clampByte } from './color.mjs';
import { createImage } from './png.mjs';

/**
 * Exact/fast 2-pass Chamfer/Euclidean distance transform (Felzenszwalb-Huttenlocher 1D squared EDT)
 * returning Float32Array of Euclidean distance from nearest pixel where isInside(i) === false.
 */
function euclideanDistanceInside(mask, width, height) {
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
 * Generate a tangent-space normal map from an RGBA8 sprite using:
 *  - 2-pass exact Euclidean SDF silhouette bevel from alpha (`sdfBevelPx`)
 *  - Scharr luminance micro-relief (`microReliefWeight`)
 *  - Configurable Y convention (`opengl` = +Y up, `directx` = -Y up)
 *  - Neutral (128, 128, 255) outside opaque alpha.
 */
export function generateNormalMap(image, options = {}) {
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

  // Smooth rounded bevel profile from interior Euclidean SDF
  const dist = sdfBevelPx > 0 ? euclideanDistanceInside(mask, width, height) : null;
  const bevelH = new Float32Array(total);
  if (dist) {
    for (let i = 0; i < total; i += 1) {
      if (!mask[i]) continue;
      const t = Math.min(1, dist[i] / sdfBevelPx);
      // Smoothstep dome height for natural 2.5D bevel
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

      // Scharr 3x3 gradient on bevel height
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

      // Scharr 3x3 gradient on luminance micro-relief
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

      // Combine SDF bevel slope and luminance micro-relief slope
      const bevelScale = 3.2;
      const reliefScale = 5.0 * microReliefWeight;
      const nx = -(gxB * bevelScale + gxL * reliefScale);
      // Image Y grows downward; OpenGL normal +Y points upward, DirectX +Y points downward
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
