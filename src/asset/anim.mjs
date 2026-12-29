import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  readJsonFileSafe,
  resolveContainedPath,
  sanitizeFileStem,
  writeFileContained,
} from '../security/safe-io.mjs';
import { blitImage, createImage, decodePng, encodePng } from '../imaging/png.mjs';
import { applyMatte, detectBorderKeyColor } from '../imaging/matte.mjs';
import { parseHexColor, rgbToHex } from '../imaging/color.mjs';
import { buildResPath } from '../imaging/godot-resources.mjs';
import { containsHostPath } from '../schema/export.mjs';
import {
  ALLOWED_ANIM_ALIGN_MODES,
  ALLOWED_ANIM_MATTES,
  ALLOWED_ANIM_PIVOTS,
  ANIM_FRAME_DATA_SCHEMA_URI,
  ANIM_REPORT_SCHEMA_URI,
  ANIM_RIG_REPORT_SCHEMA_URI,
  DEFAULT_MIN_FRAMES_BY_ROLE,
  validateAnimFrameData,
  validateAnimReport,
  validateAnimRig,
  validateAnimRigReport,
} from '../schema/anim.mjs';
import {
  synthesizeHitFlashImage,
  synthesizeInbetweenImage,
  synthesizeSmearImage,
} from './anim-smear.mjs';

export const ANIM_MAX_FRAMES = 256;
export const ANIM_MAX_FRAME_DIM = 4096;
export const ANIM_MAX_SHEET_DIM = 16384;
export const ANIM_MAX_GRID_AXIS = 64;
const ALPHA_THRESHOLD = 8;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const naturalCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function naturalCompareNames(a, b) {
  const cmp = naturalCollator.compare(a, b);
  if (cmp !== 0) return cmp;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function validateAnimSlug(value, label = '--name') {
  if (
    typeof value !== 'string' ||
    !SLUG_RE.test(value) ||
    value.includes('..') ||
    containsHostPath(value)
  ) {
    throw new Pilot2DError(
      `Invalid ${label} "${value}": expected 1-64 chars matching ${SLUG_RE} without ".." or host paths`,
      2,
      'INVALID_ANIM_NAME',
    );
  }
  return value;
}

export function validateAnimResRoot(resRoot) {
  if (
    typeof resRoot !== 'string' ||
    !resRoot.startsWith('res://') ||
    resRoot.includes('..') ||
    resRoot.includes('\0') ||
    resRoot.includes('\r') ||
    resRoot.includes('\n') ||
    resRoot.includes('"') ||
    resRoot.includes("'") ||
    resRoot.includes(']') ||
    resRoot.includes('\\') ||
    containsHostPath(resRoot)
  ) {
    throw new Pilot2DError(
      `Invalid --res-root "${resRoot}": expected safe Godot res:// path without "..", quotes, "]", newlines, or host paths`,
      2,
      'INVALID_RES_PATH',
    );
  }
  return resRoot.replace(/\/+$/, '');
}

function assertSafeDir(dirPath, label) {
  assertNoNullByte(dirPath, label);
  const resolved = path.resolve(dirPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Pilot2DError(`Directory not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label}: ${err.message}`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isDirectory()) {
    throw new Pilot2DError(`Expected directory for ${label}`, 2, 'NOT_DIR');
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
    if (err.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect --out: ${err.message}`, 2, 'IO_ERROR');
    }
  }
  return resolved;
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

function isDualChannelKey(keyRgb) {
  const sorted = [...keyRgb].sort((a, b) => b - a);
  return sorted[0] - sorted[2] >= 64 && sorted[0] - sorted[1] <= 64;
}

function invertImageRgb(image) {
  const out = createImage(image.width, image.height, [0, 0, 0, 0]);
  const src = image.data;
  const dst = out.data;
  for (let i = 0; i < src.length; i += 4) {
    dst[i] = 255 - src[i];
    dst[i + 1] = 255 - src[i + 1];
    dst[i + 2] = 255 - src[i + 2];
    dst[i + 3] = src[i + 3];
  }
  return out;
}

function applyAnimMatte(image, matte, { keyColor, tolerance, edgeDilationPx = 3 }) {
  if (matte !== 'chroma') {
    return applyMatte(image, matte, {
      ...(keyColor ? { keyColor } : {}),
      tolerance,
      edgeDilationPx,
    });
  }
  const detectedRgb = keyColor ? parseHexColor(keyColor) : detectBorderKeyColor(image);
  if (!isDualChannelKey(detectedRgb)) {
    return applyMatte(image, 'chroma', {
      ...(keyColor ? { keyColor } : {}),
      tolerance,
      edgeDilationPx,
    });
  }
  // Exact RGB inversion isomorphism maps dual-channel keys (magenta #ff00ff -> green #00ff00,
  // cyan #00ffff -> red #ff0000, yellow #ffff00 -> blue #0000ff) into single-channel keys so we
  // reuse src/imaging/matte.mjs OKLab chroma/unmix/despill/dilation verbatim with zero duplication.
  const invKeyHex = rgbToHex(255 - detectedRgb[0], 255 - detectedRgb[1], 255 - detectedRgb[2]);
  const invRes = applyMatte(invertImageRgb(image), 'chroma', {
    keyColor: invKeyHex,
    tolerance,
    edgeDilationPx,
  });
  return {
    image: invertImageRgb(invRes.image),
    meta: {
      ...invRes.meta,
      keyColor: rgbToHex(detectedRgb[0], detectedRgb[1], detectedRgb[2]),
    },
  };
}

function measureFrame(image) {
  const { width, height, data } = image;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let opaquePixels = 0;
  let weightedX = 0;
  let weightedY = 0;
  let weightSum = 0;
  let sourceBorderClipped = false;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = data[(y * width + x) * 4 + 3];
      if (a <= ALPHA_THRESHOLD) continue;
      opaquePixels += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      weightedX += x * a;
      weightedY += y * a;
      weightSum += a;
      if (x === 0 || x === width - 1 || y === 0 || y === height - 1) {
        sourceBorderClipped = true;
      }
    }
  }

  if (opaquePixels === 0) {
    return {
      opaquePixels: 0,
      tightBbox: null,
      centroid: null,
      sourceBorderClipped: false,
    };
  }

  return {
    opaquePixels,
    tightBbox: [minX, minY, maxX - minX + 1, maxY - minY + 1],
    centroid: [weightedX / weightSum, weightedY / weightSum],
    sourceBorderClipped,
  };
}

function hasOuterBorderBleed(image) {
  const { width, height, data } = image;
  if (width <= 0 || height <= 0) return false;
  for (let x = 0; x < width; x += 1) {
    if (data[x * 4 + 3] > ALPHA_THRESHOLD) return true;
    if (data[((height - 1) * width + x) * 4 + 3] > ALPHA_THRESHOLD) return true;
  }
  for (let y = 1; y < height - 1; y += 1) {
    if (data[y * width * 4 + 3] > ALPHA_THRESHOLD) return true;
    if (data[(y * width + width - 1) * 4 + 3] > ALPHA_THRESHOLD) return true;
  }
  return false;
}

/**
 * Deterministic Godot 4 SpriteFrames `.tres` resource referencing a packed sprite sheet
 * via `AtlasTexture` sub-resources.
 */
export function formatSpriteFramesTres({
  sheetResPath,
  animName = 'default',
  fps = 12,
  loop = true,
  regions = [],
}) {
  if (
    typeof sheetResPath !== 'string' ||
    !sheetResPath.startsWith('res://') ||
    sheetResPath.includes('..') ||
    sheetResPath.includes('\0') ||
    sheetResPath.includes('\r') ||
    sheetResPath.includes('\n') ||
    sheetResPath.includes('"') ||
    sheetResPath.includes("'") ||
    sheetResPath.includes(']') ||
    sheetResPath.includes('\\') ||
    containsHostPath(sheetResPath)
  ) {
    throw new Pilot2DError(`Unsafe Godot resource path: "${sheetResPath}"`, 2, 'INVALID_RES_PATH');
  }
  const safeAnimName = validateAnimSlug(animName, '--anim-name');
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
    throw new Pilot2DError(`Invalid --fps value: ${fps}`, 2, 'USAGE_ERROR');
  }
  if (!Array.isArray(regions) || regions.length === 0) {
    throw new Pilot2DError('SpriteFrames requires at least one frame region', 2, 'USAGE_ERROR');
  }

  const loadSteps = regions.length + 2;
  const lines = [
    `[gd_resource type="SpriteFrames" load_steps=${loadSteps} format=3]`,
    '',
    `[ext_resource type="Texture2D" path="${sheetResPath}" id="1_sheet"]`,
    '',
  ];

  const frameRefs = [];
  for (let i = 0; i < regions.length; i += 1) {
    const r = regions[i];
    for (const [k, v] of [['x', r.x], ['y', r.y], ['w', r.w], ['h', r.h]]) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new Pilot2DError(`Invalid SpriteFrames region ${k}: ${v}`, 2, 'INVALID_RES_PATH');
      }
    }
    const subId = `AtlasTexture_${String(i).padStart(3, '0')}`;
    lines.push(`[sub_resource type="AtlasTexture" id="${subId}"]`);
    lines.push('atlas = ExtResource("1_sheet")');
    lines.push(`region = Rect2(${r.x}, ${r.y}, ${r.w}, ${r.h})`);
    lines.push('');
    frameRefs.push(`{\n"duration": 1.0,\n"texture": SubResource("${subId}")\n}`);
  }

  lines.push('[resource]');
  lines.push('animations = [{');
  lines.push(`"frames": [${frameRefs.join(', ')}],`);
  lines.push(`"loop": ${loop ? 'true' : 'false'},`);
  lines.push(`"name": &"${safeAnimName}",`);
  lines.push(`"speed": ${Number(fps.toFixed(3))}`);
  lines.push('}]');
  lines.push('');
  return lines.join('\n');
}

function loadInputFrames({ inputPath, cols, rows }) {
  assertNoNullByte(inputPath, '--input');
  const resolved = path.resolve(inputPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Pilot2DError('Input path not found for --input', 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect --input: ${err.message}`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError('Path containment violation: refusing symlink for --input', 2, 'SYMLINK_ESCAPE');
  }

  if (stat.isDirectory()) {
    const dirEntries = fs.readdirSync(resolved, { withFileTypes: true });
    const pngNames = [];
    for (const ent of dirEntries) {
      if (!ent.name.toLowerCase().endsWith('.png')) continue;
      const childStat = fs.lstatSync(path.join(resolved, ent.name));
      if (childStat.isSymbolicLink()) {
        throw new Pilot2DError(
          `Path containment violation: refusing symlink frame "${ent.name}"`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (!childStat.isFile()) continue;
      pngNames.push(ent.name);
    }
    pngNames.sort(naturalCompareNames);
    if (pngNames.length === 0) {
      throw new Pilot2DError('Input directory contains no .png frames', 2, 'ANIM_EMPTY_INPUT');
    }
    if (pngNames.length > ANIM_MAX_FRAMES) {
      throw new Pilot2DError(
        `Input directory has ${pngNames.length} frames, exceeding limit of ${ANIM_MAX_FRAMES}`,
        2,
        'ANIM_TOO_MANY_FRAMES',
      );
    }
    const frames = pngNames.map((fileName) => {
      const abs = resolveContainedPath(resolved, fileName, {
        mustExist: true,
        rejectSymlinkLeaf: true,
      });
      const img = decodePng(fs.readFileSync(abs));
      if (img.width > ANIM_MAX_FRAME_DIM || img.height > ANIM_MAX_FRAME_DIM) {
        throw new Pilot2DError(
          `Frame "${fileName}" (${img.width}x${img.height}) exceeds ${ANIM_MAX_FRAME_DIM}x${ANIM_MAX_FRAME_DIM} limit`,
          2,
          'ANIM_FRAME_TOO_LARGE',
        );
      }
      return { sourceName: fileName, image: img };
    });
    return {
      inputMode: 'directory',
      defaultName: sanitizeFileStem(path.basename(resolved), 'anim'),
      frames,
      sourceCols: null,
      sourceRows: null,
    };
  }

  if (!stat.isFile()) {
    throw new Pilot2DError('Expected directory of PNGs or sprite sheet PNG for --input', 2, 'INVALID_INPUT');
  }
  if (!Number.isInteger(cols) || cols < 1 || cols > ANIM_MAX_GRID_AXIS) {
    throw new Pilot2DError(
      `Grid sprite sheet mode requires --cols integer in [1, ${ANIM_MAX_GRID_AXIS}]`,
      2,
      'USAGE_ERROR',
    );
  }
  const effectiveRows = rows === undefined ? 1 : rows;
  if (!Number.isInteger(effectiveRows) || effectiveRows < 1 || effectiveRows > ANIM_MAX_GRID_AXIS) {
    throw new Pilot2DError(
      `--rows must be an integer in [1, ${ANIM_MAX_GRID_AXIS}]`,
      2,
      'USAGE_ERROR',
    );
  }
  const totalFrames = cols * effectiveRows;
  if (totalFrames > ANIM_MAX_FRAMES) {
    throw new Pilot2DError(
      `Grid ${cols}x${effectiveRows} (${totalFrames} frames) exceeds limit of ${ANIM_MAX_FRAMES}`,
      2,
      'ANIM_TOO_MANY_FRAMES',
    );
  }

  const sheetAbs = resolveContainedPath(path.dirname(resolved), path.basename(resolved), {
    mustExist: true,
    rejectSymlinkLeaf: true,
  });
  const sheetImg = decodePng(fs.readFileSync(sheetAbs));
  if (sheetImg.width % cols !== 0 || sheetImg.height % effectiveRows !== 0) {
    throw new Pilot2DError(
      `Sprite sheet ${sheetImg.width}x${sheetImg.height} is not evenly divisible by --cols ${cols} --rows ${effectiveRows}`,
      2,
      'ANIM_INDIVISIBLE_SHEET',
    );
  }
  const srcCellW = sheetImg.width / cols;
  const srcCellH = sheetImg.height / effectiveRows;
  if (srcCellW > ANIM_MAX_FRAME_DIM || srcCellH > ANIM_MAX_FRAME_DIM) {
    throw new Pilot2DError(
      `Sliced cell ${srcCellW}x${srcCellH} exceeds ${ANIM_MAX_FRAME_DIM}x${ANIM_MAX_FRAME_DIM} limit`,
      2,
      'ANIM_FRAME_TOO_LARGE',
    );
  }

  const baseName = path.basename(resolved);
  const frames = [];
  for (let r = 0; r < effectiveRows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      frames.push({
        sourceName: `${baseName}[${r},${c}]`,
        image: cropRegion(sheetImg, c * srcCellW, r * srcCellH, srcCellW, srcCellH),
      });
    }
  }
  return {
    inputMode: 'sheet',
    defaultName: sanitizeFileStem(path.basename(resolved, path.extname(resolved)), 'anim'),
    frames,
    sourceCols: cols,
    sourceRows: effectiveRows,
  };
}

function computeFramePlacement({
  alignMode,
  pivot,
  padding,
  cellW,
  cellH,
  srcW,
  srcH,
  tightBbox,
}) {
  const [bx, by, bw, bh] = tightBbox;
  if (alignMode === 'preserve-cell') {
    const dx = Math.floor((cellW - srcW) / 2);
    const ox = dx + bx;
    const oy = pivot === 'bottom-center'
      ? cellH - padding - bh
      : Math.floor((cellH - srcH) / 2) + by;
    return [ox, oy];
  }
  const ox = Math.floor((cellW - bw) / 2);
  const oy = pivot === 'bottom-center'
    ? cellH - padding - bh
    : Math.floor((cellH - bh) / 2);
  return [ox, oy];
}

function collectClipFrameIndices(clipDef) {
  const out = [];
  if (clipDef.phases) {
    for (const key of ['windupFrames', 'activeFrames', 'recoveryFrames']) {
      for (const idx of clipDef.phases[key] ?? []) out.push(idx);
    }
  }
  if (Array.isArray(clipDef.cancelWindows)) {
    for (const win of clipDef.cancelWindows) {
      out.push(win.fromFrame, win.toFrame);
    }
  }
  if (Array.isArray(clipDef.hitboxes)) {
    for (const hb of clipDef.hitboxes) {
      out.push(hb.frame);
    }
  }
  return out;
}

function sortUniqueInts(list) {
  return [...new Set(list)].sort((a, b) => a - b);
}

function remapClipMetadataForSmear(clipDef, keyFrameCount, insertIdx, insertedCount) {
  const allIndices = collectClipFrameIndices(clipDef);
  const hasMetadata = allIndices.length > 0;
  const allInKeySpace = hasMetadata && allIndices.every(
    (idx) => Number.isInteger(idx) && idx >= 0 && idx < keyFrameCount,
  );
  const shouldRemap = typeof clipDef.autoSmear?.remapIndices === 'boolean'
    ? clipDef.autoSmear.remapIndices
    : allInKeySpace;

  if (!shouldRemap) {
    return { effectiveClipDef: clipDef, indicesRemapped: false };
  }

  const mapIdx = (k) => (k > insertIdx ? k + insertedCount : k);
  const insertedIndices = [];
  for (let i = 1; i <= insertedCount; i += 1) {
    insertedIndices.push(insertIdx + i);
  }

  let effectivePhases;
  if (clipDef.phases) {
    const rawWindup = clipDef.phases.windupFrames ?? [];
    const rawActive = clipDef.phases.activeFrames ?? [];
    const rawRecovery = clipDef.phases.recoveryFrames ?? [];
    const phaseSets = {
      windupFrames: new Set(rawWindup),
      activeFrames: new Set(rawActive),
      recoveryFrames: new Set(rawRecovery),
    };
    const findPhase = (k) => {
      for (const key of ['windupFrames', 'activeFrames', 'recoveryFrames']) {
        if (phaseSets[key].has(k)) return key;
      }
      return null;
    };
    const remapped = {
      windupFrames: rawWindup.map(mapIdx),
      activeFrames: rawActive.map(mapIdx),
      recoveryFrames: rawRecovery.map(mapIdx),
    };
    const postKey = insertIdx + 1;
    const prevPhase = findPhase(insertIdx);
    const postPhase = postKey < keyFrameCount ? findPhase(postKey) : null;
    if (postPhase === 'activeFrames') {
      remapped.activeFrames.push(...insertedIndices);
    } else if (prevPhase !== null && prevPhase === postPhase) {
      remapped[prevPhase].push(...insertedIndices);
    } else if (remapped.activeFrames.length > 0) {
      remapped.activeFrames.push(...insertedIndices);
    }
    effectivePhases = {
      windupFrames: sortUniqueInts(remapped.windupFrames),
      activeFrames: sortUniqueInts(remapped.activeFrames),
      recoveryFrames: sortUniqueInts(remapped.recoveryFrames),
    };
  }

  const effectiveCancelWindows = Array.isArray(clipDef.cancelWindows)
    ? clipDef.cancelWindows.map((win) => ({
        ...win,
        fromFrame: mapIdx(win.fromFrame),
        toFrame: mapIdx(win.toFrame),
      }))
    : undefined;

  const effectiveHitboxes = Array.isArray(clipDef.hitboxes)
    ? clipDef.hitboxes.map((hb) => ({
        ...hb,
        frame: mapIdx(hb.frame),
      }))
    : undefined;

  return {
    effectiveClipDef: {
      ...clipDef,
      ...(effectivePhases !== undefined ? { phases: effectivePhases } : {}),
      ...(effectiveCancelWindows !== undefined ? { cancelWindows: effectiveCancelWindows } : {}),
      ...(effectiveHitboxes !== undefined ? { hitboxes: effectiveHitboxes } : {}),
    },
    indicesRemapped: true,
  };
}

/**
 * Slice a PNG directory or grid sprite sheet, apply optional chroma/flood matting,
 * align every frame with Foot-Pivot Lock (`bottom-center` or `center`), emit a packed
 * `<name>-sheet.png` + Godot 4 `SpriteFrames` `.tres` + `anim-report.json`.
 */
export function buildSpriteAnimation({
  inputPath,
  outDir,
  cols,
  rows,
  name,
  animName = 'default',
  fps = 12,
  loop = true,
  matte = 'none',
  matteColor,
  tolerance = 30,
  pivot = 'bottom-center',
  alignMode = 'tight-bbox',
  padding = 2,
  resRoot = 'res://assets/sprites',
  emitFrames = false,
  maxDriftX = 0.35,
  maxDriftY = 0.25,
}) {
  if (!ALLOWED_ANIM_MATTES.includes(matte)) {
    throw new Pilot2DError(
      `Invalid --matte "${matte}". Expected: ${ALLOWED_ANIM_MATTES.join(', ')}`,
      2,
      'INVALID_MATTE_MODE',
    );
  }
  if (!ALLOWED_ANIM_PIVOTS.includes(pivot)) {
    throw new Pilot2DError(
      `Invalid --pivot "${pivot}". Expected: ${ALLOWED_ANIM_PIVOTS.join(', ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  if (!ALLOWED_ANIM_ALIGN_MODES.includes(alignMode)) {
    throw new Pilot2DError(
      `Invalid --align-mode "${alignMode}". Expected: ${ALLOWED_ANIM_ALIGN_MODES.join(', ')}`,
      2,
      'USAGE_ERROR',
    );
  }
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
    throw new Pilot2DError('--fps must be a finite number in (0, 240]', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(padding) || padding < 0 || padding > 256) {
    throw new Pilot2DError('--padding must be an integer in [0, 256]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    throw new Pilot2DError('--tolerance must be a number in [0, 255]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxDriftX) || maxDriftX < 0 || !Number.isFinite(maxDriftY) || maxDriftY < 0) {
    throw new Pilot2DError('--max-drift-x and --max-drift-y must be non-negative numbers', 2, 'USAGE_ERROR');
  }

  const safeResRoot = validateAnimResRoot(resRoot);
  const safeAnimName = validateAnimSlug(animName, '--anim-name');
  const resolvedOut = assertSafeOutDir(outDir);
  const loaded = loadInputFrames({ inputPath, cols, rows });
  const safeName = validateAnimSlug(name ?? loaded.defaultName, '--name');

  const sheetFile = `${safeName}-sheet.png`;
  const tresFile = `${safeName}.tres`;
  const reportFile = 'anim-report.json';
  const framesDirRel = `${safeName}-frames`;
  const emittedFrameRels = emitFrames
    ? loaded.frames.map((_, i) => `${framesDirRel}/frame_${String(i).padStart(3, '0')}.png`)
    : [];

  // Pre-validate every output target inside outDir before any writes
  resolveContainedPath(resolvedOut, sheetFile, { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(resolvedOut, tresFile, { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(resolvedOut, reportFile, { mustExist: false, rejectSymlinkLeaf: true });
  for (const rel of emittedFrameRels) {
    resolveContainedPath(resolvedOut, rel, { mustExist: false, rejectSymlinkLeaf: true });
  }

  // Apply matting/despill per frame by reusing src/imaging/matte.mjs
  const okTol = tolerance > 1 ? Math.min(1, tolerance / 255) : tolerance;
  let lastMatteMeta = { mode: matte, keyColor: matteColor ?? null, tolerance };
  let sumTransparentPct = 0;
  let sumSoftEdge = 0;
  let sumDilated = 0;
  let maxSpillPct = 0;
  let maxTightW = 0;
  let maxTightH = 0;
  let maxSrcW = 0;
  let maxSrcH = 0;

  const processed = loaded.frames.map((item) => {
    const matteRes = applyAnimMatte(item.image, matte, {
      keyColor: matteColor,
      tolerance: okTol,
      edgeDilationPx: 3,
    });
    const meta = matteRes.meta ?? { mode: matte };
    lastMatteMeta = meta;
    sumTransparentPct += Number(meta.transparentPct ?? 0);
    sumSoftEdge += Number(meta.softEdgePixels ?? 0);
    sumDilated += Number(meta.edgeDilatedPixels ?? 0);
    if (typeof meta.residualSpillPct === 'number') {
      maxSpillPct = Math.max(maxSpillPct, meta.residualSpillPct);
    }
    maxSrcW = Math.max(maxSrcW, matteRes.image.width);
    maxSrcH = Math.max(maxSrcH, matteRes.image.height);
    const measured = measureFrame(matteRes.image);
    if (measured.tightBbox) {
      maxTightW = Math.max(maxTightW, measured.tightBbox[2]);
      maxTightH = Math.max(maxTightH, measured.tightBbox[3]);
    }
    return {
      sourceName: item.sourceName,
      image: matteRes.image,
      measured,
    };
  });

  const cellW = Math.max(1, (alignMode === 'preserve-cell' ? maxSrcW : maxTightW) + padding * 2);
  const cellH = Math.max(
    1,
    (alignMode === 'preserve-cell' && pivot === 'center' ? maxSrcH : maxTightH) + padding * 2,
  );
  if (cellW > ANIM_MAX_FRAME_DIM || cellH > ANIM_MAX_FRAME_DIM) {
    throw new Pilot2DError(
      `Normalized cell size ${cellW}x${cellH} exceeds ${ANIM_MAX_FRAME_DIM}x${ANIM_MAX_FRAME_DIM} limit`,
      2,
      'ANIM_FRAME_TOO_LARGE',
    );
  }

  const frameCount = processed.length;
  let outCols;
  let outRows;
  if (loaded.inputMode === 'sheet' && loaded.sourceCols && loaded.sourceRows) {
    outCols = loaded.sourceCols;
    outRows = loaded.sourceRows;
  } else {
    outCols = Math.min(frameCount, Math.max(1, Math.floor(ANIM_MAX_SHEET_DIM / cellW)));
    outRows = Math.ceil(frameCount / outCols);
  }
  const sheetW = outCols * cellW;
  const sheetH = outRows * cellH;
  if (sheetW > ANIM_MAX_SHEET_DIM || sheetH > ANIM_MAX_SHEET_DIM) {
    throw new Pilot2DError(
      `Output sheet ${sheetW}x${sheetH} exceeds ${ANIM_MAX_SHEET_DIM}x${ANIM_MAX_SHEET_DIM} limit`,
      2,
      'ANIM_SHEET_TOO_LARGE',
    );
  }

  const sheetImg = createImage(sheetW, sheetH, [0, 0, 0, 0]);
  const alignedCells = [];
  const frameRecords = [];
  const emptyFrames = [];
  const borderBleedFrames = [];
  const sourceBorderClippedFrames = [];
  const warnings = [];
  const errors = [];
  const regions = [];

  let prevPlacedCentroid = null;
  let maxCentroidDriftX = 0;
  let maxCentroidDriftY = 0;
  let maxDriftPxX = 0;
  let maxDriftPxY = 0;

  for (let i = 0; i < frameCount; i += 1) {
    const p = processed[i];
    const col = i % outCols;
    const row = Math.floor(i / outCols);
    const rx = col * cellW;
    const ry = row * cellH;
    regions.push({ x: rx, y: ry, w: cellW, h: cellH });

    const cellImg = createImage(cellW, cellH, [0, 0, 0, 0]);
    let ox = 0;
    let oy = 0;
    let placedCentroid = null;
    let driftPxX = 0;
    let driftPxY = 0;
    let driftNormX = 0;
    let driftNormY = 0;
    let bleed = false;

    if (p.measured.tightBbox === null || p.measured.opaquePixels === 0) {
      emptyFrames.push(i);
      errors.push({
        code: 'ANIM_EMPTY_FRAME',
        frameIndex: i,
        message: `Frame ${i} (${p.sourceName}) has 0 opaque pixels after matting`,
      });
    } else {
      const [bx, by, bw, bh] = p.measured.tightBbox;
      const cropped = cropRegion(p.image, bx, by, bw, bh);
      [ox, oy] = computeFramePlacement({
        alignMode,
        pivot,
        padding,
        cellW,
        cellH,
        srcW: p.image.width,
        srcH: p.image.height,
        tightBbox: p.measured.tightBbox,
      });
      blitImage(cellImg, cropped, ox, oy);
      if (padding > 0 && hasOuterBorderBleed(cellImg)) {
        bleed = true;
        borderBleedFrames.push(i);
        errors.push({
          code: 'ANIM_BORDER_BLEED',
          frameIndex: i,
          message: `Frame ${i} (${p.sourceName}) leaks opaque pixels onto outer 1px cell border despite padding=${padding}`,
        });
      }
      if (p.measured.sourceBorderClipped) {
        sourceBorderClippedFrames.push(i);
        warnings.push({
          code: 'ANIM_SOURCE_BORDER_CLIPPED',
          frameIndex: i,
          message: `Frame ${i} (${p.sourceName}) touches raw input image border`,
        });
      }
      placedCentroid = [
        Number((p.measured.centroid[0] - bx + ox).toFixed(2)),
        Number((p.measured.centroid[1] - by + oy).toFixed(2)),
      ];
      if (prevPlacedCentroid !== null) {
        driftPxX = Math.abs(placedCentroid[0] - prevPlacedCentroid[0]);
        driftPxY = Math.abs(placedCentroid[1] - prevPlacedCentroid[1]);
        driftNormX = driftPxX / cellW;
        driftNormY = driftPxY / cellH;
        maxDriftPxX = Math.max(maxDriftPxX, driftPxX);
        maxDriftPxY = Math.max(maxDriftPxY, driftPxY);
        maxCentroidDriftX = Math.max(maxCentroidDriftX, driftNormX);
        maxCentroidDriftY = Math.max(maxCentroidDriftY, driftNormY);
      }
      prevPlacedCentroid = placedCentroid;
      blitImage(sheetImg, cellImg, rx, ry);
    }

    alignedCells.push(cellImg);
    frameRecords.push({
      index: i,
      sourceName: p.sourceName,
      opaquePixels: p.measured.opaquePixels,
      tightBbox: p.measured.tightBbox,
      centroid: placedCentroid,
      placement: [ox, oy],
      sheetRegion: [rx, ry, cellW, cellH],
      driftFromPrev: [Number(driftNormX.toFixed(4)), Number(driftNormY.toFixed(4))],
      sourceBorderClipped: p.measured.sourceBorderClipped,
      borderBleed: bleed,
    });
  }

  maxCentroidDriftX = Number(maxCentroidDriftX.toFixed(4));
  maxCentroidDriftY = Number(maxCentroidDriftY.toFixed(4));
  maxDriftPxX = Number(maxDriftPxX.toFixed(2));
  maxDriftPxY = Number(maxDriftPxY.toFixed(2));

  if (maxCentroidDriftX > maxDriftX || maxCentroidDriftY > maxDriftY) {
    errors.push({
      code: 'ANIM_CENTROID_DRIFT',
      message: `Centroid drift (${maxCentroidDriftX}, ${maxCentroidDriftY}) exceeds limit (${maxDriftX}, ${maxDriftY})`,
    });
  }

  const sheetResPath = buildResPath(safeResRoot, sheetFile);
  const tresContent = formatSpriteFramesTres({
    sheetResPath,
    animName: safeAnimName,
    fps,
    loop,
    regions,
  });

  const ok = errors.length === 0;
  const matteReport = {
    mode: matte,
    keyColor: lastMatteMeta.keyColor ?? matteColor ?? null,
    tolerance,
    transparentPct: Number((sumTransparentPct / frameCount).toFixed(2)),
    ...(matte === 'chroma' ? { softEdgePixels: sumSoftEdge, residualSpillPct: Number(maxSpillPct.toFixed(3)) } : {}),
    ...(matte !== 'none' ? { edgeDilatedPixels: sumDilated } : {}),
  };

  const report = {
    $schema: ANIM_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    ok,
    inputMode: loaded.inputMode,
    name: safeName,
    animName: safeAnimName,
    frameCount,
    cols: outCols,
    rows: outRows,
    cellSize: [cellW, cellH],
    sheetSize: [sheetW, sheetH],
    padding,
    pivot,
    alignMode,
    matte: matteReport,
    fps,
    loop,
    resRoot: safeResRoot,
    sheetFile,
    tresFile,
    ...(emitFrames ? { emittedFrames: emittedFrameRels } : {}),
    frames: frameRecords,
    metrics: {
      maxCentroidDriftX,
      maxCentroidDriftY,
      maxDriftPxX,
      maxDriftPxY,
      emptyFrames,
      borderBleedFrames,
      sourceBorderClippedFrames,
    },
    warnings,
    errors,
    createdAt: new Date().toISOString(),
  };

  const schemaCheck = validateAnimReport(report);
  if (!schemaCheck.ok) {
    throw new Pilot2DError(
      `Generated anim-report failed schema validation: ${schemaCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'ANIM_REPORT_INVALID',
    );
  }

  ensureDir(resolvedOut);
  writeFileContained(resolvedOut, sheetFile, encodePng(sheetImg));
  writeFileContained(resolvedOut, tresFile, tresContent, 'utf8');
  if (emitFrames) {
    for (let i = 0; i < alignedCells.length; i += 1) {
      writeFileContained(resolvedOut, emittedFrameRels[i], encodePng(alignedCells[i]));
    }
  }
  writeFileContained(resolvedOut, reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    ok,
    exitCode: ok ? 0 : 1,
    report,
    sheetPath: path.join(resolvedOut, sheetFile),
    tresPath: path.join(resolvedOut, tresFile),
    reportPath: path.join(resolvedOut, reportFile),
  };
}

function assertSafeResPath(resPath) {
  if (
    typeof resPath !== 'string' ||
    !resPath.startsWith('res://') ||
    resPath.includes('..') ||
    resPath.includes('\0') ||
    resPath.includes('\r') ||
    resPath.includes('\n') ||
    resPath.includes('"') ||
    resPath.includes("'") ||
    resPath.includes(']') ||
    resPath.includes('\\') ||
    containsHostPath(resPath)
  ) {
    throw new Pilot2DError(`Unsafe Godot resource path: "${resPath}"`, 2, 'INVALID_RES_PATH');
  }
  return resPath;
}

/**
 * Deterministic multi-animation Godot 4 SpriteFrames `.tres` resource referencing
 * one or more packed sprite sheets via `ExtResource` + `AtlasTexture` sub-resources.
 */
export function formatMultiAnimSpriteFramesTres({ clips = [] }) {
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Pilot2DError('Multi-animation SpriteFrames requires at least one clip', 2, 'USAGE_ERROR');
  }
  let totalFrames = 0;
  const extLines = [];
  const subLines = [];
  const animEntries = [];

  for (let cIdx = 0; cIdx < clips.length; cIdx += 1) {
    const clip = clips[cIdx];
    const safeAnimName = validateAnimSlug(clip.animName, 'clip name');
    const safeSheetResPath = assertSafeResPath(clip.sheetResPath);
    const fps = clip.fps ?? 12;
    if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
      throw new Pilot2DError(`Invalid fps for clip "${safeAnimName}": ${fps}`, 2, 'USAGE_ERROR');
    }
    const loop = Boolean(clip.loop);
    const regions = clip.regions ?? [];
    if (!Array.isArray(regions) || regions.length === 0) {
      throw new Pilot2DError(`Clip "${safeAnimName}" requires at least one frame region`, 2, 'USAGE_ERROR');
    }

    const extId = `${cIdx + 1}_sheet_${cIdx}`;
    extLines.push(`[ext_resource type="Texture2D" path="${safeSheetResPath}" id="${extId}"]`);

    const frameRefs = [];
    for (let fIdx = 0; fIdx < regions.length; fIdx += 1) {
      const r = regions[fIdx];
      for (const [k, v] of [['x', r.x], ['y', r.y], ['w', r.w], ['h', r.h]]) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
          throw new Pilot2DError(`Invalid SpriteFrames region ${k}: ${v}`, 2, 'INVALID_RES_PATH');
        }
      }
      const subId = `AtlasTexture_${cIdx}_${String(fIdx).padStart(3, '0')}`;
      subLines.push(`[sub_resource type="AtlasTexture" id="${subId}"]`);
      subLines.push(`atlas = ExtResource("${extId}")`);
      subLines.push(`region = Rect2(${r.x}, ${r.y}, ${r.w}, ${r.h})`);
      subLines.push('');
      frameRefs.push(`{\n"duration": 1.0,\n"texture": SubResource("${subId}")\n}`);
      totalFrames += 1;
    }

    animEntries.push([
      '{',
      `"frames": [${frameRefs.join(', ')}],`,
      `"loop": ${loop ? 'true' : 'false'},`,
      `"name": &"${safeAnimName}",`,
      `"speed": ${Number(fps.toFixed(3))}`,
      '}',
    ].join('\n'));
  }

  const loadSteps = clips.length + totalFrames + 1;
  const lines = [
    `[gd_resource type="SpriteFrames" load_steps=${loadSteps} format=3]`,
    '',
    ...extLines,
    '',
    ...subLines,
    '[resource]',
    `animations = [${animEntries.join(', ')}]`,
    '',
  ];
  return lines.join('\n');
}

function computeMedian(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function validateClipPhaseMetadata(clipName, clipDef, frameCount, errors) {
  const pushErr = (code, message, frameIndex) => {
    const entry = { code, clip: clipName, message };
    if (typeof frameIndex === 'number') entry.frameIndex = frameIndex;
    errors.push(entry);
  };

  if (clipDef.phases) {
    const assigned = new Map();
    for (const [phaseName, list] of [
      ['windup', clipDef.phases.windupFrames ?? []],
      ['active', clipDef.phases.activeFrames ?? []],
      ['recovery', clipDef.phases.recoveryFrames ?? []],
    ]) {
      for (const fIdx of list) {
        if (!Number.isInteger(fIdx) || fIdx < 0 || fIdx >= frameCount) {
          pushErr(
            'ANIM_PHASE_INVALID',
            `Clip "${clipName}" ${phaseName} frame ${fIdx} is out of bounds [0, ${frameCount - 1}]`,
            Number.isInteger(fIdx) && fIdx >= 0 ? fIdx : undefined,
          );
          continue;
        }
        if (assigned.has(fIdx)) {
          pushErr(
            'ANIM_PHASE_INVALID',
            `Clip "${clipName}" frame ${fIdx} overlaps between phases "${assigned.get(fIdx)}" and "${phaseName}"`,
            fIdx,
          );
        } else {
          assigned.set(fIdx, phaseName);
        }
      }
    }
  }

  if (Array.isArray(clipDef.cancelWindows)) {
    for (let i = 0; i < clipDef.cancelWindows.length; i += 1) {
      const win = clipDef.cancelWindows[i];
      if (win.fromFrame < 0 || win.toFrame >= frameCount || win.fromFrame > win.toFrame) {
        pushErr(
          'ANIM_PHASE_INVALID',
          `Clip "${clipName}" cancelWindow[${i}] (${win.fromFrame}..${win.toFrame}) is invalid for frameCount=${frameCount}`,
          Math.max(0, win.fromFrame),
        );
      }
    }
  }

  if (Array.isArray(clipDef.hitboxes)) {
    for (let i = 0; i < clipDef.hitboxes.length; i += 1) {
      const hb = clipDef.hitboxes[i];
      if (hb.frame < 0 || hb.frame >= frameCount) {
        pushErr(
          'ANIM_PHASE_INVALID',
          `Clip "${clipName}" hitbox[${i}] frame ${hb.frame} is out of bounds [0, ${frameCount - 1}]`,
          Math.max(0, hb.frame),
        );
      }
    }
  }
}

/**
 * Compile a multi-clip `anim-rig/v1` specification into Foot-Pivot-locked sprite sheets,
 * optional pure-white hit-flash sheets, ONE unified multi-animation Godot 4 `SpriteFrames .tres`,
 * `<name>-frame-data.json` (`anim-frame-data/v1`), and `<name>-rig-report.json` (`anim-rig-report/v1`).
 * Enforces anti-stiff continuity gates (`exit 1`).
 */
export function buildAnimRig({
  rigPath,
  outDir,
  maxJitterPx = 12,
  maxHeightVariance = 0.35,
}) {
  assertNoNullByte(rigPath, '--rig');
  if (!Number.isFinite(maxJitterPx) || maxJitterPx < 0) {
    throw new Pilot2DError('--max-jitter-px must be a non-negative finite number', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxHeightVariance) || maxHeightVariance < 0) {
    throw new Pilot2DError('--max-height-var must be a non-negative finite number', 2, 'USAGE_ERROR');
  }

  const resolvedRig = path.resolve(rigPath);
  let rigStat;
  try {
    rigStat = fs.lstatSync(resolvedRig);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Pilot2DError('Rig specification file not found for --rig', 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect --rig: ${err.message}`, 2, 'IO_ERROR');
  }
  if (rigStat.isSymbolicLink()) {
    throw new Pilot2DError('Path containment violation: refusing symlink for --rig', 2, 'SYMLINK_ESCAPE');
  }
  if (!rigStat.isFile()) {
    throw new Pilot2DError('Expected JSON file for --rig', 2, 'INVALID_INPUT');
  }
  const rigDir = path.dirname(resolvedRig);
  const safeRigPath = resolveContainedPath(rigDir, path.basename(resolvedRig), {
    mustExist: true,
    rejectSymlinkLeaf: true,
  });
  const rigData = readJsonFileSafe(safeRigPath);
  const schemaCheck = validateAnimRig(rigData);
  if (!schemaCheck.ok) {
    const err = new Pilot2DError(
      `Invalid anim-rig schema (${schemaCheck.errors.length} error(s)): ${schemaCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_ANIM_RIG',
    );
    err.validationErrors = schemaCheck.errors;
    throw err;
  }

  const safeName = validateAnimSlug(rigData.name, 'rig.name');
  const safeResRoot = validateAnimResRoot(rigData.resRoot);
  const pivot = rigData.pivot;
  const rigAlignMode = rigData.alignMode ?? 'tight-bbox';
  const padding = rigData.padding;
  const matteMode = rigData.matte?.mode ?? 'none';
  const matteColor = rigData.matte?.keyColor;
  const tolerance = rigData.matte?.tolerance ?? 30;
  const okTol = tolerance > 1 ? Math.min(1, tolerance / 255) : tolerance;
  const resolvedOut = assertSafeOutDir(outDir);

  const tresFile = `${safeName}.tres`;
  const frameDataFile = `${safeName}-frame-data.json`;
  const reportFile = `${safeName}-rig-report.json`;
  const clipNames = Object.keys(rigData.clips);

  // Pre-validate every output target inside outDir before writing anything
  resolveContainedPath(resolvedOut, tresFile, { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(resolvedOut, frameDataFile, { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(resolvedOut, reportFile, { mustExist: false, rejectSymlinkLeaf: true });
  for (const clipName of clipNames) {
    const safeClip = validateAnimSlug(clipName, `clips.${clipName}`);
    resolveContainedPath(resolvedOut, `${safeName}-${safeClip}-sheet.png`, {
      mustExist: false,
      rejectSymlinkLeaf: true,
    });
    if (rigData.clips[clipName].autoHitFlash) {
      resolveContainedPath(resolvedOut, `${safeName}-${safeClip}-hitflash.png`, {
        mustExist: false,
        rejectSymlinkLeaf: true,
      });
    }
  }

  const globalWarnings = [];
  const globalErrors = [];
  const clipReports = [];
  const tresClips = [];
  const frameDataClips = {};
  const pendingWrites = [];

  for (const clipName of clipNames) {
    const safeClip = validateAnimSlug(clipName, `clips.${clipName}`);
    const clipDef = rigData.clips[clipName];
    const clipAlignMode = clipDef.alignMode ?? rigAlignMode;
    const role = clipDef.role ?? 'static';
    const effectiveMinFrames = clipDef.minFrames ?? DEFAULT_MIN_FRAMES_BY_ROLE[role] ?? 1;
    const clipWarnings = [];
    const clipErrors = [];

    const absInput = resolveContainedPath(rigDir, clipDef.input, {
      mustExist: true,
      rejectSymlinkLeaf: true,
    });
    const loaded = loadInputFrames({
      inputPath: absInput,
      cols: clipDef.cols,
      rows: clipDef.rows,
    });

    // Apply matting to raw key pose frames
    const keyFrames = loaded.frames.map((item) => {
      const matteRes = applyAnimMatte(item.image, matteMode, {
        keyColor: matteColor,
        tolerance: okTol,
        edgeDilationPx: 3,
      });
      return {
        sourceName: item.sourceName,
        image: matteRes.image,
        synthetic: null,
      };
    });

    // Expand optional autoSmear / emitInbetween while preserving key-frame flags
    const expanded = [];
    const smearDef = clipDef.autoSmear;
    let insertIdx = -1;
    let insertedCount = 0;
    if (smearDef?.enabled) {
      if (smearDef.insertAfterFrame < 0 || smearDef.insertAfterFrame >= keyFrames.length) {
        clipErrors.push({
          code: 'ANIM_PHASE_INVALID',
          clip: safeClip,
          frameIndex: smearDef.insertAfterFrame,
          message: `Clip "${safeClip}" autoSmear.insertAfterFrame (${smearDef.insertAfterFrame}) out of bounds [0, ${keyFrames.length - 1}]`,
        });
      } else {
        insertIdx = smearDef.insertAfterFrame;
        insertedCount = smearDef.emitInbetween ? 2 : 1;
      }
    }

    for (let i = 0; i < keyFrames.length; i += 1) {
      expanded.push(keyFrames[i]);
      if (i === insertIdx) {
        const fromImg = keyFrames[i].image;
        const toImg = keyFrames[(i + 1) % keyFrames.length].image;
        const nextImg = i + 2 < keyFrames.length ? keyFrames[i + 2].image : null;
        if (smearDef.emitInbetween) {
          const inb = synthesizeInbetweenImage({
            fromImage: fromImg,
            toImage: toImg,
            direction: smearDef.direction ?? 'auto',
          });
          expanded.push({
            sourceName: `${keyFrames[i].sourceName}->inbetween`,
            image: inb.image,
            synthetic: 'inbetween',
          });
        }
        const smear = synthesizeSmearImage({
          fromImage: fromImg,
          toImage: toImg,
          prevImage: fromImg,
          nextImage: nextImg,
          direction: smearDef.direction ?? 'auto',
          streakPx: smearDef.streakPx ?? 18,
          trailAlpha: smearDef.trailAlpha ?? 0.55,
          arcTint: smearDef.arcTint ?? '#FFF3D6',
        });
        expanded.push({
          sourceName: `${keyFrames[i].sourceName}->smear`,
          image: smear.image,
          synthetic: 'smear',
        });
      }
    }

    // Measure every expanded frame to compute uniform Foot-Pivot-locked cell dimensions
    let maxTightW = 0;
    let maxTightH = 0;
    let maxSrcW = 0;
    let maxSrcH = 0;
    const measuredList = expanded.map((item) => {
      maxSrcW = Math.max(maxSrcW, item.image.width);
      maxSrcH = Math.max(maxSrcH, item.image.height);
      const measured = measureFrame(item.image);
      if (measured.tightBbox) {
        maxTightW = Math.max(maxTightW, measured.tightBbox[2]);
        maxTightH = Math.max(maxTightH, measured.tightBbox[3]);
      }
      return { ...item, measured };
    });

    const cellW = Math.max(1, (clipAlignMode === 'preserve-cell' ? maxSrcW : maxTightW) + padding * 2);
    const cellH = Math.max(
      1,
      (clipAlignMode === 'preserve-cell' && pivot === 'center' ? maxSrcH : maxTightH) + padding * 2,
    );
    if (cellW > ANIM_MAX_FRAME_DIM || cellH > ANIM_MAX_FRAME_DIM) {
      throw new Pilot2DError(
        `Clip "${safeClip}" normalized cell ${cellW}x${cellH} exceeds ${ANIM_MAX_FRAME_DIM}x${ANIM_MAX_FRAME_DIM}`,
        2,
        'ANIM_FRAME_TOO_LARGE',
      );
    }

    const frameCount = measuredList.length;
    const outCols = Math.min(frameCount, Math.max(1, Math.floor(ANIM_MAX_SHEET_DIM / cellW)));
    const outRows = Math.ceil(frameCount / outCols);
    const sheetW = outCols * cellW;
    const sheetH = outRows * cellH;
    if (sheetW > ANIM_MAX_SHEET_DIM || sheetH > ANIM_MAX_SHEET_DIM) {
      throw new Pilot2DError(
        `Clip "${safeClip}" sheet ${sheetW}x${sheetH} exceeds ${ANIM_MAX_SHEET_DIM}x${ANIM_MAX_SHEET_DIM}`,
        2,
        'ANIM_SHEET_TOO_LARGE',
      );
    }

    const sheetImg = createImage(sheetW, sheetH, [0, 0, 0, 0]);
    const hitFlashSheet = clipDef.autoHitFlash
      ? createImage(sheetW, sheetH, [0, 0, 0, 0])
      : null;

    const regions = [];
    const smearFrames = [];
    const inbetweenFrames = [];
    const emptyFrames = [];
    const borderBleedFrames = [];
    const keyHeights = [];
    let prevKeyCentroid = null;
    let lastKeyCellImg = null;
    let maxCentroidJitterPx = 0;

    for (let i = 0; i < frameCount; i += 1) {
      const item = measuredList[i];
      if (item.synthetic === 'smear') smearFrames.push(i);
      if (item.synthetic === 'inbetween') inbetweenFrames.push(i);

      const col = i % outCols;
      const row = Math.floor(i / outCols);
      const rx = col * cellW;
      const ry = row * cellH;
      regions.push({ x: rx, y: ry, w: cellW, h: cellH });

      const cellImg = createImage(cellW, cellH, [0, 0, 0, 0]);
      if (item.measured.tightBbox === null || item.measured.opaquePixels === 0) {
        emptyFrames.push(i);
        clipErrors.push({
          code: 'ANIM_EMPTY_FRAME',
          clip: safeClip,
          frameIndex: i,
          message: `Clip "${safeClip}" frame ${i} has 0 opaque pixels`,
        });
      } else {
        const [bx, by, bw, bh] = item.measured.tightBbox;
        const cropped = cropRegion(item.image, bx, by, bw, bh);
        const [ox, oy] = computeFramePlacement({
          alignMode: clipAlignMode,
          pivot,
          padding,
          cellW,
          cellH,
          srcW: item.image.width,
          srcH: item.image.height,
          tightBbox: item.measured.tightBbox,
        });
        blitImage(cellImg, cropped, ox, oy);
        if (padding > 0 && hasOuterBorderBleed(cellImg)) {
          borderBleedFrames.push(i);
          clipErrors.push({
            code: 'ANIM_BORDER_BLEED',
            clip: safeClip,
            frameIndex: i,
            message: `Clip "${safeClip}" frame ${i} leaks opaque pixels onto outer border`,
          });
        }

        // Enforce centroid jitter & height variance strictly across key pose frames
        // (skipping intentionally synthesized smear/inbetween frames)
        if (item.synthetic === null) {
          keyHeights.push(bh);
          const placedCx = item.measured.centroid[0] - bx + ox;
          const placedCy = item.measured.centroid[1] - by + oy;
          if (prevKeyCentroid !== null) {
            const jump = Math.hypot(placedCx - prevKeyCentroid[0], placedCy - prevKeyCentroid[1]);
            maxCentroidJitterPx = Math.max(maxCentroidJitterPx, jump);
            if (jump > maxJitterPx) {
              clipErrors.push({
                code: 'ANIM_CENTROID_JITTER_PX',
                clip: safeClip,
                frameIndex: i,
                message: `Clip "${safeClip}" key-frame ${i} centroid jump ${jump.toFixed(2)}px exceeds maxJitterPx=${maxJitterPx}`,
              });
            }
          }
          prevKeyCentroid = [placedCx, placedCy];
        }

        blitImage(sheetImg, cellImg, rx, ry);
        if (hitFlashSheet) {
          const flashCell = synthesizeHitFlashImage(cellImg, {
            prevImage: item.synthetic !== null ? lastKeyCellImg : null,
            excludeVfx: item.synthetic !== null,
          }).image;
          blitImage(hitFlashSheet, flashCell, rx, ry);
        }
        if (item.synthetic === null) {
          lastKeyCellImg = cellImg;
        }
      }
    }

    // Anti-stiff gate: minimum frame count
    if (frameCount < effectiveMinFrames) {
      clipErrors.push({
        code: 'ANIM_MIN_FRAMES_BREACH',
        clip: safeClip,
        message: `Clip "${safeClip}" (role=${role}) has ${frameCount} frame(s), below required minFrames=${effectiveMinFrames}`,
      });
    }

    // Anti-stiff gate: height variance across key frames
    const minTightHeight = keyHeights.length ? Math.min(...keyHeights) : 0;
    const maxTightHeight = keyHeights.length ? Math.max(...keyHeights) : 0;
    const medianTightHeight = keyHeights.length ? computeMedian(keyHeights) : 0;
    const heightVariance = medianTightHeight > 0
      ? (maxTightHeight - minTightHeight) / medianTightHeight
      : 0;
    if (keyHeights.length >= 2 && heightVariance > maxHeightVariance) {
      clipErrors.push({
        code: 'ANIM_HEIGHT_VARIANCE',
        clip: safeClip,
        message: `Clip "${safeClip}" height variance ${heightVariance.toFixed(4)} exceeds maxHeightVariance=${maxHeightVariance}`,
      });
    }

    // Remap key-frame metadata into post-synthesis frame space when autoSmear inserts frames
    const { effectiveClipDef, indicesRemapped } = insertedCount > 0
      ? remapClipMetadataForSmear(clipDef, keyFrames.length, insertIdx, insertedCount)
      : { effectiveClipDef: clipDef, indicesRemapped: false };

    // Validate phase / cancelWindow / hitbox bounds & disjointness
    validateClipPhaseMetadata(safeClip, effectiveClipDef, frameCount, clipErrors);

    const sheetFile = `${safeName}-${safeClip}-sheet.png`;
    const hitFlashFile = hitFlashSheet ? `${safeName}-${safeClip}-hitflash.png` : null;
    pendingWrites.push({ rel: sheetFile, data: encodePng(sheetImg) });
    if (hitFlashSheet && hitFlashFile) {
      pendingWrites.push({ rel: hitFlashFile, data: encodePng(hitFlashSheet) });
    }

    tresClips.push({
      animName: safeClip,
      sheetResPath: buildResPath(safeResRoot, sheetFile),
      fps: clipDef.fps,
      loop: clipDef.loop,
      regions,
    });

    frameDataClips[safeClip] = {
      role,
      fps: clipDef.fps,
      loop: clipDef.loop,
      frameCount,
      keyFrameCount: keyFrames.length,
      smearFrames,
      cellSize: [cellW, cellH],
      sheetFile,
      hitFlashFile,
      hitstopFrames: effectiveClipDef.hitstopFrames ?? 0,
      phases: {
        windupFrames: effectiveClipDef.phases?.windupFrames ?? [],
        activeFrames: effectiveClipDef.phases?.activeFrames ?? [],
        recoveryFrames: effectiveClipDef.phases?.recoveryFrames ?? [],
      },
      cancelWindows: effectiveClipDef.cancelWindows ?? [],
      hitboxes: effectiveClipDef.hitboxes ?? [],
    };

    clipReports.push({
      clipName: safeClip,
      role,
      minFrames: effectiveMinFrames,
      fps: clipDef.fps,
      loop: clipDef.loop,
      inputMode: loaded.inputMode,
      alignMode: clipAlignMode,
      frameCount,
      keyFrameCount: keyFrames.length,
      smearFrames,
      inbetweenFrames,
      ...(insertedCount > 0 ? { indicesRemapped } : {}),
      sheetFile,
      hitFlashFile,
      cellSize: [cellW, cellH],
      sheetSize: [sheetW, sheetH],
      metrics: {
        maxCentroidJitterPx: Number(maxCentroidJitterPx.toFixed(2)),
        minTightHeight,
        maxTightHeight,
        medianTightHeight: Number(medianTightHeight.toFixed(2)),
        heightVariance: Number(heightVariance.toFixed(4)),
        emptyFrames,
        borderBleedFrames,
      },
      warnings: clipWarnings,
      errors: clipErrors,
    });

    globalWarnings.push(...clipWarnings);
    globalErrors.push(...clipErrors);
  }

  const tresContent = formatMultiAnimSpriteFramesTres({ clips: tresClips });
  const createdAt = new Date().toISOString();
  const frameData = {
    $schema: ANIM_FRAME_DATA_SCHEMA_URI,
    schemaVersion: 1,
    name: safeName,
    resRoot: safeResRoot,
    pivot,
    tresFile,
    clips: frameDataClips,
    createdAt,
  };

  const fdCheck = validateAnimFrameData(frameData);
  if (!fdCheck.ok) {
    throw new Pilot2DError(
      `Generated anim-frame-data failed schema validation: ${fdCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'ANIM_FRAME_DATA_INVALID',
    );
  }

  const ok = globalErrors.length === 0;
  const report = {
    $schema: ANIM_RIG_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    ok,
    name: safeName,
    resRoot: safeResRoot,
    pivot,
    alignMode: rigAlignMode,
    padding,
    tresFile,
    frameDataFile,
    maxJitterPx,
    maxHeightVariance,
    clips: clipReports,
    warnings: globalWarnings,
    errors: globalErrors,
    createdAt,
  };

  const repCheck = validateAnimRigReport(report);
  if (!repCheck.ok) {
    throw new Pilot2DError(
      `Generated anim-rig-report failed schema validation: ${repCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'ANIM_RIG_REPORT_INVALID',
    );
  }

  ensureDir(resolvedOut);
  for (const w of pendingWrites) {
    writeFileContained(resolvedOut, w.rel, w.data);
  }
  writeFileContained(resolvedOut, tresFile, tresContent, 'utf8');
  writeFileContained(resolvedOut, frameDataFile, JSON.stringify(frameData, null, 2) + '\n', 'utf8');
  writeFileContained(resolvedOut, reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    ok,
    exitCode: ok ? 0 : 1,
    report,
    frameData,
    tresPath: path.join(resolvedOut, tresFile),
    frameDataPath: path.join(resolvedOut, frameDataFile),
    reportPath: path.join(resolvedOut, reportFile),
  };
}
