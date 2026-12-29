import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  readJsonFileSafe,
  resolveContainedPath,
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
import { encodeApng } from '../imaging/apng.mjs';
import { naturalCompareNames } from '../asset/anim.mjs';
import { containsHostPath } from '../schema/export.mjs';
import {
  MOTION_AUDIT_REPORT_SCHEMA_URI,
  validateMotionAuditReport,
} from '../schema/motion-audit.mjs';

export const MOTION_MIN_FRAMES = 2;
export const MOTION_MAX_FRAMES = 64;
export const MOTION_MAX_FRAME_DIM = 4096;
export const MOTION_FILMSTRIP_FILE = 'motion-filmstrip.png';
export const MOTION_SHOWCASE_FILE = 'motion-showcase.apng';
export const MOTION_REPORT_FILE = 'motion-audit-report.json';

const MOVING_PAIR_MIN_PX = 2.0;
const RGB_DIFF_THRESHOLD = 14;
const REGISTRATION_RADIUS_PX = 2;
const CORE_WIDTH_RATIO = 0.60;
const CORE_HEIGHT_RATIO = 0.65;

function assertSafeDir(dirPath, label) {
  assertNoNullByte(dirPath, label);
  const resolved = path.resolve(dirPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`Directory not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isDirectory()) {
    throw new Pilot2DError(`Expected directory for ${label}`, 2, 'NOT_DIR');
  }
  return resolved;
}

function assertSafeRegularFile(filePath, label) {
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

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function parseActorBoxes(raw, frameFiles) {
  let entries;
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (raw && typeof raw === 'object' && Array.isArray(raw.frames)) {
    entries = raw.frames;
  } else if (raw && typeof raw === 'object' && Array.isArray(raw.boxes)) {
    entries = raw.boxes;
  } else {
    throw new Pilot2DError(
      'Invalid --actor-boxes JSON: expected array or { frames: [...] } or { boxes: [...] }',
      2,
      'INVALID_ACTOR_BOXES',
    );
  }

  if (entries.length === 0) {
    throw new Pilot2DError('--actor-boxes contains 0 observations', 2, 'INVALID_ACTOR_BOXES');
  }

  const fileToIdx = new Map(frameFiles.map((f, i) => [f, i]));
  const parsed = [];

  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Pilot2DError(`--actor-boxes[${i}] must be an object`, 2, 'INVALID_ACTOR_BOXES');
    }
    let frameIdx = -1;
    if (Number.isInteger(item.frame)) {
      frameIdx = item.frame;
    } else if (typeof item.frame === 'string' && fileToIdx.has(item.frame)) {
      frameIdx = fileToIdx.get(item.frame);
    } else {
      throw new Pilot2DError(
        `--actor-boxes[${i}].frame (${String(item.frame)}) does not match any frame index or PNG filename`,
        2,
        'INVALID_ACTOR_BOXES',
      );
    }
    if (frameIdx < 0 || frameIdx >= frameFiles.length) {
      throw new Pilot2DError(
        `--actor-boxes[${i}].frame index ${frameIdx} out of bounds (0..${frameFiles.length - 1})`,
        2,
        'INVALID_ACTOR_BOXES',
      );
    }
    if (
      typeof item.actor !== 'string' ||
      item.actor.trim().length === 0 ||
      item.actor.length > 64 ||
      containsHostPath(item.actor)
    ) {
      throw new Pilot2DError(
        `--actor-boxes[${i}].actor must be a non-empty identifier (<= 64 chars, no host paths)`,
        2,
        'INVALID_ACTOR_BOXES',
      );
    }
    const { x, y, w, h } = item;
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(w) ||
      !Number.isFinite(h) ||
      w <= 0 ||
      h <= 0
    ) {
      throw new Pilot2DError(
        `--actor-boxes[${i}] requires finite x, y and positive w, h`,
        2,
        'INVALID_ACTOR_BOXES',
      );
    }
    parsed.push({
      frameIdx,
      actor: item.actor.trim(),
      x,
      y,
      w,
      h,
      cx: x + w * 0.5,
      cy: y + h * 0.5,
    });
  }

  return parsed;
}

function computeCoreRoi(box, imgW, imgH, coreW, coreH) {
  const x0 = Math.round(box.cx - coreW * 0.5);
  const y0 = Math.round(box.cy - coreH * 0.5);
  const clampedX0 = Math.max(0, Math.min(imgW - 1, x0));
  const clampedY0 = Math.max(0, Math.min(imgH - 1, y0));
  const effW = Math.max(1, Math.min(coreW, imgW - clampedX0));
  const effH = Math.max(1, Math.min(coreH, imgH - clampedY0));
  return { x0: clampedX0, y0: clampedY0, w: effW, h: effH };
}

function isInsideAnyBox(x, y, boxes, margin = 4) {
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i];
    if (x >= b.x - margin && x <= b.x + b.w + margin && y >= b.y - margin && y <= b.y + b.h + margin) {
      return true;
    }
  }
  return false;
}

function estimateRowBgShift(imgA, imgB, boxA, boxB, coreA, allBoxesOnPair = []) {
  // Sample exterior background pixels strictly outside ALL actor boxes on frames t and t+1
  // across the core ROI Y-band (so sibling actors in the same Y-band never corrupt bg shift!).
  const w = Math.min(imgA.width, imgB.width);
  const h = Math.min(imgA.height, imgB.height);
  const exclusionBoxes = allBoxesOnPair.length > 0 ? allBoxesOnPair : [boxA, boxB];
  const y0 = coreA.y0;
  const y1 = Math.min(h, coreA.y0 + coreA.h);
  const samples = [];
  for (let y = y0; y < y1; y += 3) {
    for (let x = 4; x < w - 4; x += 6) {
      if (isInsideAnyBox(x, y, exclusionBoxes, 4)) continue;
      samples.push([x, y]);
    }
  }
  if (samples.length < 12) return null;

  const actorDx = Math.round(boxB.cx - boxA.cx);
  const actorDy = Math.round(boxB.cy - boxA.cy);
  let bestDx = 0;
  let bestDy = 0;
  let bestL1 = Infinity;
  const aData = imgA.data;
  const bData = imgB.data;
  const aW = imgA.width;
  const bW = imgB.width;
  const bH = imgB.height;

  const evalShift = (dx, dy) => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const [x, y] = samples[i];
      const bx = x + dx;
      const by = y + dy;
      if (bx < 0 || bx >= bW || by < 0 || by >= bH) continue;
      const ai = (y * aW + x) * 4;
      const bi = (by * bW + bx) * 4;
      sum += (
        Math.abs(aData[ai] - bData[bi]) +
        Math.abs(aData[ai + 1] - bData[bi + 1]) +
        Math.abs(aData[ai + 2] - bData[bi + 2])
      ) / 3;
      count += 1;
    }
    return count >= 8 ? sum / count : Infinity;
  };

  const actorShiftL1 = evalShift(actorDx, actorDy);

  // Coarse 1D horizontal pass (fast path for static & horizontal side-scrollers)
  for (let dx = -64; dx <= 64; dx += 2) {
    const l1 = evalShift(dx, 0);
    if (l1 < bestL1) {
      bestL1 = l1;
      bestDx = dx;
      bestDy = 0;
    }
  }
  // If horizontal-only match is not crisp, check coarse 2D diagonal camera/background scroll
  if (bestL1 > 6) {
    for (let dy = -16; dy <= 16; dy += 4) {
      if (dy === 0) continue;
      for (let dx = -48; dx <= 48; dx += 4) {
        const l1 = evalShift(dx, dy);
        if (l1 < bestL1) {
          bestL1 = l1;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
  }
  // Refine ±2px in both axes around best coarse shift
  const baseDx = bestDx;
  const baseDy = bestDy;
  for (let dy = baseDy - 2; dy <= baseDy + 2; dy += 1) {
    for (let dx = baseDx - 2; dx <= baseDx + 2; dx += 1) {
      if (dx === baseDx && dy === baseDy) continue;
      const l1 = evalShift(dx, dy);
      if (l1 < bestL1) {
        bestL1 = l1;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // Only enable background-gap masking when exterior shift is clearly distinct from actor shift
  if (bestL1 <= 14 && Math.hypot(bestDx - actorDx, bestDy - actorDy) >= 4 && bestL1 < actorShiftL1) {
    return { dx: bestDx, dy: bestDy };
  }
  return null;
}

function compareRegions(imgA, ax0, ay0, imgB, bx0, by0, w, h, shiftX, shiftY, bgShift = null) {
  let sumL1 = 0;
  let diffCount = 0;
  let total = 0;
  const aData = imgA.data;
  const bData = imgB.data;
  const aW = imgA.width;
  const aH = imgA.height;
  const bW = imgB.width;
  const bH = imgB.height;

  for (let py = 0; py < h; py += 1) {
    const ay = ay0 + py;
    const by = by0 + py + shiftY;
    if (ay < 0 || ay >= aH || by < 0 || by >= bH) continue;
    const aRow = ay * aW * 4;
    const bRow = by * bW * 4;
    for (let px = 0; px < w; px += 1) {
      const ax = ax0 + px;
      const bx = bx0 + px + shiftX;
      if (ax < 0 || ax >= aW || bx < 0 || bx >= bW) continue;
      const ai = aRow + ax * 4;
      const bi = bRow + bx * 4;
      const delta = (
        Math.abs(aData[ai] - bData[bi]) +
        Math.abs(aData[ai + 1] - bData[bi + 1]) +
        Math.abs(aData[ai + 2] - bData[bi + 2])
      ) / 3;
      if (bgShift !== null && delta > RGB_DIFF_THRESHOLD) {
        const bgX = ax + bgShift.dx;
        const bgY = ay + bgShift.dy;
        if (bgX >= 0 && bgX < bW && bgY >= 0 && bgY < bH) {
          const bgi = (bgY * bW + bgX) * 4;
          const bgDelta = (
            Math.abs(aData[ai] - bData[bgi]) +
            Math.abs(aData[ai + 1] - bData[bgi + 1]) +
            Math.abs(aData[ai + 2] - bData[bgi + 2])
          ) / 3;
          // Pixel belongs to the background/scrolling floor seen through a silhouette gap
          if (bgDelta <= RGB_DIFF_THRESHOLD) {
            continue;
          }
        }
      }
      sumL1 += delta;
      if (delta > RGB_DIFF_THRESHOLD) diffCount += 1;
      total += 1;
    }
  }

  if (total === 0) {
    return { meanL1: 0, diffPct: 0, pixels: 0 };
  }
  return {
    meanL1: sumL1 / total,
    diffPct: (diffCount / total) * 100,
    pixels: total,
  };
}

function analyzeFramePair(imgA, boxA, imgB, boxB, allBoxesOnPair = []) {
  const stepDispPx = Math.hypot(boxB.cx - boxA.cx, boxB.cy - boxA.cy);
  const fullW = Math.max(4, Math.round(Math.min(boxA.w, boxB.w)));
  const fullH = Math.max(4, Math.round(Math.min(boxA.h, boxB.h)));
  const coreW = Math.max(4, Math.round(fullW * CORE_WIDTH_RATIO));
  const coreH = Math.max(4, Math.round(fullH * CORE_HEIGHT_RATIO));

  const coreA = computeCoreRoi(boxA, imgA.width, imgA.height, coreW, coreH);
  const coreB = computeCoreRoi(boxB, imgB.width, imgB.height, coreW, coreH);
  const matchW = Math.min(coreA.w, coreB.w);
  const matchH = Math.min(coreA.h, coreB.h);
  const bgShift = stepDispPx >= MOVING_PAIR_MIN_PX
    ? estimateRowBgShift(imgA, imgB, boxA, boxB, coreA, allBoxesOnPair)
    : null;

  // ±2px local registration search minimizing mean L1 RGB error on inner core body ROI
  // (masking confirmed scrolling/static background pixels visible through limb/silhouette gaps)
  let best = { dx: 0, dy: 0, meanL1: Infinity, diffPct: 100 };
  for (let dy = -REGISTRATION_RADIUS_PX; dy <= REGISTRATION_RADIUS_PX; dy += 1) {
    for (let dx = -REGISTRATION_RADIUS_PX; dx <= REGISTRATION_RADIUS_PX; dx += 1) {
      const res = compareRegions(imgA, coreA.x0, coreA.y0, imgB, coreB.x0, coreB.y0, matchW, matchH, dx, dy, bgShift);
      if (res.pixels > 0 && res.meanL1 < best.meanL1) {
        best = { dx, dy, meanL1: res.meanL1, diffPct: res.diffPct };
      }
    }
  }
  if (!Number.isFinite(best.meanL1)) {
    best = { dx: 0, dy: 0, meanL1: 0, diffPct: 0 };
  }

  // Full bounding-box diff WITHOUT background gap masking for transparency
  const fullA = computeCoreRoi(boxA, imgA.width, imgA.height, fullW, fullH);
  const fullB = computeCoreRoi(boxB, imgB.width, imgB.height, fullW, fullH);
  const fullMatchW = Math.min(fullA.w, fullB.w);
  const fullMatchH = Math.min(fullA.h, fullB.h);
  const fullRes = compareRegions(
    imgA,
    fullA.x0,
    fullA.y0,
    imgB,
    fullB.x0,
    fullB.y0,
    fullMatchW,
    fullMatchH,
    best.dx,
    best.dy,
    null,
  );

  return {
    fromFrame: boxA.frameIdx,
    toFrame: boxB.frameIdx,
    stepDispPx: Number(stepDispPx.toFixed(2)),
    bestShift: [best.dx, best.dy],
    coreInternalDiffPct: Number(best.diffPct.toFixed(2)),
    fullBoxDiffPct: Number(fullRes.diffPct.toFixed(2)),
    meanCoreL1: Number(best.meanL1.toFixed(2)),
    moving: stepDispPx >= MOVING_PAIR_MIN_PX,
    flagged: false,
  };
}

function computeActionEnvelope(observations, frameW, frameH, padRatio = 0.22) {
  let minX = frameW;
  let minY = frameH;
  let maxX = 0;
  let maxY = 0;
  for (const obs of observations) {
    minX = Math.min(minX, obs.x);
    minY = Math.min(minY, obs.y);
    maxX = Math.max(maxX, obs.x + obs.w);
    maxY = Math.max(maxY, obs.y + obs.h);
  }
  const spanW = Math.max(32, maxX - minX);
  const spanH = Math.max(32, maxY - minY);
  const padX = Math.max(24, Math.round(spanW * padRatio));
  const padY = Math.max(24, Math.round(spanH * 0.30));
  const x0 = Math.max(0, Math.floor(minX - padX));
  const y0 = Math.max(0, Math.floor(minY - padY));
  const x1 = Math.min(frameW, Math.ceil(maxX + padX));
  const y1 = Math.min(frameH, Math.ceil(maxY + padY));
  return { x: x0, y: y0, w: Math.max(16, x1 - x0), h: Math.max(16, y1 - y0) };
}

function blitCropPreserveAspect(dst, src, crop, boxX, boxY, boxW, boxH) {
  const scale = Math.min(boxW / Math.max(1, crop.w), boxH / Math.max(1, crop.h));
  const drawW = Math.max(1, Math.round(crop.w * scale));
  const drawH = Math.max(1, Math.round(crop.h * scale));
  const ox = boxX + Math.floor((boxW - drawW) / 2);
  const oy = boxY + Math.floor((boxH - drawH) / 2);
  const xRatio = crop.w / drawW;
  const yRatio = crop.h / drawH;

  for (let dy = 0; dy < drawH; dy += 1) {
    const sy = Math.min(src.height - 1, crop.y + Math.floor(dy * yRatio));
    const py = oy + dy;
    for (let dx = 0; dx < drawW; dx += 1) {
      const sx = Math.min(src.width - 1, crop.x + Math.floor(dx * xRatio));
      const px = ox + dx;
      const si = (sy * src.width + sx) * 4;
      const di = (py * dst.width + px) * 4;
      dst.data[di] = src.data[si];
      dst.data[di + 1] = src.data[si + 1];
      dst.data[di + 2] = src.data[si + 2];
      dst.data[di + 3] = 255;
    }
  }
  return { ox, oy, drawW, drawH, scale };
}

function drawCornerTicks(img, x, y, w, h, color, len = 6) {
  const l = Math.max(2, Math.min(len, Math.floor(Math.min(w, h) / 3)));
  fillRect(img, x, y, l, 1, color);
  fillRect(img, x, y, 1, l, color);
  fillRect(img, x + w - l, y, l, 1, color);
  fillRect(img, x + w - 1, y, 1, l, color);
  fillRect(img, x, y + h - 1, l, 1, color);
  fillRect(img, x, y + h - l, 1, l, color);
  fillRect(img, x + w - l, y + h - 1, l, 1, color);
  fillRect(img, x + w - 1, y + h - l, 1, l, color);
}

function pickSampledIndices(total, maxCount = 16) {
  if (total <= maxCount) return Array.from({ length: total }, (_, i) => i);
  const out = [];
  for (let i = 0; i < maxCount; i += 1) {
    out.push(Math.round((i * (total - 1)) / (maxCount - 1)));
  }
  return [...new Set(out)];
}

function buildMotionFilmstrip({ images, observations, actors, findings, envelope }) {
  const indices = pickSampledIndices(images.length, 16);
  const flaggedFrameSet = new Set();
  for (const f of findings) {
    for (const fi of f.flaggedFrames) flaggedFrameSet.add(fi);
  }

  // Per-frame lookup for overlay stats (aggregate primary moving actor / worst core diff)
  const frameStats = new Map();
  const frameBoxes = new Map();
  for (const obs of observations) {
    if (!frameBoxes.has(obs.frameIdx)) frameBoxes.set(obs.frameIdx, []);
    frameBoxes.get(obs.frameIdx).push(obs);
  }
  for (const actor of actors) {
    let cumDisp = 0;
    for (const p of actor.pairs) {
      cumDisp += p.stepDispPx;
      const existing = frameStats.get(p.toFrame);
      if (!existing || p.coreInternalDiffPct < existing.coreDiff) {
        frameStats.set(p.toFrame, {
          cumDisp,
          stepDisp: p.stepDispPx,
          coreDiff: p.coreInternalDiffPct,
          fullDiff: p.fullBoxDiffPct,
          flagged: p.flagged,
        });
      }
    }
  }

  const envAspect = envelope.w / Math.max(1, envelope.h);
  const tileH = 148;
  const tileW = Math.max(148, Math.min(260, Math.round(tileH * envAspect)));
  const topBarH = 26;
  const botBarH = 28;
  const pad = 10;
  const cols = indices.length <= 4 ? indices.length : indices.length <= 8 ? 4 : Math.min(8, Math.ceil(indices.length / 2));
  const rows = Math.ceil(indices.length / cols);
  const headerH = 48;
  const canvasW = Math.max(520, pad + cols * (tileW + pad));
  const cardH = topBarH + tileH + botBarH;
  const canvasH = headerH + pad + rows * (cardH + pad);
  const ok = findings.length === 0;

  const canvas = createImage(canvasW, canvasH, [13, 17, 23, 255]);
  fillRect(canvas, 0, 0, canvasW, headerH, [9, 12, 18, 255]);
  fillRect(canvas, 0, headerH - 2, canvasW, 2, ok ? [52, 211, 153, 255] : [239, 68, 68, 255]);

  fillRect(canvas, pad, 11, ok ? 68 : 204, 24, ok ? [22, 101, 52, 255] : [153, 27, 27, 255]);
  drawText(canvas, ok ? 'PASS' : 'STATIC_SPRITE_SLIDE', pad + 10, 17, [255, 255, 255, 255], 1);
  const headerSummary = `MOTION AUDIT  ${images.length} FRAMES  ACTORS:${actors.length}  FINDINGS:${findings.length}`;
  drawText(canvas, headerSummary, pad + (ok ? 80 : 216), 17, [226, 232, 240, 255], 1);

  indices.forEach((fi, pos) => {
    const col = pos % cols;
    const row = Math.floor(pos / cols);
    const x = pad + col * (tileW + pad);
    const y = headerH + pad + row * (cardH + pad);
    const st = frameStats.get(fi);
    const isFlagged = flaggedFrameSet.has(fi) || Boolean(st?.flagged);
    const borderCol = isFlagged
      ? [239, 68, 68, 255]
      : st
        ? [52, 211, 153, 255]
        : [100, 116, 139, 255];

    // Dark top bar outside viewport crop
    fillRect(canvas, x, y, tileW, topBarH, [20, 24, 33, 255]);
    const dispLabel = st ? `DISP:+${Math.round(st.cumDisp)}PX` : 'DISP:+0PX';
    drawText(canvas, `F${String(fi).padStart(2, '0')} ${dispLabel}`, x + 7, y + 9, [236, 240, 248, 255], 1);

    // Viewport crop (strictly aspect-preserving, zero stretch!)
    const viewY = y + topBarH;
    fillRect(canvas, x, viewY, tileW, tileH, [10, 12, 18, 255]);
    const fit = blitCropPreserveAspect(canvas, images[fi], envelope, x, viewY, tileW, tileH);

    // Draw subtle actor box & inner core ROI ticks
    const boxes = frameBoxes.get(fi) ?? [];
    for (const b of boxes) {
      const bx = fit.ox + Math.round((b.x - envelope.x) * fit.scale);
      const by = fit.oy + Math.round((b.y - envelope.y) * fit.scale);
      const bw = Math.max(4, Math.round(b.w * fit.scale));
      const bh = Math.max(4, Math.round(b.h * fit.scale));
      drawCornerTicks(canvas, bx, by, bw, bh, isFlagged ? [248, 113, 113, 220] : [148, 163, 184, 180], 6);

      const cw = Math.max(4, Math.round(b.w * CORE_WIDTH_RATIO * fit.scale));
      const ch = Math.max(4, Math.round(b.h * CORE_HEIGHT_RATIO * fit.scale));
      const cx = bx + Math.round((bw - cw) / 2);
      const cy = by + Math.round((bh - ch) / 2);
      drawCornerTicks(canvas, cx, cy, cw, ch, [56, 189, 248, 220], 5);
    }

    // Dark bottom bar outside viewport crop
    const botY = viewY + tileH;
    fillRect(canvas, x, botY, tileW, botBarH, [20, 24, 33, 255]);
    const metricText = st
      ? `CORE_DIFF:${st.coreDiff.toFixed(1)}%`
      : 'CORE_DIFF:BASE';
    const fullText = st ? `F:${st.fullDiff.toFixed(0)}%` : '';
    drawText(
      canvas,
      `${metricText}${fullText ? ` ${fullText}` : ''}`,
      x + 7,
      botY + 10,
      isFlagged ? [252, 165, 165, 255] : st ? [134, 239, 172, 255] : [148, 163, 184, 255],
      1,
    );

    strokeRect(canvas, x, y, tileW, cardH, borderCol, 2);
  });

  return canvas;
}

function buildMotionShowcaseApng({ images, findings, envelope, fps }) {
  const maxW = 960;
  const maxH = 540;
  const scale = Math.min(1, maxW / Math.max(1, envelope.w), maxH / Math.max(1, envelope.h), 960 / Math.max(1, envelope.w));
  const upscale = envelope.w < 420 ? Math.min(2, Math.floor(640 / Math.max(1, envelope.w)) || 1) : 1;
  const effScale = Math.min(upscale > 1 ? upscale : scale, maxW / Math.max(1, envelope.w), maxH / Math.max(1, envelope.h));
  const viewW = Math.max(240, Math.min(maxW, Math.round(envelope.w * effScale)));
  const viewH = Math.max(120, Math.min(maxH, Math.round(envelope.h * effScale)));
  const headerH = 34;
  const canvasW = viewW;
  const canvasH = headerH + viewH;
  const delayMs = Math.max(16, Math.round(1000 / fps));
  const ok = findings.length === 0;

  const frames = images.map((img, i) => {
    const canvas = createImage(canvasW, canvasH, [12, 15, 22, 255]);
    blitCropPreserveAspect(canvas, img, envelope, 0, headerH, viewW, viewH);
    fillRect(canvas, 0, 0, canvasW, headerH, [10, 13, 19, 255]);
    fillRect(canvas, 0, headerH - 2, canvasW, 2, ok ? [52, 211, 153, 255] : [239, 68, 68, 255]);
    drawText(
      canvas,
      `${ok ? 'PASS' : 'FAIL'}  MOTION SHOWCASE  F${String(i + 1).padStart(2, '0')}/${String(images.length).padStart(2, '0')}  ${fps}FPS`,
      10,
      12,
      ok ? [134, 239, 172, 255] : [252, 165, 165, 255],
      1,
    );
    return { image: canvas, delayMs };
  });

  return encodeApng(frames, { width: canvasW, height: canvasH, defaultDelayMs: delayMs, loops: 0 });
}

/**
 * Audit a sequence of gameplay frames for background-texture-immune `STATIC_SPRITE_SLIDE`.
 */
export function runMotionAudit({
  framesDir,
  actorBoxesPath,
  outDir,
  minDisplacementPx = 24,
  minInternalDiffPct = 2.5,
  fps = 10,
} = {}) {
  if (!Number.isFinite(minDisplacementPx) || minDisplacementPx < 0 || minDisplacementPx > 10000) {
    throw new Pilot2DError('--min-displacement-px must be a number in [0, 10000]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(minInternalDiffPct) || minInternalDiffPct < 0 || minInternalDiffPct > 100) {
    throw new Pilot2DError('--min-internal-diff-pct must be a number in [0, 100]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(fps) || fps < 0.01 || fps > 240) {
    throw new Pilot2DError('--fps must be a finite number in [0.01, 240]', 2, 'USAGE_ERROR');
  }

  const safeFramesDir = assertSafeDir(framesDir, '--frames-dir');
  const safeBoxesFile = assertSafeRegularFile(actorBoxesPath, '--actor-boxes');
  const safeOutDir = assertSafeOutDir(outDir);

  const entries = fs.readdirSync(safeFramesDir, { withFileTypes: true });
  const frameFiles = [];
  for (const ent of entries) {
    if (!ent.name.toLowerCase().endsWith('.png')) continue;
    const childPath = path.join(safeFramesDir, ent.name);
    const stat = fs.lstatSync(childPath);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(
        `Path containment violation: refusing symlink frame "${ent.name}"`,
        2,
        'SYMLINK_ESCAPE',
      );
    }
    if (!stat.isFile()) continue;
    frameFiles.push(ent.name);
  }
  frameFiles.sort(naturalCompareNames);

  if (frameFiles.length < MOTION_MIN_FRAMES || frameFiles.length > MOTION_MAX_FRAMES) {
    throw new Pilot2DError(
      `--frames-dir must contain ${MOTION_MIN_FRAMES}..${MOTION_MAX_FRAMES} PNG frames (got ${frameFiles.length})`,
      2,
      'INVALID_FRAME_COUNT',
    );
  }

  const images = frameFiles.map((fileName) => {
    const abs = resolveContainedPath(safeFramesDir, fileName, { mustExist: true, rejectSymlinkLeaf: true });
    const img = decodePng(fs.readFileSync(abs));
    if (img.width > MOTION_MAX_FRAME_DIM || img.height > MOTION_MAX_FRAME_DIM) {
      throw new Pilot2DError(
        `Frame "${fileName}" (${img.width}x${img.height}) exceeds ${MOTION_MAX_FRAME_DIM}x${MOTION_MAX_FRAME_DIM}`,
        2,
        'FRAME_TOO_LARGE',
      );
    }
    return img;
  });

  let rawBoxes;
  try {
    rawBoxes = readJsonFileSafe(safeBoxesFile);
  } catch (err) {
    throw new Pilot2DError(err.message, 2, 'INVALID_ACTOR_BOXES');
  }
  const observations = parseActorBoxes(rawBoxes, frameFiles);

  // Reject completely out-of-bounds or sub-4x4 overlap actor boxes cleanly (no 1x1 clamping)
  const boxesByFrame = new Map();
  for (let i = 0; i < observations.length; i += 1) {
    const obs = observations[i];
    const img = images[obs.frameIdx];
    const ix0 = Math.max(0, obs.x);
    const iy0 = Math.max(0, obs.y);
    const ix1 = Math.min(img.width, obs.x + obs.w);
    const iy1 = Math.min(img.height, obs.y + obs.h);
    if (ix1 - ix0 < 4 || iy1 - iy0 < 4) {
      throw new Pilot2DError(
        `--actor-boxes[${i}] ("${obs.actor}" on frame ${obs.frameIdx}) overlaps frame by less than 4x4 px`,
        2,
        'INVALID_ACTOR_BOXES',
      );
    }
    if (!boxesByFrame.has(obs.frameIdx)) boxesByFrame.set(obs.frameIdx, []);
    boxesByFrame.get(obs.frameIdx).push(obs);
  }

  // Group observations by actor in frame order
  const byActor = new Map();
  for (const obs of observations) {
    if (!byActor.has(obs.actor)) byActor.set(obs.actor, []);
    byActor.get(obs.actor).push(obs);
  }

  const actors = [];
  const findings = [];

  for (const actorName of [...byActor.keys()].sort()) {
    const obsList = byActor.get(actorName).sort((a, b) => a.frameIdx - b.frameIdx);
    const pairs = [];
    let cumulativeDisplacementPx = 0;

    for (let i = 0; i < obsList.length - 1; i += 1) {
      const a = obsList[i];
      const b = obsList[i + 1];
      if (a.frameIdx === b.frameIdx) continue;
      const allBoxesOnPair = [
        ...(boxesByFrame.get(a.frameIdx) ?? []),
        ...(boxesByFrame.get(b.frameIdx) ?? []),
      ];
      const pair = analyzeFramePair(images[a.frameIdx], a, images[b.frameIdx], b, allBoxesOnPair);
      cumulativeDisplacementPx += pair.stepDispPx;
      pairs.push(pair);
    }

    const movingPairs = pairs.filter((p) => p.moving);
    const medCore = median(movingPairs.map((p) => p.coreInternalDiffPct));
    const medFull = median(movingPairs.map((p) => p.fullBoxDiffPct));
    const roundedDisp = Number(cumulativeDisplacementPx.toFixed(2));
    const roundedCore = medCore !== null ? Number(medCore.toFixed(2)) : null;
    const roundedFull = medFull !== null ? Number(medFull.toFixed(2)) : null;

    const isSlide =
      roundedDisp >= minDisplacementPx &&
      movingPairs.length >= 2 &&
      roundedCore !== null &&
      roundedCore < minInternalDiffPct;

    let flaggedFrames = [];
    if (isSlide) {
      const frameSet = new Set();
      for (const p of movingPairs) {
        if (p.coreInternalDiffPct < minInternalDiffPct) {
          p.flagged = true;
          frameSet.add(p.fromFrame);
          frameSet.add(p.toFrame);
        }
      }
      flaggedFrames = [...frameSet].sort((a, b) => a - b);
      findings.push({
        code: 'STATIC_SPRITE_SLIDE',
        severity: 'error',
        actor: actorName,
        message: `Actor "${actorName}" displaced ${roundedDisp}px across ${movingPairs.length} moving pairs with median core internal diff ${roundedCore}% (< ${minInternalDiffPct}%).`,
        observed: roundedCore,
        threshold: minInternalDiffPct,
        displacementPx: roundedDisp,
        movingPairCount: movingPairs.length,
        flaggedFrames,
      });
    }

    actors.push({
      actor: actorName,
      observationCount: obsList.length,
      movingPairCount: movingPairs.length,
      cumulativeDisplacementPx: roundedDisp,
      medianCoreDiffPct: roundedCore,
      medianFullBoxDiffPct: roundedFull,
      status: isSlide ? 'fail' : 'pass',
      pairs,
    });
  }

  // Compute combined envelope using frame 0 dimensions (or max across frames)
  const maxW = Math.max(...images.map((im) => im.width));
  const maxH = Math.max(...images.map((im) => im.height));
  const envelope = computeActionEnvelope(observations, maxW, maxH);

  ensureDir(safeOutDir);
  for (const rel of [MOTION_FILMSTRIP_FILE, MOTION_SHOWCASE_FILE, MOTION_REPORT_FILE]) {
    resolveContainedPath(safeOutDir, rel, { mustExist: false, rejectSymlinkLeaf: true });
  }

  const filmstrip = buildMotionFilmstrip({ images, observations, actors, findings, envelope });
  writeFileContained(safeOutDir, MOTION_FILMSTRIP_FILE, encodePng(filmstrip));

  const showcaseBuf = buildMotionShowcaseApng({ images, findings, envelope, fps });
  writeFileContained(safeOutDir, MOTION_SHOWCASE_FILE, showcaseBuf);

  const ok = findings.length === 0;
  const report = {
    $schema: MOTION_AUDIT_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    frameCount: images.length,
    fps,
    thresholds: {
      minDisplacementPx,
      minInternalDiffPct,
      movingPairMinPx: MOVING_PAIR_MIN_PX,
      rgbDiffThreshold: RGB_DIFF_THRESHOLD,
      registrationRadiusPx: REGISTRATION_RADIUS_PX,
    },
    actors,
    findings,
    artifacts: {
      filmstrip: MOTION_FILMSTRIP_FILE,
      showcaseApng: MOTION_SHOWCASE_FILE,
      report: MOTION_REPORT_FILE,
    },
  };

  const validation = validateMotionAuditReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated motion-audit-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_MOTION_AUDIT_REPORT',
    );
  }
  writeFileContained(safeOutDir, MOTION_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return { report, exitCode: ok ? 0 : 1 };
}
