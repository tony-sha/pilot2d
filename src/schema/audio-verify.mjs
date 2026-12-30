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

export const AUDIO_VERIFY_REPORT_SCHEMA_URI = 'pilot2d://schemas/audio-verify-report/v1';

export const ALLOWED_AUDIO_VERIFY_MODES = Object.freeze(['file', 'dir']);

const MODE_SET = new Set(ALLOWED_AUDIO_VERIFY_MODES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'targetName',
  'thresholds',
  'summary',
  'loopCheck',
  'files',
  'findings',
  'warnings',
]);

const THRESHOLDS_KEYS = new Set([
  'minLufs',
  'maxLufs',
  'maxTruePeak',
  'minSnrDb',
  'signalBandHz',
  'noiseBandHz',
  'maxClipRatio',
  'maxDcOffset',
  'loopCheck',
  'maxLoopClickDb',
]);

const SUMMARY_KEYS = new Set([
  'filesChecked',
  'filesPassed',
  'filesFailed',
  'errorCount',
]);

const LOOP_CHECK_KEYS = new Set([
  'enabled',
  'loopClickDb',
  'maxLoopClickDb',
  'headRmsDb',
  'tailRmsDb',
  'sampleCount',
  'passed',
]);

const FILE_ENTRY_KEYS = new Set([
  'file',
  'ok',
  'sampleRate',
  'channels',
  'bitDepth',
  'durationSec',
  'rmsDb',
  'peakDbfs',
  'integratedLufs',
  'truePeakDbfs',
  'bandSnrDb',
  'peakFrequencyHz',
  'dcOffset',
  'clippedSampleRatio',
  'lufsCheckSkipped',
  'loopCheck',
  'errors',
]);

const FINDING_KEYS = new Set(['code', 'file', 'message']);

function checkLoopCheck(val, ptr, c) {
  if (!isPlainObject(val)) {
    c.add(ptr, 'Expected loopCheck object');
    return;
  }
  checkUnknownKeys(val, LOOP_CHECK_KEYS, ptr, c);
  if (typeof val.enabled !== 'boolean') {
    c.add(joinPointer(ptr, 'enabled'), 'Expected boolean');
  }
  checkNumberRange(val.loopClickDb, joinPointer(ptr, 'loopClickDb'), c, { min: -160, max: 0 });
  checkNumberRange(val.maxLoopClickDb, joinPointer(ptr, 'maxLoopClickDb'), c, { min: -90, max: 0 });
  checkNumberRange(val.headRmsDb, joinPointer(ptr, 'headRmsDb'), c, { min: -160, max: 24 });
  checkNumberRange(val.tailRmsDb, joinPointer(ptr, 'tailRmsDb'), c, { min: -160, max: 24 });
  checkNumberRange(val.sampleCount, joinPointer(ptr, 'sampleCount'), c, { min: 0, integer: true });
  if (typeof val.passed !== 'boolean') {
    c.add(joinPointer(ptr, 'passed'), 'Expected boolean');
  }
}

function checkBandTuple(val, ptr, c) {
  if (!Array.isArray(val) || val.length !== 2) {
    c.add(ptr, 'Expected [lowHz, highHz] tuple');
    return;
  }
  checkNumberRange(val[0], joinPointer(ptr, 0), c, { min: 0, max: 192000 });
  checkNumberRange(val[1], joinPointer(ptr, 1), c, { min: 1, max: 192000 });
  if (typeof val[0] === 'number' && typeof val[1] === 'number' && val[1] <= val[0]) {
    c.add(ptr, 'Band highHz must be greater than lowHz');
  }
}

export function validateAudioVerifyReport(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  const hasSchema = data.$schema !== undefined;
  const hasVersion = data.schemaVersion !== undefined;
  if (!hasSchema && !hasVersion) {
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${AUDIO_VERIFY_REPORT_SCHEMA_URI}"`);
  }
  if (hasSchema && data.$schema !== AUDIO_VERIFY_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${AUDIO_VERIFY_REPORT_SCHEMA_URI}"`);
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Expected integer 1');
  }

  if (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt)) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }
  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  if (!MODE_SET.has(data.mode)) {
    c.add('/mode', `Expected one of: ${ALLOWED_AUDIO_VERIFY_MODES.join(', ')}`);
  }
  if (
    !isNonEmptyString(data.targetName) ||
    data.targetName.includes('/') ||
    data.targetName.includes('\\') ||
    CONTROL_CHAR_RE.test(data.targetName) ||
    containsHostPath(data.targetName)
  ) {
    c.add('/targetName', 'Expected a safe single-segment basename without host paths');
  }

  if (!isPlainObject(data.thresholds)) {
    c.add('/thresholds', 'Expected object');
  } else {
    checkUnknownKeys(data.thresholds, THRESHOLDS_KEYS, '/thresholds', c);
    checkNumberRange(data.thresholds.minLufs, '/thresholds/minLufs', c, { min: -120, max: 0 });
    checkNumberRange(data.thresholds.maxLufs, '/thresholds/maxLufs', c, { min: -120, max: 12 });
    checkNumberRange(data.thresholds.maxTruePeak, '/thresholds/maxTruePeak', c, { min: -120, max: 12 });
    checkNumberRange(data.thresholds.minSnrDb, '/thresholds/minSnrDb', c, { min: -120, max: 120 });
    checkBandTuple(data.thresholds.signalBandHz, '/thresholds/signalBandHz', c);
    checkBandTuple(data.thresholds.noiseBandHz, '/thresholds/noiseBandHz', c);
    checkNumberRange(data.thresholds.maxClipRatio, '/thresholds/maxClipRatio', c, { min: 0, max: 1 });
    checkNumberRange(data.thresholds.maxDcOffset, '/thresholds/maxDcOffset', c, { min: 0, max: 1 });
    if (data.thresholds.loopCheck !== undefined && typeof data.thresholds.loopCheck !== 'boolean') {
      c.add('/thresholds/loopCheck', 'Expected boolean');
    }
    if (data.thresholds.maxLoopClickDb !== undefined) {
      checkNumberRange(data.thresholds.maxLoopClickDb, '/thresholds/maxLoopClickDb', c, { min: -90, max: 0 });
    }
  }

  if (data.loopCheck !== undefined) {
    checkLoopCheck(data.loopCheck, '/loopCheck', c);
  }

  if (!isPlainObject(data.summary)) {
    c.add('/summary', 'Expected object');
  } else {
    checkUnknownKeys(data.summary, SUMMARY_KEYS, '/summary', c);
    checkNumberRange(data.summary.filesChecked, '/summary/filesChecked', c, { min: 0, max: 100, integer: true });
    checkNumberRange(data.summary.filesPassed, '/summary/filesPassed', c, { min: 0, max: 100, integer: true });
    checkNumberRange(data.summary.filesFailed, '/summary/filesFailed', c, { min: 0, max: 100, integer: true });
    checkNumberRange(data.summary.errorCount, '/summary/errorCount', c, { min: 0, integer: true });
  }

  if (!Array.isArray(data.files) || data.files.length > 100) {
    c.add('/files', 'Expected array of at most 100 file entries');
  } else {
    data.files.forEach((f, idx) => {
      const ptr = joinPointer('/files', idx);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(f, FILE_ENTRY_KEYS, ptr, c);
      if (!isSafeRelativePath(f.file) || containsHostPath(f.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative POSIX path without host paths');
      }
      if (typeof f.ok !== 'boolean') {
        c.add(joinPointer(ptr, 'ok'), 'Expected boolean');
      }
      checkNumberRange(f.sampleRate, joinPointer(ptr, 'sampleRate'), c, { min: 1, max: 384000, integer: true });
      checkNumberRange(f.channels, joinPointer(ptr, 'channels'), c, { min: 1, max: 32, integer: true });
      checkNumberRange(f.bitDepth, joinPointer(ptr, 'bitDepth'), c, { min: 8, max: 64, integer: true });
      checkNumberRange(f.durationSec, joinPointer(ptr, 'durationSec'), c, { min: 0 });
      checkNumberRange(f.rmsDb, joinPointer(ptr, 'rmsDb'), c, { min: -160, max: 24 });
      checkNumberRange(f.peakDbfs, joinPointer(ptr, 'peakDbfs'), c, { min: -160, max: 24 });
      checkNumberRange(f.integratedLufs, joinPointer(ptr, 'integratedLufs'), c, { min: -160, max: 24 });
      checkNumberRange(f.truePeakDbfs, joinPointer(ptr, 'truePeakDbfs'), c, { min: -160, max: 24 });
      checkNumberRange(f.bandSnrDb, joinPointer(ptr, 'bandSnrDb'), c, { min: -160, max: 160 });
      checkNumberRange(f.peakFrequencyHz, joinPointer(ptr, 'peakFrequencyHz'), c, { min: 0, max: 192000 });
      checkNumberRange(f.dcOffset, joinPointer(ptr, 'dcOffset'), c, { min: -2, max: 2 });
      checkNumberRange(f.clippedSampleRatio, joinPointer(ptr, 'clippedSampleRatio'), c, { min: 0, max: 1 });
      if (f.lufsCheckSkipped !== undefined && typeof f.lufsCheckSkipped !== 'boolean') {
        c.add(joinPointer(ptr, 'lufsCheckSkipped'), 'Expected boolean');
      }
      if (f.loopCheck !== undefined) {
        checkLoopCheck(f.loopCheck, joinPointer(ptr, 'loopCheck'), c);
      }
      if (!Array.isArray(f.errors)) {
        c.add(joinPointer(ptr, 'errors'), 'Expected array of error codes');
      } else {
        f.errors.forEach((code, cIdx) => {
          if (!isNonEmptyString(code) || containsHostPath(code)) {
            c.add(joinPointer(joinPointer(ptr, 'errors'), cIdx), 'Expected non-empty error code string');
          }
        });
      }
    });
  }

  if (!Array.isArray(data.findings) || data.findings.length > 1000) {
    c.add('/findings', 'Expected array of at most 1000 findings');
  } else {
    data.findings.forEach((f, idx) => {
      const ptr = joinPointer('/findings', idx);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(f, FINDING_KEYS, ptr, c);
      if (!isNonEmptyString(f.code) || containsHostPath(f.code)) {
        c.add(joinPointer(ptr, 'code'), 'Expected non-empty code string');
      }
      if (!isSafeRelativePath(f.file) || containsHostPath(f.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative POSIX path without host paths');
      }
      if (!isNonEmptyString(f.message) || containsHostPath(f.message)) {
        c.add(joinPointer(ptr, 'message'), 'Expected message string without host paths');
      }
    });
  }

  if (data.warnings !== undefined) {
    if (!Array.isArray(data.warnings) || data.warnings.length > 200) {
      c.add('/warnings', 'Expected array of at most 200 warnings');
    } else {
      data.warnings.forEach((w, idx) => {
        if (typeof w !== 'string' || containsHostPath(w)) {
          c.add(joinPointer('/warnings', idx), 'Expected string without host paths');
        }
      });
    }
  }

  return c.result();
}
