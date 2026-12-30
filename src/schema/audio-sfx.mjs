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

export const AUDIO_SFX_REPORT_SCHEMA_URI = 'pilot2d://schemas/audio-sfx-report/v1';

export const ALLOWED_EARSHOT_SOURCES = Object.freeze(['override', 'path', 'venv', 'none']);

const SOURCE_SET = new Set(ALLOWED_EARSHOT_SOURCES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'dryRun',
  'prompt',
  'count',
  'earshot',
  'earshotArgs',
  'prepEnabled',
  'verifyEnabled',
  'outputFiles',
  'preparedFiles',
  'verifiedFiles',
  'findings',
  'summary',
  'reportFile',
]);

const EARSHOT_INFO_KEYS = new Set(['installed', 'binary', 'source', 'location']);
const VERIFIED_FILE_KEYS = new Set([
  'file',
  'ok',
  'durationSec',
  'peakDbfs',
  'truePeakDbfs',
  'clippedSampleRatio',
  'errors',
]);
const FINDING_KEYS = new Set(['code', 'file', 'message']);
const SUMMARY_KEYS = new Set([
  'generatedCount',
  'preparedCount',
  'verifiedPassed',
  'verifiedFailed',
  'errorCount',
]);

function checkSafeStringNoHost(val, ptr, c, { allowEmpty = false } = {}) {
  if (typeof val !== 'string' || (!allowEmpty && val.trim().length === 0)) {
    c.add(ptr, allowEmpty ? 'Expected string' : 'Expected non-empty string');
    return false;
  }
  if (CONTROL_CHAR_RE.test(val)) {
    c.add(ptr, 'Contains disallowed control characters');
    return false;
  }
  if (containsHostPath(val)) {
    c.add(ptr, 'Must not contain host absolute paths');
    return false;
  }
  return true;
}

export function validateAudioSfxReport(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  if (data.$schema !== AUDIO_SFX_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${AUDIO_SFX_REPORT_SCHEMA_URI}"`);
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
  if (typeof data.dryRun !== 'boolean') {
    c.add('/dryRun', 'Expected boolean');
  }
  if (!isNonEmptyString(data.prompt) || data.prompt.trim().length > 500 || CONTROL_CHAR_RE.test(data.prompt)) {
    c.add('/prompt', 'Expected non-empty prompt (1..500 chars) without control characters');
  }
  checkNumberRange(data.count, '/count', c, { min: 1, max: 5, integer: true });

  if (!isPlainObject(data.earshot)) {
    c.add('/earshot', 'Expected object');
  } else {
    checkUnknownKeys(data.earshot, EARSHOT_INFO_KEYS, '/earshot', c);
    if (typeof data.earshot.installed !== 'boolean') {
      c.add('/earshot/installed', 'Expected boolean');
    }
    if (data.earshot.binary !== null && data.earshot.binary !== undefined) {
      checkSafeStringNoHost(data.earshot.binary, '/earshot/binary', c);
    }
    if (!SOURCE_SET.has(data.earshot.source)) {
      c.add('/earshot/source', `Expected one of: ${ALLOWED_EARSHOT_SOURCES.join(', ')}`);
    }
    checkSafeStringNoHost(data.earshot.location, '/earshot/location', c);
  }

  if (!Array.isArray(data.earshotArgs) || data.earshotArgs.length > 32) {
    c.add('/earshotArgs', 'Expected array of at most 32 argument strings');
  } else {
    data.earshotArgs.forEach((arg, idx) => {
      checkSafeStringNoHost(arg, joinPointer('/earshotArgs', idx), c);
    });
  }

  if (typeof data.prepEnabled !== 'boolean') {
    c.add('/prepEnabled', 'Expected boolean');
  }
  if (typeof data.verifyEnabled !== 'boolean') {
    c.add('/verifyEnabled', 'Expected boolean');
  }

  if (!Array.isArray(data.outputFiles) || data.outputFiles.length > 5) {
    c.add('/outputFiles', 'Expected array of at most 5 relative output filenames');
  } else {
    data.outputFiles.forEach((file, idx) => {
      if (!isSafeRelativePath(file) || containsHostPath(file)) {
        c.add(joinPointer('/outputFiles', idx), 'Expected safe relative POSIX filename without host paths');
      }
    });
  }

  if (!Array.isArray(data.preparedFiles) || data.preparedFiles.length > 5) {
    c.add('/preparedFiles', 'Expected array of at most 5 relative prepared filenames');
  } else {
    data.preparedFiles.forEach((file, idx) => {
      if (!isSafeRelativePath(file) || containsHostPath(file)) {
        c.add(joinPointer('/preparedFiles', idx), 'Expected safe relative POSIX filename without host paths');
      }
    });
  }

  if (!Array.isArray(data.verifiedFiles) || data.verifiedFiles.length > 5) {
    c.add('/verifiedFiles', 'Expected array of at most 5 verified file entries');
  } else {
    data.verifiedFiles.forEach((entry, idx) => {
      const ptr = joinPointer('/verifiedFiles', idx);
      if (!isPlainObject(entry)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(entry, VERIFIED_FILE_KEYS, ptr, c);
      if (!isSafeRelativePath(entry.file) || containsHostPath(entry.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative POSIX filename without host paths');
      }
      if (typeof entry.ok !== 'boolean') {
        c.add(joinPointer(ptr, 'ok'), 'Expected boolean');
      }
      if (entry.durationSec !== undefined) {
        checkNumberRange(entry.durationSec, joinPointer(ptr, 'durationSec'), c, { min: 0 });
      }
      if (entry.peakDbfs !== undefined) {
        checkNumberRange(entry.peakDbfs, joinPointer(ptr, 'peakDbfs'), c, { min: -160, max: 24 });
      }
      if (entry.truePeakDbfs !== undefined) {
        checkNumberRange(entry.truePeakDbfs, joinPointer(ptr, 'truePeakDbfs'), c, { min: -160, max: 24 });
      }
      if (entry.clippedSampleRatio !== undefined) {
        checkNumberRange(entry.clippedSampleRatio, joinPointer(ptr, 'clippedSampleRatio'), c, { min: 0, max: 1 });
      }
      if (!Array.isArray(entry.errors)) {
        c.add(joinPointer(ptr, 'errors'), 'Expected array of error codes');
      } else {
        entry.errors.forEach((code, cIdx) => {
          checkSafeStringNoHost(code, joinPointer(joinPointer(ptr, 'errors'), cIdx), c);
        });
      }
    });
  }

  if (!Array.isArray(data.findings) || data.findings.length > 200) {
    c.add('/findings', 'Expected array of at most 200 findings');
  } else {
    data.findings.forEach((f, idx) => {
      const ptr = joinPointer('/findings', idx);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(f, FINDING_KEYS, ptr, c);
      checkSafeStringNoHost(f.code, joinPointer(ptr, 'code'), c);
      if (!isSafeRelativePath(f.file) || containsHostPath(f.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative POSIX filename without host paths');
      }
      checkSafeStringNoHost(f.message, joinPointer(ptr, 'message'), c);
    });
  }

  if (!isPlainObject(data.summary)) {
    c.add('/summary', 'Expected object');
  } else {
    checkUnknownKeys(data.summary, SUMMARY_KEYS, '/summary', c);
    checkNumberRange(data.summary.generatedCount, '/summary/generatedCount', c, { min: 0, max: 5, integer: true });
    checkNumberRange(data.summary.preparedCount, '/summary/preparedCount', c, { min: 0, max: 5, integer: true });
    checkNumberRange(data.summary.verifiedPassed, '/summary/verifiedPassed', c, { min: 0, max: 5, integer: true });
    checkNumberRange(data.summary.verifiedFailed, '/summary/verifiedFailed', c, { min: 0, max: 5, integer: true });
    checkNumberRange(data.summary.errorCount, '/summary/errorCount', c, { min: 0, integer: true });
  }

  if (data.reportFile !== undefined && (!isSafeRelativePath(data.reportFile) || containsHostPath(data.reportFile))) {
    c.add('/reportFile', 'Expected safe relative report filename without host paths');
  }

  return c.result();
}
