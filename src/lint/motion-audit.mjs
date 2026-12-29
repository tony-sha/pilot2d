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

function rgbMeanL1At(aData, aW, ax, ay, bData, bW, bx, by) {
  const ai = (ay * aW + ax) * 4;
  const bi = (by * bW + bx) * 4;
  return (
    Math.abs(aData[ai] - bData[bi]) +
    Math.abs(aData[ai + 1] - bData[bi + 1]) +
    Math.abs(aData[ai + 2] - bData[bi + 2])
  ) / 3;
}

function collectExteriorSamples(w, h, y0, y1, boxesA, maxSamples = 96) {
  const clampedY0 = Math.max(0, y0);
  const clampedY1 = Math.min(h, y1);
  const bandH = clampedY1 - clampedY0;
  if (bandH <= 0) return [];
  const raw = [];
  const stepY = Math.max(1, Math.floor(bandH / 16));
  const stepX = Math.max(4, Math.floor((w - 8) / 32));
  for (let y = clampedY0; y < clampedY1; y += stepY) {
    for (let x = 4; x < w - 4; x += stepX) {
      if (isInsideAnyBox(x, y, boxesA, 4)) continue;
      raw.push([x, y]);
    }
  }
  if (raw.length <= maxSamples) return raw;
  const picked = [];
  for (let i = 0; i < maxSamples; i += 1) {
    picked.push(raw[Math.floor((i * raw.length) / maxSamples)]);
  }
  return picked;
}

function selectDiverseCrispShifts(candidates, bestL1, maxCount = 8) {
  const cutoff = Math.min(6.0, bestL1 + 1.5);
  const crisp = candidates
    .filter((c) => c.l1 <= cutoff)
    .sort((a, b) => (a.l1 - b.l1) || ((Math.abs(a.dx) + Math.abs(a.dy)) - (Math.abs(b.dx) + Math.abs(b.dy))));
  if (crisp.length <= maxCount) return crisp;

  const picked = [];
  const used = new Set();
  const keyOf = (s) => `${s.dx},${s.dy}`;
  const add = (s) => {
    const k = keyOf(s);
    if (used.has(k) || picked.length >= maxCount) return;
    used.add(k);
    picked.push(s);
  };

  // Ensure both negative and positive dx representatives survive periodic alias ties
  add(crisp[0]);
  const neg = crisp.find((s) => s.dx < 0);
  const pos = crisp.find((s) => s.dx > 0);
  if (neg) add(neg);
  if (pos) add(pos);
  for (let i = 0; i < crisp.length && picked.length < maxCount; i += 1) {
    add(crisp[i]);
  }
  return picked;
}

function estimateBgShiftsForBand(imgA, imgB, y0, y1, boxesA, boxesB, actorDx, actorDy) {
  const w = Math.min(imgA.width, imgB.width);
  const h = Math.min(imgA.height, imgB.height);
  const samples = collectExteriorSamples(w, h, y0, y1, boxesA, 96);
  const minSamples = 16;
  if (samples.length < minSamples) {
    return { bestL1: Infinity, shifts: [] };
  }

  const aData = imgA.data;
  const bData = imgB.data;
  const aW = imgA.width;
  const bW = imgB.width;
  const bH = imgB.height;
  const sampleCount = samples.length;

  const evalShift = (dx, dy, maxMeanL1 = Infinity) => {
    let sum = 0;
    let count = 0;
    const maxSum = Number.isFinite(maxMeanL1) ? sampleCount * maxMeanL1 : Infinity;
    for (let i = 0; i < sampleCount; i += 1) {
      const [x, y] = samples[i];
      const bx = x + dx;
      const by = y + dy;
      if (bx < 0 || bx >= bW || by < 0 || by >= bH) continue;
      // Exclude destination pixels that land inside ANY actor box in frame t+1!
      if (isInsideAnyBox(bx, by, boxesB, 4)) continue;
      const ai = (y * aW + x) * 4;
      const bi = (by * bW + bx) * 4;
      sum += (
        Math.abs(aData[ai] - bData[bi]) +
        Math.abs(aData[ai + 1] - bData[bi + 1]) +
        Math.abs(aData[ai + 2] - bData[bi + 2])
      ) / 3;
      count += 1;
      if (sum > maxSum) return { l1: Infinity, count };
    }
    if (count < minSamples) return { l1: Infinity, count };
    return { l1: sum / count, count };
  };

  let bestL1 = Infinity;
  let bestShift = null;
  const crispCandidates = [];
  const recordIfGood = (dx, dy, res) => {
    if (!Number.isFinite(res.l1)) return;
    if (Math.hypot(dx - actorDx, dy - actorDy) < 4) return;
    if (res.l1 < bestL1) {
      bestL1 = res.l1;
      bestShift = { dx, dy, l1: res.l1 };
    }
    if (res.l1 <= 6.0) {
      crispCandidates.push({ dx, dy, l1: res.l1 });
    }
  };

  // Step 1: exact 1px-step 1D horizontal scan (fast path for static & side-scrolling scenes)
  for (let dx = -64; dx <= 64; dx += 1) {
    const res = evalShift(dx, 0, 14.0);
    recordIfGood(dx, 0, res);
  }

  // Step 2: exact 1px-step 2D diagonal scan with fast exact early-abort when 1D is not crisp
  if (bestL1 > 4.0) {
    for (let dy = -16; dy <= 16; dy += 1) {
      if (dy === 0) continue;
      const limit = Math.min(10.0, Math.max(6.0, bestL1 + 1.5));
      for (let dx = -48; dx <= 48; dx += 1) {
        const res = evalShift(dx, dy, limit);
        recordIfGood(dx, dy, res);
      }
    }
  }

  const actorRes = evalShift(actorDx, actorDy, Infinity);
  if (!Number.isFinite(bestL1) || bestL1 > 14.0 || (Number.isFinite(actorRes.l1) && bestL1 >= actorRes.l1)) {
    return { bestL1: Infinity, shifts: [] };
  }
  if (crispCandidates.length > 0) {
    return {
      bestL1,
      shifts: selectDiverseCrispShifts(crispCandidates, bestL1, 8),
    };
  }
  return {
    bestL1,
    shifts: bestShift ? [bestShift] : [],
  };
}

function detectExteriorHorizonRows(imgA, y0, y1, boxesA) {
  const w = imgA.width;
  const h = imgA.height;
  const data = imgA.data;
  const padY0 = Math.max(0, y0 - 18);
  const padY1 = Math.min(h - 1, y1 + 18);
  const rowMeans = new Map();
  for (let y = padY0; y <= padY1; y += 1) {
    let r = 0;
    let g = 0;
    let b = 0;
    let c = 0;
    for (let x = 4; x < w - 4; x += 6) {
      if (isInsideAnyBox(x, y, boxesA, 4)) continue;
      const i = (y * w + x) * 4;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      c += 1;
    }
    if (c >= 4) rowMeans.set(y, [r / c, g / c, b / c]);
  }
  const horizonRows = [];
  for (let y = padY0 + 1; y < padY1; y += 1) {
    const prev = rowMeans.get(y - 1);
    const curr = rowMeans.get(y);
    if (!prev || !curr) continue;
    const jump = (Math.abs(curr[0] - prev[0]) + Math.abs(curr[1] - prev[1]) + Math.abs(curr[2] - prev[2])) / 3;
    if (jump >= 16) horizonRows.push(y);
  }
  return horizonRows;
}

function crossesAnyHorizonRow(yStart, yEnd, horizonRows) {
  if (!horizonRows || horizonRows.length === 0) return false;
  const lo = Math.min(yStart, yEnd);
  const hi = Math.max(yStart, yEnd);
  for (let i = 0; i < horizonRows.length; i += 1) {
    const hy = horizonRows[i];
    if (hy > lo && hy <= hi) return true;
  }
  return false;
}

function buildBgShiftProfile(imgA, imgB, coreA, boxesA, boxesB, actorDx, actorDy) {
  const y0 = coreA.y0;
  const y1 = coreA.y0 + coreA.h;
  const full = estimateBgShiftsForBand(imgA, imgB, y0, y1, boxesA, boxesB, actorDx, actorDy);
  if (full.bestL1 <= 0.5 && full.shifts.length > 0) {
    return {
      defaultShifts: full.shifts,
      strips: null,
      horizonRows: [],
    };
  }
  const horizonRows = detectExteriorHorizonRows(imgA, y0, y1, boxesA);

  // Fixed-Y horizon fallback: split core Y-band into 3 strips (top / middle / bottom)
  // so stationary/parallax sky and diagonally scrolling floor are matched independently!
  const bandH = y1 - y0;
  if (bandH < 12) {
    return full.shifts.length > 0 ? { defaultShifts: full.shifts, strips: null } : null;
  }
  const s1 = y0 + Math.floor(bandH / 3);
  const s2 = y0 + Math.floor((bandH * 2) / 3);
  const ranges = [
    [y0, s1],
    [s1, s2],
    [s2, y1],
  ];
  const strips = ranges.map(([sy0, sy1]) => ({
    y0: sy0,
    y1: sy1,
    ...estimateBgShiftsForBand(imgA, imgB, sy0, sy1, boxesA, boxesB, actorDx, actorDy),
  }));

  // Union crisp shifts across all strips (for the middle strip if it straddles a horizon!)
  const unionMap = new Map();
  for (const st of strips) {
    if (st.bestL1 > 6.0) continue;
    for (const sh of st.shifts) {
      const key = `${sh.dx},${sh.dy}`;
      const prev = unionMap.get(key);
      if (!prev || sh.l1 < prev.l1) unionMap.set(key, sh);
    }
  }
  const unionShifts = [...unionMap.values()].sort((a, b) => a.l1 - b.l1).slice(0, 12);
  if (unionShifts.length === 0 && full.shifts.length === 0) {
    return null;
  }
  return {
    defaultShifts: unionShifts.length > 0 ? unionShifts : full.shifts,
    horizonRows,
    strips: strips.map((st) => ({
      y0: st.y0,
      y1: st.y1,
      shifts: st.bestL1 <= 4.0 && st.shifts.length > 0
        ? st.shifts
        : (unionShifts.length > 0 ? unionShifts : full.shifts),
    })),
  };
}

function shiftsForRow(profile, ay) {
  if (!profile) return null;
  if (!profile.strips) return profile.defaultShifts;
  for (let i = 0; i < profile.strips.length; i += 1) {
    const st = profile.strips[i];
    if (ay >= st.y0 && ay < st.y1) return st.shifts;
  }
  return profile.defaultShifts;
}

function isLikelyStaticForegroundInFrame(kIdx, kx, ky, allFrames, boxesByFrame) {
  const kBoxes = boxesByFrame.get(kIdx) ?? [];
  const kImg = allFrames[kIdx];
  for (let i = 0; i < kBoxes.length; i += 1) {
    const b = kBoxes[i];
    if (kx < b.x || kx > b.x + b.w || ky < b.y || ky > b.y + b.h) continue;
    // Find this same actor in an adjacent frame to test if (kx, ky) moves rigidly with actor
    for (const adjIdx of [kIdx - 1, kIdx + 1]) {
      if (adjIdx < 0 || adjIdx >= allFrames.length) continue;
      const adjBoxes = boxesByFrame.get(adjIdx) ?? [];
      const adjB = adjBoxes.find((cand) => cand.actor === b.actor);
      if (!adjB) continue;
      const dAx = Math.round(adjB.cx - b.cx);
      const dAy = Math.round(adjB.cy - b.cy);
      const ax = kx + dAx;
      const ay = ky + dAy;
      const adjImg = allFrames[adjIdx];
      if (ax < 0 || ax >= adjImg.width || ay < 0 || ay >= adjImg.height) continue;
      if (rgbMeanL1At(kImg.data, kImg.width, kx, ky, adjImg.data, adjImg.width, ax, ay) <= RGB_DIFF_THRESHOLD) {
        return true;
      }
    }
  }
  return false;
}

function hasTemporalBackgroundWitness(
  srcData,
  srcW,
  srcX,
  srcY,
  srcFrameIdx,
  s,
  primaryImg,
  primaryDt,
  primaryBoxes,
  hRows,
  temporalCtx,
) {
  void hRows;
  // Primary check: exact adjacent frame at primaryDt * s
  const px = srcX + primaryDt * s.dx;
  const py = srcY + primaryDt * s.dy;
  const pInBounds = px >= 0 && px < primaryImg.width && py >= 0 && py < primaryImg.height;
  const allFrames = temporalCtx?.allFrames;
  const boxesByFrame = temporalCtx?.boxesByFrame;
  const frameGap = temporalCtx?.frameGap ?? 1;
  const primaryFrameIdx = srcFrameIdx + primaryDt * frameGap;

  if (
    pInBounds &&
    rgbMeanL1At(srcData, srcW, srcX, srcY, primaryImg.data, primaryImg.width, px, py) <= RGB_DIFF_THRESHOLD
  ) {
    if (!isInsideAnyBox(px, py, primaryBoxes, 0)) {
      return true;
    }
    if (allFrames && boxesByFrame && !isLikelyStaticForegroundInFrame(primaryFrameIdx, px, py, allFrames, boxesByFrame)) {
      return true;
    }
  }

  // Fallback: verify against OTHER frames in the sequence (strictly outside static foreground!)
  if (!allFrames || !boxesByFrame) return false;
  for (let dist = 1; dist < allFrames.length; dist += 1) {
    for (const sign of [-1, 1]) {
      const k = srcFrameIdx + sign * dist * frameGap;
      if (k < 0 || k >= allFrames.length || k === srcFrameIdx) continue;
      const steps = (k - srcFrameIdx) / frameGap;
      const kx = Math.round(srcX + steps * s.dx);
      const ky = Math.round(srcY + steps * s.dy);
      const kImg = allFrames[k];
      if (kx < 0 || kx >= kImg.width || ky < 0 || ky >= kImg.height) continue;
      if (rgbMeanL1At(srcData, srcW, srcX, srcY, kImg.data, kImg.width, kx, ky) > RGB_DIFF_THRESHOLD) continue;
      const kBoxes = boxesByFrame.get(k) ?? [];
      if (!isInsideAnyBox(kx, ky, kBoxes, 0)) {
        return true;
      }
      if (!isLikelyStaticForegroundInFrame(k, kx, ky, allFrames, boxesByFrame)) {
        return true;
      }
    }
  }
  return false;
}

function matchesDualBackgroundWitness(
  aData,
  aW,
  aH,
  bData,
  bW,
  bH,
  ax,
  ay,
  bx,
  by,
  shifts,
  actorDx,
  actorDy,
  boxesA,
  boxesB,
  bgProfile,
  temporalCtx = null,
) {
  if (!shifts || shifts.length === 0) return false;
  const hRows = bgProfile ? bgProfile.horizonRows : null;
  const imgAObj = temporalCtx?.imgAObj ?? { data: aData, width: aW, height: aH };
  const imgBObj = temporalCtx?.imgBObj ?? { data: bData, width: bW, height: bH };
  const frameIdxA = temporalCtx?.frameIdxA ?? 0;
  const frameIdxB = temporalCtx?.frameIdxB ?? 1;

  for (let i = 0; i < shifts.length; i += 1) {
    const s = shifts[i];
    if (Math.abs(s.dx - actorDx) + Math.abs(s.dy - actorDy) < 4) continue;

    // STRICT dual witness: BOTH A(ax, ay) AND B(bx, by) MUST independently match an
    // unoccluded exterior background pixel at the verified shift s (ZERO one-sided relaxation!).
    const isBgA = hasTemporalBackgroundWitness(
      aData, aW, ax, ay, frameIdxA, s,
      imgBObj, 1, boxesB,
      hRows, temporalCtx,
    );
    if (!isBgA) continue;

    const isBgB = hasTemporalBackgroundWitness(
      bData, bW, bx, by, frameIdxB, s,
      imgAObj, -1, boxesA,
      hRows, temporalCtx,
    );
    if (isBgB) return true;
  }
  return false;
}

function compareRegions(
  imgA,
  ax0,
  ay0,
  imgB,
  bx0,
  by0,
  w,
  h,
  shiftX,
  shiftY,
  bgProfile = null,
  actorDx = 0,
  actorDy = 0,
  boxesA = [],
  boxesB = [],
  temporalCtx = null,
) {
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
    const rowShifts = bgProfile ? shiftsForRow(bgProfile, ay) : null;
    for (let px = 0; px < w; px += 1) {
      const ax = ax0 + px;
      const bx = bx0 + px + shiftX;
      if (ax < 0 || ax >= aW || bx < 0 || bx >= bW) continue;
      const delta = rgbMeanL1At(aData, aW, ax, ay, bData, bW, bx, by);
      if (rowShifts && delta > RGB_DIFF_THRESHOLD) {
        if (matchesDualBackgroundWitness(
          aData, aW, aH, bData, bW, bH, ax, ay, bx, by,
          rowShifts, actorDx, actorDy, boxesA, boxesB, bgProfile, temporalCtx,
        )) {
          continue;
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

function analyzeFramePair(imgA, boxA, imgB, boxB, boxesA = [], boxesB = [], temporalCtx = null) {
  const stepDispPx = Math.hypot(boxB.cx - boxA.cx, boxB.cy - boxA.cy);
  const fullW = Math.max(4, Math.round(Math.min(boxA.w, boxB.w)));
  const fullH = Math.max(4, Math.round(Math.min(boxA.h, boxB.h)));
  const coreW = Math.max(4, Math.round(fullW * CORE_WIDTH_RATIO));
  const coreH = Math.max(4, Math.round(fullH * CORE_HEIGHT_RATIO));

  const coreA = computeCoreRoi(boxA, imgA.width, imgA.height, coreW, coreH);
  const coreB = computeCoreRoi(boxB, imgB.width, imgB.height, coreW, coreH);
  const matchW = Math.min(coreA.w, coreB.w);
  const matchH = Math.min(coreA.h, coreB.h);
  const actorDx = Math.round(boxB.cx - boxA.cx);
  const actorDy = Math.round(boxB.cy - boxA.cy);
  const exclA = boxesA.length > 0 ? boxesA : [boxA];
  const exclB = boxesB.length > 0 ? boxesB : [boxB];
  const bgProfile = stepDispPx >= MOVING_PAIR_MIN_PX
    ? buildBgShiftProfile(imgA, imgB, coreA, exclA, exclB, actorDx, actorDy)
    : null;

  // ±2px local registration search on inner core body ROI (dual exterior-verified bg-gap masking).
  // Evaluate [0,0] first and minimize coreInternalDiffPct (tie-break by meanL1 then smaller shift)
  // while guarding against losing >15% of active pixels to shift-induced edge masking.
  const zeroRes = compareRegions(
    imgA, coreA.x0, coreA.y0, imgB, coreB.x0, coreB.y0, matchW, matchH,
    0, 0, bgProfile, actorDx, actorDy, exclA, exclB, temporalCtx,
  );
  const minValidPixels = Math.floor(zeroRes.pixels * 0.85);
  let best = { dx: 0, dy: 0, meanL1: zeroRes.meanL1, diffPct: zeroRes.diffPct, pixels: zeroRes.pixels };
  for (let dy = -REGISTRATION_RADIUS_PX; dy <= REGISTRATION_RADIUS_PX; dy += 1) {
    for (let dx = -REGISTRATION_RADIUS_PX; dx <= REGISTRATION_RADIUS_PX; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const res = compareRegions(
        imgA, coreA.x0, coreA.y0, imgB, coreB.x0, coreB.y0, matchW, matchH,
        dx, dy, bgProfile, actorDx, actorDy, exclA, exclB, temporalCtx,
      );
      if (res.pixels <= 0 || res.pixels < minValidPixels) continue;
      const betterDiff = res.diffPct < best.diffPct - 1e-6;
      const tieDiffBetterL1 = Math.abs(res.diffPct - best.diffPct) <= 1e-6 && res.meanL1 < best.meanL1 - 1e-6;
      if (betterDiff || tieDiffBetterL1) {
        best = { dx, dy, meanL1: res.meanL1, diffPct: res.diffPct, pixels: res.pixels };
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
      const boxesA = boxesByFrame.get(a.frameIdx) ?? [];
      const boxesB = boxesByFrame.get(b.frameIdx) ?? [];
      const frameGap = b.frameIdx - a.frameIdx;
      const temporalCtx = {
        imgAObj: images[a.frameIdx],
        imgBObj: images[b.frameIdx],
        frameIdxA: a.frameIdx,
        frameIdxB: b.frameIdx,
        frameGap,
        allFrames: images,
        boxesByFrame,
      };
      const pair = analyzeFramePair(images[a.frameIdx], a, images[b.frameIdx], b, boxesA, boxesB, temporalCtx);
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
