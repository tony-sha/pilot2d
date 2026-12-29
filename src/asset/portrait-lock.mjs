import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  sanitizeFileStem,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  createImage,
  decodePng,
  drawText,
  encodePng,
  fillRect,
  strokeRect,
} from '../imaging/png.mjs';
import { clamp01, clampByte } from '../imaging/color.mjs';
import {
  ALLOWED_PORTRAIT_LOCK_MODES,
  PORTRAIT_LOCK_REPORT_SCHEMA_URI,
  validatePortraitLockReport,
} from '../schema/portrait-lock.mjs';

export const PORTRAIT_LOCK_MAX_VARIANTS = 32;
export const PORTRAIT_LOCK_MAX_DIM = 4096;
export const PORTRAIT_LOCK_REPORT_FILE = 'portrait-lock-report.json';
export const PORTRAIT_LOCK_ZOOM_FILE = 'portrait-lock-zoom-400.png';

const CANVAS_RE = /^(\d+)x(\d+)$/i;
const STRICT_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function assertRegularNonSymlinkFile(filePath, label) {
  assertNoNullByte(filePath, label);
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`File not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular file for ${label}`, 2, 'NOT_FILE');
  }
  const contained = resolveContainedPath(path.dirname(resolved), path.basename(resolved), {
    mustExist: true,
    rejectSymlinkLeaf: true,
  });
  return contained;
}

function assertSafeOutDir(outDir) {
  assertNoNullByte(outDir, '--out');
  const resolved = path.resolve(outDir);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError('Path containment violation: refusing symlink for --out', 2, 'SYMLINK_ESCAPE');
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError('Expected directory for --out', 2, 'NOT_DIR');
    }
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect --out (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
  }
  return resolved;
}

function loadPortraitPng(filePath, label) {
  const safePath = assertRegularNonSymlinkFile(filePath, label);
  const img = decodePng(fs.readFileSync(safePath));
  if (img.width > PORTRAIT_LOCK_MAX_DIM || img.height > PORTRAIT_LOCK_MAX_DIM) {
    throw new Pilot2DError(
      `Image "${path.basename(safePath)}" (${img.width}x${img.height}) exceeds ${PORTRAIT_LOCK_MAX_DIM}x${PORTRAIT_LOCK_MAX_DIM} cap`,
      2,
      'IMAGE_TOO_LARGE',
    );
  }
  return {
    image: img,
    baseName: path.basename(safePath),
    stem: sanitizeFileStem(path.basename(safePath, path.extname(safePath)), 'portrait'),
  };
}

/**
 * Parse `--canvas WxH`.
 */
export function parseCanvasSpec(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new Pilot2DError('--canvas must be formatted as WxH', 2, 'USAGE_ERROR');
  }
  const m = raw.trim().match(CANVAS_RE);
  if (!m) {
    throw new Pilot2DError(`Invalid --canvas "${raw}" (expected WxH)`, 2, 'USAGE_ERROR');
  }
  const w = Number.parseInt(m[1], 10);
  const h = Number.parseInt(m[2], 10);
  if (
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    w < 1 ||
    h < 1 ||
    w > PORTRAIT_LOCK_MAX_DIM ||
    h > PORTRAIT_LOCK_MAX_DIM
  ) {
    throw new Pilot2DError(
      `--canvas dimensions must be integers in [1, ${PORTRAIT_LOCK_MAX_DIM}]`,
      2,
      'USAGE_ERROR',
    );
  }
  return [w, h];
}

/**
 * Compute tight bounding box of visible pixels (alpha >= threshold).
 */
export function computeOpaqueBbox(image, alphaThreshold = 8) {
  const { width, height, data } = image;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (data[rowOff + x * 4 + 3] >= alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, w: 0, h: 0, empty: true };
  }
  return {
    x: minX,
    y: minY,
    w: maxX - minX + 1,
    h: maxY - minY + 1,
    empty: false,
  };
}

/**
 * Parse `--face-roi x,y,w,h` as either normalized `0..1` ratios or pixel integers.
 * Strictly validates bounds against `[canvasW, canvasH]`.
 */
export function parseFaceRoi(raw, canvasW, canvasH) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Pilot2DError('--face-roi must be "x,y,w,h"', 2, 'INVALID_ROI');
  }
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length !== 4 || parts.some((p) => !STRICT_NUM_RE.test(p))) {
    throw new Pilot2DError(`Invalid --face-roi "${raw}" (expected four comma-separated numbers x,y,w,h)`, 2, 'INVALID_ROI');
  }
  const vals = parts.map(Number);
  if (vals.some((v) => !Number.isFinite(v))) {
    throw new Pilot2DError(`Invalid --face-roi "${raw}" (non-finite value)`, 2, 'INVALID_ROI');
  }
  const isNormalized = vals.every((v) => v >= 0 && v <= 1) && vals[2] > 0 && vals[3] > 0;
  let x;
  let y;
  let w;
  let h;
  if (isNormalized) {
    if (vals[0] + vals[2] > 1.0001 || vals[1] + vals[3] > 1.0001) {
      throw new Pilot2DError(`Normalized --face-roi "${raw}" exceeds [0, 1] bounds`, 2, 'INVALID_ROI');
    }
    x = Math.floor(vals[0] * canvasW);
    y = Math.floor(vals[1] * canvasH);
    w = Math.max(1, Math.round(vals[2] * canvasW));
    h = Math.max(1, Math.round(vals[3] * canvasH));
    if (x + w > canvasW) w = canvasW - x;
    if (y + h > canvasH) h = canvasH - y;
  } else {
    if (!vals.every((v) => Number.isInteger(v))) {
      throw new Pilot2DError(`Pixel --face-roi "${raw}" must use integers`, 2, 'INVALID_ROI');
    }
    [x, y, w, h] = vals;
  }
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > canvasW || y + h > canvasH) {
    throw new Pilot2DError(
      `--face-roi [${x},${y},${w},${h}] is out of canvas bounds (${canvasW}x${canvasH})`,
      2,
      'INVALID_ROI',
    );
  }
  return [x, y, w, h];
}

/**
 * Deterministic fallback upper-head ROI from base opaque bbox:
 * y: top + 8%..42% of tightH, x: centered 60% of tightW.
 */
export function estimateAutoFaceRoi(bbox, canvasW, canvasH) {
  if (bbox.empty || bbox.w <= 0 || bbox.h <= 0) {
    return [0, 0, Math.min(canvasW, 1), Math.min(canvasH, 1)];
  }
  const rx = Math.max(0, Math.min(canvasW - 1, bbox.x + Math.round(bbox.w * 0.2)));
  const ry = Math.max(0, Math.min(canvasH - 1, bbox.y + Math.round(bbox.h * 0.08)));
  const rw = Math.max(1, Math.min(canvasW - rx, Math.round(bbox.w * 0.6)));
  const rh = Math.max(1, Math.min(canvasH - ry, Math.round(bbox.h * 0.34)));
  return [rx, ry, rw, rh];
}

/**
 * Place image onto a uniform canvas without scaling (preserves tall hats/proportions!).
 * Uses exact integer pixel shift so pixels remain razor-sharp.
 */
function placeOnCanvas(src, canvasW, canvasH, shiftX, shiftY) {
  const dst = createImage(canvasW, canvasH, [0, 0, 0, 0]);
  const sData = src.data;
  const dData = dst.data;
  for (let sy = 0; sy < src.height; sy += 1) {
    const dy = sy + shiftY;
    if (dy < 0 || dy >= canvasH) continue;
    for (let sx = 0; sx < src.width; sx += 1) {
      const dx = sx + shiftX;
      if (dx < 0 || dx >= canvasW) continue;
      const si = (sy * src.width + sx) * 4;
      const di = (dy * canvasW + dx) * 4;
      dData[di] = sData[si];
      dData[di + 1] = sData[si + 1];
      dData[di + 2] = sData[si + 2];
      dData[di + 3] = sData[si + 3];
    }
  }
  return dst;
}

/**
 * Composite `variantImg` strictly inside `faceRoi` onto a verbatim copy of `baseImg`.
 * Feather ramp is strictly confined INSIDE `faceRoi` — guaranteed `maxOutsideDelta === 0`.
 */
function patchFaceRoiStrict(baseImg, variantImg, faceRoi, featherPx) {
  const out = {
    width: baseImg.width,
    height: baseImg.height,
    data: new Uint8Array(baseImg.data),
  };
  const [rx, ry, rw, rh] = faceRoi;
  const bData = baseImg.data;
  const vData = variantImg.data;
  const oData = out.data;

  for (let y = ry; y < ry + rh; y += 1) {
    for (let x = rx; x < rx + rw; x += 1) {
      let weight = 1.0;
      if (featherPx > 0) {
        const dx = Math.min(x - rx + 0.5, rx + rw - 0.5 - x);
        const dy = Math.min(y - ry + 0.5, ry + rh - 0.5 - y);
        const edgeDist = Math.min(dx, dy);
        const t = clamp01(edgeDist / featherPx);
        weight = t * t * (3 - 2 * t);
      }
      if (weight <= 0) continue;
      const i = (y * out.width + x) * 4;
      if (weight >= 0.9999) {
        oData[i] = vData[i];
        oData[i + 1] = vData[i + 1];
        oData[i + 2] = vData[i + 2];
        oData[i + 3] = vData[i + 3];
      } else {
        const inv = 1 - weight;
        oData[i] = clampByte(bData[i] * inv + vData[i] * weight);
        oData[i + 1] = clampByte(bData[i + 1] * inv + vData[i + 1] * weight);
        oData[i + 2] = clampByte(bData[i + 2] * inv + vData[i + 2] * weight);
        oData[i + 3] = clampByte(bData[i + 3] * inv + vData[i + 3] * weight);
      }
    }
  }
  return out;
}

/**
 * Compare candidate image against normalized base image inside & outside `faceRoi`.
 */
function measureVariantDrift(baseImg, candImg, faceRoi) {
  const { width, height } = baseImg;
  const [rx, ry, rw, rh] = faceRoi;
  const rx1 = rx + rw;
  const ry1 = ry + rh;
  const bData = baseImg.data;
  const cData = candImg.data;

  let maxOutsideDelta = 0;
  let outsideChangedPixels = 0;
  let insideChangedPixels = 0;
  const insideTotal = Math.max(1, rw * rh);

  for (let y = 0; y < height; y += 1) {
    const inY = y >= ry && y < ry1;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const dr = Math.abs(cData[i] - bData[i]);
      const dg = Math.abs(cData[i + 1] - bData[i + 1]);
      const db = Math.abs(cData[i + 2] - bData[i + 2]);
      const da = Math.abs(cData[i + 3] - bData[i + 3]);
      const maxD = Math.max(dr, dg, db, da);
      const inside = inY && x >= rx && x < rx1;
      if (inside) {
        if (maxD > 0) insideChangedPixels += 1;
      } else if (maxD > 0) {
        outsideChangedPixels += 1;
        if (maxD > maxOutsideDelta) maxOutsideDelta = maxD;
      }
    }
  }

  const baseBox = computeOpaqueBbox(baseImg);
  const candBox = computeOpaqueBbox(candImg);
  let silhouetteDriftPx = 0;
  if (baseBox.empty !== candBox.empty) {
    silhouetteDriftPx = Math.max(width, height);
  } else if (!baseBox.empty) {
    silhouetteDriftPx = Math.max(
      Math.abs(candBox.x - baseBox.x),
      Math.abs(candBox.y - baseBox.y),
      Math.abs(candBox.x + candBox.w - (baseBox.x + baseBox.w)),
      Math.abs(candBox.y + candBox.h - (baseBox.y + baseBox.h)),
    );
  }

  return {
    maxOutsideDelta,
    outsideChangedPixels,
    silhouetteDriftPx,
    insideChangedPct: Number(((insideChangedPixels / insideTotal) * 100).toFixed(2)),
  };
}

function drawCheckerTile(dst, x, y, size = 8) {
  const dark = (Math.floor(x / size) + Math.floor(y / size)) % 2 === 0;
  const v = dark ? 44 : 62;
  return [v, v + 2, v + 6];
}

function drawNearestCropOverChecker(dst, src, cropX, cropY, cropW, cropH, destX, destY, scale = 4, diffBase = null, faceRoi = null) {
  const outW = cropW * scale;
  const outH = cropH * scale;
  for (let py = 0; py < outH; py += 1) {
    const sy = cropY + Math.floor(py / scale);
    for (let px = 0; px < outW; px += 1) {
      const sx = cropX + Math.floor(px / scale);
      const dx = destX + px;
      const dy = destY + py;
      if (dx < 0 || dy < 0 || dx >= dst.width || dy >= dst.height) continue;
      const di = (dy * dst.width + dx) * 4;
      const [bgR, bgG, bgB] = drawCheckerTile(dst, px, py, 8);

      if (sx < 0 || sy < 0 || sx >= src.width || sy >= src.height) {
        dst.data[di] = bgR;
        dst.data[di + 1] = bgG;
        dst.data[di + 2] = bgB;
        dst.data[di + 3] = 255;
        continue;
      }

      const si = (sy * src.width + sx) * 4;
      if (diffBase) {
        const dr = Math.abs(src.data[si] - diffBase.data[si]);
        const dg = Math.abs(src.data[si + 1] - diffBase.data[si + 1]);
        const db = Math.abs(src.data[si + 2] - diffBase.data[si + 2]);
        const da = Math.abs(src.data[si + 3] - diffBase.data[si + 3]);
        const dMax = Math.max(dr, dg, db, da);
        const inRoi = faceRoi &&
          sx >= faceRoi[0] && sx < faceRoi[0] + faceRoi[2] &&
          sy >= faceRoi[1] && sy < faceRoi[1] + faceRoi[3];
        if (dMax > 0) {
          if (!inRoi) {
            // Outside-ROI drift highlighted in bright red
            dst.data[di] = 255;
            dst.data[di + 1] = 42;
            dst.data[di + 2] = 42;
            dst.data[di + 3] = 255;
            continue;
          }
          // Inside-ROI intentional edit highlighted in cyan
          dst.data[di] = 64;
          dst.data[di + 1] = 212;
          dst.data[di + 2] = 255;
          dst.data[di + 3] = 255;
          continue;
        }
        // Unchanged base pixel dimmed for clear diff reading
        const a = diffBase.data[si + 3] / 255;
        const r = Math.round((diffBase.data[si] * a + bgR * (1 - a)) * 0.45);
        const g = Math.round((diffBase.data[si + 1] * a + bgG * (1 - a)) * 0.45);
        const b = Math.round((diffBase.data[si + 2] * a + bgB * (1 - a)) * 0.45);
        dst.data[di] = r;
        dst.data[di + 1] = g;
        dst.data[di + 2] = b;
        dst.data[di + 3] = 255;
      } else {
        const a = src.data[si + 3] / 255;
        dst.data[di] = clampByte(src.data[si] * a + bgR * (1 - a));
        dst.data[di + 1] = clampByte(src.data[si + 1] * a + bgG * (1 - a));
        dst.data[di + 2] = clampByte(src.data[si + 2] * a + bgB * (1 - a));
        dst.data[di + 3] = 255;
      }
    }
  }
}

function strokeRectClipped(image, x, y, w, h, clipX, clipY, clipW, clipH, color, thickness = 1) {
  const t = Math.max(1, Math.floor(thickness));
  const cx0 = Math.max(0, Math.floor(clipX));
  const cy0 = Math.max(0, Math.floor(clipY));
  const cx1 = Math.min(image.width, Math.floor(clipX + clipW));
  const cy1 = Math.min(image.height, Math.floor(clipY + clipH));
  if (cx1 <= cx0 || cy1 <= cy0) return;

  const drawClipped = (rx, ry, rw, rh) => {
    const x0 = Math.max(cx0, Math.floor(rx));
    const y0 = Math.max(cy0, Math.floor(ry));
    const x1 = Math.min(cx1, Math.floor(rx + rw));
    const y1 = Math.min(cy1, Math.floor(ry + rh));
    if (x1 > x0 && y1 > y0) {
      fillRect(image, x0, y0, x1 - x0, y1 - y0, color);
    }
  };

  drawClipped(x, y, w, t);
  drawClipped(x, y + h - t, w, t);
  drawClipped(x, y, t, h);
  drawClipped(x + w - t, y, t, h);
}

function findOuterSilhouetteEdgePixel(image, faceRoi) {
  const { width, height, data } = image;
  const silBox = computeOpaqueBbox(image);
  if (silBox.empty) {
    return { x: Math.floor(width / 2), y: Math.floor(height / 2) };
  }
  const preferredY = silBox.y + Math.floor(silBox.h * 0.62);
  let bestOutside = null;
  let bestOutsideScore = Infinity;
  let bestAny = null;
  let bestAnyScore = Infinity;

  const isTransparentOrOob = (nx, ny) => {
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) return true;
    return data[(ny * width + nx) * 4 + 3] <= 8;
  };

  for (let y = silBox.y; y < silBox.y + silBox.h; y += 1) {
    for (let x = silBox.x; x < silBox.x + silBox.w; x += 1) {
      if (data[(y * width + x) * 4 + 3] < 160) continue;
      const isEdge =
        isTransparentOrOob(x - 1, y) ||
        isTransparentOrOob(x + 1, y) ||
        isTransparentOrOob(x, y - 1) ||
        isTransparentOrOob(x, y + 1);
      if (!isEdge) continue;
      // Favor outer left/right edge pixels near lower-torso height
      const score = Math.abs(y - preferredY) * 1.4 + (x - silBox.x) * 0.35;
      if (score < bestAnyScore) {
        bestAnyScore = score;
        bestAny = { x, y };
      }
      const inRoi =
        x >= faceRoi[0] &&
        x < faceRoi[0] + faceRoi[2] &&
        y >= faceRoi[1] &&
        y < faceRoi[1] + faceRoi[3];
      if (!inRoi && score < bestOutsideScore) {
        bestOutsideScore = score;
        bestOutside = { x, y };
      }
    }
  }
  return bestOutside ?? bestAny ?? { x: silBox.x, y: preferredY };
}

/**
 * Render adaptive integer nearest-neighbor portrait-lock zoom & diff inspection sheet.
 * Fits the entire `--face-roi` (up to 256x256 source px) with zero 64x64 truncation.
 */
function composePortraitZoomSheet({ baseImg, variantRows, faceRoi, canvasW, canvasH }) {
  const maxCropW = 256;
  const maxCropH = 256;
  const pad = 12;
  const roiPad = 8;

  // Dynamic integer nearest-neighbor scale matching full ROI size without truncation
  const maxRoiDim = Math.max(faceRoi[2], faceRoi[3]);
  const scale = maxRoiDim <= 64 ? 4 : maxRoiDim <= 88 ? 3 : maxRoiDim <= 128 ? 2 : 1;

  // Crop centered on face ROI (fits full ROI + margin, clamped safely to <= 256x256)
  const roiCx = faceRoi[0] + Math.floor(faceRoi[2] / 2);
  const roiCy = faceRoi[1] + Math.floor(faceRoi[3] / 2);
  const cropW = Math.min(maxCropW, Math.min(canvasW, faceRoi[2] + roiPad * 2));
  const cropH = Math.min(maxCropH, Math.min(canvasH, faceRoi[3] + roiPad * 2));
  const cropX = Math.max(0, Math.min(canvasW - cropW, roiCx - Math.floor(cropW / 2)));
  const cropY = Math.max(0, Math.min(canvasH - cropH, roiCy - Math.floor(cropH / 2)));

  // Center OUTER EDGE tile squarely on a true opaque-to-transparent boundary pixel outside face ROI
  const edgePt = findOuterSilhouetteEdgePixel(baseImg, faceRoi);
  const silCropW = Math.min(64, canvasW);
  const silCropH = Math.min(64, canvasH);
  const silScale = Math.max(scale, Math.min(4, Math.floor((cropH * scale) / Math.max(1, silCropH))));
  const silX = Math.max(0, Math.min(canvasW - silCropW, edgePt.x - Math.floor(silCropW / 2)));
  const silY = Math.max(0, Math.min(canvasH - silCropH, edgePt.y - Math.floor(silCropH / 2)));

  const cellW = cropW * scale;
  const cellH = cropH * scale;
  const silW = silCropW * silScale;
  const silH = silCropH * silScale;
  const labelH = 26;
  const headerH = 44;
  const shown = variantRows.slice(0, 6);
  const rowH = Math.max(cellH, silH) + labelH + pad;
  const sheetW = pad + (cellW + pad) * 3 + silW + pad;
  const sheetH = headerH + pad + shown.length * rowH;

  const sheet = createImage(sheetW, sheetH, [16, 18, 24, 255]);
  fillRect(sheet, 0, 0, sheetW, headerH, [10, 12, 16, 255]);
  drawText(
    sheet,
    `PORTRAIT-LOCK ${scale * 100}% ZOOM | ROI ${faceRoi[0]},${faceRoi[1]},${faceRoi[2]}X${faceRoi[3]} | ${canvasW}X${canvasH}`,
    pad,
    14,
    [232, 236, 244, 255],
    2,
  );

  const relRoiX = (faceRoi[0] - cropX) * scale;
  const relRoiY = (faceRoi[1] - cropY) * scale;
  const relRoiW = faceRoi[2] * scale;
  const relRoiH = faceRoi[3] * scale;
  const zoomPct = scale * 100;
  const silZoomPct = silScale * 100;

  shown.forEach((row, idx) => {
    const y0 = headerH + pad + idx * rowH;
    const xBase = pad;
    const xVar = xBase + cellW + pad;
    const xDiff = xVar + cellW + pad;
    const xSil = xDiff + cellW + pad;
    const tileY = y0 + labelH;

    drawNearestCropOverChecker(sheet, baseImg, cropX, cropY, cropW, cropH, xBase, tileY, scale);
    strokeRectClipped(sheet, xBase + relRoiX, tileY + relRoiY, relRoiW, relRoiH, xBase, tileY, cellW, cellH, [80, 220, 255, 255], 1);
    drawText(sheet, `BASE ROI ${zoomPct}%`, xBase, y0 + 6, [180, 190, 205, 255], 1);

    drawNearestCropOverChecker(sheet, row.image, cropX, cropY, cropW, cropH, xVar, tileY, scale);
    strokeRectClipped(sheet, xVar + relRoiX, tileY + relRoiY, relRoiW, relRoiH, xVar, tileY, cellW, cellH, [80, 220, 255, 255], 1);
    drawText(sheet, `${row.name.slice(0, 16)} ${zoomPct}%`, xVar, y0 + 6, [225, 232, 240, 255], 1);

    drawNearestCropOverChecker(sheet, row.image, cropX, cropY, cropW, cropH, xDiff, tileY, scale, baseImg, faceRoi);
    strokeRectClipped(sheet, xDiff + relRoiX, tileY + relRoiY, relRoiW, relRoiH, xDiff, tileY, cellW, cellH, [80, 220, 255, 255], 1);
    const diffCol = row.maxOutsideDelta === 0 && row.silhouetteDriftPx === 0 ? [126, 231, 135, 255] : [255, 92, 92, 255];
    drawText(sheet, `DIFF OUT=${row.maxOutsideDelta} SIL=${row.silhouetteDriftPx}PX`, xDiff, y0 + 6, diffCol, 1);

    drawNearestCropOverChecker(sheet, row.image, silX, silY, silCropW, silCropH, xSil, tileY, silScale, baseImg, faceRoi);
    drawText(sheet, `OUTER EDGE ${silZoomPct}%`, xSil, y0 + 6, diffCol, 1);
  });

  return sheet;
}

/**
 * Normalize and pixel-lock multi-variant character portraits.
 */
export function runPortraitLock({
  basePath,
  variantPaths,
  outDir,
  mode = 'patch',
  canvas = null,
  eyeLineY = null,
  faceRoi = null,
  feather = 4,
  maxOutsideDeltaLimit = 0,
  noZoom = false,
} = {}) {
  if (!ALLOWED_PORTRAIT_LOCK_MODES.includes(mode)) {
    throw new Pilot2DError(
      `Invalid --mode "${mode}". Expected: ${ALLOWED_PORTRAIT_LOCK_MODES.join(' or ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  if (!basePath || typeof basePath !== 'string') {
    throw new Pilot2DError('Missing required flag --base <base.png>', 2, 'USAGE_ERROR');
  }
  if (!Array.isArray(variantPaths) || variantPaths.length === 0) {
    throw new Pilot2DError('Missing required flag --variants <v1.png,v2.png,...>', 2, 'USAGE_ERROR');
  }
  if (variantPaths.length > PORTRAIT_LOCK_MAX_VARIANTS) {
    throw new Pilot2DError(
      `Too many variants (${variantPaths.length} > ${PORTRAIT_LOCK_MAX_VARIANTS})`,
      2,
      'DOS_LIMIT',
    );
  }
  for (let i = 0; i < variantPaths.length; i += 1) {
    if (typeof variantPaths[i] !== 'string' || variantPaths[i].trim().length === 0) {
      throw new Pilot2DError(`Invalid variant path at index ${i}`, 2, 'USAGE_ERROR');
    }
  }
  if (typeof feather !== 'number' || !Number.isFinite(feather) || feather < 0 || feather > 120) {
    throw new Pilot2DError('--feather must be a finite number in [0, 120]', 2, 'USAGE_ERROR');
  }
  if (
    typeof maxOutsideDeltaLimit !== 'number' ||
    !Number.isFinite(maxOutsideDeltaLimit) ||
    !Number.isInteger(maxOutsideDeltaLimit) ||
    maxOutsideDeltaLimit < 0 ||
    maxOutsideDeltaLimit > 255
  ) {
    throw new Pilot2DError('--max-outside-delta must be a finite integer in [0, 255]', 2, 'USAGE_ERROR');
  }
  if (!outDir || typeof outDir !== 'string') {
    throw new Pilot2DError('Missing required flag --out <dir>', 2, 'USAGE_ERROR');
  }

  const safeOutDir = assertSafeOutDir(outDir);
  let parsedCanvas = null;
  if (canvas !== null && canvas !== undefined && canvas !== '') {
    if (typeof canvas === 'string') {
      parsedCanvas = parseCanvasSpec(canvas);
    } else if (Array.isArray(canvas) && canvas.length === 2) {
      const [cw, ch] = canvas;
      if (
        !Number.isInteger(cw) ||
        !Number.isInteger(ch) ||
        cw < 1 ||
        ch < 1 ||
        cw > PORTRAIT_LOCK_MAX_DIM ||
        ch > PORTRAIT_LOCK_MAX_DIM
      ) {
        throw new Pilot2DError(
          `--canvas dimensions must be integers in [1, ${PORTRAIT_LOCK_MAX_DIM}]`,
          2,
          'USAGE_ERROR',
        );
      }
      parsedCanvas = [cw, ch];
    } else {
      throw new Pilot2DError('--canvas must be formatted as WxH or [w, h]', 2, 'USAGE_ERROR');
    }
  }
  const baseLoaded = loadPortraitPng(basePath, '--base');
  const variantsLoaded = variantPaths.map((vp, idx) => loadPortraitPng(vp, `--variants[${idx}]`));

  const baseBox = computeOpaqueBbox(baseLoaded.image);
  const variantBoxes = variantsLoaded.map((v) => computeOpaqueBbox(v.image));

  // Resolve uniform canvas dimensions
  const canvasW = parsedCanvas
    ? parsedCanvas[0]
    : Math.max(baseLoaded.image.width, ...variantsLoaded.map((v) => v.image.width));
  const canvasH = parsedCanvas
    ? parsedCanvas[1]
    : Math.max(baseLoaded.image.height, ...variantsLoaded.map((v) => v.image.height));

  // Resolve optional eye-line Y target (0 < v < 1 => fraction of canvas height; >= 1 => pixel Y)
  let targetEyeLineY = null;
  if (eyeLineY !== null && eyeLineY !== undefined) {
    if (typeof eyeLineY !== 'number' || !Number.isFinite(eyeLineY) || eyeLineY <= 0) {
      throw new Pilot2DError('--eye-line-y must be > 0 (fraction in (0,1) or pixel Y >= 1)', 2, 'USAGE_ERROR');
    }
    targetEyeLineY = eyeLineY < 1 ? Math.round(eyeLineY * canvasH) : Math.round(eyeLineY);
    if (targetEyeLineY < 0 || targetEyeLineY >= canvasH) {
      throw new Pilot2DError(
        `--eye-line-y target ${targetEyeLineY} is outside canvas height (${canvasH})`,
        2,
        'USAGE_ERROR',
      );
    }
  }

  // Uniform baseline & horizontal-center placement (no scaling — tall hats extend upward cleanly!)
  const baseAnchorBottom = baseBox.empty ? baseLoaded.image.height : baseBox.y + baseBox.h;
  const baseAnchorCenterX = baseBox.empty ? Math.floor(baseLoaded.image.width / 2) : baseBox.x + Math.floor(baseBox.w / 2);
  const baseEyeOffsetFromBottom = baseBox.empty
    ? Math.round(baseLoaded.image.height * 0.72)
    : Math.round(baseBox.h * 0.72);

  const targetCenterX = Math.floor(canvasW / 2);
  const targetBottom = targetEyeLineY !== null
    ? Math.min(canvasH, targetEyeLineY + baseEyeOffsetFromBottom)
    : (parsedCanvas ? canvasH : baseAnchorBottom);

  const baseShiftX = targetCenterX - baseAnchorCenterX;
  const baseShiftY = targetBottom - baseAnchorBottom;
  const baseNorm = placeOnCanvas(baseLoaded.image, canvasW, canvasH, baseShiftX, baseShiftY);
  const baseNormBox = computeOpaqueBbox(baseNorm);

  // Resolve explicit or deterministic auto face ROI against normalized canvas
  let resolvedRoi;
  let faceRoiSource;
  if (faceRoi !== null && faceRoi !== undefined && faceRoi !== '') {
    if (Array.isArray(faceRoi)) {
      if (faceRoi.length !== 4 || faceRoi.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Pilot2DError('--face-roi array must contain 4 finite numbers [x, y, w, h]', 2, 'INVALID_ROI');
      }
      resolvedRoi = parseFaceRoi(faceRoi.join(','), canvasW, canvasH);
    } else if (typeof faceRoi === 'string') {
      resolvedRoi = parseFaceRoi(faceRoi, canvasW, canvasH);
    } else {
      throw new Pilot2DError('--face-roi must be "x,y,w,h" or [x, y, w, h]', 2, 'INVALID_ROI');
    }
    faceRoiSource = 'explicit';
  } else {
    resolvedRoi = estimateAutoFaceRoi(baseNormBox, canvasW, canvasH);
    faceRoiSource = 'auto';
  }

  // Validate output paths before writing anything
  const outputBaseName = mode === 'patch' ? `${baseLoaded.stem}.png` : null;
  ensureDir(safeOutDir);
  if (mode === 'patch') {
    resolveContainedPath(safeOutDir, outputBaseName, { mustExist: false, rejectSymlinkLeaf: true });
  }
  resolveContainedPath(safeOutDir, PORTRAIT_LOCK_REPORT_FILE, { mustExist: false, rejectSymlinkLeaf: true });
  if (!noZoom) {
    resolveContainedPath(safeOutDir, PORTRAIT_LOCK_ZOOM_FILE, { mustExist: false, rejectSymlinkLeaf: true });
  }

  // Ensure unique variant output names
  const usedNames = new Set(outputBaseName ? [outputBaseName] : []);
  const variantRows = [];
  const findings = [];

  for (let i = 0; i < variantsLoaded.length; i += 1) {
    const v = variantsLoaded[i];
    const vBox = variantBoxes[i];
    const vAnchorBottom = vBox.empty ? v.image.height : vBox.y + vBox.h;
    const vAnchorCenterX = vBox.empty ? Math.floor(v.image.width / 2) : vBox.x + Math.floor(vBox.w / 2);
    const vShiftX = targetCenterX - vAnchorCenterX;
    const vShiftY = targetBottom - vAnchorBottom;

    // In verify mode on identical-size inputs, compare directly with zero shifting so
    // any real outside-ROI or silhouette drift is faithfully caught!
    const exactCompare = mode === 'verify' &&
      v.image.width === baseLoaded.image.width &&
      v.image.height === baseLoaded.image.height &&
      !parsedCanvas &&
      targetEyeLineY === null;

    const compareBase = exactCompare ? baseLoaded.image : baseNorm;
    const vNorm = exactCompare
      ? v.image
      : placeOnCanvas(v.image, canvasW, canvasH, vShiftX, vShiftY);

    let outFile = null;
    let finalImg = vNorm;
    if (mode === 'patch') {
      let candidateName = `${v.stem}.png`;
      if (usedNames.has(candidateName)) {
        candidateName = `${v.stem}_${i + 1}.png`;
      }
      usedNames.add(candidateName);
      resolveContainedPath(safeOutDir, candidateName, { mustExist: false, rejectSymlinkLeaf: true });
      finalImg = patchFaceRoiStrict(baseNorm, vNorm, resolvedRoi, feather);
      outFile = candidateName;
    }

    const drift = measureVariantDrift(compareBase, finalImg, resolvedRoi);
    const variantOk =
      drift.maxOutsideDelta <= maxOutsideDeltaLimit &&
      drift.silhouetteDriftPx === 0;

    if (!variantOk) {
      findings.push({
        code: 'PORTRAIT_OUTSIDE_ROI_DRIFT',
        variant: v.stem,
        message: `Outside-ROI drift detected: maxOutsideDelta=${drift.maxOutsideDelta} (limit ${maxOutsideDeltaLimit}), outsideChangedPixels=${drift.outsideChangedPixels}, silhouetteDriftPx=${drift.silhouetteDriftPx}`,
      });
    }

    variantRows.push({
      name: v.stem,
      sourceFile: v.baseName,
      outputFile: outFile,
      ok: variantOk,
      maxOutsideDelta: drift.maxOutsideDelta,
      outsideChangedPixels: drift.outsideChangedPixels,
      silhouetteDriftPx: drift.silhouetteDriftPx,
      insideChangedPct: drift.insideChangedPct,
      sourceSize: [v.image.width, v.image.height],
      appliedShift: exactCompare ? [0, 0] : [vShiftX, vShiftY],
      image: finalImg,
      compareBase,
    });
  }

  // Write outputs cleanly in patch mode
  if (mode === 'patch') {
    writeFileContained(safeOutDir, outputBaseName, encodePng(baseNorm));
    for (const row of variantRows) {
      writeFileContained(safeOutDir, row.outputFile, encodePng(row.image));
    }
  }

  // Emit 400% nearest-neighbor zoom & diff inspection sheet
  let zoomSheetFile = null;
  if (!noZoom) {
    const sheetBase = mode === 'verify' && variantRows[0]?.compareBase ? variantRows[0].compareBase : baseNorm;
    const sheetImg = composePortraitZoomSheet({
      baseImg: sheetBase,
      variantRows,
      faceRoi: resolvedRoi,
      canvasW,
      canvasH,
    });
    writeFileContained(safeOutDir, PORTRAIT_LOCK_ZOOM_FILE, encodePng(sheetImg));
    zoomSheetFile = PORTRAIT_LOCK_ZOOM_FILE;
  }

  const ok = findings.length === 0;
  const report = {
    $schema: PORTRAIT_LOCK_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    mode,
    baseFile: baseLoaded.baseName,
    outputBaseFile: outputBaseName,
    canvas: [canvasW, canvasH],
    eyeLineY: targetEyeLineY,
    faceRoi: resolvedRoi,
    faceRoiSource,
    featherPx: feather,
    maxOutsideDeltaLimit,
    zoomSheetFile,
    variants: variantRows.map(({ image: _img, compareBase: _cb, ...rest }) => rest),
    findings,
  };

  const validation = validatePortraitLockReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated portrait-lock-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_PORTRAIT_LOCK_REPORT',
    );
  }

  writeFileContained(safeOutDir, PORTRAIT_LOCK_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    report,
    reportFile: PORTRAIT_LOCK_REPORT_FILE,
    zoomSheetFile,
    exitCode: ok ? 0 : 1,
  };
}
