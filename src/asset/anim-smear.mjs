import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  writeFileContained,
} from '../security/safe-io.mjs';
import { createImage, decodePng, encodePng, setPixel } from '../imaging/png.mjs';
import { parseHexColor } from '../imaging/color.mjs';
import { ALLOWED_SMEAR_DIRECTIONS } from '../schema/anim.mjs';

export const SMEAR_MAX_DIM = 2048;
const ALPHA_THRESHOLD = 8;

function assertSafeOutDir(outDir) {
  assertNoNullByte(outDir, '--out');
  const resolved = path.resolve(outDir);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError('Path containment violation: refusing symlink for --out', 2, 'SYMLINK_ESCAPE');
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError('Output path exists and is not a directory', 2, 'NOT_DIR');
    }
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect --out: ${err.message}`, 2, 'IO_ERROR');
    }
  }
  return resolved;
}

function loadSafePng(filePath, label) {
  assertNoNullByte(filePath, label);
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Pilot2DError(`Input PNG not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label}: ${err.message}`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected PNG file for ${label}`, 2, 'INVALID_INPUT');
  }
  const abs = resolveContainedPath(path.dirname(resolved), path.basename(resolved), {
    mustExist: true,
    rejectSymlinkLeaf: true,
  });
  const img = decodePng(fs.readFileSync(abs));
  if (img.width > SMEAR_MAX_DIM || img.height > SMEAR_MAX_DIM) {
    throw new Pilot2DError(
      `Image for ${label} (${img.width}x${img.height}) exceeds ${SMEAR_MAX_DIM}x${SMEAR_MAX_DIM} limit`,
      2,
      'SMEAR_DIM_LIMIT',
    );
  }
  return img;
}

function assertSmearDimensions(img, label) {
  if (
    !img ||
    !Number.isInteger(img.width) ||
    !Number.isInteger(img.height) ||
    img.width < 1 ||
    img.height < 1 ||
    img.width > SMEAR_MAX_DIM ||
    img.height > SMEAR_MAX_DIM
  ) {
    throw new Pilot2DError(
      `Invalid dimensions for ${label}: must be in [1, ${SMEAR_MAX_DIM}]`,
      2,
      'SMEAR_DIM_LIMIT',
    );
  }
}

export function computeAlphaCentroid(image) {
  const { width, height, data } = image;
  let wx = 0;
  let wy = 0;
  let wSum = 0;
  let opaquePixels = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = data[(y * width + x) * 4 + 3];
      if (a <= ALPHA_THRESHOLD) continue;
      opaquePixels += 1;
      wx += x * a;
      wy += y * a;
      wSum += a;
    }
  }
  if (opaquePixels === 0) {
    return { cx: width / 2, cy: height / 2, opaquePixels: 0 };
  }
  return { cx: wx / wSum, cy: wy / wSum, opaquePixels };
}

function normalizeToCanvas(img, canvasW, canvasH) {
  if (img.width === canvasW && img.height === canvasH) return img;
  const out = createImage(canvasW, canvasH, [0, 0, 0, 0]);
  const ox = Math.floor((canvasW - img.width) / 2);
  const oy = canvasH - img.height; // foot-anchored vertical alignment
  for (let y = 0; y < img.height; y += 1) {
    const dy = oy + y;
    if (dy < 0 || dy >= canvasH) continue;
    for (let x = 0; x < img.width; x += 1) {
      const dx = ox + x;
      if (dx < 0 || dx >= canvasW) continue;
      const si = (y * img.width + x) * 4;
      const di = (dy * canvasW + dx) * 4;
      out.data[di] = img.data[si];
      out.data[di + 1] = img.data[si + 1];
      out.data[di + 2] = img.data[si + 2];
      out.data[di + 3] = img.data[si + 3];
    }
  }
  return out;
}

export function resolveSmearVector({ fromImage, toImage, direction = 'auto' }) {
  if (!ALLOWED_SMEAR_DIRECTIONS.includes(direction)) {
    throw new Pilot2DError(
      `Invalid --direction "${direction}". Expected: ${ALLOWED_SMEAR_DIRECTIONS.join(', ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  if (direction === 'right') return { dx: 1, dy: 0, direction: 'right' };
  if (direction === 'left') return { dx: -1, dy: 0, direction: 'left' };
  if (direction === 'up') return { dx: 0, dy: -1, direction: 'up' };
  if (direction === 'down') return { dx: 0, dy: 1, direction: 'down' };

  const cFrom = computeAlphaCentroid(fromImage);
  const cTo = computeAlphaCentroid(toImage);
  const vx = cTo.cx - cFrom.cx;
  const vy = cTo.cy - cFrom.cy;
  const mag = Math.hypot(vx, vy);
  if (mag < 0.5) {
    return { dx: 1, dy: 0, direction: 'auto' };
  }
  return { dx: vx / mag, dy: vy / mag, direction: 'auto' };
}

function countNonTransparentPixels(image) {
  let count = 0;
  for (let i = 3; i < image.data.length; i += 4) {
    if (image.data[i] > ALPHA_THRESHOLD) count += 1;
  }
  return count;
}

const DEFAULT_MOTION_THRESHOLD = 56;
const HIT_FLASH_ALPHA_THRESHOLD = 160;
const HIT_FLASH_CORE_ALPHA_THRESHOLD = 210;

function imagesByteEqual(a, b) {
  if (a.width !== b.width || a.height !== b.height || a.data.length !== b.data.length) return false;
  for (let i = 0; i < a.data.length; i += 1) {
    if (a.data[i] !== b.data[i]) return false;
  }
  return true;
}

function pixelDelta(aData, bData, idx) {
  return (
    Math.abs(aData[idx] - bData[idx]) +
    Math.abs(aData[idx + 1] - bData[idx + 1]) +
    Math.abs(aData[idx + 2] - bData[idx + 2]) +
    Math.abs(aData[idx + 3] - bData[idx + 3])
  );
}

function computeOpaqueVerticalBounds(image, alphaThreshold = ALPHA_THRESHOLD) {
  const { width, height, data } = image;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (data[rowOff + x * 4 + 3] > alphaThreshold) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minY, maxY, empty: maxY < minY };
}

/**
 * Compute binary motion-delta mask (`delta > motionThreshold`) comparing `curr`
 * against one or two adjacent reference frames, mildly dilated strictly along `-dir`.
 */
function buildMotionMask({ curr, refs, vec, motionThreshold = DEFAULT_MOTION_THRESHOLD }) {
  const { width, height, data: cData } = curr;
  const total = width * height;
  const raw = new Uint8Array(total);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = y * width + x;
      const i = p * 4;
      let maxD = 0;
      for (const ref of refs) {
        const d = pixelDelta(cData, ref.data, i);
        if (d > maxD) maxD = d;
      }
      if (maxD > motionThreshold) {
        raw[p] = 1;
      }
    }
  }

  // Mild dilation (0..2px) strictly along trailing direction `-dir` only
  const dilated = new Uint8Array(raw);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (raw[y * width + x] !== 1) continue;
      if (cData[(y * width + x) * 4 + 3] <= ALPHA_THRESHOLD) continue;
      for (let k = 1; k <= 2; k += 1) {
        const tx = Math.round(x - vec.dx * k);
        const ty = Math.round(y - vec.dy * k);
        if (tx >= 0 && ty >= 0 && tx < width && ty < height) {
          dilated[ty * width + tx] = 1;
        }
      }
    }
  }
  return dilated;
}

/**
 * Synthesize a directional combat motion smear frame from `fromImage` -> `toImage`:
 * - With `prevImage`/`nextImage` (or distinct `fromImage` -> `toImage`), restricts streaks
 *   and tapered arc tint STRICTLY to motion-delta pixels (`delta > motionThreshold`),
 *   keeping static boots, legs, torso, hat, and cape verbatim and razor-sharp with ZERO halo.
 * - Without any reference delta (standalone single-frame), emits a strictly one-sided
 *   trailing streak behind `-dir` only, zero glow ahead of `+dir`, and zero glow in the
 *   bottom 15% grounded boot band.
 */
export function synthesizeSmearImage({
  fromImage,
  toImage,
  prevImage = null,
  nextImage = null,
  direction = 'auto',
  streakPx = 18,
  trailAlpha = 0.55,
  arcTint = '#FFF3D6',
  motionThreshold = DEFAULT_MOTION_THRESHOLD,
}) {
  assertSmearDimensions(fromImage, 'fromImage');
  assertSmearDimensions(toImage, 'toImage');
  if (prevImage !== null) assertSmearDimensions(prevImage, 'prevImage');
  if (nextImage !== null) assertSmearDimensions(nextImage, 'nextImage');
  if (!Number.isFinite(streakPx) || streakPx < 1 || streakPx > 128) {
    throw new Pilot2DError('--streak-px must be in [4, 64] (runtime cap 128)', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(trailAlpha) || trailAlpha < 0.05 || trailAlpha > 1) {
    throw new Pilot2DError('--trail-alpha must be in [0.1, 0.95]', 2, 'USAGE_ERROR');
  }
  let tintRgb;
  try {
    tintRgb = parseHexColor(arcTint);
  } catch {
    throw new Pilot2DError(`Invalid --arc-tint "${arcTint}": expected #RRGGBB`, 2, 'USAGE_ERROR');
  }

  const canvasW = Math.max(
    fromImage.width,
    toImage.width,
    prevImage ? prevImage.width : 0,
    nextImage ? nextImage.width : 0,
  );
  const canvasH = Math.max(
    fromImage.height,
    toImage.height,
    prevImage ? prevImage.height : 0,
    nextImage ? nextImage.height : 0,
  );
  const aImg = normalizeToCanvas(fromImage, canvasW, canvasH);
  const bImg = normalizeToCanvas(toImage, canvasW, canvasH);
  const refPrev = prevImage ? normalizeToCanvas(prevImage, canvasW, canvasH) : null;
  const refNext = nextImage ? normalizeToCanvas(nextImage, canvasW, canvasH) : null;

  const vec = resolveSmearVector({ fromImage: aImg, toImage: bImg, direction });
  const out = createImage(canvasW, canvasH, [0, 0, 0, 0]);
  const taps = Math.max(4, Math.min(32, Math.round(streakPx)));

  // Build delta references: explicit prev/next always activate delta mode;
  // otherwise distinct from/to frames also activate delta masking against `fromImage`.
  const explicitRefs = [];
  if (refPrev) explicitRefs.push(refPrev);
  if (refNext) explicitRefs.push(refNext);
  const useDeltaMask = explicitRefs.length > 0 || !imagesByteEqual(aImg, bImg);
  const refs = explicitRefs.length > 0 ? explicitRefs : [aImg];

  let motionMask = null;
  let bootBandY = canvasH;
  if (useDeltaMask) {
    motionMask = buildMotionMask({ curr: bImg, refs, vec, motionThreshold });
  } else {
    const vb = computeOpaqueVerticalBounds(bImg, ALPHA_THRESHOLD);
    if (!vb.empty) {
      const h = vb.maxY - vb.minY + 1;
      bootBandY = vb.maxY - Math.floor(h * 0.15);
    }
  }

  // 1. Tapered one-sided directional streak strictly behind `-dir` (back-to-front per pixel).
  //    In delta mode, rays stop upon hitting opaque static foreground (`motionMask === 0 && alpha >= 160`)
  //    so streaks never bleed past/through the static body onto the opposite side.
  for (let y = 0; y < canvasH; y += 1) {
    if (!useDeltaMask && y >= bootBandY) continue;
    for (let x = 0; x < canvasW; x += 1) {
      const p = y * canvasW + x;
      const si = p * 4;
      const sa = bImg.data[si + 3];
      if (sa <= ALPHA_THRESHOLD) continue;
      if (useDeltaMask && motionMask[p] === 0) continue;

      let maxValidStep = taps;
      if (useDeltaMask) {
        // March near-to-far and stop at first opaque static body pixel or canvas boundary
        let blocked = false;
        for (let step = 1; step <= taps; step += 1) {
          const dist = (step / taps) * streakPx;
          const tx = Math.round(x - vec.dx * dist);
          const ty = Math.round(y - vec.dy * dist);
          if (tx < 0 || ty < 0 || tx >= canvasW || ty >= canvasH) {
            maxValidStep = step - 1;
            blocked = true;
            break;
          }
          const tp = ty * canvasW + tx;
          if (motionMask[tp] === 0 && bImg.data[tp * 4 + 3] >= 160) {
            maxValidStep = step - 1;
            blocked = true;
            break;
          }
        }
        if (blocked && maxValidStep < 1) continue;
      }

      for (let step = maxValidStep; step >= 1; step -= 1) {
        const dist = (step / taps) * streakPx;
        const norm = dist / streakPx;
        const decay = trailAlpha * Math.exp(-2.6 * norm);
        const tx = Math.round(x - vec.dx * dist);
        const ty = Math.round(y - vec.dy * dist);
        if (tx < 0 || ty < 0 || tx >= canvasW || ty >= canvasH) continue;
        if (!useDeltaMask && ty >= bootBandY) continue;
        const tp = ty * canvasW + tx;
        if (useDeltaMask && motionMask[tp] === 0 && bImg.data[tp * 4 + 3] > ALPHA_THRESHOLD) continue;
        const outA = Math.round(sa * decay * 0.5);
        if (outA <= 0) continue;
        const r = Math.round(bImg.data[si] * (1 - (0.4 + 0.55 * norm)) + tintRgb[0] * (0.4 + 0.55 * norm));
        const g = Math.round(bImg.data[si + 1] * (1 - (0.4 + 0.55 * norm)) + tintRgb[1] * (0.4 + 0.55 * norm));
        const b = Math.round(bImg.data[si + 2] * (1 - (0.4 + 0.55 * norm)) + tintRgb[2] * (0.4 + 0.55 * norm));
        setPixel(out, tx, ty, r, g, b, outA);
      }
    }
  }

  // 3. Composite target pose B verbatim & razor-sharp on top (zero halo on static parts)
  for (let y = 0; y < canvasH; y += 1) {
    for (let x = 0; x < canvasW; x += 1) {
      const si = (y * canvasW + x) * 4;
      const sa = bImg.data[si + 3];
      if (sa === 0) continue;
      // Copy static/opaque target pixels directly so static body is byte-exact verbatim
      out.data[si] = bImg.data[si];
      out.data[si + 1] = bImg.data[si + 1];
      out.data[si + 2] = bImg.data[si + 2];
      out.data[si + 3] = sa;
    }
  }

  return {
    image: out,
    vector: {
      dx: Number(vec.dx.toFixed(4)),
      dy: Number(vec.dy.toFixed(4)),
    },
    direction: vec.direction,
    deltaMasked: useDeltaMask,
    opaquePixels: countNonTransparentPixels(out),
  };
}

/**
 * Synthesize a crisp zero-ghosting in-between frame bridging pose A -> pose B:
 * - Static / low-delta body pixels (`delta <= motionThreshold`) are copied 100% verbatim
 *   and opaque from `toImage` (zero two-head double-exposure ghosting!).
 * - Tapered directional motion-trail bridging is applied strictly to high-delta moving pixels.
 */
export function synthesizeInbetweenImage({
  fromImage,
  toImage,
  ghostAlpha = 0.45,
  direction = 'auto',
  motionThreshold = DEFAULT_MOTION_THRESHOLD,
  streakPx = 12,
}) {
  assertSmearDimensions(fromImage, 'fromImage');
  assertSmearDimensions(toImage, 'toImage');
  const canvasW = Math.max(fromImage.width, toImage.width);
  const canvasH = Math.max(fromImage.height, toImage.height);
  const aImg = normalizeToCanvas(fromImage, canvasW, canvasH);
  const bImg = normalizeToCanvas(toImage, canvasW, canvasH);
  const vec = resolveSmearVector({ fromImage: aImg, toImage: bImg, direction });
  const out = createImage(canvasW, canvasH, [0, 0, 0, 0]);
  const bridgeAlpha = Math.max(0.1, Math.min(0.65, ghostAlpha * 0.72));
  const taps = Math.max(3, Math.min(16, Math.round(streakPx)));

  // 1. Directional tapered trail strictly from high-delta moving pixels in `bImg` along `-vec`
  for (let step = taps; step >= 1; step -= 1) {
    const dist = (step / taps) * streakPx;
    const norm = dist / streakPx;
    const decay = bridgeAlpha * Math.exp(-2.4 * norm);
    const ox = -vec.dx * dist;
    const oy = -vec.dy * dist;
    for (let y = 0; y < canvasH; y += 1) {
      for (let x = 0; x < canvasW; x += 1) {
        const si = (y * canvasW + x) * 4;
        const ba = bImg.data[si + 3];
        if (ba <= ALPHA_THRESHOLD) continue;
        if (pixelDelta(aImg.data, bImg.data, si) <= motionThreshold) continue;
        const tx = Math.round(x + ox);
        const ty = Math.round(y + oy);
        if (tx < 0 || ty < 0 || tx >= canvasW || ty >= canvasH) continue;
        const outA = Math.round(ba * decay * 0.5);
        if (outA <= 0) continue;
        setPixel(out, tx, ty, bImg.data[si], bImg.data[si + 1], bImg.data[si + 2], outA);
      }
    }
  }

  // 2. Copy all `toImage` pixels verbatim & 100% crisp on top (zero faded ghosting)
  for (let i = 0; i < bImg.data.length; i += 4) {
    const ba = bImg.data[i + 3];
    if (ba === 0) continue;
    out.data[i] = bImg.data[i];
    out.data[i + 1] = bImg.data[i + 1];
    out.data[i + 2] = bImg.data[i + 2];
    out.data[i + 3] = ba;
  }

  return {
    image: out,
    opaquePixels: countNonTransparentPixels(out),
  };
}

/**
 * Synthesize a crisp body-only solid hit-flash silhouette:
 * - Alpha-thresholds solid opaque silhouette (`alpha >= 160` -> pure crisp flash color with `alpha = 255`;
 *   soft glow `alpha < 160` -> `alpha = 0`, zero muddy gray semi-transparent fog blobs).
 * - When `prevImage` is supplied (or `excludeVfx: true`), excludes detached low-opacity/pure-motion
 *   VFX trails outside core body connectivity so slash arcs don't turn into giant white smear blobs.
 */
export function synthesizeHitFlashImage(
  image,
  {
    prevImage = null,
    flashColor = [255, 255, 255],
    alphaThreshold = HIT_FLASH_ALPHA_THRESHOLD,
    coreAlphaThreshold = HIT_FLASH_CORE_ALPHA_THRESHOLD,
    excludeVfx = false,
  } = {},
) {
  assertSmearDimensions(image, 'image');
  if (prevImage !== null) assertSmearDimensions(prevImage, 'prevImage');
  const { width, height, data } = image;
  const out = createImage(width, height, [0, 0, 0, 0]);
  const total = width * height;
  const solidMask = new Uint8Array(total);
  for (let p = 0; p < total; p += 1) {
    if (data[p * 4 + 3] >= alphaThreshold) {
      solidMask[p] = 1;
    }
  }

  // Optional connected-component VFX exclusion (removes detached low-alpha motion/slash trails)
  let keepMask = solidMask;
  if (prevImage !== null || excludeVfx) {
    const ref = prevImage ? normalizeToCanvas(prevImage, width, height) : null;
    const visited = new Uint8Array(total);
    const filtered = new Uint8Array(total);
    const queue = new Int32Array(total);
    const components = [];

    for (let p = 0; p < total; p += 1) {
      if (solidMask[p] === 0 || visited[p] === 1) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = p;
      visited[p] = 1;
      let size = 0;
      let coreCount = 0;
      let overlapPrevCore = 0;
      const pixels = [];
      while (head < tail) {
        const cur = queue[head++];
        pixels.push(cur);
        size += 1;
        const a = data[cur * 4 + 3];
        if (a >= coreAlphaThreshold) {
          coreCount += 1;
          if (ref && ref.data[cur * 4 + 3] >= coreAlphaThreshold) {
            overlapPrevCore += 1;
          }
        }
        const cx = cur % width;
        const cy = (cur - cx) / width;
        if (cx > 0 && solidMask[cur - 1] && !visited[cur - 1]) {
          visited[cur - 1] = 1;
          queue[tail++] = cur - 1;
        }
        if (cx + 1 < width && solidMask[cur + 1] && !visited[cur + 1]) {
          visited[cur + 1] = 1;
          queue[tail++] = cur + 1;
        }
        if (cy > 0 && solidMask[cur - width] && !visited[cur - width]) {
          visited[cur - width] = 1;
          queue[tail++] = cur - width;
        }
        if (cy + 1 < height && solidMask[cur + width] && !visited[cur + width]) {
          visited[cur + width] = 1;
          queue[tail++] = cur + width;
        }
      }
      components.push({ pixels, size, coreCount, overlapPrevCore });
    }

    if (components.length > 0) {
      let maxCompSize = 0;
      for (const c of components) {
        if (c.size > maxCompSize) maxCompSize = c.size;
      }
      for (const c of components) {
        const coreRatio = c.coreCount / Math.max(1, c.size);
        const keep = ref
          ? (c.overlapPrevCore > 0 || (c.size === maxCompSize && coreRatio >= 0.5))
          : (c.size === maxCompSize || (coreRatio >= 0.75 && c.size >= maxCompSize * 0.15));
        if (!keep) continue;
        for (const p of c.pixels) {
          // If a pixel is pure newly-appeared semi-solid VFX (< coreAlphaThreshold) without prev core overlap, drop it
          if (ref && data[p * 4 + 3] < coreAlphaThreshold && ref.data[p * 4 + 3] < alphaThreshold) {
            continue;
          }
          filtered[p] = 1;
        }
      }
      keepMask = filtered;
    }
  }

  let opaquePixels = 0;
  const [fr, fg, fb] = flashColor;
  for (let p = 0; p < total; p += 1) {
    if (keepMask[p] === 0) continue;
    const i = p * 4;
    out.data[i] = fr;
    out.data[i + 1] = fg;
    out.data[i + 2] = fb;
    out.data[i + 3] = 255;
    opaquePixels += 1;
  }
  return { image: out, opaquePixels };
}

/**
 * CLI backend for `pilot2d anim smear`.
 */
export function buildSmearArtifacts({
  fromPath,
  toPath,
  outDir,
  direction = 'auto',
  streakPx = 18,
  trailAlpha = 0.55,
  arcTint = '#FFF3D6',
  emitInbetween = false,
  emitHitFlash = false,
}) {
  if (!ALLOWED_SMEAR_DIRECTIONS.includes(direction)) {
    throw new Pilot2DError(
      `Invalid --direction "${direction}". Expected: ${ALLOWED_SMEAR_DIRECTIONS.join(', ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  if (!Number.isInteger(streakPx) || streakPx < 4 || streakPx > 64) {
    throw new Pilot2DError('--streak-px must be an integer in [4, 64]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(trailAlpha) || trailAlpha < 0.1 || trailAlpha > 0.95) {
    throw new Pilot2DError('--trail-alpha must be a number in [0.1, 0.95]', 2, 'USAGE_ERROR');
  }
  try {
    parseHexColor(arcTint);
  } catch {
    throw new Pilot2DError(`Invalid --arc-tint "${arcTint}": expected #RRGGBB`, 2, 'USAGE_ERROR');
  }

  const resolvedOut = assertSafeOutDir(outDir);
  const fromImage = loadSafePng(fromPath, '--from');
  const toImage = loadSafePng(toPath, '--to');

  const smearFile = 'smear.png';
  const inbetweenFile = emitInbetween ? 'inbetween.png' : null;
  const hitFlashFile = emitHitFlash ? 'hit-flash.png' : null;

  // Pre-validate every output target inside outDir before any writes
  resolveContainedPath(resolvedOut, smearFile, { mustExist: false, rejectSymlinkLeaf: true });
  if (inbetweenFile) {
    resolveContainedPath(resolvedOut, inbetweenFile, { mustExist: false, rejectSymlinkLeaf: true });
  }
  if (hitFlashFile) {
    resolveContainedPath(resolvedOut, hitFlashFile, { mustExist: false, rejectSymlinkLeaf: true });
  }

  const smearRes = synthesizeSmearImage({
    fromImage,
    toImage,
    direction,
    streakPx,
    trailAlpha,
    arcTint,
  });
  const inbetweenRes = emitInbetween
    ? synthesizeInbetweenImage({ fromImage, toImage })
    : null;
  const hitFlashRes = emitHitFlash
    ? synthesizeHitFlashImage(toImage)
    : null;

  ensureDir(resolvedOut);
  writeFileContained(resolvedOut, smearFile, encodePng(smearRes.image));
  if (inbetweenFile && inbetweenRes) {
    writeFileContained(resolvedOut, inbetweenFile, encodePng(inbetweenRes.image));
  }
  if (hitFlashFile && hitFlashRes) {
    writeFileContained(resolvedOut, hitFlashFile, encodePng(hitFlashRes.image));
  }

  const outputs = {
    smear: smearFile,
    ...(inbetweenFile ? { inbetween: inbetweenFile } : {}),
    ...(hitFlashFile ? { hitFlash: hitFlashFile } : {}),
  };

  return {
    ok: true,
    exitCode: 0,
    report: {
      ok: true,
      direction: smearRes.direction,
      vector: smearRes.vector,
      streakPx,
      trailAlpha,
      arcTint: arcTint.toUpperCase(),
      size: [smearRes.image.width, smearRes.image.height],
      outputs,
      metrics: {
        smearOpaquePixels: smearRes.opaquePixels,
        ...(inbetweenRes ? { inbetweenOpaquePixels: inbetweenRes.opaquePixels } : {}),
        ...(hitFlashRes ? { hitFlashOpaquePixels: hitFlashRes.opaquePixels } : {}),
      },
    },
    paths: {
      smear: path.join(resolvedOut, smearFile),
      ...(inbetweenFile ? { inbetween: path.join(resolvedOut, inbetweenFile) } : {}),
      ...(hitFlashFile ? { hitFlash: path.join(resolvedOut, hitFlashFile) } : {}),
    },
  };
}
