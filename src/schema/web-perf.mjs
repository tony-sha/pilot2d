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

export const WEB_PERF_REPORT_SCHEMA_URI = 'pilot2d://schemas/web-perf-report/v1';

export const ALLOWED_WEB_PERF_MODES = Object.freeze(['http', 'file']);

const MODE_SET = new Set(ALLOWED_WEB_PERF_MODES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const METRIC_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'targetName',
  'chromeVersion',
  'rendererName',
  'softwareRenderer',
  'strictFps',
  'bootMs',
  'warmupMs',
  'durationMs',
  'frames',
  'heap',
  'customMetrics',
  'metricBudgets',
  'budgets',
  'consoleErrors',
  'pageErrors',
  'webglErrors',
  'httpErrors',
  'advisories',
  'findings',
  'warnings',
]);

const FRAMES_KEYS = new Set([
  'frameCount',
  'p50FrameMs',
  'p95FrameMs',
  'p99FrameMs',
  'maxFrameMs',
  'avgFps',
]);

const HEAP_KEYS = new Set([
  'heapStartMb',
  'heapEndMb',
  'heapPeakMb',
  'heapSamples',
  'heapSlopeMbPerMin',
  'gcSettled',
]);

const CUSTOM_METRIC_KEYS = new Set(['samples', 'last', 'min', 'median', 'p95', 'max']);

const METRIC_BUDGET_RESULT_KEYS = new Set(['key', 'op', 'threshold', 'observed', 'ok']);

const BUDGETS_KEYS = new Set(['maxHeapSlopeMbPerMin', 'maxP99FrameMs']);

const ADVISORY_KEYS = new Set(['code', 'status', 'message']);

const FINDING_KEYS = new Set(['code', 'message']);

function checkStringList(arr, pointer, c, maxLen = 200) {
  if (!Array.isArray(arr) || arr.length > maxLen) {
    c.add(pointer, `Expected array of at most ${maxLen} strings`);
    return;
  }
  arr.forEach((item, idx) => {
    const ptr = joinPointer(pointer, idx);
    if (typeof item !== 'string' || containsHostPath(item)) {
      c.add(ptr, 'Expected string without host paths');
    }
  });
}

export function validateWebPerfReport(data) {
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
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${WEB_PERF_REPORT_SCHEMA_URI}"`);
  }
  if (hasSchema && data.$schema !== WEB_PERF_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${WEB_PERF_REPORT_SCHEMA_URI}"`);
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
    c.add('/mode', `Expected one of: ${ALLOWED_WEB_PERF_MODES.join(', ')}`);
  }
  if (
    !isNonEmptyString(data.targetName) ||
    data.targetName.includes('/') ||
    data.targetName.includes('\\') ||
    CONTROL_CHAR_RE.test(data.targetName) ||
    containsHostPath(data.targetName)
  ) {
    c.add('/targetName', 'Expected safe single-segment basename without host paths');
  }
  if (data.chromeVersion !== null && data.chromeVersion !== undefined) {
    if (typeof data.chromeVersion !== 'string' || containsHostPath(data.chromeVersion)) {
      c.add('/chromeVersion', 'Expected version string or null without host paths');
    }
  }
  if (data.rendererName !== null && data.rendererName !== undefined) {
    if (typeof data.rendererName !== 'string' || containsHostPath(data.rendererName)) {
      c.add('/rendererName', 'Expected renderer string or null without host paths');
    }
  }
  if (typeof data.softwareRenderer !== 'boolean') {
    c.add('/softwareRenderer', 'Expected boolean');
  }
  if (typeof data.strictFps !== 'boolean') {
    c.add('/strictFps', 'Expected boolean');
  }
  if (data.bootMs !== undefined) {
    checkNumberRange(data.bootMs, '/bootMs', c, { min: 0 });
  }
  checkNumberRange(data.warmupMs, '/warmupMs', c, { min: 0, max: 120000, integer: true });
  checkNumberRange(data.durationMs, '/durationMs', c, { min: 100, max: 300000, integer: true });

  if (!isPlainObject(data.frames)) {
    c.add('/frames', 'Expected object');
  } else {
    checkUnknownKeys(data.frames, FRAMES_KEYS, '/frames', c);
    checkNumberRange(data.frames.frameCount, '/frames/frameCount', c, { min: 0, integer: true });
    checkNumberRange(data.frames.p50FrameMs, '/frames/p50FrameMs', c, { min: 0 });
    checkNumberRange(data.frames.p95FrameMs, '/frames/p95FrameMs', c, { min: 0 });
    checkNumberRange(data.frames.p99FrameMs, '/frames/p99FrameMs', c, { min: 0 });
    checkNumberRange(data.frames.maxFrameMs, '/frames/maxFrameMs', c, { min: 0 });
    checkNumberRange(data.frames.avgFps, '/frames/avgFps', c, { min: 0 });
  }

  if (!isPlainObject(data.heap)) {
    c.add('/heap', 'Expected object');
  } else {
    checkUnknownKeys(data.heap, HEAP_KEYS, '/heap', c);
    checkNumberRange(data.heap.heapStartMb, '/heap/heapStartMb', c, { min: 0 });
    checkNumberRange(data.heap.heapEndMb, '/heap/heapEndMb', c, { min: 0 });
    checkNumberRange(data.heap.heapPeakMb, '/heap/heapPeakMb', c, { min: 0 });
    checkNumberRange(data.heap.heapSamples, '/heap/heapSamples', c, { min: 0, integer: true });
    checkNumberRange(data.heap.heapSlopeMbPerMin, '/heap/heapSlopeMbPerMin', c, { min: -100000, max: 100000 });
    if (data.heap.gcSettled !== undefined && typeof data.heap.gcSettled !== 'boolean') {
      c.add('/heap/gcSettled', 'Expected boolean');
    }
  }

  if (!isPlainObject(data.customMetrics)) {
    c.add('/customMetrics', 'Expected object');
  } else {
    const keys = Object.keys(data.customMetrics);
    if (keys.length > 64) {
      c.add('/customMetrics', 'At most 64 custom metric keys allowed');
    }
    for (const k of keys) {
      const ptr = joinPointer('/customMetrics', k);
      if (!METRIC_KEY_RE.test(k) || containsHostPath(k)) {
        c.add(ptr, 'Invalid custom metric key');
        continue;
      }
      const stats = data.customMetrics[k];
      if (!isPlainObject(stats)) {
        c.add(ptr, 'Expected custom metric stats object');
        continue;
      }
      checkUnknownKeys(stats, CUSTOM_METRIC_KEYS, ptr, c);
      checkNumberRange(stats.samples, joinPointer(ptr, 'samples'), c, { min: 1, integer: true });
      checkNumberRange(stats.last, joinPointer(ptr, 'last'), c);
      checkNumberRange(stats.min, joinPointer(ptr, 'min'), c);
      checkNumberRange(stats.median, joinPointer(ptr, 'median'), c);
      checkNumberRange(stats.p95, joinPointer(ptr, 'p95'), c);
      checkNumberRange(stats.max, joinPointer(ptr, 'max'), c);
    }
  }

  if (!Array.isArray(data.metricBudgets) || data.metricBudgets.length > 64) {
    c.add('/metricBudgets', 'Expected array of at most 64 metric budget results');
  } else {
    data.metricBudgets.forEach((b, idx) => {
      const ptr = joinPointer('/metricBudgets', idx);
      if (!isPlainObject(b)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(b, METRIC_BUDGET_RESULT_KEYS, ptr, c);
      if (typeof b.key !== 'string' || !METRIC_KEY_RE.test(b.key)) {
        c.add(joinPointer(ptr, 'key'), 'Invalid metric budget key');
      }
      if (b.op !== '<=' && b.op !== '>=') {
        c.add(joinPointer(ptr, 'op'), 'Expected "<=" or ">="');
      }
      checkNumberRange(b.threshold, joinPointer(ptr, 'threshold'), c);
      if (b.observed !== null) {
        checkNumberRange(b.observed, joinPointer(ptr, 'observed'), c);
      }
      if (typeof b.ok !== 'boolean') {
        c.add(joinPointer(ptr, 'ok'), 'Expected boolean');
      }
    });
  }

  if (!isPlainObject(data.budgets)) {
    c.add('/budgets', 'Expected object');
  } else {
    checkUnknownKeys(data.budgets, BUDGETS_KEYS, '/budgets', c);
    checkNumberRange(data.budgets.maxHeapSlopeMbPerMin, '/budgets/maxHeapSlopeMbPerMin', c, { min: 0 });
    checkNumberRange(data.budgets.maxP99FrameMs, '/budgets/maxP99FrameMs', c, { min: 0 });
  }

  checkStringList(data.consoleErrors, '/consoleErrors', c);
  checkStringList(data.pageErrors, '/pageErrors', c);
  checkStringList(data.webglErrors, '/webglErrors', c);
  checkStringList(data.httpErrors, '/httpErrors', c);

  if (!Array.isArray(data.advisories) || data.advisories.length > 200) {
    c.add('/advisories', 'Expected array of at most 200 advisories');
  } else {
    data.advisories.forEach((adv, idx) => {
      const ptr = joinPointer('/advisories', idx);
      if (!isPlainObject(adv)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(adv, ADVISORY_KEYS, ptr, c);
      if (!isNonEmptyString(adv.code) || containsHostPath(adv.code)) {
        c.add(joinPointer(ptr, 'code'), 'Expected non-empty code string');
      }
      if (!isNonEmptyString(adv.status) || containsHostPath(adv.status)) {
        c.add(joinPointer(ptr, 'status'), 'Expected non-empty status string');
      }
      if (!isNonEmptyString(adv.message) || containsHostPath(adv.message)) {
        c.add(joinPointer(ptr, 'message'), 'Expected message string without host paths');
      }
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
    checkStringList(data.warnings, '/warnings', c);
  }

  return c.result();
}
