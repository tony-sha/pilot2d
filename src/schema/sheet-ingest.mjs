import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isNonEmptyString,
  isPlainObject,
  isSafeRelativePath,
  joinPointer,
} from './validator.mjs';

export const SHEET_INGEST_REPORT_SCHEMA_URI = 'pilot2d://schemas/sheet-ingest-report/v1';

export const ALLOWED_SHEET_MODES = Object.freeze(['frames', 'parts']);
export const ALLOWED_SHEET_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp']);
export const ALLOWED_SHEET_MATTES = Object.freeze(['flood', 'chroma', 'none']);
export const ALLOWED_SHEET_ANCHORS = Object.freeze(['bottom-center', 'center']);
export const ALLOWED_PART_FACINGS = Object.freeze(['left', 'right']);
export const ALLOWED_DECODE_BACKENDS = Object.freeze(['pure-node', 'ffmpeg', 'sips']);

const MODE_SET = new Set(ALLOWED_SHEET_MODES);
const EXT_SET = new Set(ALLOWED_SHEET_EXTENSIONS);
const MATTE_SET = new Set(ALLOWED_SHEET_MATTES);
const ANCHOR_SET = new Set(ALLOWED_SHEET_ANCHORS);
const FACING_SET = new Set(ALLOWED_PART_FACINGS);
const BACKEND_SET = new Set(ALLOWED_DECODE_BACKENDS);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'name',
  'sourceExt',
  'decodeBackend',
  'grid',
  'selectedFrames',
  'frameCount',
  'fps',
  'loop',
  'matte',
  'anchor',
  'trimHeightLock',
  'treadmillSpeed',
  'cellSize',
  'footAnchor',
  'scaleJitterPct',
  'footYDriftPx',
  'centroidDriftPx',
  'maxHaloPct',
  'loopClosureDelta',
  'cleanedPocketCount',
  'artifacts',
  'frames',
  'parts',
  'facing',
  'jointPreview',
]);

const GRID_KEYS = new Set(['cols', 'rows']);
const MATTE_KEYS = new Set(['mode', 'keyColor', 'tolerance', 'feather', 'cleanPockets']);
const ARTIFACTS_KEYS = new Set([
  'frames',
  'strip',
  'tres',
  'spriteFramesJson',
  'previewApng',
  'treadmillApng',
  'parts',
  'partsManifest',
  'partsContactSheet',
  'partsRigPreview',
  'report',
]);
const JOINT_PREVIEW_KEYS = new Set([
  'file',
  'jointsChecked',
  'overlappingJoints',
  'gapCount',
  'gapWarnings',
]);
const PART_KEYS = new Set([
  'name',
  'sourceCellIndex',
  'file',
  'size',
  'pivotNorm',
  'pivotPx',
  'haloPct',
  'cleanedPocketCount',
]);
const FRAME_KEYS = new Set([
  'index',
  'sourceCellIndex',
  'file',
  'region',
  'rawBbox',
  'rawHeight',
  'scaleApplied',
  'footY',
  'centroidX',
  'haloPct',
  'cleanedPocketCount',
]);
const REGION_KEYS = new Set(['x', 'y', 'w', 'h']);

function checkSafeRel(val, ptr, c) {
  if (!isSafeRelativePath(val) || containsHostPath(val)) {
    c.add(ptr, 'Expected safe relative POSIX path without host prefix');
  }
}

function checkPair(arr, ptr, c, { min = 0, max = 16384, integer = true } = {}) {
  if (!Array.isArray(arr) || arr.length !== 2) {
    c.add(ptr, 'Expected 2-element numeric array');
    return;
  }
  checkNumberRange(arr[0], joinPointer(ptr, 0), c, { min, max, integer });
  checkNumberRange(arr[1], joinPointer(ptr, 1), c, { min, max, integer });
}

/**
 * Validate a `pilot2d://schemas/sheet-ingest-report/v1` document.
 * Strictly rejects unknown keys, prototype pollution keys, and host absolute paths.
 */
export function validateSheetIngestReport(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  if (data.$schema !== SHEET_INGEST_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${SHEET_INGEST_REPORT_SCHEMA_URI}"`);
  }
  if (data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Expected integer 1');
  }
  if (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt)) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }
  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  const mode = data.mode ?? 'frames';
  if (!MODE_SET.has(mode)) {
    c.add('/mode', `Expected one of: ${ALLOWED_SHEET_MODES.join(', ')}`);
  }
  if (!isNonEmptyString(data.name) || containsHostPath(data.name)) {
    c.add('/name', 'Expected safe non-empty animation name');
  }
  if (!EXT_SET.has(data.sourceExt)) {
    c.add('/sourceExt', `Expected one of: ${ALLOWED_SHEET_EXTENSIONS.join(', ')}`);
  }
  if (!BACKEND_SET.has(data.decodeBackend)) {
    c.add('/decodeBackend', `Expected one of: ${ALLOWED_DECODE_BACKENDS.join(', ')}`);
  }

  if (!isPlainObject(data.grid)) {
    c.add('/grid', 'Expected { cols, rows } object');
  } else {
    checkUnknownKeys(data.grid, GRID_KEYS, '/grid', c);
    checkNumberRange(data.grid.cols, '/grid/cols', c, { min: 1, max: 16, integer: true });
    checkNumberRange(data.grid.rows, '/grid/rows', c, { min: 1, max: 16, integer: true });
  }

  if (!Array.isArray(data.selectedFrames) || data.selectedFrames.length === 0) {
    c.add('/selectedFrames', 'Expected non-empty array of frame indices');
  } else {
    data.selectedFrames.forEach((idx, i) => {
      checkNumberRange(idx, joinPointer('/selectedFrames', i), c, { min: 0, max: 63, integer: true });
    });
  }

  if (mode === 'frames') {
    checkNumberRange(data.frameCount, '/frameCount', c, { min: 1, max: 64, integer: true });
    checkNumberRange(data.fps, '/fps', c, { min: 0.01, max: 240 });
    if (typeof data.loop !== 'boolean') {
      c.add('/loop', 'Expected boolean');
    }
  } else {
    if (data.frameCount !== undefined) {
      checkNumberRange(data.frameCount, '/frameCount', c, { min: 0, max: 64, integer: true });
    }
    if (data.fps !== undefined) {
      checkNumberRange(data.fps, '/fps', c, { min: 0.01, max: 240 });
    }
    if (data.loop !== undefined && typeof data.loop !== 'boolean') {
      c.add('/loop', 'Expected boolean');
    }
  }

  if (!isPlainObject(data.matte)) {
    c.add('/matte', 'Expected matte config object');
  } else {
    checkUnknownKeys(data.matte, MATTE_KEYS, '/matte', c);
    if (!MATTE_SET.has(data.matte.mode)) {
      c.add('/matte/mode', `Expected one of: ${ALLOWED_SHEET_MATTES.join(', ')}`);
    }
    if (data.matte.keyColor !== null && data.matte.keyColor !== undefined) {
      if (!isNonEmptyString(data.matte.keyColor) || containsHostPath(data.matte.keyColor)) {
        c.add('/matte/keyColor', 'Expected hex color, "auto", or null');
      }
    }
    checkNumberRange(data.matte.tolerance, '/matte/tolerance', c, { min: 0, max: 255 });
    checkNumberRange(data.matte.feather, '/matte/feather', c, { min: 0, max: 120 });
    if (typeof data.matte.cleanPockets !== 'boolean') {
      c.add('/matte/cleanPockets', 'Expected boolean');
    }
  }

  if (mode === 'frames') {
    if (!ANCHOR_SET.has(data.anchor)) {
      c.add('/anchor', `Expected one of: ${ALLOWED_SHEET_ANCHORS.join(', ')}`);
    }
    if (typeof data.trimHeightLock !== 'boolean') {
      c.add('/trimHeightLock', 'Expected boolean');
    }
    checkNumberRange(data.treadmillSpeed, '/treadmillSpeed', c, { min: 0, max: 2000 });
    checkPair(data.cellSize, '/cellSize', c, { min: 1, max: 4096, integer: true });
    checkPair(data.footAnchor, '/footAnchor', c, { min: 0, max: 4096, integer: false });
    checkNumberRange(data.scaleJitterPct, '/scaleJitterPct', c, { min: 0, max: 1000 });
    checkNumberRange(data.footYDriftPx, '/footYDriftPx', c, { min: 0, max: 4096 });
    checkNumberRange(data.centroidDriftPx, '/centroidDriftPx', c, { min: 0, max: 4096 });
    checkNumberRange(data.loopClosureDelta, '/loopClosureDelta', c, { min: 0, max: 255 });
  }
  checkNumberRange(data.maxHaloPct, '/maxHaloPct', c, { min: 0, max: 100 });
  checkNumberRange(data.cleanedPocketCount, '/cleanedPocketCount', c, { min: 0, integer: true });

  if (!isPlainObject(data.artifacts)) {
    c.add('/artifacts', 'Expected artifacts object');
  } else {
    checkUnknownKeys(data.artifacts, ARTIFACTS_KEYS, '/artifacts', c);
    if (mode === 'frames') {
      if (!Array.isArray(data.artifacts.frames) || data.artifacts.frames.length === 0) {
        c.add('/artifacts/frames', 'Expected non-empty array of frame paths');
      } else {
        data.artifacts.frames.forEach((f, i) => checkSafeRel(f, joinPointer('/artifacts/frames', i), c));
      }
      for (const k of ['strip', 'tres', 'spriteFramesJson', 'previewApng', 'treadmillApng', 'report']) {
        checkSafeRel(data.artifacts[k], joinPointer('/artifacts', k), c);
      }
    } else {
      if (!Array.isArray(data.artifacts.parts) || data.artifacts.parts.length === 0) {
        c.add('/artifacts/parts', 'Expected non-empty array of part paths');
      } else {
        data.artifacts.parts.forEach((f, i) => checkSafeRel(f, joinPointer('/artifacts/parts', i), c));
      }
      for (const k of ['partsManifest', 'partsContactSheet', 'report']) {
        checkSafeRel(data.artifacts[k], joinPointer('/artifacts', k), c);
      }
      if (data.artifacts.partsRigPreview !== undefined) {
        checkSafeRel(data.artifacts.partsRigPreview, '/artifacts/partsRigPreview', c);
      }
    }
  }

  if (data.facing !== undefined && !FACING_SET.has(data.facing)) {
    c.add('/facing', `Expected one of: ${ALLOWED_PART_FACINGS.join(', ')}`);
  }

  if (data.jointPreview !== undefined) {
    if (!isPlainObject(data.jointPreview)) {
      c.add('/jointPreview', 'Expected jointPreview object');
    } else {
      checkUnknownKeys(data.jointPreview, JOINT_PREVIEW_KEYS, '/jointPreview', c);
      checkSafeRel(data.jointPreview.file, '/jointPreview/file', c);
      checkNumberRange(data.jointPreview.jointsChecked, '/jointPreview/jointsChecked', c, { min: 0, integer: true });
      checkNumberRange(data.jointPreview.overlappingJoints, '/jointPreview/overlappingJoints', c, { min: 0, integer: true });
      checkNumberRange(data.jointPreview.gapCount, '/jointPreview/gapCount', c, { min: 0, integer: true });
      if (!Array.isArray(data.jointPreview.gapWarnings)) {
        c.add('/jointPreview/gapWarnings', 'Expected array of warning strings');
      } else {
        data.jointPreview.gapWarnings.forEach((w, idx) => {
          if (typeof w !== 'string' || containsHostPath(w)) {
            c.add(joinPointer('/jointPreview/gapWarnings', idx), 'Expected warning string without host paths');
          }
        });
      }
    }
  }

  if (mode === 'frames') {
    if (!Array.isArray(data.frames) || data.frames.length === 0) {
      c.add('/frames', 'Expected non-empty frames array');
    } else {
      data.frames.forEach((fr, i) => {
        const ptr = joinPointer('/frames', i);
        if (!isPlainObject(fr)) {
          c.add(ptr, 'Expected frame object');
          return;
        }
        checkUnknownKeys(fr, FRAME_KEYS, ptr, c);
        checkNumberRange(fr.index, joinPointer(ptr, 'index'), c, { min: 0, integer: true });
        checkNumberRange(fr.sourceCellIndex, joinPointer(ptr, 'sourceCellIndex'), c, { min: 0, max: 63, integer: true });
        checkSafeRel(fr.file, joinPointer(ptr, 'file'), c);
        if (!isPlainObject(fr.region)) {
          c.add(joinPointer(ptr, 'region'), 'Expected { x, y, w, h }');
        } else {
          checkUnknownKeys(fr.region, REGION_KEYS, joinPointer(ptr, 'region'), c);
          checkNumberRange(fr.region.x, joinPointer(ptr, 'region/x'), c, { min: 0, integer: true });
          checkNumberRange(fr.region.y, joinPointer(ptr, 'region/y'), c, { min: 0, integer: true });
          checkNumberRange(fr.region.w, joinPointer(ptr, 'region/w'), c, { min: 1, integer: true });
          checkNumberRange(fr.region.h, joinPointer(ptr, 'region/h'), c, { min: 1, integer: true });
        }
        if (!Array.isArray(fr.rawBbox) || fr.rawBbox.length !== 4) {
          c.add(joinPointer(ptr, 'rawBbox'), 'Expected [x, y, w, h]');
        } else {
          checkNumberRange(fr.rawBbox[0], joinPointer(ptr, 'rawBbox/0'), c, { min: 0, integer: true });
          checkNumberRange(fr.rawBbox[1], joinPointer(ptr, 'rawBbox/1'), c, { min: 0, integer: true });
          checkNumberRange(fr.rawBbox[2], joinPointer(ptr, 'rawBbox/2'), c, { min: 1, integer: true });
          checkNumberRange(fr.rawBbox[3], joinPointer(ptr, 'rawBbox/3'), c, { min: 1, integer: true });
        }
        checkNumberRange(fr.rawHeight, joinPointer(ptr, 'rawHeight'), c, { min: 1, integer: true });
        checkNumberRange(fr.scaleApplied, joinPointer(ptr, 'scaleApplied'), c, { min: 0.1, max: 10 });
        checkNumberRange(fr.footY, joinPointer(ptr, 'footY'), c, { min: 0 });
        checkNumberRange(fr.centroidX, joinPointer(ptr, 'centroidX'), c, { min: 0 });
        checkNumberRange(fr.haloPct, joinPointer(ptr, 'haloPct'), c, { min: 0, max: 100 });
        checkNumberRange(fr.cleanedPocketCount, joinPointer(ptr, 'cleanedPocketCount'), c, { min: 0, integer: true });
      });
    }
  } else {
    if (!Array.isArray(data.parts) || data.parts.length === 0) {
      c.add('/parts', 'Expected non-empty parts array');
    } else {
      data.parts.forEach((pt, i) => {
        const ptr = joinPointer('/parts', i);
        if (!isPlainObject(pt)) {
          c.add(ptr, 'Expected part object');
          return;
        }
        checkUnknownKeys(pt, PART_KEYS, ptr, c);
        if (!isNonEmptyString(pt.name) || containsHostPath(pt.name)) {
          c.add(joinPointer(ptr, 'name'), 'Expected safe part name');
        }
        if (pt.sourceCellIndex !== undefined) {
          checkNumberRange(pt.sourceCellIndex, joinPointer(ptr, 'sourceCellIndex'), c, { min: 0, max: 63, integer: true });
        }
        checkSafeRel(pt.file, joinPointer(ptr, 'file'), c);
        checkPair(pt.size, joinPointer(ptr, 'size'), c, { min: 1, max: 4096, integer: true });
        checkPair(pt.pivotNorm, joinPointer(ptr, 'pivotNorm'), c, { min: 0, max: 1, integer: false });
        checkPair(pt.pivotPx, joinPointer(ptr, 'pivotPx'), c, { min: 0, max: 4096, integer: false });
        checkNumberRange(pt.haloPct, joinPointer(ptr, 'haloPct'), c, { min: 0, max: 100 });
        checkNumberRange(pt.cleanedPocketCount, joinPointer(ptr, 'cleanedPocketCount'), c, { min: 0, integer: true });
      });
    }
  }

  return c.result();
}
