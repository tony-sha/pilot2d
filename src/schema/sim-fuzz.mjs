import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isNonEmptyString,
  isPlainObject,
  joinPointer,
} from './validator.mjs';

export const SIM_FUZZ_REPORT_SCHEMA_URI = 'pilot2d://schemas/sim-fuzz-report/v1';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'projectName',
  'script',
  'godotVersion',
  'seedStart',
  'runsRequested',
  'runsCompleted',
  'concurrency',
  'durationMs',
  'limits',
  'summary',
  'outcomeCounts',
  'requiredOutcomes',
  'softlockSeeds',
  'failedSeeds',
  'shards',
  'findings',
  'warnings',
]);

const LIMITS_KEYS = new Set(['maxSoftlocks', 'maxRuntimeErrors', 'timeoutMs']);

const SUMMARY_KEYS = new Set([
  'passedRuns',
  'failedRuns',
  'softlocks',
  'runtimeErrors',
  'stderrErrorLines',
  'missingSeeds',
  'duplicateSeeds',
  'avgSteps',
  'maxSteps',
]);

const REQUIRED_OUTCOME_KEYS = new Set(['name', 'minCount', 'actualCount', 'ok']);

const SHARD_KEYS = new Set([
  'index',
  'seedStart',
  'seedCount',
  'exitCode',
  'timedOut',
  'durationMs',
  'stderrErrorLines',
  'parsedRuns',
]);

const FINDING_KEYS = new Set(['code', 'message']);

export function validateSimFuzzReport(data) {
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
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${SIM_FUZZ_REPORT_SCHEMA_URI}"`);
  }
  if (hasSchema && data.$schema !== SIM_FUZZ_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${SIM_FUZZ_REPORT_SCHEMA_URI}"`);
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
  if (
    !isNonEmptyString(data.projectName) ||
    data.projectName.includes('/') ||
    data.projectName.includes('\\') ||
    CONTROL_CHAR_RE.test(data.projectName) ||
    containsHostPath(data.projectName)
  ) {
    c.add('/projectName', 'Expected a safe single-segment basename without host paths');
  }
  if (
    typeof data.script !== 'string' ||
    !data.script.startsWith('res://') ||
    !data.script.endsWith('.gd') ||
    data.script.includes('..') ||
    containsHostPath(data.script)
  ) {
    c.add('/script', 'Expected safe res://...gd script path without host paths');
  }
  if (data.godotVersion !== null && data.godotVersion !== undefined) {
    if (typeof data.godotVersion !== 'string' || containsHostPath(data.godotVersion)) {
      c.add('/godotVersion', 'Expected version string or null without host paths');
    }
  }

  checkNumberRange(data.seedStart, '/seedStart', c, { min: 0, integer: true });
  checkNumberRange(data.runsRequested, '/runsRequested', c, { min: 1, max: 50000, integer: true });
  checkNumberRange(data.runsCompleted, '/runsCompleted', c, { min: 0, max: 50000, integer: true });
  checkNumberRange(data.concurrency, '/concurrency', c, { min: 1, max: 16, integer: true });
  checkNumberRange(data.durationMs, '/durationMs', c, { min: 0 });

  if (!isPlainObject(data.limits)) {
    c.add('/limits', 'Expected object');
  } else {
    checkUnknownKeys(data.limits, LIMITS_KEYS, '/limits', c);
    checkNumberRange(data.limits.maxSoftlocks, '/limits/maxSoftlocks', c, { min: 0, integer: true });
    checkNumberRange(data.limits.maxRuntimeErrors, '/limits/maxRuntimeErrors', c, { min: 0, integer: true });
    checkNumberRange(data.limits.timeoutMs, '/limits/timeoutMs', c, { min: 1000, max: 600000, integer: true });
  }

  if (!isPlainObject(data.summary)) {
    c.add('/summary', 'Expected object');
  } else {
    checkUnknownKeys(data.summary, SUMMARY_KEYS, '/summary', c);
    checkNumberRange(data.summary.passedRuns, '/summary/passedRuns', c, { min: 0, integer: true });
    checkNumberRange(data.summary.failedRuns, '/summary/failedRuns', c, { min: 0, integer: true });
    checkNumberRange(data.summary.softlocks, '/summary/softlocks', c, { min: 0, integer: true });
    checkNumberRange(data.summary.runtimeErrors, '/summary/runtimeErrors', c, { min: 0, integer: true });
    checkNumberRange(data.summary.stderrErrorLines, '/summary/stderrErrorLines', c, { min: 0, integer: true });
    checkNumberRange(data.summary.missingSeeds, '/summary/missingSeeds', c, { min: 0, integer: true });
    checkNumberRange(data.summary.duplicateSeeds, '/summary/duplicateSeeds', c, { min: 0, integer: true });
    checkNumberRange(data.summary.avgSteps, '/summary/avgSteps', c, { min: 0 });
    checkNumberRange(data.summary.maxSteps, '/summary/maxSteps', c, { min: 0, integer: true });
  }

  if (!isPlainObject(data.outcomeCounts)) {
    c.add('/outcomeCounts', 'Expected object mapping outcome name -> count');
  } else {
    for (const [k, v] of Object.entries(data.outcomeCounts)) {
      if (!isNonEmptyString(k) || containsHostPath(k)) {
        c.add(joinPointer('/outcomeCounts', k), 'Invalid outcome key');
      }
      checkNumberRange(v, joinPointer('/outcomeCounts', k), c, { min: 0, integer: true });
    }
  }

  if (!Array.isArray(data.requiredOutcomes) || data.requiredOutcomes.length > 64) {
    c.add('/requiredOutcomes', 'Expected array of at most 64 required outcomes');
  } else {
    data.requiredOutcomes.forEach((entry, idx) => {
      const ptr = joinPointer('/requiredOutcomes', idx);
      if (!isPlainObject(entry)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(entry, REQUIRED_OUTCOME_KEYS, ptr, c);
      if (!isNonEmptyString(entry.name) || containsHostPath(entry.name)) {
        c.add(joinPointer(ptr, 'name'), 'Expected non-empty outcome name');
      }
      checkNumberRange(entry.minCount, joinPointer(ptr, 'minCount'), c, { min: 0, integer: true });
      checkNumberRange(entry.actualCount, joinPointer(ptr, 'actualCount'), c, { min: 0, integer: true });
      if (typeof entry.ok !== 'boolean') {
        c.add(joinPointer(ptr, 'ok'), 'Expected boolean');
      }
    });
  }

  if (!Array.isArray(data.softlockSeeds) || data.softlockSeeds.length > 500) {
    c.add('/softlockSeeds', 'Expected array of at most 500 seed integers');
  } else {
    data.softlockSeeds.forEach((s, idx) => {
      checkNumberRange(s, joinPointer('/softlockSeeds', idx), c, { min: 0, integer: true });
    });
  }

  if (!Array.isArray(data.failedSeeds) || data.failedSeeds.length > 500) {
    c.add('/failedSeeds', 'Expected array of at most 500 seed integers');
  } else {
    data.failedSeeds.forEach((s, idx) => {
      checkNumberRange(s, joinPointer('/failedSeeds', idx), c, { min: 0, integer: true });
    });
  }

  if (!Array.isArray(data.shards) || data.shards.length > 16) {
    c.add('/shards', 'Expected array of at most 16 shards');
  } else {
    data.shards.forEach((sh, idx) => {
      const ptr = joinPointer('/shards', idx);
      if (!isPlainObject(sh)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(sh, SHARD_KEYS, ptr, c);
      checkNumberRange(sh.index, joinPointer(ptr, 'index'), c, { min: 0, max: 15, integer: true });
      checkNumberRange(sh.seedStart, joinPointer(ptr, 'seedStart'), c, { min: 0, integer: true });
      checkNumberRange(sh.seedCount, joinPointer(ptr, 'seedCount'), c, { min: 1, integer: true });
      if (sh.exitCode !== null && sh.exitCode !== undefined) {
        checkNumberRange(sh.exitCode, joinPointer(ptr, 'exitCode'), c, { min: -128, max: 255, integer: true });
      }
      if (typeof sh.timedOut !== 'boolean') {
        c.add(joinPointer(ptr, 'timedOut'), 'Expected boolean');
      }
      checkNumberRange(sh.durationMs, joinPointer(ptr, 'durationMs'), c, { min: 0 });
      checkNumberRange(sh.stderrErrorLines, joinPointer(ptr, 'stderrErrorLines'), c, { min: 0, integer: true });
      checkNumberRange(sh.parsedRuns, joinPointer(ptr, 'parsedRuns'), c, { min: 0, integer: true });
    });
  }

  if (!Array.isArray(data.findings) || data.findings.length > 500) {
    c.add('/findings', 'Expected array of at most 500 findings');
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
