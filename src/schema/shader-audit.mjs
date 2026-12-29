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

export const SHADER_AUDIT_REPORT_SCHEMA_URI = 'pilot2d://schemas/shader-audit-report/v1';

export const ALLOWED_SHADER_AUDIT_MODES = Object.freeze(['file', 'project']);
export const ALLOWED_SHADER_FINDING_SEVERITIES = Object.freeze(['error', 'warning']);

const MODE_SET = new Set(ALLOWED_SHADER_AUDIT_MODES);
const SEVERITY_SET = new Set(ALLOWED_SHADER_FINDING_SEVERITIES);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'createdAt',
  'ok',
  'mode',
  'targetName',
  'limits',
  'summary',
  'shaders',
  'findings',
  'warnings',
]);

const LIMITS_KEYS = new Set(['maxScreenTexturePasses', 'maxTextureTaps']);

const SUMMARY_KEYS = new Set([
  'filesAudited',
  'screenTexturePasses',
  'totalTextureTaps',
  'maxShaderTextureTaps',
  'errorCount',
  'warningCount',
]);

const SHADER_ENTRY_KEYS = new Set([
  'file',
  'screenTexture',
  'estimatedTextureTaps',
  'errorCount',
  'warningCount',
]);

const FINDING_KEYS = new Set([
  'code',
  'severity',
  'file',
  'line',
  'col',
  'message',
]);

export function validateShaderAuditReport(data) {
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
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${SHADER_AUDIT_REPORT_SCHEMA_URI}"`);
  }
  if (hasSchema && data.$schema !== SHADER_AUDIT_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${SHADER_AUDIT_REPORT_SCHEMA_URI}"`);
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
    c.add('/mode', `Expected one of: ${ALLOWED_SHADER_AUDIT_MODES.join(', ')}`);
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

  if (!isPlainObject(data.limits)) {
    c.add('/limits', 'Expected object');
  } else {
    checkUnknownKeys(data.limits, LIMITS_KEYS, '/limits', c);
    checkNumberRange(data.limits.maxScreenTexturePasses, '/limits/maxScreenTexturePasses', c, {
      min: 0,
      max: 1000,
      integer: true,
    });
    checkNumberRange(data.limits.maxTextureTaps, '/limits/maxTextureTaps', c, {
      min: 0,
      max: 10000,
      integer: true,
    });
  }

  if (!isPlainObject(data.summary)) {
    c.add('/summary', 'Expected object');
  } else {
    checkUnknownKeys(data.summary, SUMMARY_KEYS, '/summary', c);
    checkNumberRange(data.summary.filesAudited, '/summary/filesAudited', c, {
      min: 0,
      max: 500,
      integer: true,
    });
    checkNumberRange(data.summary.screenTexturePasses, '/summary/screenTexturePasses', c, {
      min: 0,
      max: 500,
      integer: true,
    });
    checkNumberRange(data.summary.totalTextureTaps, '/summary/totalTextureTaps', c, {
      min: 0,
      integer: true,
    });
    checkNumberRange(data.summary.maxShaderTextureTaps, '/summary/maxShaderTextureTaps', c, {
      min: 0,
      integer: true,
    });
    checkNumberRange(data.summary.errorCount, '/summary/errorCount', c, {
      min: 0,
      integer: true,
    });
    checkNumberRange(data.summary.warningCount, '/summary/warningCount', c, {
      min: 0,
      integer: true,
    });
  }

  if (!Array.isArray(data.shaders) || data.shaders.length > 500) {
    c.add('/shaders', 'Expected array of at most 500 shader entries');
  } else {
    data.shaders.forEach((entry, idx) => {
      const ptr = joinPointer('/shaders', idx);
      if (!isPlainObject(entry)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(entry, SHADER_ENTRY_KEYS, ptr, c);
      if (!isSafeRelativePath(entry.file) || containsHostPath(entry.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative POSIX path without host paths');
      }
      if (typeof entry.screenTexture !== 'boolean') {
        c.add(joinPointer(ptr, 'screenTexture'), 'Expected boolean');
      }
      checkNumberRange(entry.estimatedTextureTaps, joinPointer(ptr, 'estimatedTextureTaps'), c, {
        min: 0,
        integer: true,
      });
      checkNumberRange(entry.errorCount, joinPointer(ptr, 'errorCount'), c, { min: 0, integer: true });
      checkNumberRange(entry.warningCount, joinPointer(ptr, 'warningCount'), c, { min: 0, integer: true });
    });
  }

  if (!Array.isArray(data.findings) || data.findings.length > 2000) {
    c.add('/findings', 'Expected array of at most 2000 findings');
  } else {
    data.findings.forEach((f, idx) => {
      const ptr = joinPointer('/findings', idx);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(f, FINDING_KEYS, ptr, c);
      if (!isNonEmptyString(f.code) || containsHostPath(f.code)) {
        c.add(joinPointer(ptr, 'code'), 'Expected non-empty code string without host paths');
      }
      if (!SEVERITY_SET.has(f.severity)) {
        c.add(joinPointer(ptr, 'severity'), `Expected one of: ${ALLOWED_SHADER_FINDING_SEVERITIES.join(', ')}`);
      }
      if (!isSafeRelativePath(f.file) || containsHostPath(f.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative POSIX path without host paths');
      }
      checkNumberRange(f.line, joinPointer(ptr, 'line'), c, { min: 0, integer: true });
      checkNumberRange(f.col, joinPointer(ptr, 'col'), c, { min: 0, integer: true });
      if (!isNonEmptyString(f.message) || containsHostPath(f.message)) {
        c.add(joinPointer(ptr, 'message'), 'Expected message string without host paths');
      }
    });
  }

  if (data.warnings !== undefined) {
    if (!Array.isArray(data.warnings) || data.warnings.length > 200) {
      c.add('/warnings', 'Expected array of at most 200 warning strings');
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
