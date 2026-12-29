import { Pilot2DError } from '../security/safe-io.mjs';
import { PNG_MAX_PIXELS } from '../imaging/png.mjs';

export const MASK_MAX_PIXELS = PNG_MAX_PIXELS;

function assertValidDimensions(width, height, maxPixels = MASK_MAX_PIXELS) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Pilot2DError(
      `Invalid mask dimensions: ${width}x${height} (expected positive integers)`,
      2,
      'INVALID_DIMENSIONS',
    );
  }
  if (width * height > maxPixels) {
    throw new Pilot2DError(
      `Mask pixel count ${width * height} exceeds cap of ${maxPixels}`,
      2,
      'PNG_BOMB_LIMIT',
    );
  }
}

function boxBlurHorizontal(src, dst, width, height, radius) {
  const win = 2 * radius + 1;
  const inv = 1 / win;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let dx = -radius; dx <= radius; dx += 1) {
      const cx = dx < 0 ? 0 : dx >= width ? width - 1 : dx;
      sum += src[row + cx];
    }
    for (let x = 0; x < width; x += 1) {
      dst[row + x] = sum * inv;
      const outX = x - radius;
      const inX = x + radius + 1;
      const cOut = outX < 0 ? 0 : outX >= width ? width - 1 : outX;
      const cIn = inX < 0 ? 0 : inX >= width ? width - 1 : inX;
      sum += src[row + cIn] - src[row + cOut];
    }
  }
}

function boxBlurVertical(src, dst, width, height, radius) {
  const win = 2 * radius + 1;
  const inv = 1 / win;
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let dy = -radius; dy <= radius; dy += 1) {
      const cy = dy < 0 ? 0 : dy >= height ? height - 1 : dy;
      sum += src[cy * width + x];
    }
    for (let y = 0; y < height; y += 1) {
      dst[y * width + x] = sum * inv;
      const outY = y - radius;
      const inY = y + radius + 1;
      const cOut = outY < 0 ? 0 : outY >= height ? height - 1 : outY;
      const cIn = inY < 0 ? 0 : inY >= height ? height - 1 : inY;
      sum += src[cIn * width + x] - src[cOut * width + x];
    }
  }
}

/**
 * Pure-Node O(W×H) normalized rectangle mask generator.
 * Returns raw RGBA8 Uint8Array (length width * height * 4) where R=G=B=maskGray and A=255.
 * Interior of the union of regionsNorm rects is 255, exterior is 0, feathered via
 * separable 2-pass box blur of radius spanning featherPx pixels.
 */
export function synthesizeNormalizedMask({
  width,
  height,
  regionsNorm,
  featherPx = 12,
  maxPixels = MASK_MAX_PIXELS,
}) {
  assertValidDimensions(width, height, maxPixels);
  if (!Array.isArray(regionsNorm) || regionsNorm.length < 1 || regionsNorm.length > 32) {
    throw new Pilot2DError(
      'regionsNorm must be an array of 1 to 32 [x, y, w, h] rectangles',
      2,
      'INVALID_REGIONS',
    );
  }
  if (!Number.isInteger(featherPx) || featherPx < 0 || featherPx > 128) {
    throw new Pilot2DError('featherPx must be an integer in [0, 128]', 2, 'INVALID_FEATHER');
  }

  const total = width * height;
  const mask = new Float32Array(total);

  for (let i = 0; i < regionsNorm.length; i += 1) {
    const rect = regionsNorm[i];
    if (!Array.isArray(rect) || rect.length !== 4) {
      throw new Pilot2DError(`regionsNorm[${i}] must be [x, y, w, h]`, 2, 'INVALID_REGIONS');
    }
    const [rx, ry, rw, rh] = rect;
    if (
      !Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh) ||
      rx < 0 || rx >= 1 || ry < 0 || ry >= 1 || rw <= 0 || rh <= 0 ||
      rx + rw > 1.0001 || ry + rh > 1.0001
    ) {
      throw new Pilot2DError(`regionsNorm[${i}] is out of valid normalized bounds`, 2, 'INVALID_REGIONS');
    }
    const x0 = Math.max(0, Math.floor(rx * width));
    const y0 = Math.max(0, Math.floor(ry * height));
    const x1 = Math.min(width, Math.ceil((rx + rw) * width));
    const y1 = Math.min(height, Math.ceil((ry + rh) * height));
    for (let y = y0; y < y1; y += 1) {
      const row = y * width;
      for (let x = x0; x < x1; x += 1) {
        mask[row + x] = 255;
      }
    }
  }

  if (featherPx > 0) {
    const tmp = new Float32Array(total);
    if (featherPx === 1) {
      boxBlurHorizontal(mask, tmp, width, height, 1);
      boxBlurVertical(tmp, mask, width, height, 1);
    } else {
      // Two separable box-blur passes with total half-width <= featherPx so interior
      // pixels >= featherPx from edges remain 255 and exterior >= featherPx remain 0.
      const r1 = Math.floor(featherPx / 2);
      const r2 = featherPx - r1;
      boxBlurHorizontal(mask, tmp, width, height, r1);
      boxBlurVertical(tmp, mask, width, height, r1);
      boxBlurHorizontal(mask, tmp, width, height, r2);
      boxBlurVertical(tmp, mask, width, height, r2);
    }
  }

  const rgba = new Uint8Array(total * 4);
  for (let i = 0; i < total; i += 1) {
    const raw = mask[i];
    const g = raw <= 0 ? 0 : raw >= 255 ? 255 : Math.round(raw);
    const pi = i * 4;
    rgba[pi] = g;
    rgba[pi + 1] = g;
    rgba[pi + 2] = g;
    rgba[pi + 3] = 255;
  }
  return rgba;
}

/**
 * Deterministically composite an inpainted image onto its base image using a grayscale RGBA8 mask.
 * Guarantees bit-exact preservation (`maxUnmaskedDelta === 0`) for every pixel where maskGray === 0.
 */
export function enforceInpaintPixelLock({ baseRgba, generatedRgba, maskRgba, width, height }) {
  assertValidDimensions(width, height, MASK_MAX_PIXELS);
  const total = width * height;
  const expectedLen = total * 4;
  if (
    !baseRgba || baseRgba.length !== expectedLen ||
    !generatedRgba || generatedRgba.length !== expectedLen ||
    !maskRgba || maskRgba.length !== expectedLen
  ) {
    throw new Pilot2DError(
      `RGBA8 buffer length mismatch (expected ${expectedLen} bytes for ${width}x${height})`,
      2,
      'BUFFER_SIZE_MISMATCH',
    );
  }

  const out = new Uint8Array(expectedLen);
  let preservedCount = 0;
  let maxUnmaskedDelta = 0;

  for (let i = 0; i < total; i += 1) {
    const pi = i * 4;
    const maskGray = maskRgba[pi];
    if (maskGray === 0) {
      out[pi] = baseRgba[pi];
      out[pi + 1] = baseRgba[pi + 1];
      out[pi + 2] = baseRgba[pi + 2];
      out[pi + 3] = baseRgba[pi + 3];
      preservedCount += 1;
      for (let c = 0; c < 4; c += 1) {
        const delta = Math.abs(out[pi + c] - baseRgba[pi + c]);
        if (delta > maxUnmaskedDelta) maxUnmaskedDelta = delta;
      }
    } else if (maskGray === 255) {
      out[pi] = generatedRgba[pi];
      out[pi + 1] = generatedRgba[pi + 1];
      out[pi + 2] = generatedRgba[pi + 2];
      out[pi + 3] = generatedRgba[pi + 3];
    } else {
      const alpha = maskGray / 255;
      const inv = 1 - alpha;
      out[pi] = Math.round(generatedRgba[pi] * alpha + baseRgba[pi] * inv);
      out[pi + 1] = Math.round(generatedRgba[pi + 1] * alpha + baseRgba[pi + 1] * inv);
      out[pi + 2] = Math.round(generatedRgba[pi + 2] * alpha + baseRgba[pi + 2] * inv);
      out[pi + 3] = Math.round(generatedRgba[pi + 3] * alpha + baseRgba[pi + 3] * inv);
    }
  }

  const preservedPixelRatio = Number((preservedCount / total).toFixed(6));
  return {
    rgba: out,
    preservedPixelRatio,
    maxUnmaskedDelta,
    passed: maxUnmaskedDelta === 0,
  };
}
