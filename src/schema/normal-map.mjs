import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isPlainObject,
  isSafeRelativePath,
  joinPointer,
} from './validator.mjs';

export const NORMAL_MAP_REPORT_SCHEMA_URI = 'pilot2d://schemas/normal-map-report/v1';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'params',
  'totalFiles',
  'minZ',
  'unitNormalPct',
  'transparentNeutralPct',
  'outputs',
]);

const PARAM_KEYS = new Set([
  'volume',
  'detail',
  'strength',
  'bevelPx',
  'invertY',
  'convention',
  'preserveAlpha',
]);

const OUTPUT_KEYS = new Set([
  'sourceFile',
  'outputFile',
  'width',
  'height',
  'minZ',
  'meanZ',
  'unitNormalPct',
  'transparentNeutralPct',
  'insidePixels',
  'transparentPixels',
  'nonFlatPct',
  'hasAlpha',
]);

/**
 * Validate a `pilot2d://schemas/normal-map-report/v1` document.
 * Strictly rejects unknown keys, prototype pollution, host absolute paths, and out-of-range normal metrics.
 */
export function validateNormalMapReport(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, TOP_KEYS, '', c);

  if (data.$schema !== NORMAL_MAP_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${NORMAL_MAP_REPORT_SCHEMA_URI}"`);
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
  if (data.mode !== 'single' && data.mode !== 'batch') {
    c.add('/mode', 'Expected "single" or "batch"');
  }

  if (!isPlainObject(data.params)) {
    c.add('/params', 'Expected params object');
  } else {
    checkUnknownKeys(data.params, PARAM_KEYS, '/params', c);
    checkNumberRange(data.params.volume, '/params/volume', c, { min: 0, max: 2 });
    checkNumberRange(data.params.detail, '/params/detail', c, { min: 0, max: 2 });
    checkNumberRange(data.params.strength, '/params/strength', c, { min: 0.1, max: 8.0 });
    checkNumberRange(data.params.bevelPx, '/params/bevelPx', c, { min: 2, max: 128, integer: true });
    if (typeof data.params.invertY !== 'boolean') {
      c.add('/params/invertY', 'Expected boolean');
    }
    if (data.params.convention !== 'opengl' && data.params.convention !== 'directx') {
      c.add('/params/convention', 'Expected "opengl" or "directx"');
    }
    if (typeof data.params.preserveAlpha !== 'boolean') {
      c.add('/params/preserveAlpha', 'Expected boolean');
    }
  }

  checkNumberRange(data.totalFiles, '/totalFiles', c, { min: 1, max: 10000, integer: true });
  checkNumberRange(data.minZ, '/minZ', c, { min: -1, max: 1 });
  checkNumberRange(data.unitNormalPct, '/unitNormalPct', c, { min: 0, max: 100 });
  checkNumberRange(data.transparentNeutralPct, '/transparentNeutralPct', c, { min: 0, max: 100 });

  if (!Array.isArray(data.outputs) || data.outputs.length === 0) {
    c.add('/outputs', 'Expected non-empty array of output entries');
  } else {
    if (Number.isInteger(data.totalFiles) && data.totalFiles !== data.outputs.length) {
      c.add('/totalFiles', `Expected totalFiles (${data.totalFiles}) to equal outputs.length (${data.outputs.length})`);
    }
    data.outputs.forEach((entry, idx) => {
      const ptr = joinPointer('/outputs', idx);
      if (!isPlainObject(entry)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(entry, OUTPUT_KEYS, ptr, c);
      if (!isSafeRelativePath(entry.sourceFile) || containsHostPath(entry.sourceFile)) {
        c.add(joinPointer(ptr, 'sourceFile'), 'Expected safe relative filename without host paths');
      }
      if (!isSafeRelativePath(entry.outputFile) || containsHostPath(entry.outputFile)) {
        c.add(joinPointer(ptr, 'outputFile'), 'Expected safe relative filename without host paths');
      }
      checkNumberRange(entry.width, joinPointer(ptr, 'width'), c, { min: 1, max: 16384, integer: true });
      checkNumberRange(entry.height, joinPointer(ptr, 'height'), c, { min: 1, max: 16384, integer: true });
      checkNumberRange(entry.minZ, joinPointer(ptr, 'minZ'), c, { min: -1, max: 1 });
      checkNumberRange(entry.meanZ, joinPointer(ptr, 'meanZ'), c, { min: -1, max: 1 });
      checkNumberRange(entry.unitNormalPct, joinPointer(ptr, 'unitNormalPct'), c, { min: 0, max: 100 });
      checkNumberRange(entry.transparentNeutralPct, joinPointer(ptr, 'transparentNeutralPct'), c, { min: 0, max: 100 });
      checkNumberRange(entry.insidePixels, joinPointer(ptr, 'insidePixels'), c, { min: 0, integer: true });
      checkNumberRange(entry.transparentPixels, joinPointer(ptr, 'transparentPixels'), c, { min: 0, integer: true });
      checkNumberRange(entry.nonFlatPct, joinPointer(ptr, 'nonFlatPct'), c, { min: 0, max: 100 });
      if (typeof entry.hasAlpha !== 'boolean') {
        c.add(joinPointer(ptr, 'hasAlpha'), 'Expected boolean');
      }
    });
  }

  return c.result();
}
