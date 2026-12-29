import { findPrototypePollutionKey } from '../security/safe-io.mjs';

export function escapePointer(segment) {
  return String(segment).replaceAll('~', '~0').replaceAll('/', '~1');
}

export function joinPointer(base, segment) {
  return `${base}/${escapePointer(segment)}`;
}

export function createErrorCollector() {
  const errors = [];
  return {
    errors,
    add(pointer, message) {
      errors.push({ path: pointer || '/', message });
    },
    result() {
      return { ok: errors.length === 0, errors };
    },
  };
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function isSafeRelativePath(value) {
  if (!isNonEmptyString(value)) return false;
  if (value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return false;
  return value.split('/').every((seg) => seg !== '..' && seg !== '');
}

export function isSafeRelativeModelFilename(value) {
  if (!isNonEmptyString(value)) return false;
  if (value.includes('\0') || value.includes('\\') || value.includes(':')) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value.startsWith('/')) return false;
  return value.split('/').every((seg) => seg !== '..' && seg !== '.' && seg !== '');
}

export function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

export function checkNoPollution(data, collector) {
  const polluted = findPrototypePollutionKey(data);
  if (polluted) {
    collector.add(polluted.path, `Forbidden key "${polluted.key}" is not allowed`);
    return false;
  }
  return true;
}

export function checkUnknownKeys(obj, allowedKeys, pointer, collector) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      collector.add(joinPointer(pointer, key), `Unknown property "${key}"`);
    }
  }
}

export function checkNumberRange(value, pointer, collector, { min, max, integer = false } = {}) {
  if (!isFiniteNumber(value)) {
    collector.add(pointer, 'Expected a finite number');
    return false;
  }
  if (integer && !Number.isInteger(value)) {
    collector.add(pointer, 'Expected an integer');
    return false;
  }
  if (min !== undefined && value < min) {
    collector.add(pointer, `Must be >= ${min}`);
    return false;
  }
  if (max !== undefined && value > max) {
    collector.add(pointer, `Must be <= ${max}`);
    return false;
  }
  return true;
}
