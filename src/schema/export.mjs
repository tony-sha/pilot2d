import { Pilot2DError } from '../security/safe-io.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isSafeRelativePath,
  isSha256Hex,
  joinPointer,
} from './validator.mjs';

export const EXPORT_REPORT_SCHEMA_URI = 'pilot2d://schemas/export-report/v1';

export const ALLOWED_EXPORT_TARGETS = Object.freeze([
  'web',
  'macos',
  'windows',
  'ios',
  'android',
]);

export const ALLOWED_EXPORT_MODES = Object.freeze(['release', 'debug']);
export const ALLOWED_ANDROID_FORMATS = Object.freeze(['apk', 'aab']);
export const ALLOWED_TARGET_STATUSES = Object.freeze(['passed', 'failed', 'skipped']);
export const ALLOWED_SIGN_MODES = Object.freeze([
  'adhoc',
  'developer-id',
  'debug',
  'release',
  'unsigned',
  'simulator-unsigned',
  'none',
]);
export const ALLOWED_ARTIFACT_TYPES = Object.freeze([
  'web-bundle',
  'macos-app-zip',
  'windows-exe-zip',
  'ios-xcodeproj',
  'ios-sim-app',
  'ios-device-xcodeproj',
  'android-apk',
  'android-aab',
]);

export const ALLOWED_WEB_THEMES = Object.freeze(['default', 'minimal', 'noir']);
export const ALLOWED_WEB_AUDIT_THEMES = Object.freeze(['default', 'minimal', 'noir', 'custom']);

const WEB_AUDIT_THEME_SET = new Set(ALLOWED_WEB_AUDIT_THEMES);

const TARGET_SET = new Set(ALLOWED_EXPORT_TARGETS);
const MODE_SET = new Set(ALLOWED_EXPORT_MODES);
const STATUS_SET = new Set(ALLOWED_TARGET_STATUSES);
const SIGN_MODE_SET = new Set(ALLOWED_SIGN_MODES);
const ARTIFACT_TYPE_SET = new Set(ALLOWED_ARTIFACT_TYPES);

// Linear O(n) validation regexes (no nested quantifiers / catastrophic backtracking)
const APP_ID_RE = /^[A-Za-z](?:[A-Za-z0-9_-]{0,30}[A-Za-z0-9_])?(\.[A-Za-z](?:[A-Za-z0-9_-]{0,30}[A-Za-z0-9_])?){1,7}$/;
const APP_VERSION_RE = /^[0-9]{1,4}(\.[0-9]{1,4}){1,3}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const MAC_HOME_SEGMENT = '/' + 'users/';
const LINUX_HOME_SEGMENT = '/' + 'home/';
const WIN_ABS_PATH_RE = /[A-Za-z]:\\/;
const PRIVATE_VAR_SEGMENT = '/' + 'private/var/folders/';
const VAR_FOLDERS_SEGMENT = '/' + 'var/folders/';

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'projectSlug',
  'appName',
  'appId',
  'version',
  'mode',
  'godotVersion',
  'templatesVersion',
  'createdAt',
  'durationMs',
  'ok',
  'targets',
  'warnings',
  'errors',
  'notes',
]);

const TARGET_KEYS = new Set([
  'target',
  'status',
  'artifactType',
  'artifactPath',
  'sha256',
  'sizeBytes',
  'durationMs',
  'signed',
  'signMode',
  'files',
  'verification',
  'webAudit',
  'singleHtmlFile',
  'singleHtmlBytes',
  'warnings',
  'errors',
  'notes',
]);

const FILE_ENTRY_KEYS = new Set(['path', 'sizeBytes', 'sha256']);

const WEB_AUDIT_KEYS = new Set([
  'rawTransferBytes',
  'gzipEstimateBytes',
  'maxGzipBytes',
  'overBudget',
  'pckFormatVersion',
  'pckFileCount',
  'topPckAssets',
  'webTheme',
]);

const TOP_PCK_ASSET_KEYS = new Set(['path', 'sizeBytes']);

function isSafeResPath(value) {
  if (typeof value !== 'string' || !value.startsWith('res://')) return false;
  if (value.includes('\0') || value.includes('\\') || CONTROL_CHAR_RE.test(value)) return false;
  if (containsHostPath(value)) return false;
  const rel = value.slice('res://'.length);
  if (rel.length === 0 || rel.startsWith('/')) return false;
  return rel.split('/').every((seg) => seg !== '..' && seg !== '');
}

function checkWebAudit(audit, pointer, c) {
  if (!isPlainObject(audit)) {
    c.add(pointer, 'Expected plain object');
    return;
  }
  checkUnknownKeys(audit, WEB_AUDIT_KEYS, pointer, c);
  checkNumberRange(audit.rawTransferBytes, joinPointer(pointer, 'rawTransferBytes'), c, { min: 0, integer: true });
  checkNumberRange(audit.gzipEstimateBytes, joinPointer(pointer, 'gzipEstimateBytes'), c, { min: 0, integer: true });
  checkNumberRange(audit.maxGzipBytes, joinPointer(pointer, 'maxGzipBytes'), c, { min: 0, integer: true });
  if (typeof audit.overBudget !== 'boolean') {
    c.add(joinPointer(pointer, 'overBudget'), 'Expected boolean');
  }
  if (audit.pckFormatVersion !== null && audit.pckFormatVersion !== undefined) {
    checkNumberRange(audit.pckFormatVersion, joinPointer(pointer, 'pckFormatVersion'), c, { min: 2, max: 4, integer: true });
  }
  checkNumberRange(audit.pckFileCount, joinPointer(pointer, 'pckFileCount'), c, { min: 0, max: 200_000, integer: true });
  if (!Array.isArray(audit.topPckAssets)) {
    c.add(joinPointer(pointer, 'topPckAssets'), 'Expected an array');
  } else {
    if (audit.topPckAssets.length > 10) {
      c.add(joinPointer(pointer, 'topPckAssets'), 'Must contain at most 10 entries');
    }
    audit.topPckAssets.forEach((item, idx) => {
      const aPtr = joinPointer(joinPointer(pointer, 'topPckAssets'), idx);
      if (!isPlainObject(item)) {
        c.add(aPtr, 'Expected object');
        return;
      }
      checkUnknownKeys(item, TOP_PCK_ASSET_KEYS, aPtr, c);
      if (!isSafeResPath(item.path)) {
        c.add(joinPointer(aPtr, 'path'), 'Expected a safe relative res:// asset path');
      }
      checkNumberRange(item.sizeBytes, joinPointer(aPtr, 'sizeBytes'), c, { min: 0, integer: true });
    });
  }
  if (audit.webTheme !== undefined && !WEB_AUDIT_THEME_SET.has(audit.webTheme)) {
    c.add(joinPointer(pointer, 'webTheme'), `Expected one of: ${ALLOWED_WEB_AUDIT_THEMES.join(', ')}`);
  }
}

/**
 * Returns true if a string appears to contain a host absolute filesystem path.
 */
export function containsHostPath(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  const lower = value.toLowerCase();
  if (lower.includes(MAC_HOME_SEGMENT)) return true;
  if (lower.includes(LINUX_HOME_SEGMENT)) return true;
  if (lower.includes(PRIVATE_VAR_SEGMENT)) return true;
  if (lower.includes(VAR_FOLDERS_SEGMENT)) return true;
  if (WIN_ABS_PATH_RE.test(value)) return true;
  return false;
}

/**
 * Validate a reverse-DNS app identifier (e.g. `com.example.game`).
 * Throws Pilot2DError(exitCode=2) on invalid input.
 */
export function validateAppId(id) {
  if (typeof id !== 'string' || !APP_ID_RE.test(id)) {
    throw new Pilot2DError(
      `Invalid --app-id "${String(id ?? '')}". Expected reverse-DNS format (e.g. com.example.game)`,
      2,
      'INVALID_APP_ID',
    );
  }
  return id;
}

/**
 * Validate a numeric dotted version string (e.g. `1.0.0`).
 * Throws Pilot2DError(exitCode=2) on invalid input.
 */
export function validateAppVersion(ver) {
  if (typeof ver !== 'string' || !APP_VERSION_RE.test(ver)) {
    throw new Pilot2DError(
      `Invalid --version "${String(ver ?? '')}". Expected dotted numeric version (e.g. 1.0.0)`,
      2,
      'INVALID_APP_VERSION',
    );
  }
  return ver;
}

function checkStringArray(arr, pointer, c, { forbidHostPaths = false } = {}) {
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
    if (forbidHostPaths && containsHostPath(item)) {
      c.add(itemPtr, 'Must not contain host absolute filesystem path');
    }
  });
}

function checkVerificationValue(val, pointer, c, depth = 0) {
  if (depth > 4) {
    c.add(pointer, 'Verification nesting depth exceeded');
    return;
  }
  if (val === null || typeof val === 'boolean' || isFiniteNumber(val)) {
    return;
  }
  if (typeof val === 'string') {
    if (containsHostPath(val)) {
      c.add(pointer, 'Must not contain host absolute filesystem path');
    }
    return;
  }
  if (Array.isArray(val)) {
    if (val.length > 100) {
      c.add(pointer, 'Verification array too large (max 100)');
      return;
    }
    val.forEach((item, idx) => {
      checkVerificationValue(item, joinPointer(pointer, idx), c, depth + 1);
    });
    return;
  }
  if (isPlainObject(val)) {
    const keys = Object.keys(val);
    if (keys.length > 64) {
      c.add(pointer, 'Verification object has too many keys (max 64)');
      return;
    }
    for (const k of keys) {
      checkVerificationValue(val[k], joinPointer(pointer, k), c, depth + 1);
    }
    return;
  }
  c.add(pointer, 'Invalid verification value type');
}

function checkFileEntries(files, pointer, c) {
  if (!Array.isArray(files)) {
    c.add(pointer, 'Expected an array of file entries');
    return;
  }
  if (files.length > 256) {
    c.add(pointer, 'Too many file entries (max 256)');
  }
  files.forEach((entry, idx) => {
    const ePtr = joinPointer(pointer, idx);
    if (!isPlainObject(entry)) {
      c.add(ePtr, 'Expected a file entry object');
      return;
    }
    checkUnknownKeys(entry, FILE_ENTRY_KEYS, ePtr, c);
    if (!isSafeRelativePath(entry.path) || containsHostPath(entry.path)) {
      c.add(joinPointer(ePtr, 'path'), 'Expected a safe relative path with no host prefix');
    }
    checkNumberRange(entry.sizeBytes, joinPointer(ePtr, 'sizeBytes'), c, { min: 0, integer: true });
    if (entry.sha256 !== undefined && entry.sha256 !== null && !isSha256Hex(entry.sha256)) {
      c.add(joinPointer(ePtr, 'sha256'), 'Expected 64-char hex SHA-256 or null');
    }
  });
}

function checkTargetEntry(entry, idx, c) {
  const ptr = joinPointer('/targets', idx);
  if (!isPlainObject(entry)) {
    c.add(ptr, 'Expected target result object');
    return;
  }
  checkUnknownKeys(entry, TARGET_KEYS, ptr, c);

  if (!TARGET_SET.has(entry.target)) {
    c.add(joinPointer(ptr, 'target'), `Expected one of: ${ALLOWED_EXPORT_TARGETS.join(', ')}`);
  }
  if (!STATUS_SET.has(entry.status)) {
    c.add(joinPointer(ptr, 'status'), `Expected one of: ${ALLOWED_TARGET_STATUSES.join(', ')}`);
  }
  if (entry.artifactType !== null && entry.artifactType !== undefined && !ARTIFACT_TYPE_SET.has(entry.artifactType)) {
    c.add(
      joinPointer(ptr, 'artifactType'),
      `Expected one of: ${ALLOWED_ARTIFACT_TYPES.join(', ')} or null`,
    );
  }
  if (entry.artifactPath !== null && entry.artifactPath !== undefined) {
    if (!isSafeRelativePath(entry.artifactPath) || containsHostPath(entry.artifactPath)) {
      c.add(
        joinPointer(ptr, 'artifactPath'),
        'Expected a safe relative path without host prefix or traversal',
      );
    }
  }
  if (entry.sha256 !== null && entry.sha256 !== undefined && !isSha256Hex(entry.sha256)) {
    c.add(joinPointer(ptr, 'sha256'), 'Expected 64-char hex SHA-256 or null');
  }
  if (entry.sizeBytes !== null && entry.sizeBytes !== undefined) {
    checkNumberRange(entry.sizeBytes, joinPointer(ptr, 'sizeBytes'), c, { min: 0, integer: true });
  }
  checkNumberRange(entry.durationMs, joinPointer(ptr, 'durationMs'), c, { min: 0 });

  if (entry.signed !== undefined && typeof entry.signed !== 'boolean') {
    c.add(joinPointer(ptr, 'signed'), 'Expected boolean');
  }
  if (entry.signMode !== undefined && !SIGN_MODE_SET.has(entry.signMode)) {
    c.add(joinPointer(ptr, 'signMode'), `Expected one of: ${ALLOWED_SIGN_MODES.join(', ')}`);
  }
  if (entry.files !== undefined) {
    checkFileEntries(entry.files, joinPointer(ptr, 'files'), c);
  }
  if (entry.verification !== undefined) {
    if (!isPlainObject(entry.verification)) {
      c.add(joinPointer(ptr, 'verification'), 'Expected plain object');
    } else {
      checkVerificationValue(entry.verification, joinPointer(ptr, 'verification'), c);
    }
  }
  if (entry.webAudit !== undefined) {
    checkWebAudit(entry.webAudit, joinPointer(ptr, 'webAudit'), c);
  }
  if (entry.singleHtmlFile !== undefined && entry.singleHtmlFile !== null) {
    if (!isSafeRelativePath(entry.singleHtmlFile) || containsHostPath(entry.singleHtmlFile)) {
      c.add(
        joinPointer(ptr, 'singleHtmlFile'),
        'Expected a safe relative path without host prefix or traversal',
      );
    }
  }
  if (entry.singleHtmlBytes !== undefined && entry.singleHtmlBytes !== null) {
    checkNumberRange(entry.singleHtmlBytes, joinPointer(ptr, 'singleHtmlBytes'), c, { min: 0, integer: true });
  }
  if (entry.warnings !== undefined) {
    checkStringArray(entry.warnings, joinPointer(ptr, 'warnings'), c, { forbidHostPaths: true });
  }
  if (entry.errors !== undefined) {
    checkStringArray(entry.errors, joinPointer(ptr, 'errors'), c, { forbidHostPaths: true });
  }
  if (entry.notes !== undefined) {
    checkStringArray(entry.notes, joinPointer(ptr, 'notes'), c, { forbidHostPaths: true });
  }
}

/**
 * Validate a `pilot2d://schemas/export-report/v1` document.
 * Strictly rejects unknown keys, prototype pollution keys, and host absolute paths.
 */
export function validateExportReport(data) {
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
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${EXPORT_REPORT_SCHEMA_URI}"`);
  }
  if (hasSchema && data.$schema !== EXPORT_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${EXPORT_REPORT_SCHEMA_URI}"`);
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Expected integer 1');
  }

  if (typeof data.projectSlug !== 'string' || !SLUG_RE.test(data.projectSlug)) {
    c.add('/projectSlug', 'Expected a safe slug string');
  }
  if (!isNonEmptyString(data.appName) || CONTROL_CHAR_RE.test(data.appName) || containsHostPath(data.appName)) {
    c.add('/appName', 'Expected a non-empty app name without control characters or host paths');
  }
  if (typeof data.appId !== 'string' || !APP_ID_RE.test(data.appId)) {
    c.add('/appId', 'Expected reverse-DNS app identifier (e.g. com.example.game)');
  }
  if (typeof data.version !== 'string' || !APP_VERSION_RE.test(data.version)) {
    c.add('/version', 'Expected dotted numeric version (e.g. 1.0.0)');
  }
  if (!MODE_SET.has(data.mode)) {
    c.add('/mode', `Expected one of: ${ALLOWED_EXPORT_MODES.join(', ')}`);
  }
  if (!isNonEmptyString(data.godotVersion) || containsHostPath(data.godotVersion)) {
    c.add('/godotVersion', 'Expected non-empty Godot version string without host paths');
  }
  if (!isNonEmptyString(data.templatesVersion) || containsHostPath(data.templatesVersion)) {
    c.add('/templatesVersion', 'Expected non-empty templates version string without host paths');
  }
  if (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt)) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)');
  }
  checkNumberRange(data.durationMs, '/durationMs', c, { min: 0 });
  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }

  if (!Array.isArray(data.targets) || data.targets.length === 0) {
    c.add('/targets', 'Expected a non-empty array of target results');
  } else {
    const seen = new Set();
    data.targets.forEach((entry, idx) => {
      checkTargetEntry(entry, idx, c);
      if (isPlainObject(entry) && typeof entry.target === 'string') {
        if (seen.has(entry.target)) {
          c.add(joinPointer('/targets', `${idx}/target`), `Duplicate target "${entry.target}"`);
        }
        seen.add(entry.target);
      }
    });
  }

  if (data.warnings !== undefined) {
    checkStringArray(data.warnings, '/warnings', c, { forbidHostPaths: true });
  }
  if (data.errors !== undefined) {
    checkStringArray(data.errors, '/errors', c, { forbidHostPaths: true });
  }
  if (data.notes !== undefined) {
    checkStringArray(data.notes, '/notes', c, { forbidHostPaths: true });
  }

  return c.result();
}
