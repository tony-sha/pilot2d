import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isFiniteNumber,
  isHexColor,
  isNonEmptyString,
  isPlainObject,
  isSafeRelativePath,
  joinPointer,
} from './validator.mjs';

export const ANIM_REPORT_SCHEMA_URI = 'pilot2d://schemas/anim-report/v1';
export const ANIM_RIG_SCHEMA_URI = 'pilot2d://schemas/anim-rig/v1';
export const ANIM_FRAME_DATA_SCHEMA_URI = 'pilot2d://schemas/anim-frame-data/v1';
export const ANIM_RIG_REPORT_SCHEMA_URI = 'pilot2d://schemas/anim-rig-report/v1';

export const ALLOWED_ANIM_INPUT_MODES = Object.freeze(['directory', 'sheet']);
export const ALLOWED_ANIM_PIVOTS = Object.freeze(['bottom-center', 'center']);
export const ALLOWED_ANIM_ALIGN_MODES = Object.freeze(['tight-bbox', 'preserve-cell']);
export const ALLOWED_ANIM_MATTES = Object.freeze(['none', 'chroma', 'flood']);
export const ALLOWED_ANIM_CLIP_ROLES = Object.freeze([
  'idle',
  'locomotion',
  'attack',
  'defense',
  'reaction',
  'static',
]);
export const DEFAULT_MIN_FRAMES_BY_ROLE = Object.freeze({
  locomotion: 4,
  attack: 3,
  defense: 2,
  idle: 2,
  reaction: 2,
  static: 1,
});
export const ALLOWED_SMEAR_DIRECTIONS = Object.freeze(['auto', 'right', 'left', 'up', 'down']);
const ANIM_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'ok',
  'inputMode',
  'name',
  'animName',
  'frameCount',
  'cols',
  'rows',
  'cellSize',
  'sheetSize',
  'padding',
  'pivot',
  'alignMode',
  'matte',
  'fps',
  'loop',
  'resRoot',
  'sheetFile',
  'tresFile',
  'emittedFrames',
  'frames',
  'metrics',
  'warnings',
  'errors',
  'createdAt',
]);

const MATTE_KEYS = new Set([
  'mode',
  'keyColor',
  'tolerance',
  'transparentPct',
  'softEdgePixels',
  'edgeDilatedPixels',
  'residualSpillPct',
]);

const FRAME_KEYS = new Set([
  'index',
  'sourceName',
  'opaquePixels',
  'tightBbox',
  'centroid',
  'placement',
  'sheetRegion',
  'driftFromPrev',
  'sourceBorderClipped',
  'borderBleed',
]);

const METRICS_KEYS = new Set([
  'maxCentroidDriftX',
  'maxCentroidDriftY',
  'maxDriftPxX',
  'maxDriftPxY',
  'emptyFrames',
  'borderBleedFrames',
  'sourceBorderClippedFrames',
]);

const DIAGNOSTIC_KEYS = new Set(['code', 'message', 'frameIndex']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

function checkIntTuple2(value, pointer, c, min, max) {
  if (!Array.isArray(value) || value.length !== 2) {
    c.add(pointer, 'Expected [w, h] integer tuple');
    return;
  }
  checkNumberRange(value[0], joinPointer(pointer, 0), c, { min, max, integer: true });
  checkNumberRange(value[1], joinPointer(pointer, 1), c, { min, max, integer: true });
}

function checkIntArray(value, pointer, c, maxLen = 256, maxVal = Math.max(258, maxLen)) {
  if (!Array.isArray(value)) {
    c.add(pointer, 'Expected array of non-negative integers');
    return;
  }
  if (value.length > maxLen) {
    c.add(pointer, `Expected at most ${maxLen} entries`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    checkNumberRange(value[i], joinPointer(pointer, i), c, { min: 0, max: maxVal, integer: true });
  }
}

function checkDiagnostics(list, pointer, c) {
  if (!Array.isArray(list)) {
    c.add(pointer, 'Expected array');
    return;
  }
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const ptr = joinPointer(pointer, i);
    if (!isPlainObject(item)) {
      c.add(ptr, 'Expected diagnostic object { code, message }');
      continue;
    }
    checkUnknownKeys(item, DIAGNOSTIC_KEYS, ptr, c);
    if (!isNonEmptyString(item.code) || containsHostPath(item.code)) {
      c.add(joinPointer(ptr, 'code'), 'Required code string without host paths');
    }
    if (!isNonEmptyString(item.message) || containsHostPath(item.message)) {
      c.add(joinPointer(ptr, 'message'), 'Required message string without host paths');
    }
    if (item.frameIndex !== undefined) {
      checkNumberRange(item.frameIndex, joinPointer(ptr, 'frameIndex'), c, {
        min: 0,
        max: 256,
        integer: true,
      });
    }
  }
}

export function validateAnimReport(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  const hasSchema = data.$schema !== undefined;
  const hasVersion = data.schemaVersion !== undefined;
  if (!hasSchema && !hasVersion) {
    c.add('/$schema', `Required "$schema": "${ANIM_REPORT_SCHEMA_URI}" or "schemaVersion": 1`);
  }
  if (hasSchema && data.$schema !== ANIM_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${ANIM_REPORT_SCHEMA_URI}"`);
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Must be 1');
  }

  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  if (!ALLOWED_ANIM_INPUT_MODES.includes(data.inputMode)) {
    c.add('/inputMode', `Expected one of: ${ALLOWED_ANIM_INPUT_MODES.join(', ')}`);
  }
  if (!isNonEmptyString(data.name) || containsHostPath(data.name)) {
    c.add('/name', 'Required non-empty name without host paths');
  }
  if (!isNonEmptyString(data.animName) || containsHostPath(data.animName)) {
    c.add('/animName', 'Required non-empty animName without host paths');
  }

  checkNumberRange(data.frameCount, '/frameCount', c, { min: 1, max: 256, integer: true });
  if (data.cols !== undefined) {
    checkNumberRange(data.cols, '/cols', c, { min: 1, max: 256, integer: true });
  }
  if (data.rows !== undefined) {
    checkNumberRange(data.rows, '/rows', c, { min: 1, max: 256, integer: true });
  }
  checkIntTuple2(data.cellSize, '/cellSize', c, 1, 4096);
  checkIntTuple2(data.sheetSize, '/sheetSize', c, 1, 16384);
  if (data.padding !== undefined) {
    checkNumberRange(data.padding, '/padding', c, { min: 0, max: 256, integer: true });
  }
  if (!ALLOWED_ANIM_PIVOTS.includes(data.pivot)) {
    c.add('/pivot', `Expected one of: ${ALLOWED_ANIM_PIVOTS.join(', ')}`);
  }
  if (data.alignMode !== undefined && !ALLOWED_ANIM_ALIGN_MODES.includes(data.alignMode)) {
    c.add('/alignMode', `Expected one of: ${ALLOWED_ANIM_ALIGN_MODES.join(', ')}`);
  }

  if (!isPlainObject(data.matte)) {
    c.add('/matte', 'Required object');
  } else {
    checkUnknownKeys(data.matte, MATTE_KEYS, '/matte', c);
    if (!ALLOWED_ANIM_MATTES.includes(data.matte.mode)) {
      c.add('/matte/mode', `Expected one of: ${ALLOWED_ANIM_MATTES.join(', ')}`);
    }
    if (data.matte.keyColor !== undefined && data.matte.keyColor !== null && !isHexColor(data.matte.keyColor)) {
      c.add('/matte/keyColor', 'Expected #RRGGBB hex color or null');
    }
    if (data.matte.tolerance !== undefined) {
      checkNumberRange(data.matte.tolerance, '/matte/tolerance', c, { min: 0, max: 255 });
    }
    if (data.matte.transparentPct !== undefined) {
      checkNumberRange(data.matte.transparentPct, '/matte/transparentPct', c, { min: 0, max: 100 });
    }
    if (data.matte.softEdgePixels !== undefined) {
      checkNumberRange(data.matte.softEdgePixels, '/matte/softEdgePixels', c, { min: 0, integer: true });
    }
    if (data.matte.edgeDilatedPixels !== undefined) {
      checkNumberRange(data.matte.edgeDilatedPixels, '/matte/edgeDilatedPixels', c, { min: 0, integer: true });
    }
    if (data.matte.residualSpillPct !== undefined) {
      checkNumberRange(data.matte.residualSpillPct, '/matte/residualSpillPct', c, { min: 0, max: 100 });
    }
  }

  checkNumberRange(data.fps, '/fps', c, { min: 0.01, max: 240 });
  if (typeof data.loop !== 'boolean') {
    c.add('/loop', 'Expected boolean');
  }
  if (data.resRoot !== undefined) {
    if (
      typeof data.resRoot !== 'string' ||
      !data.resRoot.startsWith('res://') ||
      data.resRoot.includes('..') ||
      data.resRoot.includes('"') ||
      data.resRoot.includes(']') ||
      data.resRoot.includes('\n') ||
      data.resRoot.includes('\r') ||
      data.resRoot.includes('\0') ||
      containsHostPath(data.resRoot)
    ) {
      c.add('/resRoot', 'Expected safe res:// path without host paths');
    }
  }

  if (data.sheetFile !== null && data.sheetFile !== undefined) {
    if (!isSafeRelativePath(data.sheetFile) || containsHostPath(data.sheetFile)) {
      c.add('/sheetFile', 'Expected safe relative path without host paths');
    }
  }
  if (data.tresFile !== null && data.tresFile !== undefined) {
    if (!isSafeRelativePath(data.tresFile) || containsHostPath(data.tresFile)) {
      c.add('/tresFile', 'Expected safe relative path without host paths');
    }
  }
  if (data.emittedFrames !== undefined) {
    if (!Array.isArray(data.emittedFrames) || data.emittedFrames.length > 256) {
      c.add('/emittedFrames', 'Expected array of at most 256 safe relative paths');
    } else {
      data.emittedFrames.forEach((f, idx) => {
        if (!isSafeRelativePath(f) || containsHostPath(f)) {
          c.add(joinPointer('/emittedFrames', idx), 'Expected safe relative path without host paths');
        }
      });
    }
  }

  if (!Array.isArray(data.frames) || data.frames.length > 256) {
    c.add('/frames', 'Required array of at most 256 frame entries');
  } else {
    data.frames.forEach((fr, idx) => {
      const fPtr = joinPointer('/frames', idx);
      if (!isPlainObject(fr)) {
        c.add(fPtr, 'Expected object');
        return;
      }
      checkUnknownKeys(fr, FRAME_KEYS, fPtr, c);
      checkNumberRange(fr.index, joinPointer(fPtr, 'index'), c, { min: 0, max: 256, integer: true });
      if (!isNonEmptyString(fr.sourceName) || containsHostPath(fr.sourceName)) {
        c.add(joinPointer(fPtr, 'sourceName'), 'Required sourceName without host paths');
      }
      checkNumberRange(fr.opaquePixels, joinPointer(fPtr, 'opaquePixels'), c, { min: 0, integer: true });
      if (fr.tightBbox !== null) {
        if (!Array.isArray(fr.tightBbox) || fr.tightBbox.length !== 4) {
          c.add(joinPointer(fPtr, 'tightBbox'), 'Expected [x, y, w, h] or null');
        } else {
          fr.tightBbox.forEach((n, j) =>
            checkNumberRange(n, joinPointer(joinPointer(fPtr, 'tightBbox'), j), c, {
              min: 0,
              max: 4096,
              integer: true,
            }),
          );
        }
      }
      if (fr.centroid !== null) {
        if (!Array.isArray(fr.centroid) || fr.centroid.length !== 2 || !isFiniteNumber(fr.centroid[0]) || !isFiniteNumber(fr.centroid[1])) {
          c.add(joinPointer(fPtr, 'centroid'), 'Expected [cx, cy] finite tuple or null');
        }
      }
      if (
        !Array.isArray(fr.placement) ||
        fr.placement.length !== 2 ||
        !Number.isInteger(fr.placement[0]) ||
        !Number.isInteger(fr.placement[1])
      ) {
        c.add(joinPointer(fPtr, 'placement'), 'Expected [ox, oy] integer tuple');
      }
      if (!Array.isArray(fr.sheetRegion) || fr.sheetRegion.length !== 4) {
        c.add(joinPointer(fPtr, 'sheetRegion'), 'Expected [rx, ry, rw, rh] integer tuple');
      } else {
        fr.sheetRegion.forEach((n, j) =>
          checkNumberRange(n, joinPointer(joinPointer(fPtr, 'sheetRegion'), j), c, {
            min: 0,
            max: 16384,
            integer: true,
          }),
        );
      }
      if (
        !Array.isArray(fr.driftFromPrev) ||
        fr.driftFromPrev.length !== 2 ||
        !isFiniteNumber(fr.driftFromPrev[0]) ||
        fr.driftFromPrev[0] < 0 ||
        !isFiniteNumber(fr.driftFromPrev[1]) ||
        fr.driftFromPrev[1] < 0
      ) {
        c.add(joinPointer(fPtr, 'driftFromPrev'), 'Expected [dx, dy] non-negative finite tuple');
      }
      if (typeof fr.sourceBorderClipped !== 'boolean') {
        c.add(joinPointer(fPtr, 'sourceBorderClipped'), 'Expected boolean');
      }
      if (typeof fr.borderBleed !== 'boolean') {
        c.add(joinPointer(fPtr, 'borderBleed'), 'Expected boolean');
      }
    });
  }

  if (!isPlainObject(data.metrics)) {
    c.add('/metrics', 'Required object');
  } else {
    checkUnknownKeys(data.metrics, METRICS_KEYS, '/metrics', c);
    checkNumberRange(data.metrics.maxCentroidDriftX, '/metrics/maxCentroidDriftX', c, { min: 0 });
    checkNumberRange(data.metrics.maxCentroidDriftY, '/metrics/maxCentroidDriftY', c, { min: 0 });
    if (data.metrics.maxDriftPxX !== undefined) {
      checkNumberRange(data.metrics.maxDriftPxX, '/metrics/maxDriftPxX', c, { min: 0 });
    }
    if (data.metrics.maxDriftPxY !== undefined) {
      checkNumberRange(data.metrics.maxDriftPxY, '/metrics/maxDriftPxY', c, { min: 0 });
    }
    checkIntArray(data.metrics.emptyFrames, '/metrics/emptyFrames', c);
    checkIntArray(data.metrics.borderBleedFrames, '/metrics/borderBleedFrames', c);
    if (data.metrics.sourceBorderClippedFrames !== undefined) {
      checkIntArray(data.metrics.sourceBorderClippedFrames, '/metrics/sourceBorderClippedFrames', c);
    }
  }

  checkDiagnostics(data.warnings, '/warnings', c);
  checkDiagnostics(data.errors, '/errors', c);

  if (data.createdAt !== undefined && (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt))) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }

  return c.result();
}

const RIG_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'name',
  'resRoot',
  'pivot',
  'alignMode',
  'padding',
  'matte',
  'clips',
]);
const RIG_MATTE_KEYS = new Set(['mode', 'keyColor', 'tolerance']);
const RIG_CLIP_KEYS = new Set([
  'input',
  'cols',
  'rows',
  'fps',
  'loop',
  'role',
  'alignMode',
  'minFrames',
  'autoSmear',
  'autoHitFlash',
  'phases',
  'cancelWindows',
  'hitboxes',
  'hitstopFrames',
]);
const AUTO_SMEAR_KEYS = new Set([
  'enabled',
  'insertAfterFrame',
  'direction',
  'streakPx',
  'trailAlpha',
  'arcTint',
  'emitInbetween',
  'remapIndices',
]);
const PHASES_KEYS = new Set(['windupFrames', 'activeFrames', 'recoveryFrames']);
const CANCEL_WINDOW_KEYS = new Set(['fromFrame', 'toFrame', 'allowActions']);
const HITBOX_KEYS = new Set(['frame', 'rect', 'damage', 'knockback', 'hitstopFrames']);

const FRAME_DATA_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'name',
  'resRoot',
  'pivot',
  'tresFile',
  'clips',
  'createdAt',
]);
const FRAME_DATA_CLIP_KEYS = new Set([
  'role',
  'fps',
  'loop',
  'frameCount',
  'keyFrameCount',
  'smearFrames',
  'cellSize',
  'sheetFile',
  'hitFlashFile',
  'hitstopFrames',
  'phases',
  'cancelWindows',
  'hitboxes',
]);

const RIG_REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'ok',
  'name',
  'resRoot',
  'pivot',
  'alignMode',
  'padding',
  'tresFile',
  'frameDataFile',
  'maxJitterPx',
  'maxHeightVariance',
  'clips',
  'warnings',
  'errors',
  'createdAt',
]);
const RIG_REPORT_CLIP_KEYS = new Set([
  'clipName',
  'role',
  'minFrames',
  'fps',
  'loop',
  'inputMode',
  'alignMode',
  'frameCount',
  'keyFrameCount',
  'smearFrames',
  'inbetweenFrames',
  'indicesRemapped',
  'sheetFile',
  'hitFlashFile',
  'cellSize',
  'sheetSize',
  'metrics',
  'warnings',
  'errors',
]);
const RIG_REPORT_CLIP_METRICS_KEYS = new Set([
  'maxCentroidJitterPx',
  'minTightHeight',
  'maxTightHeight',
  'medianTightHeight',
  'heightVariance',
  'emptyFrames',
  'borderBleedFrames',
]);
const RIG_DIAGNOSTIC_KEYS = new Set(['code', 'message', 'clip', 'frameIndex']);

function checkSafeResRoot(value, pointer, c) {
  if (
    typeof value !== 'string' ||
    !value.startsWith('res://') ||
    value.includes('..') ||
    value.includes('"') ||
    value.includes("'") ||
    value.includes(']') ||
    value.includes('\\') ||
    value.includes('\n') ||
    value.includes('\r') ||
    value.includes('\0') ||
    containsHostPath(value)
  ) {
    c.add(pointer, 'Expected safe res:// path without "..", quotes, "]", newlines, or host paths');
  }
}

function checkRigDiagnostics(list, pointer, c) {
  if (!Array.isArray(list)) {
    c.add(pointer, 'Expected array');
    return;
  }
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const ptr = joinPointer(pointer, i);
    if (!isPlainObject(item)) {
      c.add(ptr, 'Expected diagnostic object { code, message }');
      continue;
    }
    checkUnknownKeys(item, RIG_DIAGNOSTIC_KEYS, ptr, c);
    if (!isNonEmptyString(item.code) || containsHostPath(item.code)) {
      c.add(joinPointer(ptr, 'code'), 'Required code string without host paths');
    }
    if (!isNonEmptyString(item.message) || containsHostPath(item.message)) {
      c.add(joinPointer(ptr, 'message'), 'Required message string without host paths');
    }
    if (item.clip !== undefined && (!isNonEmptyString(item.clip) || containsHostPath(item.clip))) {
      c.add(joinPointer(ptr, 'clip'), 'Expected clip string without host paths');
    }
    if (item.frameIndex !== undefined) {
      checkNumberRange(item.frameIndex, joinPointer(ptr, 'frameIndex'), c, {
        min: 0,
        max: 512,
        integer: true,
      });
    }
  }
}

function checkPhasesObject(phases, pointer, c) {
  if (!isPlainObject(phases)) {
    c.add(pointer, 'Expected phases object');
    return;
  }
  checkUnknownKeys(phases, PHASES_KEYS, pointer, c);
  for (const key of ['windupFrames', 'activeFrames', 'recoveryFrames']) {
    if (phases[key] !== undefined) {
      checkIntArray(phases[key], joinPointer(pointer, key), c, 512);
    }
  }
}

function checkCancelWindowsArray(list, pointer, c) {
  if (!Array.isArray(list) || list.length > 128) {
    c.add(pointer, 'Expected array of at most 128 cancelWindows');
    return;
  }
  list.forEach((win, idx) => {
    const ptr = joinPointer(pointer, idx);
    if (!isPlainObject(win)) {
      c.add(ptr, 'Expected cancelWindow object');
      return;
    }
    checkUnknownKeys(win, CANCEL_WINDOW_KEYS, ptr, c);
    checkNumberRange(win.fromFrame, joinPointer(ptr, 'fromFrame'), c, { min: 0, max: 512, integer: true });
    checkNumberRange(win.toFrame, joinPointer(ptr, 'toFrame'), c, { min: 0, max: 512, integer: true });
    if (!Array.isArray(win.allowActions) || win.allowActions.length > 64) {
      c.add(joinPointer(ptr, 'allowActions'), 'Expected array of at most 64 action strings');
    } else {
      win.allowActions.forEach((act, aIdx) => {
        if (!isNonEmptyString(act) || !ANIM_SLUG_RE.test(act) || containsHostPath(act)) {
          c.add(joinPointer(joinPointer(ptr, 'allowActions'), aIdx), 'Expected ASCII action slug');
        }
      });
    }
  });
}

function checkHitboxesArray(list, pointer, c) {
  if (!Array.isArray(list) || list.length > 256) {
    c.add(pointer, 'Expected array of at most 256 hitboxes');
    return;
  }
  list.forEach((hb, idx) => {
    const ptr = joinPointer(pointer, idx);
    if (!isPlainObject(hb)) {
      c.add(ptr, 'Expected hitbox object');
      return;
    }
    checkUnknownKeys(hb, HITBOX_KEYS, ptr, c);
    checkNumberRange(hb.frame, joinPointer(ptr, 'frame'), c, { min: 0, max: 512, integer: true });
    if (!Array.isArray(hb.rect) || hb.rect.length !== 4) {
      c.add(joinPointer(ptr, 'rect'), 'Expected [x, y, w, h] numeric tuple');
    } else {
      checkNumberRange(hb.rect[0], joinPointer(joinPointer(ptr, 'rect'), 0), c, { min: -4096, max: 4096 });
      checkNumberRange(hb.rect[1], joinPointer(joinPointer(ptr, 'rect'), 1), c, { min: -4096, max: 4096 });
      const okW = checkNumberRange(hb.rect[2], joinPointer(joinPointer(ptr, 'rect'), 2), c, { min: 0, max: 4096 });
      if (okW && hb.rect[2] <= 0) c.add(joinPointer(joinPointer(ptr, 'rect'), 2), 'Must be > 0');
      const okH = checkNumberRange(hb.rect[3], joinPointer(joinPointer(ptr, 'rect'), 3), c, { min: 0, max: 4096 });
      if (okH && hb.rect[3] <= 0) c.add(joinPointer(joinPointer(ptr, 'rect'), 3), 'Must be > 0');
    }
    if (hb.damage !== undefined) {
      checkNumberRange(hb.damage, joinPointer(ptr, 'damage'), c, { min: 0, max: 1_000_000 });
    }
    if (hb.knockback !== undefined) {
      if (
        !Array.isArray(hb.knockback) ||
        hb.knockback.length !== 2 ||
        !isFiniteNumber(hb.knockback[0]) ||
        !isFiniteNumber(hb.knockback[1])
      ) {
        c.add(joinPointer(ptr, 'knockback'), 'Expected [kx, ky] finite number tuple');
      }
    }
    if (hb.hitstopFrames !== undefined) {
      checkNumberRange(hb.hitstopFrames, joinPointer(ptr, 'hitstopFrames'), c, { min: 0, max: 30, integer: true });
    }
  });
}

export function validateAnimRig(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, RIG_TOP_KEYS, '', c);

  const hasSchema = data.$schema !== undefined;
  const hasVersion = data.schemaVersion !== undefined;
  if (!hasSchema && !hasVersion) {
    c.add('/$schema', `Required "$schema": "${ANIM_RIG_SCHEMA_URI}" or "schemaVersion": 1`);
  }
  if (hasSchema && data.$schema !== ANIM_RIG_SCHEMA_URI) {
    c.add('/$schema', `Expected "${ANIM_RIG_SCHEMA_URI}"`);
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Must be 1');
  }

  if (
    !isNonEmptyString(data.name) ||
    !ANIM_SLUG_RE.test(data.name) ||
    data.name.includes('..') ||
    containsHostPath(data.name)
  ) {
    c.add('/name', 'Required ASCII slug name without ".." or host paths');
  }

  checkSafeResRoot(data.resRoot, '/resRoot', c);

  if (!ALLOWED_ANIM_PIVOTS.includes(data.pivot)) {
    c.add('/pivot', `Expected one of: ${ALLOWED_ANIM_PIVOTS.join(', ')}`);
  }
  if (data.alignMode !== undefined && !ALLOWED_ANIM_ALIGN_MODES.includes(data.alignMode)) {
    c.add('/alignMode', `Expected one of: ${ALLOWED_ANIM_ALIGN_MODES.join(', ')}`);
  }
  checkNumberRange(data.padding, '/padding', c, { min: 0, max: 32, integer: true });

  if (data.matte !== undefined) {
    if (!isPlainObject(data.matte)) {
      c.add('/matte', 'Expected matte object');
    } else {
      checkUnknownKeys(data.matte, RIG_MATTE_KEYS, '/matte', c);
      if (!ALLOWED_ANIM_MATTES.includes(data.matte.mode)) {
        c.add('/matte/mode', `Expected one of: ${ALLOWED_ANIM_MATTES.join(', ')}`);
      }
      if (data.matte.keyColor !== undefined && !isHexColor(data.matte.keyColor)) {
        c.add('/matte/keyColor', 'Expected #RRGGBB hex color');
      }
      if (data.matte.tolerance !== undefined) {
        checkNumberRange(data.matte.tolerance, '/matte/tolerance', c, { min: 0, max: 255 });
      }
    }
  }

  if (!isPlainObject(data.clips)) {
    c.add('/clips', 'Required clips object map (1..32 clips)');
    return c.result();
  }
  const clipKeys = Object.keys(data.clips);
  if (clipKeys.length < 1 || clipKeys.length > 32) {
    c.add('/clips', 'Expected between 1 and 32 clips');
  }
  for (const clipName of clipKeys) {
    const ptr = joinPointer('/clips', clipName);
    if (!ANIM_SLUG_RE.test(clipName) || clipName.includes('..') || containsHostPath(clipName)) {
      c.add(ptr, 'Clip name must be a safe ASCII slug');
      continue;
    }
    const clip = data.clips[clipName];
    if (!isPlainObject(clip)) {
      c.add(ptr, 'Expected clip object');
      continue;
    }
    checkUnknownKeys(clip, RIG_CLIP_KEYS, ptr, c);
    if (!isSafeRelativePath(clip.input) || containsHostPath(clip.input)) {
      c.add(joinPointer(ptr, 'input'), 'Required safe relative PNG dir or sheet path');
    }
    if (clip.cols !== undefined) {
      checkNumberRange(clip.cols, joinPointer(ptr, 'cols'), c, { min: 1, max: 64, integer: true });
    }
    if (clip.rows !== undefined) {
      checkNumberRange(clip.rows, joinPointer(ptr, 'rows'), c, { min: 1, max: 64, integer: true });
    }
    checkNumberRange(clip.fps, joinPointer(ptr, 'fps'), c, { min: 1, max: 120 });
    if (typeof clip.loop !== 'boolean') {
      c.add(joinPointer(ptr, 'loop'), 'Expected boolean');
    }
    if (clip.role !== undefined && !ALLOWED_ANIM_CLIP_ROLES.includes(clip.role)) {
      c.add(joinPointer(ptr, 'role'), `Expected one of: ${ALLOWED_ANIM_CLIP_ROLES.join(', ')}`);
    }
    if (clip.alignMode !== undefined && !ALLOWED_ANIM_ALIGN_MODES.includes(clip.alignMode)) {
      c.add(joinPointer(ptr, 'alignMode'), `Expected one of: ${ALLOWED_ANIM_ALIGN_MODES.join(', ')}`);
    }
    if (clip.minFrames !== undefined) {
      checkNumberRange(clip.minFrames, joinPointer(ptr, 'minFrames'), c, { min: 1, max: 256, integer: true });
    }
    if (clip.autoSmear !== undefined) {
      const sPtr = joinPointer(ptr, 'autoSmear');
      if (!isPlainObject(clip.autoSmear)) {
        c.add(sPtr, 'Expected autoSmear object');
      } else {
        checkUnknownKeys(clip.autoSmear, AUTO_SMEAR_KEYS, sPtr, c);
        if (typeof clip.autoSmear.enabled !== 'boolean') {
          c.add(joinPointer(sPtr, 'enabled'), 'Expected boolean');
        }
        checkNumberRange(clip.autoSmear.insertAfterFrame, joinPointer(sPtr, 'insertAfterFrame'), c, {
          min: 0,
          max: 255,
          integer: true,
        });
        if (clip.autoSmear.direction !== undefined && !ALLOWED_SMEAR_DIRECTIONS.includes(clip.autoSmear.direction)) {
          c.add(
            joinPointer(sPtr, 'direction'),
            `Expected one of: ${ALLOWED_SMEAR_DIRECTIONS.join(', ')}`,
          );
        }
        if (clip.autoSmear.streakPx !== undefined) {
          checkNumberRange(clip.autoSmear.streakPx, joinPointer(sPtr, 'streakPx'), c, {
            min: 4,
            max: 64,
            integer: true,
          });
        }
        if (clip.autoSmear.trailAlpha !== undefined) {
          checkNumberRange(clip.autoSmear.trailAlpha, joinPointer(sPtr, 'trailAlpha'), c, {
            min: 0.1,
            max: 0.95,
          });
        }
        if (clip.autoSmear.arcTint !== undefined && !isHexColor(clip.autoSmear.arcTint)) {
          c.add(joinPointer(sPtr, 'arcTint'), 'Expected #RRGGBB hex color');
        }
        if (clip.autoSmear.emitInbetween !== undefined && typeof clip.autoSmear.emitInbetween !== 'boolean') {
          c.add(joinPointer(sPtr, 'emitInbetween'), 'Expected boolean');
        }
        if (clip.autoSmear.remapIndices !== undefined && typeof clip.autoSmear.remapIndices !== 'boolean') {
          c.add(joinPointer(sPtr, 'remapIndices'), 'Expected boolean');
        }
      }
    }
    if (clip.autoHitFlash !== undefined && typeof clip.autoHitFlash !== 'boolean') {
      c.add(joinPointer(ptr, 'autoHitFlash'), 'Expected boolean');
    }
    if (clip.phases !== undefined) {
      checkPhasesObject(clip.phases, joinPointer(ptr, 'phases'), c);
    }
    if (clip.cancelWindows !== undefined) {
      checkCancelWindowsArray(clip.cancelWindows, joinPointer(ptr, 'cancelWindows'), c);
    }
    if (clip.hitboxes !== undefined) {
      checkHitboxesArray(clip.hitboxes, joinPointer(ptr, 'hitboxes'), c);
    }
    if (clip.hitstopFrames !== undefined) {
      checkNumberRange(clip.hitstopFrames, joinPointer(ptr, 'hitstopFrames'), c, {
        min: 0,
        max: 30,
        integer: true,
      });
    }
  }

  return c.result();
}

export function validateAnimFrameData(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, FRAME_DATA_TOP_KEYS, '', c);
  if (data.$schema !== ANIM_FRAME_DATA_SCHEMA_URI) {
    c.add('/$schema', `Expected "${ANIM_FRAME_DATA_SCHEMA_URI}"`);
  }
  if (data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Must be 1');
  }
  if (!isNonEmptyString(data.name) || !ANIM_SLUG_RE.test(data.name) || containsHostPath(data.name)) {
    c.add('/name', 'Required ASCII slug name without host paths');
  }
  checkSafeResRoot(data.resRoot, '/resRoot', c);
  if (!ALLOWED_ANIM_PIVOTS.includes(data.pivot)) {
    c.add('/pivot', `Expected one of: ${ALLOWED_ANIM_PIVOTS.join(', ')}`);
  }
  if (!isSafeRelativePath(data.tresFile) || containsHostPath(data.tresFile)) {
    c.add('/tresFile', 'Expected safe relative tresFile without host paths');
  }
  if (!isPlainObject(data.clips) || Object.keys(data.clips).length === 0) {
    c.add('/clips', 'Required non-empty clips object');
  } else {
    for (const [clipName, clip] of Object.entries(data.clips)) {
      const ptr = joinPointer('/clips', clipName);
      if (!isPlainObject(clip)) {
        c.add(ptr, 'Expected clip frame-data object');
        continue;
      }
      checkUnknownKeys(clip, FRAME_DATA_CLIP_KEYS, ptr, c);
      if (!ALLOWED_ANIM_CLIP_ROLES.includes(clip.role)) {
        c.add(joinPointer(ptr, 'role'), `Expected one of: ${ALLOWED_ANIM_CLIP_ROLES.join(', ')}`);
      }
      checkNumberRange(clip.fps, joinPointer(ptr, 'fps'), c, { min: 1, max: 120 });
      if (typeof clip.loop !== 'boolean') {
        c.add(joinPointer(ptr, 'loop'), 'Expected boolean');
      }
      checkNumberRange(clip.frameCount, joinPointer(ptr, 'frameCount'), c, { min: 1, max: 512, integer: true });
      checkNumberRange(clip.keyFrameCount, joinPointer(ptr, 'keyFrameCount'), c, { min: 1, max: 512, integer: true });
      checkIntArray(clip.smearFrames, joinPointer(ptr, 'smearFrames'), c, 512);
      checkIntTuple2(clip.cellSize, joinPointer(ptr, 'cellSize'), c, 1, 4096);
      if (!isSafeRelativePath(clip.sheetFile) || containsHostPath(clip.sheetFile)) {
        c.add(joinPointer(ptr, 'sheetFile'), 'Expected safe relative sheetFile');
      }
      if (clip.hitFlashFile !== undefined && clip.hitFlashFile !== null) {
        if (!isSafeRelativePath(clip.hitFlashFile) || containsHostPath(clip.hitFlashFile)) {
          c.add(joinPointer(ptr, 'hitFlashFile'), 'Expected safe relative hitFlashFile');
        }
      }
      checkNumberRange(clip.hitstopFrames, joinPointer(ptr, 'hitstopFrames'), c, { min: 0, max: 30, integer: true });
      checkPhasesObject(clip.phases, joinPointer(ptr, 'phases'), c);
      checkCancelWindowsArray(clip.cancelWindows, joinPointer(ptr, 'cancelWindows'), c);
      checkHitboxesArray(clip.hitboxes, joinPointer(ptr, 'hitboxes'), c);
    }
  }
  if (data.createdAt !== undefined && (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt))) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }
  return c.result();
}

export function validateAnimRigReport(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, RIG_REPORT_TOP_KEYS, '', c);
  const hasSchema = data.$schema !== undefined;
  const hasVersion = data.schemaVersion !== undefined;
  if (!hasSchema && !hasVersion) {
    c.add('/$schema', `Required "$schema": "${ANIM_RIG_REPORT_SCHEMA_URI}" or "schemaVersion": 1`);
  }
  if (hasSchema && data.$schema !== ANIM_RIG_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${ANIM_RIG_REPORT_SCHEMA_URI}"`);
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Must be 1');
  }
  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  if (!isNonEmptyString(data.name) || containsHostPath(data.name)) {
    c.add('/name', 'Required non-empty name without host paths');
  }
  checkSafeResRoot(data.resRoot, '/resRoot', c);
  if (!ALLOWED_ANIM_PIVOTS.includes(data.pivot)) {
    c.add('/pivot', `Expected one of: ${ALLOWED_ANIM_PIVOTS.join(', ')}`);
  }
  if (data.alignMode !== undefined && !ALLOWED_ANIM_ALIGN_MODES.includes(data.alignMode)) {
    c.add('/alignMode', `Expected one of: ${ALLOWED_ANIM_ALIGN_MODES.join(', ')}`);
  }
  checkNumberRange(data.padding, '/padding', c, { min: 0, max: 32, integer: true });
  if (data.tresFile !== null && data.tresFile !== undefined) {
    if (!isSafeRelativePath(data.tresFile) || containsHostPath(data.tresFile)) {
      c.add('/tresFile', 'Expected safe relative tresFile without host paths');
    }
  }
  if (data.frameDataFile !== null && data.frameDataFile !== undefined) {
    if (!isSafeRelativePath(data.frameDataFile) || containsHostPath(data.frameDataFile)) {
      c.add('/frameDataFile', 'Expected safe relative frameDataFile without host paths');
    }
  }
  checkNumberRange(data.maxJitterPx, '/maxJitterPx', c, { min: 0 });
  checkNumberRange(data.maxHeightVariance, '/maxHeightVariance', c, { min: 0 });

  if (!Array.isArray(data.clips) || data.clips.length === 0 || data.clips.length > 32) {
    c.add('/clips', 'Required array of 1..32 clip reports');
  } else {
    data.clips.forEach((cl, idx) => {
      const ptr = joinPointer('/clips', idx);
      if (!isPlainObject(cl)) {
        c.add(ptr, 'Expected clip report object');
        return;
      }
      checkUnknownKeys(cl, RIG_REPORT_CLIP_KEYS, ptr, c);
      if (!isNonEmptyString(cl.clipName) || containsHostPath(cl.clipName)) {
        c.add(joinPointer(ptr, 'clipName'), 'Required clipName without host paths');
      }
      if (!ALLOWED_ANIM_CLIP_ROLES.includes(cl.role)) {
        c.add(joinPointer(ptr, 'role'), `Expected one of: ${ALLOWED_ANIM_CLIP_ROLES.join(', ')}`);
      }
      checkNumberRange(cl.minFrames, joinPointer(ptr, 'minFrames'), c, { min: 1, max: 256, integer: true });
      checkNumberRange(cl.fps, joinPointer(ptr, 'fps'), c, { min: 1, max: 120 });
      if (typeof cl.loop !== 'boolean') {
        c.add(joinPointer(ptr, 'loop'), 'Expected boolean');
      }
      if (!ALLOWED_ANIM_INPUT_MODES.includes(cl.inputMode)) {
        c.add(joinPointer(ptr, 'inputMode'), `Expected one of: ${ALLOWED_ANIM_INPUT_MODES.join(', ')}`);
      }
      if (cl.alignMode !== undefined && !ALLOWED_ANIM_ALIGN_MODES.includes(cl.alignMode)) {
        c.add(joinPointer(ptr, 'alignMode'), `Expected one of: ${ALLOWED_ANIM_ALIGN_MODES.join(', ')}`);
      }
      checkNumberRange(cl.frameCount, joinPointer(ptr, 'frameCount'), c, { min: 1, max: 512, integer: true });
      checkNumberRange(cl.keyFrameCount, joinPointer(ptr, 'keyFrameCount'), c, { min: 1, max: 512, integer: true });
      checkIntArray(cl.smearFrames, joinPointer(ptr, 'smearFrames'), c, 512);
      if (cl.inbetweenFrames !== undefined) {
        checkIntArray(cl.inbetweenFrames, joinPointer(ptr, 'inbetweenFrames'), c, 512);
      }
      if (cl.indicesRemapped !== undefined && typeof cl.indicesRemapped !== 'boolean') {
        c.add(joinPointer(ptr, 'indicesRemapped'), 'Expected boolean');
      }
      if (cl.sheetFile !== null && cl.sheetFile !== undefined) {
        if (!isSafeRelativePath(cl.sheetFile) || containsHostPath(cl.sheetFile)) {
          c.add(joinPointer(ptr, 'sheetFile'), 'Expected safe relative sheetFile');
        }
      }
      if (cl.hitFlashFile !== null && cl.hitFlashFile !== undefined) {
        if (!isSafeRelativePath(cl.hitFlashFile) || containsHostPath(cl.hitFlashFile)) {
          c.add(joinPointer(ptr, 'hitFlashFile'), 'Expected safe relative hitFlashFile');
        }
      }
      checkIntTuple2(cl.cellSize, joinPointer(ptr, 'cellSize'), c, 1, 4096);
      checkIntTuple2(cl.sheetSize, joinPointer(ptr, 'sheetSize'), c, 1, 16384);
      if (!isPlainObject(cl.metrics)) {
        c.add(joinPointer(ptr, 'metrics'), 'Required metrics object');
      } else {
        checkUnknownKeys(cl.metrics, RIG_REPORT_CLIP_METRICS_KEYS, joinPointer(ptr, 'metrics'), c);
        checkNumberRange(cl.metrics.maxCentroidJitterPx, joinPointer(ptr, 'metrics/maxCentroidJitterPx'), c, { min: 0 });
        checkNumberRange(cl.metrics.minTightHeight, joinPointer(ptr, 'metrics/minTightHeight'), c, { min: 0, integer: true });
        checkNumberRange(cl.metrics.maxTightHeight, joinPointer(ptr, 'metrics/maxTightHeight'), c, { min: 0, integer: true });
        checkNumberRange(cl.metrics.medianTightHeight, joinPointer(ptr, 'metrics/medianTightHeight'), c, { min: 0 });
        checkNumberRange(cl.metrics.heightVariance, joinPointer(ptr, 'metrics/heightVariance'), c, { min: 0 });
        checkIntArray(cl.metrics.emptyFrames, joinPointer(ptr, 'metrics/emptyFrames'), c, 512);
        checkIntArray(cl.metrics.borderBleedFrames, joinPointer(ptr, 'metrics/borderBleedFrames'), c, 512);
      }
      checkRigDiagnostics(cl.warnings, joinPointer(ptr, 'warnings'), c);
      checkRigDiagnostics(cl.errors, joinPointer(ptr, 'errors'), c);
    });
  }

  checkRigDiagnostics(data.warnings, '/warnings', c);
  checkRigDiagnostics(data.errors, '/errors', c);

  if (data.createdAt !== undefined && (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt))) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }

  return c.result();
}
