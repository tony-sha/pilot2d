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

export const AESTHETIC_AUDIT_REPORT_SCHEMA_URI = 'pilot2d://schemas/aesthetic-audit-report/v1';

export const ALLOWED_AESTHETIC_CODES = Object.freeze([
  'AESTHETIC_STICKER_HALO',
  'AESTHETIC_DEAD_NORMAL_MAP',
  'AESTHETIC_1BIT_ALIASED_CLASH',
  'AESTHETIC_HORIZONTAL_SEAM_JUMP',
  'AESTHETIC_TOP_VOID_RATIO',
]);

const CODE_SET = new Set(ALLOWED_AESTHETIC_CODES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'pixelArt',
  'limits',
  'summary',
  'zoomSheetFile',
  'findings',
  'metrics',
]);

const LIMITS_KEYS = new Set([
  'maxHaloPct',
  'maxSeamDelta',
  'maxTopVoidPct',
]);

const SUMMARY_KEYS = new Set([
  'filesScanned',
  'spritesChecked',
  'backgroundsChecked',
  'screenshotsChecked',
  'normalMapsFound',
  'lightConsumersFound',
  'errorCount',
]);

const FINDING_KEYS = new Set([
  'code',
  'severity',
  'file',
  'message',
  'observed',
  'threshold',
]);

const METRIC_KEYS = new Set([
  'file',
  'category',
  'width',
  'height',
  'semiTransparentEdgePixels',
  'haloPct',
  'seamMeanDelta',
  'seamMaxDelta',
  'topVoidPct',
]);

/**
 * Validate a `pilot2d://schemas/aesthetic-audit-report/v1` document.
 * Strictly rejects unknown keys, prototype pollution keys, and host absolute paths.
 */
export function validateAestheticAuditReport(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  if (data.$schema !== AESTHETIC_AUDIT_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${AESTHETIC_AUDIT_REPORT_SCHEMA_URI}"`);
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
  if (data.mode !== 'project' && data.mode !== 'input') {
    c.add('/mode', 'Expected "project" or "input"');
  }
  if (typeof data.pixelArt !== 'boolean') {
    c.add('/pixelArt', 'Expected boolean');
  }

  if (!isPlainObject(data.limits)) {
    c.add('/limits', 'Expected object');
  } else {
    checkUnknownKeys(data.limits, LIMITS_KEYS, '/limits', c);
    checkNumberRange(data.limits.maxHaloPct, '/limits/maxHaloPct', c, { min: 0, max: 100 });
    checkNumberRange(data.limits.maxSeamDelta, '/limits/maxSeamDelta', c, { min: 0, max: 255 });
    checkNumberRange(data.limits.maxTopVoidPct, '/limits/maxTopVoidPct', c, { min: 0, max: 100 });
  }

  if (!isPlainObject(data.summary)) {
    c.add('/summary', 'Expected object');
  } else {
    checkUnknownKeys(data.summary, SUMMARY_KEYS, '/summary', c);
    for (const k of SUMMARY_KEYS) {
      checkNumberRange(data.summary[k], `/summary/${k}`, c, { min: 0, integer: true });
    }
  }

  if (data.zoomSheetFile !== null && data.zoomSheetFile !== undefined) {
    if (!isSafeRelativePath(data.zoomSheetFile) || containsHostPath(data.zoomSheetFile)) {
      c.add('/zoomSheetFile', 'Expected a safe relative filename or null');
    }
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
      if (!CODE_SET.has(f.code)) {
        c.add(joinPointer(ptr, 'code'), `Expected one of: ${ALLOWED_AESTHETIC_CODES.join(', ')}`);
      }
      if (f.severity !== 'error') {
        c.add(joinPointer(ptr, 'severity'), 'Expected "error"');
      }
      if (!isSafeRelativePath(f.file) || containsHostPath(f.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative path without host prefix');
      }
      if (!isNonEmptyString(f.message) || containsHostPath(f.message)) {
        c.add(joinPointer(ptr, 'message'), 'Expected safe non-empty message');
      }
      if (f.observed !== undefined && f.observed !== null) {
        checkNumberRange(f.observed, joinPointer(ptr, 'observed'), c, { min: 0 });
      }
      if (f.threshold !== undefined && f.threshold !== null) {
        checkNumberRange(f.threshold, joinPointer(ptr, 'threshold'), c, { min: 0 });
      }
    });
  }

  if (!Array.isArray(data.metrics)) {
    c.add('/metrics', 'Expected array of metrics');
  } else {
    data.metrics.forEach((m, idx) => {
      const ptr = joinPointer('/metrics', idx);
      if (!isPlainObject(m)) {
        c.add(ptr, 'Expected metric object');
        return;
      }
      checkUnknownKeys(m, METRIC_KEYS, ptr, c);
      if (!isSafeRelativePath(m.file) || containsHostPath(m.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative path');
      }
      if (!['sprite', 'background', 'screenshot', 'normal-map'].includes(m.category)) {
        c.add(joinPointer(ptr, 'category'), 'Expected sprite, background, screenshot, or normal-map');
      }
      checkNumberRange(m.width, joinPointer(ptr, 'width'), c, { min: 1, max: 4096, integer: true });
      checkNumberRange(m.height, joinPointer(ptr, 'height'), c, { min: 1, max: 4096, integer: true });
      if (m.semiTransparentEdgePixels !== undefined && m.semiTransparentEdgePixels !== null) {
        checkNumberRange(m.semiTransparentEdgePixels, joinPointer(ptr, 'semiTransparentEdgePixels'), c, { min: 0, integer: true });
      }
      if (m.haloPct !== undefined && m.haloPct !== null) {
        checkNumberRange(m.haloPct, joinPointer(ptr, 'haloPct'), c, { min: 0, max: 100 });
      }
      if (m.seamMeanDelta !== undefined && m.seamMeanDelta !== null) {
        checkNumberRange(m.seamMeanDelta, joinPointer(ptr, 'seamMeanDelta'), c, { min: 0, max: 255 });
      }
      if (m.seamMaxDelta !== undefined && m.seamMaxDelta !== null) {
        checkNumberRange(m.seamMaxDelta, joinPointer(ptr, 'seamMaxDelta'), c, { min: 0, max: 255 });
      }
      if (m.topVoidPct !== undefined && m.topVoidPct !== null) {
        checkNumberRange(m.topVoidPct, joinPointer(ptr, 'topVoidPct'), c, { min: 0, max: 100 });
      }
    });
  }

  return c.result();
}
