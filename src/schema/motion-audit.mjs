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

export const MOTION_AUDIT_REPORT_SCHEMA_URI = 'pilot2d://schemas/motion-audit-report/v1';

export const ALLOWED_MOTION_AUDIT_CODES = Object.freeze(['STATIC_SPRITE_SLIDE']);

const CODE_SET = new Set(ALLOWED_MOTION_AUDIT_CODES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'frameCount',
  'fps',
  'thresholds',
  'actors',
  'findings',
  'artifacts',
]);

const THRESHOLD_KEYS = new Set([
  'minDisplacementPx',
  'minInternalDiffPct',
  'movingPairMinPx',
  'rgbDiffThreshold',
  'registrationRadiusPx',
]);

const ACTOR_KEYS = new Set([
  'actor',
  'observationCount',
  'movingPairCount',
  'cumulativeDisplacementPx',
  'medianCoreDiffPct',
  'medianFullBoxDiffPct',
  'status',
  'pairs',
]);

const PAIR_KEYS = new Set([
  'fromFrame',
  'toFrame',
  'stepDispPx',
  'bestShift',
  'coreInternalDiffPct',
  'fullBoxDiffPct',
  'meanCoreL1',
  'moving',
  'flagged',
]);

const FINDING_KEYS = new Set([
  'code',
  'severity',
  'actor',
  'message',
  'observed',
  'threshold',
  'displacementPx',
  'movingPairCount',
  'flaggedFrames',
]);

const ARTIFACT_KEYS = new Set(['filmstrip', 'showcaseApng', 'report']);

function checkSafeRel(val, ptr, c) {
  if (!isSafeRelativePath(val) || containsHostPath(val)) {
    c.add(ptr, 'Expected safe relative POSIX path without host prefix');
  }
}

/**
 * Validate a `pilot2d://schemas/motion-audit-report/v1` document.
 * Strictly rejects unknown keys, prototype pollution keys, and host absolute paths.
 */
export function validateMotionAuditReport(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  if (data.$schema !== MOTION_AUDIT_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${MOTION_AUDIT_REPORT_SCHEMA_URI}"`);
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
  checkNumberRange(data.frameCount, '/frameCount', c, { min: 2, max: 64, integer: true });
  checkNumberRange(data.fps, '/fps', c, { min: 0.01, max: 240 });

  if (!isPlainObject(data.thresholds)) {
    c.add('/thresholds', 'Expected thresholds object');
  } else {
    checkUnknownKeys(data.thresholds, THRESHOLD_KEYS, '/thresholds', c);
    checkNumberRange(data.thresholds.minDisplacementPx, '/thresholds/minDisplacementPx', c, { min: 0 });
    checkNumberRange(data.thresholds.minInternalDiffPct, '/thresholds/minInternalDiffPct', c, { min: 0, max: 100 });
    checkNumberRange(data.thresholds.movingPairMinPx, '/thresholds/movingPairMinPx', c, { min: 0 });
    checkNumberRange(data.thresholds.rgbDiffThreshold, '/thresholds/rgbDiffThreshold', c, { min: 0, max: 255 });
    checkNumberRange(data.thresholds.registrationRadiusPx, '/thresholds/registrationRadiusPx', c, { min: 0, max: 8, integer: true });
  }

  if (!Array.isArray(data.actors)) {
    c.add('/actors', 'Expected actors array');
  } else {
    data.actors.forEach((a, i) => {
      const ptr = joinPointer('/actors', i);
      if (!isPlainObject(a)) {
        c.add(ptr, 'Expected actor summary object');
        return;
      }
      checkUnknownKeys(a, ACTOR_KEYS, ptr, c);
      if (!isNonEmptyString(a.actor) || containsHostPath(a.actor)) {
        c.add(joinPointer(ptr, 'actor'), 'Expected safe actor identifier');
      }
      checkNumberRange(a.observationCount, joinPointer(ptr, 'observationCount'), c, { min: 1, integer: true });
      checkNumberRange(a.movingPairCount, joinPointer(ptr, 'movingPairCount'), c, { min: 0, integer: true });
      checkNumberRange(a.cumulativeDisplacementPx, joinPointer(ptr, 'cumulativeDisplacementPx'), c, { min: 0 });
      if (a.medianCoreDiffPct !== null) {
        checkNumberRange(a.medianCoreDiffPct, joinPointer(ptr, 'medianCoreDiffPct'), c, { min: 0, max: 100 });
      }
      if (a.medianFullBoxDiffPct !== null) {
        checkNumberRange(a.medianFullBoxDiffPct, joinPointer(ptr, 'medianFullBoxDiffPct'), c, { min: 0, max: 100 });
      }
      if (a.status !== 'pass' && a.status !== 'fail') {
        c.add(joinPointer(ptr, 'status'), 'Expected "pass" or "fail"');
      }
      if (!Array.isArray(a.pairs)) {
        c.add(joinPointer(ptr, 'pairs'), 'Expected pairs array');
      } else {
        a.pairs.forEach((p, j) => {
          const pptr = joinPointer(ptr, `pairs/${j}`);
          if (!isPlainObject(p)) {
            c.add(pptr, 'Expected pair object');
            return;
          }
          checkUnknownKeys(p, PAIR_KEYS, pptr, c);
          checkNumberRange(p.fromFrame, joinPointer(pptr, 'fromFrame'), c, { min: 0, integer: true });
          checkNumberRange(p.toFrame, joinPointer(pptr, 'toFrame'), c, { min: 0, integer: true });
          checkNumberRange(p.stepDispPx, joinPointer(pptr, 'stepDispPx'), c, { min: 0 });
          if (!Array.isArray(p.bestShift) || p.bestShift.length !== 2) {
            c.add(joinPointer(pptr, 'bestShift'), 'Expected [dx, dy]');
          } else {
            checkNumberRange(p.bestShift[0], joinPointer(pptr, 'bestShift/0'), c, { min: -8, max: 8, integer: true });
            checkNumberRange(p.bestShift[1], joinPointer(pptr, 'bestShift/1'), c, { min: -8, max: 8, integer: true });
          }
          checkNumberRange(p.coreInternalDiffPct, joinPointer(pptr, 'coreInternalDiffPct'), c, { min: 0, max: 100 });
          checkNumberRange(p.fullBoxDiffPct, joinPointer(pptr, 'fullBoxDiffPct'), c, { min: 0, max: 100 });
          checkNumberRange(p.meanCoreL1, joinPointer(pptr, 'meanCoreL1'), c, { min: 0, max: 255 });
          if (typeof p.moving !== 'boolean') {
            c.add(joinPointer(pptr, 'moving'), 'Expected boolean');
          }
          if (typeof p.flagged !== 'boolean') {
            c.add(joinPointer(pptr, 'flagged'), 'Expected boolean');
          }
        });
      }
    });
  }

  if (!Array.isArray(data.findings)) {
    c.add('/findings', 'Expected findings array');
  } else {
    data.findings.forEach((f, i) => {
      const ptr = joinPointer('/findings', i);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected finding object');
        return;
      }
      checkUnknownKeys(f, FINDING_KEYS, ptr, c);
      if (!CODE_SET.has(f.code)) {
        c.add(joinPointer(ptr, 'code'), `Expected one of: ${ALLOWED_MOTION_AUDIT_CODES.join(', ')}`);
      }
      if (f.severity !== 'error') {
        c.add(joinPointer(ptr, 'severity'), 'Expected "error"');
      }
      if (!isNonEmptyString(f.actor) || containsHostPath(f.actor)) {
        c.add(joinPointer(ptr, 'actor'), 'Expected safe actor identifier');
      }
      if (!isNonEmptyString(f.message) || containsHostPath(f.message)) {
        c.add(joinPointer(ptr, 'message'), 'Expected safe non-empty message');
      }
      checkNumberRange(f.observed, joinPointer(ptr, 'observed'), c, { min: 0, max: 100 });
      checkNumberRange(f.threshold, joinPointer(ptr, 'threshold'), c, { min: 0, max: 100 });
      checkNumberRange(f.displacementPx, joinPointer(ptr, 'displacementPx'), c, { min: 0 });
      checkNumberRange(f.movingPairCount, joinPointer(ptr, 'movingPairCount'), c, { min: 0, integer: true });
      if (!Array.isArray(f.flaggedFrames)) {
        c.add(joinPointer(ptr, 'flaggedFrames'), 'Expected array of frame indices');
      } else {
        f.flaggedFrames.forEach((fi, j) => {
          checkNumberRange(fi, joinPointer(ptr, `flaggedFrames/${j}`), c, { min: 0, integer: true });
        });
      }
    });
  }

  if (!isPlainObject(data.artifacts)) {
    c.add('/artifacts', 'Expected artifacts object');
  } else {
    checkUnknownKeys(data.artifacts, ARTIFACT_KEYS, '/artifacts', c);
    checkSafeRel(data.artifacts.filmstrip, '/artifacts/filmstrip', c);
    checkSafeRel(data.artifacts.showcaseApng, '/artifacts/showcaseApng', c);
    checkSafeRel(data.artifacts.report, '/artifacts/report', c);
  }

  return c.result();
}
