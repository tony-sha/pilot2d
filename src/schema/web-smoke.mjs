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
]);

const HTTP_ERROR_KEYS = new Set(['urlPath', 'status', 'reason']);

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

  return c.result();
}
