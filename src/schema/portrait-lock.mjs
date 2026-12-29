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

export const PORTRAIT_LOCK_REPORT_SCHEMA_URI = 'pilot2d://schemas/portrait-lock-report/v1';

export const ALLOWED_PORTRAIT_LOCK_MODES = Object.freeze(['patch', 'verify']);

const MODE_SET = new Set(ALLOWED_PORTRAIT_LOCK_MODES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'baseFile',
  'outputBaseFile',
  'canvas',
  'eyeLineY',
  'faceRoi',
  'faceRoiSource',
  'featherPx',
  'maxOutsideDeltaLimit',
  'zoomSheetFile',
  'variants',
  'findings',
]);

const VARIANT_KEYS = new Set([
  'name',
  'sourceFile',
  'outputFile',
  'ok',
  'maxOutsideDelta',
  'outsideChangedPixels',
  'silhouetteDriftPx',
  'insideChangedPct',
  'sourceSize',
  'appliedShift',
]);

const FINDING_KEYS = new Set(['code', 'variant', 'message']);

function checkRect4(arr, pointer, c) {
  if (!Array.isArray(arr) || arr.length !== 4) {
    c.add(pointer, 'Expected [x, y, w, h]');
    return;
  }
  checkNumberRange(arr[0], joinPointer(pointer, 0), c, { min: 0, integer: true });
  checkNumberRange(arr[1], joinPointer(pointer, 1), c, { min: 0, integer: true });
  checkNumberRange(arr[2], joinPointer(pointer, 2), c, { min: 1, integer: true });
  checkNumberRange(arr[3], joinPointer(pointer, 3), c, { min: 1, integer: true });
}

function checkSize2(arr, pointer, c) {
  if (!Array.isArray(arr) || arr.length !== 2) {
    c.add(pointer, 'Expected [width, height]');
    return;
  }
  checkNumberRange(arr[0], joinPointer(pointer, 0), c, { min: 1, max: 4096, integer: true });
  checkNumberRange(arr[1], joinPointer(pointer, 1), c, { min: 1, max: 4096, integer: true });
}

/**
 * Validate a `pilot2d://schemas/portrait-lock-report/v1` document.
 * Rejects unknown keys, prototype pollution keys, and host absolute paths.
 */
export function validatePortraitLockReport(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  if (data.$schema !== PORTRAIT_LOCK_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${PORTRAIT_LOCK_REPORT_SCHEMA_URI}"`);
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
  if (!MODE_SET.has(data.mode)) {
    c.add('/mode', `Expected one of: ${ALLOWED_PORTRAIT_LOCK_MODES.join(', ')}`);
  }
  if (!isSafeRelativePath(data.baseFile) || containsHostPath(data.baseFile)) {
    c.add('/baseFile', 'Expected a safe relative filename without host paths');
  }
  if (data.outputBaseFile !== null && data.outputBaseFile !== undefined) {
    if (!isSafeRelativePath(data.outputBaseFile) || containsHostPath(data.outputBaseFile)) {
      c.add('/outputBaseFile', 'Expected a safe relative filename or null');
    }
  }
  checkSize2(data.canvas, '/canvas', c);
  if (data.eyeLineY !== null && data.eyeLineY !== undefined) {
    checkNumberRange(data.eyeLineY, '/eyeLineY', c, { min: 0, max: 4096 });
  }
  checkRect4(data.faceRoi, '/faceRoi', c);
  if (data.faceRoiSource !== 'explicit' && data.faceRoiSource !== 'auto') {
    c.add('/faceRoiSource', 'Expected "explicit" or "auto"');
  }
  checkNumberRange(data.featherPx, '/featherPx', c, { min: 0, max: 120 });
  checkNumberRange(data.maxOutsideDeltaLimit, '/maxOutsideDeltaLimit', c, { min: 0, max: 255, integer: true });
  if (data.zoomSheetFile !== null && data.zoomSheetFile !== undefined) {
    if (!isSafeRelativePath(data.zoomSheetFile) || containsHostPath(data.zoomSheetFile)) {
      c.add('/zoomSheetFile', 'Expected a safe relative filename or null');
    }
  }

  if (!Array.isArray(data.variants) || data.variants.length === 0) {
    c.add('/variants', 'Expected a non-empty array of variant entries');
  } else {
    data.variants.forEach((entry, idx) => {
      const ptr = joinPointer('/variants', idx);
      if (!isPlainObject(entry)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(entry, VARIANT_KEYS, ptr, c);
      if (!isNonEmptyString(entry.name) || containsHostPath(entry.name)) {
        c.add(joinPointer(ptr, 'name'), 'Expected safe non-empty name');
      }
      if (!isSafeRelativePath(entry.sourceFile) || containsHostPath(entry.sourceFile)) {
        c.add(joinPointer(ptr, 'sourceFile'), 'Expected safe relative source filename');
      }
      if (entry.outputFile !== null && entry.outputFile !== undefined) {
        if (!isSafeRelativePath(entry.outputFile) || containsHostPath(entry.outputFile)) {
          c.add(joinPointer(ptr, 'outputFile'), 'Expected safe relative output filename or null');
        }
      }
      if (typeof entry.ok !== 'boolean') {
        c.add(joinPointer(ptr, 'ok'), 'Expected boolean');
      }
      checkNumberRange(entry.maxOutsideDelta, joinPointer(ptr, 'maxOutsideDelta'), c, { min: 0, max: 255, integer: true });
      checkNumberRange(entry.outsideChangedPixels, joinPointer(ptr, 'outsideChangedPixels'), c, { min: 0, integer: true });
      checkNumberRange(entry.silhouetteDriftPx, joinPointer(ptr, 'silhouetteDriftPx'), c, { min: 0, integer: true });
      checkNumberRange(entry.insideChangedPct, joinPointer(ptr, 'insideChangedPct'), c, { min: 0, max: 100 });
      if (entry.sourceSize !== undefined) {
        checkSize2(entry.sourceSize, joinPointer(ptr, 'sourceSize'), c);
      }
      if (entry.appliedShift !== undefined) {
        if (!Array.isArray(entry.appliedShift) || entry.appliedShift.length !== 2) {
          c.add(joinPointer(ptr, 'appliedShift'), 'Expected [dx, dy]');
        } else {
          checkNumberRange(entry.appliedShift[0], joinPointer(ptr, 'appliedShift/0'), c, { integer: true });
          checkNumberRange(entry.appliedShift[1], joinPointer(ptr, 'appliedShift/1'), c, { integer: true });
        }
      }
    });
  }

  if (!Array.isArray(data.findings)) {
    c.add('/findings', 'Expected array of findings');
  } else {
    data.findings.forEach((f, idx) => {
      const ptr = joinPointer('/findings', idx);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected finding object');
        return;
      }
      checkUnknownKeys(f, FINDING_KEYS, ptr, c);
      if (!isNonEmptyString(f.code)) c.add(joinPointer(ptr, 'code'), 'Expected non-empty code');
      if (!isNonEmptyString(f.variant) || containsHostPath(f.variant)) {
        c.add(joinPointer(ptr, 'variant'), 'Expected safe variant name');
      }
      if (!isNonEmptyString(f.message) || containsHostPath(f.message)) {
        c.add(joinPointer(ptr, 'message'), 'Expected safe message without host paths');
      }
    });
  }

  return c.result();
}
