import { containsHostPath } from './export.mjs';
import {
  INITIAL_BASELINE_NAME,
  MAX_ACTION_STEPS,
  SCREENSHOT_NAME_RE,
  validateActionRoi,
} from './web-smoke-actions.mjs';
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

export const WEB_SMOKE_REPORT_SCHEMA_URI = 'pilot2d://schemas/web-smoke-report/v1';

export const ALLOWED_WEB_SMOKE_MODES = Object.freeze(['http', 'file']);

const MODE_SET = new Set(ALLOWED_WEB_SMOKE_MODES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'targetDirName',
  'chromeVersion',
  'bootMs',
  'settleMs',
  'canvasFound',
  'canvasSize',
  'webglDrawCalls',
  'loadingOverlayHidden',
  'coopCoep',
  'screenshotFile',
  'nonBlank',
  'luminanceStdDev',
  'luminanceMean',
  'uniqueColorSample',
  'consoleErrors',
  'pageErrors',
  'webglErrors',
  'httpErrors',
  'warnings',
  'actions',
]);

const HTTP_ERROR_KEYS = new Set(['urlPath', 'status', 'reason']);
const ACTIONS_KEYS = new Set([
  'scriptName',
  'stepsTotal',
  'stepsExecuted',
  'durationMs',
  'screenshots',
  'assertions',
  'passed',
  'errorCode',
]);
const ACTION_SCREENSHOT_KEYS = new Set(['name', 'file', 'width', 'height', 'bytes']);
const ACTION_ASSERTION_KEYS = new Set([
  'stepIndex',
  'type',
  'from',
  'to',
  'diffRatio',
  'minDiffRatio',
  'maxDiffRatio',
  'roi',
  'passed',
  'code',
]);
const ACTION_ASSERTION_TYPES = new Set(['screenshot', 'assertDiff']);

function checkStringArray(arr, pointer, c) {
  if (!Array.isArray(arr)) {
    c.add(pointer, 'Expected an array of strings');
    return;
  }
  if (arr.length > 200) {
    c.add(pointer, 'Too many entries (max 200)');
  }
  arr.forEach((item, idx) => {
    const itemPtr = joinPointer(pointer, idx);
    if (typeof item !== 'string') {
      c.add(itemPtr, 'Expected a string');
      return;
    }
    if (containsHostPath(item)) {
      c.add(itemPtr, 'Must not contain host absolute filesystem path');
    }
  });
}

function checkHttpErrors(arr, pointer, c) {
  if (!Array.isArray(arr)) {
    c.add(pointer, 'Expected an array of HTTP error entries');
    return;
  }
  if (arr.length > 200) {
    c.add(pointer, 'Too many HTTP error entries (max 200)');
  }
  arr.forEach((entry, idx) => {
    const ePtr = joinPointer(pointer, idx);
    if (!isPlainObject(entry)) {
      c.add(ePtr, 'Expected an HTTP error object');
      return;
    }
    checkUnknownKeys(entry, HTTP_ERROR_KEYS, ePtr, c);
    if (typeof entry.urlPath !== 'string' || containsHostPath(entry.urlPath)) {
      c.add(joinPointer(ePtr, 'urlPath'), 'Expected string without host absolute path');
    }
    if (entry.status !== null && entry.status !== undefined) {
      checkNumberRange(entry.status, joinPointer(ePtr, 'status'), c, { min: 0, max: 599, integer: true });
    }
    if (entry.reason !== undefined && (typeof entry.reason !== 'string' || containsHostPath(entry.reason))) {
      c.add(joinPointer(ePtr, 'reason'), 'Expected string without host absolute path');
    }
  });
}

function checkActionsSummary(actions, pointer, c) {
  if (!isPlainObject(actions)) {
    c.add(pointer, 'Expected an actions summary object');
    return;
  }
  checkUnknownKeys(actions, ACTIONS_KEYS, pointer, c);
  if (
    !isNonEmptyString(actions.scriptName) ||
    actions.scriptName.includes('/') ||
    actions.scriptName.includes('\\') ||
    CONTROL_CHAR_RE.test(actions.scriptName) ||
    containsHostPath(actions.scriptName)
  ) {
    c.add(joinPointer(pointer, 'scriptName'), 'Expected a safe single-segment basename without host paths');
  }
  const totalOk = checkNumberRange(actions.stepsTotal, joinPointer(pointer, 'stepsTotal'), c, { min: 0, max: MAX_ACTION_STEPS, integer: true });
  const execOk = checkNumberRange(actions.stepsExecuted, joinPointer(pointer, 'stepsExecuted'), c, { min: 0, max: MAX_ACTION_STEPS, integer: true });
  if (totalOk && execOk && actions.stepsExecuted > actions.stepsTotal) {
    c.add(joinPointer(pointer, 'stepsExecuted'), 'Must be <= stepsTotal');
  }
  checkNumberRange(actions.durationMs, joinPointer(pointer, 'durationMs'), c, { min: 0 });
  if (typeof actions.passed !== 'boolean') {
    c.add(joinPointer(pointer, 'passed'), 'Expected boolean');
  }
  if (actions.errorCode !== undefined && actions.errorCode !== null) {
    if (!isNonEmptyString(actions.errorCode) || containsHostPath(actions.errorCode)) {
      c.add(joinPointer(pointer, 'errorCode'), 'Expected non-empty string or null without host paths');
    }
  }

  const shotsPtr = joinPointer(pointer, 'screenshots');
  if (!Array.isArray(actions.screenshots)) {
    c.add(shotsPtr, 'Expected an array of screenshot entries');
  } else {
    if (actions.screenshots.length > MAX_ACTION_STEPS) {
      c.add(shotsPtr, `Too many screenshot entries (max ${MAX_ACTION_STEPS})`);
    }
    actions.screenshots.forEach((shot, idx) => {
      const sPtr = joinPointer(shotsPtr, idx);
      if (!isPlainObject(shot)) {
        c.add(sPtr, 'Expected a screenshot entry object');
        return;
      }
      checkUnknownKeys(shot, ACTION_SCREENSHOT_KEYS, sPtr, c);
      if (
        typeof shot.name !== 'string' ||
        shot.name === INITIAL_BASELINE_NAME ||
        !SCREENSHOT_NAME_RE.test(shot.name) ||
        shot.name.includes('..') ||
        containsHostPath(shot.name)
      ) {
        c.add(joinPointer(sPtr, 'name'), 'Expected a safe screenshot name');
      }
      if (!isSafeRelativePath(shot.file) || containsHostPath(shot.file)) {
        c.add(joinPointer(sPtr, 'file'), 'Expected a safe relative path without host prefix');
      }
      checkNumberRange(shot.width, joinPointer(sPtr, 'width'), c, { min: 0, integer: true });
      checkNumberRange(shot.height, joinPointer(sPtr, 'height'), c, { min: 0, integer: true });
      checkNumberRange(shot.bytes, joinPointer(sPtr, 'bytes'), c, { min: 0, integer: true });
    });
  }

  const assertsPtr = joinPointer(pointer, 'assertions');
  if (!Array.isArray(actions.assertions)) {
    c.add(assertsPtr, 'Expected an array of assertion entries');
  } else {
    if (actions.assertions.length > MAX_ACTION_STEPS) {
      c.add(assertsPtr, `Too many assertion entries (max ${MAX_ACTION_STEPS})`);
    }
    actions.assertions.forEach((entry, idx) => {
      const aPtr = joinPointer(assertsPtr, idx);
      if (!isPlainObject(entry)) {
        c.add(aPtr, 'Expected an assertion entry object');
        return;
      }
      checkUnknownKeys(entry, ACTION_ASSERTION_KEYS, aPtr, c);
      checkNumberRange(entry.stepIndex, joinPointer(aPtr, 'stepIndex'), c, { min: 0, max: MAX_ACTION_STEPS - 1, integer: true });
      if (!ACTION_ASSERTION_TYPES.has(entry.type)) {
        c.add(joinPointer(aPtr, 'type'), 'Expected "screenshot" or "assertDiff"');
      }
      if (
        typeof entry.from !== 'string' ||
        (entry.from !== INITIAL_BASELINE_NAME && (!SCREENSHOT_NAME_RE.test(entry.from) || entry.from.includes('..'))) ||
        containsHostPath(entry.from)
      ) {
        c.add(joinPointer(aPtr, 'from'), 'Expected valid baseline or screenshot name without host paths');
      }
      if (
        typeof entry.to !== 'string' ||
        !SCREENSHOT_NAME_RE.test(entry.to) ||
        entry.to.includes('..') ||
        containsHostPath(entry.to)
      ) {
        c.add(joinPointer(aPtr, 'to'), 'Expected valid screenshot name without host paths');
      }
      if (entry.diffRatio !== null && entry.diffRatio !== undefined) {
        checkNumberRange(entry.diffRatio, joinPointer(aPtr, 'diffRatio'), c, { min: 0, max: 1 });
      }
      let minOk = false;
      let maxOk = false;
      if (entry.minDiffRatio !== undefined && entry.minDiffRatio !== null) {
        minOk = checkNumberRange(entry.minDiffRatio, joinPointer(aPtr, 'minDiffRatio'), c, { min: 0, max: 1 });
      }
      if (entry.maxDiffRatio !== undefined && entry.maxDiffRatio !== null) {
        maxOk = checkNumberRange(entry.maxDiffRatio, joinPointer(aPtr, 'maxDiffRatio'), c, { min: 0, max: 1 });
      }
      if (minOk && maxOk && entry.minDiffRatio > entry.maxDiffRatio) {
        c.add(aPtr, 'minDiffRatio must be <= maxDiffRatio');
      }
      if (entry.roi !== undefined && entry.roi !== null) {
        validateActionRoi(entry.roi, joinPointer(aPtr, 'roi'), c);
      }
      if (typeof entry.passed !== 'boolean') {
        c.add(joinPointer(aPtr, 'passed'), 'Expected boolean');
      }
      if (entry.code !== undefined && entry.code !== null) {
        if (!isNonEmptyString(entry.code) || containsHostPath(entry.code)) {
          c.add(joinPointer(aPtr, 'code'), 'Expected non-empty string or null without host paths');
        }
      }
    });
  }
}

/**
 * Validate a `pilot2d://schemas/web-smoke-report/v1` document.
 * Strictly rejects unknown keys, prototype pollution keys, and host absolute paths.
 */
export function validateWebSmokeReport(data) {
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
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${WEB_SMOKE_REPORT_SCHEMA_URI}"`);
  }
  if (hasSchema && data.$schema !== WEB_SMOKE_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${WEB_SMOKE_REPORT_SCHEMA_URI}"`);
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Expected integer 1');
  }

  if (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt)) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)');
  }
  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  if (data.mode !== undefined && !MODE_SET.has(data.mode)) {
    c.add('/mode', `Expected one of: ${ALLOWED_WEB_SMOKE_MODES.join(', ')}`);
  }
  if (
    !isNonEmptyString(data.targetDirName) ||
    data.targetDirName.includes('/') ||
    data.targetDirName.includes('\\') ||
    CONTROL_CHAR_RE.test(data.targetDirName) ||
    containsHostPath(data.targetDirName)
  ) {
    c.add('/targetDirName', 'Expected a safe single-segment directory basename without host paths');
  }
  if (data.chromeVersion !== null && data.chromeVersion !== undefined) {
    if (typeof data.chromeVersion !== 'string' || containsHostPath(data.chromeVersion)) {
      c.add('/chromeVersion', 'Expected Chrome version string or null without host paths');
    }
  }
  checkNumberRange(data.bootMs, '/bootMs', c, { min: 0 });
  checkNumberRange(data.settleMs, '/settleMs', c, { min: 0, integer: true });
  if (typeof data.canvasFound !== 'boolean') {
    c.add('/canvasFound', 'Expected boolean');
  }
  checkNumberRange(data.webglDrawCalls, '/webglDrawCalls', c, { min: 0, integer: true });
  if (typeof data.loadingOverlayHidden !== 'boolean') {
    c.add('/loadingOverlayHidden', 'Expected boolean');
  }
  if (data.canvasSize !== null && data.canvasSize !== undefined) {
    if (!Array.isArray(data.canvasSize) || data.canvasSize.length !== 2) {
      c.add('/canvasSize', 'Expected [width, height] or null');
    } else {
      checkNumberRange(data.canvasSize[0], '/canvasSize/0', c, { min: 0, integer: true });
      checkNumberRange(data.canvasSize[1], '/canvasSize/1', c, { min: 0, integer: true });
    }
  }
  if (typeof data.coopCoep !== 'boolean') {
    c.add('/coopCoep', 'Expected boolean');
  }
  if (data.screenshotFile !== null && data.screenshotFile !== undefined) {
    if (!isSafeRelativePath(data.screenshotFile) || containsHostPath(data.screenshotFile)) {
      c.add('/screenshotFile', 'Expected a safe relative path without host prefix');
    }
  }
  if (typeof data.nonBlank !== 'boolean') {
    c.add('/nonBlank', 'Expected boolean');
  }
  checkNumberRange(data.luminanceStdDev, '/luminanceStdDev', c, { min: 0 });
  checkNumberRange(data.luminanceMean, '/luminanceMean', c, { min: 0, max: 255 });
  checkNumberRange(data.uniqueColorSample, '/uniqueColorSample', c, { min: 0, integer: true });

  checkStringArray(data.consoleErrors, '/consoleErrors', c);
  checkStringArray(data.pageErrors, '/pageErrors', c);
  checkStringArray(data.webglErrors, '/webglErrors', c);
  checkHttpErrors(data.httpErrors, '/httpErrors', c);

  if (data.warnings !== undefined) {
    checkStringArray(data.warnings, '/warnings', c);
  }
  if (data.actions !== undefined) {
    checkActionsSummary(data.actions, '/actions', c);
  }

  return c.result();
}
