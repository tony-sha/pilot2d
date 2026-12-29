import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  sanitizeFileStem,
  spawnFileCapture,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  blitImage,
  createImage,
  decodePng,
  drawLine,
  drawText,
  encodePng,
  fillRect,
  resizeBilinear,
  strokeRect,
} from '../imaging/png.mjs';
import { applyMatte, normalizeKeyColorHex } from '../imaging/matte.mjs';
import { encodeApng } from '../imaging/apng.mjs';
import { formatSpriteFramesTres, validateAnimSlug } from './anim.mjs';
import {
  ALLOWED_SHEET_ANCHORS,
  ALLOWED_SHEET_EXTENSIONS,
  ALLOWED_SHEET_MATTES,
  ALLOWED_SHEET_MODES,
  SHEET_INGEST_REPORT_SCHEMA_URI,
  validateSheetIngestReport,
} from '../schema/sheet-ingest.mjs';

export const SHEET_MAX_AXIS = 16;
export const SHEET_MAX_CELLS = 64;
export const SHEET_MAX_DIM = 8192;
export const SHEET_MAX_CELL_DIM = 4096;
export const SHEET_INGEST_REPORT_FILE = 'sheet-ingest-report.json';
export const PARTS_MANIFEST_FILE = 'parts-manifest.json';
export const PARTS_CONTACT_SHEET_FILE = 'parts-contact-sheet.png';

const GRID_RE = /^(\d{1,2})x(\d{1,2})$/i;
const RANGE_TOKEN_RE = /^(\d+)(?:(?:\.\.|-)(\d+))?$/;

/**
 * Parse `--grid <cols>x<rows>` with strict bounds (`1..16`, `cols * rows <= 64`).
 */
export function parseSheetGridSpec(gridSpec) {
  if (typeof gridSpec !== 'string') {
    throw new Pilot2DError('Invalid --grid: expected <cols>x<rows> (e.g. 2x3)', 2, 'USAGE_ERROR');
  }
  const m = gridSpec.trim().match(GRID_RE);
  if (!m) {
    throw new Pilot2DError(`Invalid --grid "${gridSpec}": expected <cols>x<rows> (e.g. 2x3)`, 2, 'USAGE_ERROR');
  }
  const cols = Number.parseInt(m[1], 10);
  const rows = Number.parseInt(m[2], 10);
  if (cols < 1 || cols > SHEET_MAX_AXIS || rows < 1 || rows > SHEET_MAX_AXIS) {
    throw new Pilot2DError(
      `Invalid --grid "${gridSpec}": cols and rows must be integers in [1, ${SHEET_MAX_AXIS}]`,
      2,
      'USAGE_ERROR',
    );
  }
  if (cols * rows > SHEET_MAX_CELLS) {
    throw new Pilot2DError(
      `Invalid --grid "${gridSpec}": total cells (${cols * rows}) exceed max ${SHEET_MAX_CELLS}`,
      2,
      'USAGE_ERROR',
    );
  }
  return { cols, rows, totalCells: cols * rows };
}

/**
 * Parse optional `--slice-frames` spec (e.g. "0..2,5" or "0-2,3,4").
 * Rejects invalid tokens, reversed ranges, out-of-bounds indices, and duplicates.
 */
export function parseSliceFramesSpec(spec, totalCells) {
  if (spec === undefined || spec === null || spec === '') {
    return Array.from({ length: totalCells }, (_, i) => i);
  }
  if (typeof spec !== 'string') {
    throw new Pilot2DError('Invalid --slice-frames: expected comma-separated indices or ranges', 2, 'USAGE_ERROR');
  }
  const parts = spec.split(',').map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Pilot2DError(`Invalid --slice-frames "${spec}": empty segment`, 2, 'USAGE_ERROR');
  }
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const m = part.match(RANGE_TOKEN_RE);
    if (!m) {
      throw new Pilot2DError(`Invalid --slice-frames token "${part}"`, 2, 'USAGE_ERROR');
    }
    const start = Number.parseInt(m[1], 10);
    const end = m[2] !== undefined ? Number.parseInt(m[2], 10) : start;
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
      throw new Pilot2DError(`Invalid --slice-frames range "${part}"`, 2, 'USAGE_ERROR');
    }
    if (start < 0 || end >= totalCells) {
      throw new Pilot2DError(
        `--slice-frames range "${part}" is out of bounds for ${totalCells} cell(s) (0..${totalCells - 1})`,
        2,
        'USAGE_ERROR',
      );
    }
    for (let idx = start; idx <= end; idx += 1) {
      if (seen.has(idx)) {
        throw new Pilot2DError(`Duplicate index ${idx} in --slice-frames "${spec}"`, 2, 'USAGE_ERROR');
      }
      seen.add(idx);
      out.push(idx);
    }
  }
  if (out.length === 0) {
    throw new Pilot2DError('--slice-frames selected 0 frames', 2, 'USAGE_ERROR');
  }
  return out;
}

function assertSafeInputFile(inputPath, label = '--in') {
  assertNoNullByte(inputPath, label);
  const resolved = path.resolve(inputPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`Input file not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular file for ${label}`, 2, 'NOT_FILE');
  }
  return resolved;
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
      throw new Pilot2DError('Output path exists and is not a directory', 2, 'NOT_DIR');
    }
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect --out (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
  }
  return resolved;
}

/**
 * Decode a `.png`, `.jpg`, `.jpeg`, or `.webp` sprite sheet into RGBA8 without npm deps.
 * Uses pure-Node `decodePng` for PNG, and `ffmpeg` with macOS `sips` fallback for JPEG/WebP.
 */
export function decodeSheetImage(inputPath) {
  const safePath = assertSafeInputFile(inputPath, '--in');
  const ext = path.extname(safePath).toLowerCase();
  if (!ALLOWED_SHEET_EXTENSIONS.includes(ext)) {
    throw new Pilot2DError(
      `Unsupported sheet extension "${ext || '(none)'}". Expected: ${ALLOWED_SHEET_EXTENSIONS.join(', ')}`,
      2,
      'UNSUPPORTED_FORMAT',
    );
  }

  let image;
  let decodeBackend;
  if (ext === '.png') {
    image = decodePng(fs.readFileSync(safePath), { maxPixels: SHEET_MAX_DIM * SHEET_MAX_DIM });
    decodeBackend = 'pure-node';
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-sheet-dec-'));
    const tmpPng = path.join(tmpDir, 'decoded.png');
    try {
      let decodedOk = false;
      const ffRes = spawnFileCapture(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', safePath, '-frames:v', '1', tmpPng],
        { timeout: 30_000 },
      );
      if (!ffRes.error && ffRes.status === 0 && fs.existsSync(tmpPng) && fs.statSync(tmpPng).size > 0) {
        decodedOk = true;
        decodeBackend = 'ffmpeg';
      }

      if (!decodedOk && process.platform === 'darwin' && ext !== '.webp') {
        const sipsRes = spawnFileCapture(
          'sips',
          ['-s', 'format', 'png', safePath, '--out', tmpPng],
          { timeout: 30_000 },
        );
        if (!sipsRes.error && sipsRes.status === 0 && fs.existsSync(tmpPng) && fs.statSync(tmpPng).size > 0) {
          decodedOk = true;
          decodeBackend = 'sips';
        }
      } else if (!decodedOk && process.platform === 'darwin' && ext === '.webp') {
        const sipsRes = spawnFileCapture(
          'sips',
          ['-s', 'format', 'png', safePath, '--out', tmpPng],
          { timeout: 30_000 },
        );
        if (!sipsRes.error && sipsRes.status === 0 && fs.existsSync(tmpPng) && fs.statSync(tmpPng).size > 0) {
          decodedOk = true;
          decodeBackend = 'sips';
        }
      }

      if (!decodedOk) {
        throw new Pilot2DError(
          `Failed to decode "${path.basename(safePath)}" via ffmpeg${process.platform === 'darwin' ? ' or sips' : ''}`,
          2,
          'DECODE_FAILED',
        );
      }
      image = decodePng(fs.readFileSync(tmpPng), { maxPixels: SHEET_MAX_DIM * SHEET_MAX_DIM });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (image.width > SHEET_MAX_DIM || image.height > SHEET_MAX_DIM) {
    throw new Pilot2DError(
      `Sheet dimensions ${image.width}x${image.height} exceed max ${SHEET_MAX_DIM}x${SHEET_MAX_DIM}`,
      2,
      'SHEET_TOO_LARGE',
    );
  }
  return { image, ext, decodeBackend, safePath };
}

function cropRegion(image, rx, ry, rw, rh) {
  const out = createImage(rw, rh, [0, 0, 0, 0]);
  const srcW = image.width;
  for (let y = 0; y < rh; y += 1) {
    const srcOff = ((ry + y) * srcW + rx) * 4;
    const dstOff = y * rw * 4;
    out.data.set(image.data.subarray(srcOff, srcOff + rw * 4), dstOff);
  }
  return out;
}

function medianValue(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function measureForeground(image, { bboxAlpha = 16, footAlpha = 48 } = {}) {
  const { width, height, data } = image;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let footMaxY = -1;
  let fgCount = 0;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const a = data[rowOff + x * 4 + 3];
      if (a < bboxAlpha) continue;
      fgCount += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (a >= footAlpha && y > footMaxY) footMaxY = y;
    }
  }

  if (fgCount === 0) return null;

  const fgW = maxX - minX + 1;
  const fgH = maxY - minY + 1;
  const footY = footMaxY >= 0 ? footMaxY : maxY;

  // Lower-body / core horizontal centroid (bottom 60% of foreground height, fallback to full fg)
  const bandStartY = minY + Math.floor(fgH * 0.4);
  let sumX = 0;
  let sumW = 0;
  for (let y = bandStartY; y <= maxY; y += 1) {
    const rowOff = y * width * 4;
    for (let x = minX; x <= maxX; x += 1) {
      const a = data[rowOff + x * 4 + 3];
      if (a < bboxAlpha) continue;
      sumX += x * a;
      sumW += a;
    }
  }
  if (sumW === 0) {
    for (let y = minY; y <= maxY; y += 1) {
      const rowOff = y * width * 4;
      for (let x = minX; x <= maxX; x += 1) {
        const a = data[rowOff + x * 4 + 3];
        if (a < bboxAlpha) continue;
        sumX += x * a;
        sumW += a;
      }
    }
  }

  return {
    fgCount,
    bbox: [minX, minY, fgW, fgH],
    minX,
    minY,
    maxX,
    maxY,
    footY,
    centroidX: sumW > 0 ? sumX / sumW : minX + (fgW - 1) * 0.5,
  };
}

function computeLoopClosureDelta(firstImg, lastImg) {
  const len = firstImg.width * firstImg.height * 4;
  let sumDelta = 0;
  let activePixels = 0;
  for (let i = 0; i < len; i += 4) {
    const a1 = firstImg.data[i + 3];
    const a2 = lastImg.data[i + 3];
    if (a1 < 16 && a2 < 16) continue;
    activePixels += 1;
    sumDelta += (
      Math.abs(firstImg.data[i] - lastImg.data[i]) +
      Math.abs(firstImg.data[i + 1] - lastImg.data[i + 1]) +
      Math.abs(firstImg.data[i + 2] - lastImg.data[i + 2]) +
      Math.abs(a1 - a2)
    ) / 4;
  }
  return activePixels > 0 ? Number((sumDelta / activePixels).toFixed(2)) : 0;
}

function blitAlphaOver(dst, src, destX, destY, scale = 1) {
  const drawW = Math.max(1, Math.round(src.width * scale));
  const drawH = Math.max(1, Math.round(src.height * scale));
  const xRatio = src.width / drawW;
  const yRatio = src.height / drawH;

  for (let dy = 0; dy < drawH; dy += 1) {
    const py = destY + dy;
    if (py < 0 || py >= dst.height) continue;
    const sy = Math.min(src.height - 1, Math.floor(dy * yRatio));
    for (let dx = 0; dx < drawW; dx += 1) {
      const px = destX + dx;
      if (px < 0 || px >= dst.width) continue;
      const sx = Math.min(src.width - 1, Math.floor(dx * xRatio));
      const si = (sy * src.width + sx) * 4;
      const sa = src.data[si + 3] / 255;
      if (sa <= 0) continue;
      const di = (py * dst.width + px) * 4;
      const da = dst.data[di + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      dst.data[di] = Math.round((src.data[si] * sa + dst.data[di] * da * (1 - sa)) / outA);
      dst.data[di + 1] = Math.round((src.data[si + 1] * sa + dst.data[di + 1] * da * (1 - sa)) / outA);
      dst.data[di + 2] = Math.round((src.data[si + 2] * sa + dst.data[di + 2] * da * (1 - sa)) / outA);
      dst.data[di + 3] = Math.round(outA * 255);
    }
  }
  return { drawW, drawH };
}

function drawDashedLineVertical(img, x, y0, y1, color, dash = 5, gap = 4) {
  const ix = Math.round(x);
  if (ix < 0 || ix >= img.width) return;
  for (let y = Math.max(0, y0); y <= Math.min(img.height - 1, y1); y += 1) {
    if (((y - y0) % (dash + gap)) < dash) {
      drawLine(img, ix, y, ix, y, color);
    }
  }
}

function drawPreviewApng({ cells, name, fps, anchorX, footY, footYDriftPx }) {
  const cellW = cells[0].width;
  const cellH = cells[0].height;
  const scale = Math.min(
    cellW < 180 ? Math.min(3, Math.floor(220 / Math.max(1, cellW)) || 1) : 1,
    384 / Math.max(1, Math.max(cellW, cellH)),
  );
  const effScale = Math.max(0.25, scale);
  const stageW = Math.max(240, Math.round(cellW * effScale) + 32);
  const stageH = Math.max(180, Math.round(cellH * effScale) + 24);
  const headerH = 34;
  const footerH = 22;
  const canvasW = stageW;
  const canvasH = headerH + stageH + footerH;
  const delayMs = Math.max(16, Math.round(1000 / fps));
  const checker = 12;

  const frames = cells.map((cell, i) => {
    const canvas = createImage(canvasW, canvasH, [18, 21, 28, 255]);
    // Checkerboard transparent backdrop
    for (let y = headerH; y < headerH + stageH; y += 1) {
      for (let x = 0; x < canvasW; x += 1) {
        const light = (Math.floor(x / checker) + Math.floor((y - headerH) / checker)) % 2 === 0;
        const v = light ? 214 : 182;
        const di = (y * canvasW + x) * 4;
        canvas.data[di] = v;
        canvas.data[di + 1] = v + 2;
        canvas.data[di + 2] = v + 6;
        canvas.data[di + 3] = 255;
      }
    }
    const drawW = Math.round(cell.width * effScale);
    const drawH = Math.round(cell.height * effScale);
    const ox = Math.floor((stageW - drawW) / 2);
    const oy = headerH + Math.floor((stageH - drawH) / 2);
    blitAlphaOver(canvas, cell, ox, oy, effScale);

    // Subtle crosshair guides at anchor
    const gx = ox + Math.round(anchorX * effScale);
    const gy = oy + Math.round(footY * effScale);
    fillRect(canvas, 0, gy, canvasW, 1, [34, 197, 94, 180]);
    drawDashedLineVertical(canvas, gx, headerH + 6, headerH + stageH - 6, [59, 130, 246, 170], 4, 4);

    // Header & footer bars outside sprite stage
    fillRect(canvas, 0, 0, canvasW, headerH, [13, 17, 23, 255]);
    fillRect(canvas, 0, headerH - 2, canvasW, 2, [56, 189, 248, 255]);
    drawText(canvas, `${name.slice(0, 14).toUpperCase()} PREVIEW`, 10, 12, [238, 242, 250, 255], 1);

    const fy = canvasH - footerH;
    fillRect(canvas, 0, fy, canvasW, footerH, [13, 17, 23, 255]);
    drawText(
      canvas,
      `F${String(i).padStart(2, '0')}/${cells.length}  ${fps}FPS  DRIFT:${footYDriftPx}PX`,
      10,
      fy + 8,
      [148, 163, 184, 255],
      1,
    );
    return { image: canvas, delayMs };
  });

  return encodeApng(frames, { width: canvasW, height: canvasH, defaultDelayMs: delayMs, loops: 0 });
}

function drawTreadmillApng({ cells, name, fps, anchorX, footY, treadmillSpeed, scaleJitterPct, footYDriftPx }) {
  const cellW = cells[0].width;
  const cellH = cells[0].height;
  const scale = Math.min(
    cellW < 180 ? Math.min(2.5, Math.floor(200 / Math.max(1, cellW)) || 1) : 1,
    300 / Math.max(1, cellH),
  );
  const effScale = Math.max(0.25, scale);
  const drawW = Math.round(cellW * effScale);
  const drawH = Math.round(cellH * effScale);

  const headerH = 42;
  const stageH = Math.max(200, drawH + 44);
  const floorBandH = 48;
  const footerH = 24;
  const canvasW = Math.max(460, Math.min(720, drawW + 220));
  const canvasH = headerH + stageH + floorBandH + footerH;
  const floorScreenY = headerH + stageH;
  const centerX = Math.round(canvasW / 2);
  const delayMs = Math.max(16, Math.round(1000 / fps));
  const dtSec = 1 / fps;
  const tickMinorPx = 20;
  const tickMajorPx = 80;

  // Ensure smooth scrolling stride wraps evenly across loop if possible
  const rawStepPx = treadmillSpeed * dtSec * effScale;

  const frames = cells.map((cell, i) => {
    const canvas = createImage(canvasW, canvasH, [16, 20, 28, 255]);

    // Studio sky / horizon backdrop gradient
    for (let y = headerH; y < floorScreenY; y += 1) {
      const t = (y - headerH) / Math.max(1, stageH);
      const r = Math.round(24 + t * 18);
      const g = Math.round(29 + t * 20);
      const b = Math.round(40 + t * 24);
      fillRect(canvas, 0, y, canvasW, 1, [r, g, b, 255]);
    }

    // Subtle vertical center anchor guide
    drawDashedLineVertical(canvas, centerX, headerH + 8, floorScreenY + floorBandH - 6, [56, 189, 248, 160], 6, 4);

    // Calibrated scrolling ground ruler / treadmill deck
    fillRect(canvas, 0, floorScreenY, canvasW, floorBandH, [28, 33, 44, 255]);
    const scrollPx = Math.round(i * rawStepPx);

    // Diagonal conveyor chevrons for unmistakable ground motion
    const stripePeriod = 40;
    const stripeOff = scrollPx % stripePeriod;
    for (let x = -stripePeriod; x < canvasW + stripePeriod; x += stripePeriod) {
      const sx = x - stripeOff;
      fillRect(canvas, sx, floorScreenY + 26, 16, floorBandH - 26, [38, 46, 62, 255]);
    }

    // Ruler tick marks (major every 80px, minor every 20px)
    const minorOff = scrollPx % tickMinorPx;
    for (let x = -tickMinorPx; x < canvasW + tickMinorPx; x += tickMinorPx) {
      const tx = x - minorOff;
      if (tx < 0 || tx >= canvasW) continue;
      const worldX = tx + scrollPx;
      const isMajor = Math.abs(worldX % tickMajorPx) < 1;
      const h = isMajor ? 18 : 9;
      fillRect(canvas, tx, floorScreenY, isMajor ? 2 : 1, h, isMajor ? [248, 250, 252, 255] : [148, 163, 184, 255]);
      if (isMajor && tx + 24 < canvasW) {
        drawText(canvas, `${Math.round(worldX / effScale)}`, tx + 4, floorScreenY + 12, [196, 208, 224, 255], 1);
      }
    }

    // Crisp emerald foot-baseline line
    fillRect(canvas, 0, floorScreenY, canvasW, 2, [52, 211, 153, 255]);

    // Grounded contact shadow ellipse right beneath actor
    const shRx = Math.max(18, Math.round(drawW * 0.28));
    for (let sy = -4; sy <= 4; sy += 1) {
      const rx = Math.round(shRx * Math.sqrt(Math.max(0, 1 - (sy * sy) / 20)));
      fillRect(canvas, centerX - rx, floorScreenY + sy, rx * 2, 1, [8, 10, 14, 90]);
    }

    // Blit frame pinned strictly so footY lands right on floorScreenY
    const ox = Math.round(centerX - anchorX * effScale);
    const oy = Math.round(floorScreenY - footY * effScale);
    blitAlphaOver(canvas, cell, ox, oy, effScale);

    // Top HUD bar outside playfield
    fillRect(canvas, 0, 0, canvasW, headerH, [10, 13, 19, 255]);
    fillRect(canvas, 0, headerH - 2, canvasW, 2, [52, 211, 153, 255]);
    drawText(canvas, `TREADMILL  ${name.slice(0, 14).toUpperCase()}`, 12, 9, [238, 242, 250, 255], 2);
    drawText(
      canvas,
      `SPEED:${Math.round(treadmillSpeed)}PX/S  FOOT_DRIFT:${footYDriftPx}PX  SCALE_JIT:${scaleJitterPct}%`,
      12,
      28,
      [148, 245, 172, 255],
      1,
    );

    // Bottom HUD bar
    const fy = canvasH - footerH;
    fillRect(canvas, 0, fy, canvasW, footerH, [10, 13, 19, 255]);
    drawText(
      canvas,
      `FRAME ${String(i + 1).padStart(2, '0')}/${String(cells.length).padStart(2, '0')}  |  ${fps}FPS  |  FLOOR_LINE=Y:${floorScreenY}`,
      12,
      fy + 8,
      [148, 163, 184, 255],
      1,
    );
    strokeRect(canvas, 0, headerH, canvasW, stageH + floorBandH, [48, 58, 76, 255], 1);
    return { image: canvas, delayMs };
  });

  return encodeApng(frames, { width: canvasW, height: canvasH, defaultDelayMs: delayMs, loops: 0 });
}

/**
 * Infer a sensible normalized cutout pivot [px, py] from a part's generic anatomical label.
 */
export function inferPartPivotNorm(partName) {
  const lower = String(partName ?? '').toLowerCase();
  if (/(?:^|[_-])(?:limb|leg|arm|fl|fr|bl|br|fore|hind|wing)(?:[_-]|$)|limb|leg|arm/.test(lower)) {
    return [0.5, 0.15];
  }
  if (/(?:^|[_-])(?:head|ear|ears|crest|helmet|jaw)(?:[_-]|$)|head|ear/.test(lower)) {
    return [0.5, 0.85];
  }
  if (/(?:^|[_-])(?:tail|cape|cloak|banner)(?:[_-]|$)|tail/.test(lower)) {
    return [0.12, 0.5];
  }
  return [0.5, 0.5];
}

function parsePartNames(partNamesCsv, count) {
  if (partNamesCsv === undefined || partNamesCsv === null || partNamesCsv === '') {
    return Array.from({ length: count }, (_, i) => `part_${String(i).padStart(2, '0')}`);
  }
  const rawList = Array.isArray(partNamesCsv)
    ? partNamesCsv.map((s) => String(s).trim())
    : String(partNamesCsv).split(',').map((s) => s.trim());
  const out = [];
  const seen = new Set();
  for (let i = 0; i < count; i += 1) {
    const raw = rawList[i] ?? `part_${String(i).padStart(2, '0')}`;
    const safe = validateAnimSlug(raw, '--part-names');
    if (seen.has(safe)) {
      throw new Pilot2DError(`Duplicate part name "${safe}" in --part-names`, 2, 'USAGE_ERROR');
    }
    seen.add(safe);
    out.push(safe);
  }
  return out;
}

function drawPartsContactSheet(partEntries, name) {
  const cardW = 196;
  const tileH = 160;
  const labelH = 44;
  const cardH = tileH + labelH;
  const pad = 12;
  const headerH = 46;
  const cols = Math.min(4, Math.max(1, partEntries.length));
  const rows = Math.ceil(partEntries.length / cols);
  const sheetW = Math.max(440, pad + cols * (cardW + pad));
  const sheetH = headerH + pad + rows * (cardH + pad);
  const checker = 10;

  const sheet = createImage(sheetW, sheetH, [14, 18, 25, 255]);
  fillRect(sheet, 0, 0, sheetW, headerH, [10, 13, 19, 255]);
  fillRect(sheet, 0, headerH - 2, sheetW, 2, [56, 189, 248, 255]);
  drawText(sheet, `PARTS SHEET  ${name.slice(0, 18).toUpperCase()}`, pad, 10, [238, 242, 250, 255], 2);
  drawText(
    sheet,
    `${partEntries.length} CUTOUT PART${partEntries.length === 1 ? '' : 'S'}  |  CYAN CROSSHAIR = SUGGESTED PIVOT`,
    pad,
    30,
    [148, 163, 184, 255],
    1,
  );

  partEntries.forEach((entry, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = pad + col * (cardW + pad);
    const y = headerH + pad + row * (cardH + pad);

    // Checkerboard background inside part tile
    for (let py = y; py < y + tileH; py += 1) {
      for (let px = x; px < x + cardW; px += 1) {
        const light = (Math.floor((px - x) / checker) + Math.floor((py - y) / checker)) % 2 === 0;
        const v = light ? 210 : 178;
        const di = (py * sheetW + px) * 4;
        sheet.data[di] = v;
        sheet.data[di + 1] = v + 2;
        sheet.data[di + 2] = v + 6;
        sheet.data[di + 3] = 255;
      }
    }

    const innerPad = 14;
    const scale = Math.min(
      (cardW - innerPad * 2) / Math.max(1, entry.image.width),
      (tileH - innerPad * 2) / Math.max(1, entry.image.height),
      2.5,
    );
    const drawW = Math.max(1, Math.round(entry.image.width * scale));
    const drawH = Math.max(1, Math.round(entry.image.height * scale));
    const ox = x + Math.floor((cardW - drawW) / 2);
    const oy = y + Math.floor((tileH - drawH) / 2);
    blitAlphaOver(sheet, entry.image, ox, oy, scale);

    // Draw suggested pivot crosshair
    const px = ox + Math.round(entry.pivotNorm[0] * drawW);
    const py = oy + Math.round(entry.pivotNorm[1] * drawH);
    fillRect(sheet, px - 10, py, 21, 2, [14, 165, 233, 255]);
    fillRect(sheet, px, py - 10, 2, 21, [14, 165, 233, 255]);
    fillRect(sheet, px - 2, py - 2, 5, 5, [239, 68, 68, 255]);

    // Label bar
    const ly = y + tileH;
    fillRect(sheet, x, ly, cardW, labelH, [22, 27, 38, 255]);
    drawText(sheet, entry.name.slice(0, 22).toUpperCase(), x + 8, ly + 8, [236, 240, 248, 255], 1);
    drawText(
      sheet,
      `${entry.size[0]}X${entry.size[1]}  P:${entry.pivotNorm[0].toFixed(2)},${entry.pivotNorm[1].toFixed(2)}`,
      x + 8,
      ly + 24,
      [125, 211, 252, 255],
      1,
    );
    strokeRect(sheet, x, y, cardW, cardH, [56, 70, 92, 255], 2);
  });

  return sheet;
}

/**
 * Ingest a multi-frame sprite sheet (`.png`/`.jpg`/`.jpeg`/`.webp`), slice cells,
 * apply per-frame matting, lock scale & foot baseline (or slice individual cutout parts
 * in `--mode parts`), and emit validated artifacts & report.
 */
export function ingestSpriteSheet({
  inPath,
  grid,
  outDir,
  mode = 'frames',
  partNames,
  keyColor = 'auto',
  matte = 'flood',
  tolerance = 24,
  feather = 18,
  cleanPockets = false,
  fps = 10,
  name,
  anchor = 'bottom-center',
  trimHeightLock = false,
  sliceFrames,
  loop = true,
  treadmillSpeed = 120,
} = {}) {
  if (!ALLOWED_SHEET_MODES.includes(mode)) {
    throw new Pilot2DError(
      `Invalid --mode "${mode}". Expected: ${ALLOWED_SHEET_MODES.join(', ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  if (!ALLOWED_SHEET_MATTES.includes(matte)) {
    throw new Pilot2DError(
      `Invalid --matte "${matte}". Expected: ${ALLOWED_SHEET_MATTES.join(', ')}`,
      2,
      'INVALID_MATTE_MODE',
    );
  }
  if (!ALLOWED_SHEET_ANCHORS.includes(anchor)) {
    throw new Pilot2DError(
      `Invalid --anchor "${anchor}". Expected: ${ALLOWED_SHEET_ANCHORS.join(', ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  if (!Number.isFinite(fps) || fps < 0.01 || fps > 240) {
    throw new Pilot2DError('--fps must be a finite number in [0.01, 240]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    throw new Pilot2DError('--tolerance must be a number in [0, 255]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(feather) || feather < 0 || feather > 120) {
    throw new Pilot2DError('--feather must be a number in [0, 120]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(treadmillSpeed) || treadmillSpeed < 0 || treadmillSpeed > 2000) {
    throw new Pilot2DError('--treadmill-speed must be a number in [0, 2000]', 2, 'USAGE_ERROR');
  }
  const effectiveKeyColor = keyColor === undefined || keyColor === null || keyColor === '' || keyColor === 'auto'
    ? 'auto'
    : normalizeKeyColorHex(keyColor);

  const parsedGrid = parseSheetGridSpec(grid);
  const selectedFrames = parseSliceFramesSpec(sliceFrames, parsedGrid.totalCells);
  const safeOutDir = assertSafeOutDir(outDir);

  const decoded = decodeSheetImage(inPath);
  const { image: sheetImg, ext: sourceExt, decodeBackend, safePath } = decoded;
  if (sheetImg.width < parsedGrid.cols || sheetImg.height < parsedGrid.rows) {
    throw new Pilot2DError(
      `Sheet ${sheetImg.width}x${sheetImg.height} is too small for grid ${parsedGrid.cols}x${parsedGrid.rows}`,
      2,
      'USAGE_ERROR',
    );
  }

  const defaultSlug = sanitizeFileStem(path.basename(safePath, path.extname(safePath)), 'anim');
  const safeName = validateAnimSlug(name ?? defaultSlug, '--name');

  // 1. Slice selected cells cleanly (non-overlapping integer tile partition) and run matting
  const rawItems = [];
  let maxHaloPct = 0;
  let cleanedPocketCount = 0;

  for (let i = 0; i < selectedFrames.length; i += 1) {
    const cellIdx = selectedFrames[i];
    const col = cellIdx % parsedGrid.cols;
    const row = Math.floor(cellIdx / parsedGrid.cols);
    const x0 = Math.floor((col * sheetImg.width) / parsedGrid.cols);
    const x1 = Math.floor(((col + 1) * sheetImg.width) / parsedGrid.cols);
    const y0 = Math.floor((row * sheetImg.height) / parsedGrid.rows);
    const y1 = Math.floor(((row + 1) * sheetImg.height) / parsedGrid.rows);
    const cw = x1 - x0;
    const ch = y1 - y0;
    if (cw < 1 || ch < 1 || cw > SHEET_MAX_CELL_DIM || ch > SHEET_MAX_CELL_DIM) {
      throw new Pilot2DError(`Cell ${cellIdx} size ${cw}x${ch} is out of valid range`, 2, 'USAGE_ERROR');
    }

    const cellImg = cropRegion(sheetImg, x0, y0, cw, ch);
    const matteRes = applyMatte(cellImg, matte, {
      keyColor: effectiveKeyColor,
      tolerance,
      feather,
      cleanPockets: Boolean(cleanPockets),
    });
    const meta = matteRes.meta ?? {};
    const haloPct = Number(meta.residualHaloPct ?? 0);
    const framePockets = Number(meta.cleanedPocketCount ?? 0);
    maxHaloPct = Math.max(maxHaloPct, haloPct);
    cleanedPocketCount += framePockets;

    const measured = measureForeground(matteRes.image);
    if (!measured) {
      throw new Pilot2DError(
        `Cell ${cellIdx} (frame ${i}) is empty after matting (0 foreground pixels with alpha >= 16)`,
        1,
        'SHEET_EMPTY_FRAME',
      );
    }
    rawItems.push({
      index: i,
      sourceCellIndex: cellIdx,
      image: matteRes.image,
      measured,
      rawBbox: measured.bbox,
      rawHeight: measured.bbox[3],
      haloPct: Number(haloPct.toFixed(2)),
      cleanedPocketCount: framePockets,
    });
  }

  // Dual-track `--mode parts`: trim tightly per part (padding 4px, NO cross-part height scaling)
  if (mode === 'parts') {
    const names = parsePartNames(partNames, rawItems.length);
    const partPad = 4;
    const partEntries = [];
    const partRecords = [];
    const partFilesRel = [];

    for (let i = 0; i < rawItems.length; i += 1) {
      const it = rawItems[i];
      const partName = names[i];
      const [bx, by, bw, bh] = it.measured.bbox;
      const tight = cropRegion(it.image, bx, by, bw, bh);
      const pw = bw + partPad * 2;
      const ph = bh + partPad * 2;
      const outImg = createImage(pw, ph, [0, 0, 0, 0]);
      blitImage(outImg, tight, partPad, partPad);

      const pivotNorm = inferPartPivotNorm(partName);
      const pivotPx = [
        Number((pivotNorm[0] * Math.max(1, pw - 1)).toFixed(2)),
        Number((pivotNorm[1] * Math.max(1, ph - 1)).toFixed(2)),
      ];
      const fileRel = `parts/${partName}.png`;
      partFilesRel.push(fileRel);
      partEntries.push({
        name: partName,
        image: outImg,
        size: [pw, ph],
        pivotNorm,
        pivotPx,
      });
      partRecords.push({
        name: partName,
        sourceCellIndex: it.sourceCellIndex,
        file: fileRel,
        size: [pw, ph],
        pivotNorm,
        pivotPx,
        haloPct: it.haloPct,
        cleanedPocketCount: it.cleanedPocketCount,
      });
    }

    ensureDir(safeOutDir);
    for (const rel of [...partFilesRel, PARTS_MANIFEST_FILE, PARTS_CONTACT_SHEET_FILE, SHEET_INGEST_REPORT_FILE]) {
      resolveContainedPath(safeOutDir, rel, { mustExist: false, rejectSymlinkLeaf: true });
    }
    for (let i = 0; i < partEntries.length; i += 1) {
      writeFileContained(safeOutDir, partFilesRel[i], encodePng(partEntries[i].image));
    }

    const contactSheet = drawPartsContactSheet(partEntries, safeName);
    writeFileContained(safeOutDir, PARTS_CONTACT_SHEET_FILE, encodePng(contactSheet));

    const manifest = {
      name: safeName,
      mode: 'parts',
      partCount: partRecords.length,
      parts: partRecords,
      contactSheet: PARTS_CONTACT_SHEET_FILE,
    };
    writeFileContained(safeOutDir, PARTS_MANIFEST_FILE, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    const partsReport = {
      $schema: SHEET_INGEST_REPORT_SCHEMA_URI,
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      ok: true,
      mode: 'parts',
      name: safeName,
      sourceExt,
      decodeBackend,
      grid: { cols: parsedGrid.cols, rows: parsedGrid.rows },
      selectedFrames,
      matte: {
        mode: matte,
        keyColor: effectiveKeyColor,
        tolerance,
        feather,
        cleanPockets: Boolean(cleanPockets),
      },
      maxHaloPct: Number(maxHaloPct.toFixed(2)),
      cleanedPocketCount,
      artifacts: {
        parts: partFilesRel,
        partsManifest: PARTS_MANIFEST_FILE,
        partsContactSheet: PARTS_CONTACT_SHEET_FILE,
        report: SHEET_INGEST_REPORT_FILE,
      },
      parts: partRecords,
    };

    const validation = validateSheetIngestReport(partsReport);
    if (!validation.ok) {
      throw new Pilot2DError(
        `Generated sheet-ingest-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
        2,
        'INVALID_SHEET_INGEST_REPORT',
      );
    }
    writeFileContained(safeOutDir, SHEET_INGEST_REPORT_FILE, JSON.stringify(partsReport, null, 2) + '\n', 'utf8');
    return { report: partsReport, exitCode: 0 };
  }

  // 2. Scale normalization (--trim-height-lock)
  const medianHeight = Math.max(1, medianValue(rawItems.map((it) => it.rawHeight)));
  const normalizedItems = rawItems.map((it) => {
    const [bx, by, bw, bh] = it.measured.bbox;
    let tight = cropRegion(it.image, bx, by, bw, bh);
    let scaleApplied = 1.0;

    if (trimHeightLock) {
      scaleApplied = Math.min(1.38, Math.max(0.72, medianHeight / it.rawHeight));
      const newW = Math.max(1, Math.round(bw * scaleApplied));
      const newH = Math.max(1, Math.round(bh * scaleApplied));
      if (newW !== bw || newH !== bh) {
        tight = resizeBilinear(tight, newW, newH);
      }
    }

    const nm = measureForeground(tight);
    if (!nm) {
      throw new Pilot2DError(
        `Cell ${it.sourceCellIndex} became empty after scaling`,
        1,
        'SHEET_EMPTY_FRAME',
      );
    }
    return {
      ...it,
      tight,
      scaleApplied: Number(scaleApplied.toFixed(4)),
      nm,
    };
  });

  const normHeights = normalizedItems.map((it) => it.nm.bbox[3]);
  const medNormH = Math.max(1, medianValue(normHeights));
  const minNormH = Math.min(...normHeights);
  const maxNormH = Math.max(...normHeights);
  const scaleJitterPct = Number((((maxNormH - minNormH) / medNormH) * 100).toFixed(2));

  // 3. Compute uniform cell [outW, outH] with >= 8px margin on all sides and zero clipping
  const margin = 10;
  let maxLeft = 0;
  let maxRight = 0;
  let maxAboveFoot = 0;
  let maxBelowFoot = 0;
  let maxBoxW = 0;
  let maxBoxH = 0;

  for (const it of normalizedItems) {
    const { minX, minY, maxX, maxY, footY, centroidX, bbox } = it.nm;
    maxBoxW = Math.max(maxBoxW, bbox[2]);
    maxBoxH = Math.max(maxBoxH, bbox[3]);
    maxLeft = Math.max(maxLeft, Math.ceil(centroidX - minX));
    maxRight = Math.max(maxRight, Math.ceil(maxX - centroidX + 1));
    maxAboveFoot = Math.max(maxAboveFoot, Math.ceil(footY - minY));
    maxBelowFoot = Math.max(maxBelowFoot, Math.ceil(maxY - footY));
  }

  let outW;
  let outH;
  let anchorX;
  let footYTarget;
  if (anchor === 'bottom-center') {
    const halfW = Math.max(maxLeft, maxRight);
    outW = Math.max(16, (halfW + margin) * 2);
    const padBottom = Math.max(margin, maxBelowFoot + 8);
    outH = Math.max(16, maxAboveFoot + 1 + margin + padBottom);
    anchorX = Math.round(outW / 2);
    footYTarget = outH - padBottom;
  } else {
    outW = Math.max(16, maxBoxW + margin * 2);
    outH = Math.max(16, maxBoxH + margin * 2);
    anchorX = Math.round(outW / 2);
    footYTarget = Math.round(outH / 2);
  }

  if (outW > SHEET_MAX_CELL_DIM || outH > SHEET_MAX_CELL_DIM) {
    throw new Pilot2DError(
      `Normalized frame cell ${outW}x${outH} exceeds max ${SHEET_MAX_CELL_DIM}x${SHEET_MAX_CELL_DIM}`,
      2,
      'USAGE_ERROR',
    );
  }

  // 4. Place frames strictly locked onto anchor
  const cells = [];
  const regions = [];
  const frameRecords = [];
  const frameFilesRel = [];
  const placedFootYs = [];
  const placedCentroidXs = [];

  const stripW = outW * normalizedItems.length;
  const stripH = outH;
  const stripImg = createImage(stripW, stripH, [0, 0, 0, 0]);

  for (let i = 0; i < normalizedItems.length; i += 1) {
    const it = normalizedItems[i];
    const cell = createImage(outW, outH, [0, 0, 0, 0]);
    let ox;
    let oy;
    if (anchor === 'bottom-center') {
      ox = Math.round(anchorX - it.nm.centroidX);
      oy = Math.round(footYTarget - it.nm.footY);
    } else {
      const [bx, by, bw, bh] = it.nm.bbox;
      ox = Math.round((outW - bw) / 2) - bx;
      oy = Math.round((outH - bh) / 2) - by;
    }
    blitImage(cell, it.tight, ox, oy);
    const placed = measureForeground(cell);
    const actualFootY = placed ? placed.footY : footYTarget;
    const actualCentroidX = placed ? Number(placed.centroidX.toFixed(2)) : anchorX;
    placedFootYs.push(actualFootY);
    placedCentroidXs.push(actualCentroidX);

    const frameRel = `frames/f${String(i).padStart(2, '0')}.png`;
    frameFilesRel.push(frameRel);
    const region = { x: i * outW, y: 0, w: outW, h: outH };
    regions.push(region);
    blitImage(stripImg, cell, region.x, region.y);
    cells.push(cell);

    frameRecords.push({
      index: i,
      sourceCellIndex: it.sourceCellIndex,
      file: frameRel,
      region,
      rawBbox: it.rawBbox,
      rawHeight: it.rawHeight,
      scaleApplied: it.scaleApplied,
      footY: actualFootY,
      centroidX: actualCentroidX,
      haloPct: it.haloPct,
      cleanedPocketCount: it.cleanedPocketCount,
    });
  }

  const footYDriftPx = placedFootYs.length > 0
    ? Number((Math.max(...placedFootYs) - Math.min(...placedFootYs)).toFixed(2))
    : 0;
  const centroidDriftPx = placedCentroidXs.length > 0
    ? Number((Math.max(...placedCentroidXs) - Math.min(...placedCentroidXs)).toFixed(2))
    : 0;
  const loopClosureDelta = cells.length >= 2
    ? computeLoopClosureDelta(cells[0], cells[cells.length - 1])
    : 0;

  // 5. Build artifact filenames & pre-check containment before writing
  const stripFile = `${safeName}_strip.png`;
  const tresFile = `${safeName}.tres`;
  const spriteFramesJsonFile = `${safeName}-spriteframes.json`;
  const previewApngFile = `${safeName}_preview.apng`;
  const treadmillApngFile = `${safeName}_treadmill.apng`;

  ensureDir(safeOutDir);
  for (const rel of [
    ...frameFilesRel,
    stripFile,
    tresFile,
    spriteFramesJsonFile,
    previewApngFile,
    treadmillApngFile,
    SHEET_INGEST_REPORT_FILE,
  ]) {
    resolveContainedPath(safeOutDir, rel, { mustExist: false, rejectSymlinkLeaf: true });
  }

  // Write individual frames
  for (let i = 0; i < cells.length; i += 1) {
    writeFileContained(safeOutDir, frameFilesRel[i], encodePng(cells[i]));
  }
  // Write strip PNG
  writeFileContained(safeOutDir, stripFile, encodePng(stripImg));
  // Write Godot 4 SpriteFrames .tres referencing <name>_strip.png
  const tresContent = formatSpriteFramesTres({
    sheetResPath: `res://assets/sprites/${stripFile}`,
    animName: safeName,
    fps,
    loop: Boolean(loop),
    regions,
  });
  writeFileContained(safeOutDir, tresFile, tresContent, 'utf8');
  // Write <name>-spriteframes.json
  const spriteFramesMeta = {
    name: safeName,
    fps,
    loop: Boolean(loop),
    anchor,
    footAnchor: [anchorX, footYTarget],
    cellSize: [outW, outH],
    frameCount: cells.length,
    stripFile,
    tresFile,
    frames: frameRecords.map((fr) => ({
      index: fr.index,
      file: fr.file,
      region: fr.region,
      footY: fr.footY,
      centroidX: fr.centroidX,
    })),
  };
  writeFileContained(safeOutDir, spriteFramesJsonFile, JSON.stringify(spriteFramesMeta, null, 2) + '\n', 'utf8');
  // Write preview APNG & treadmill APNG
  const previewBuf = drawPreviewApng({
    cells,
    name: safeName,
    fps,
    anchorX,
    footY: footYTarget,
    footYDriftPx,
  });
  writeFileContained(safeOutDir, previewApngFile, previewBuf);

  const treadmillBuf = drawTreadmillApng({
    cells,
    name: safeName,
    fps,
    anchorX,
    footY: footYTarget,
    treadmillSpeed,
    scaleJitterPct,
    footYDriftPx,
  });
  writeFileContained(safeOutDir, treadmillApngFile, treadmillBuf);

  const report = {
    $schema: SHEET_INGEST_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok: true,
    mode: 'frames',
    name: safeName,
    sourceExt,
    decodeBackend,
    grid: { cols: parsedGrid.cols, rows: parsedGrid.rows },
    selectedFrames,
    frameCount: cells.length,
    fps,
    loop: Boolean(loop),
    matte: {
      mode: matte,
      keyColor: effectiveKeyColor,
      tolerance,
      feather,
      cleanPockets: Boolean(cleanPockets),
    },
    anchor,
    trimHeightLock: Boolean(trimHeightLock),
    treadmillSpeed,
    cellSize: [outW, outH],
    footAnchor: [anchorX, footYTarget],
    scaleJitterPct,
    footYDriftPx,
    centroidDriftPx,
    maxHaloPct: Number(maxHaloPct.toFixed(2)),
    loopClosureDelta,
    cleanedPocketCount,
    artifacts: {
      frames: frameFilesRel,
      strip: stripFile,
      tres: tresFile,
      spriteFramesJson: spriteFramesJsonFile,
      previewApng: previewApngFile,
      treadmillApng: treadmillApngFile,
      report: SHEET_INGEST_REPORT_FILE,
    },
    frames: frameRecords,
  };

  const validation = validateSheetIngestReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated sheet-ingest-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_SHEET_INGEST_REPORT',
    );
  }
  writeFileContained(safeOutDir, SHEET_INGEST_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return { report, exitCode: 0 };
}
