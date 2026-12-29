import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

export const MAX_JSON_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_BUFFER_BYTES = 16 * 1024 * 1024;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Custom error carrying a CLI exit code.
 */
export class Pilot2DError extends Error {
  constructor(message, exitCode = 2, code = 'RUNTIME_ERROR') {
    super(message);
    this.name = 'Pilot2DError';
    this.exitCode = exitCode;
    this.code = code;
  }
}

/**
 * Escape text for safe insertion into HTML/XML/SVG text nodes and attributes.
 */
export function escapeMarkup(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Reject NUL bytes in any filesystem path input.
 */
export function assertNoNullByte(inputPath, label = 'path') {
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    throw new Pilot2DError(`Invalid ${label}: expected non-empty string`, 2, 'INVALID_PATH');
  }
  if (inputPath.includes('\0')) {
    throw new Pilot2DError(`Invalid ${label}: contains NUL byte`, 2, 'INVALID_PATH');
  }
}

/**
 * Resolve a relative reference strictly inside baseDir, blocking `..`, NUL bytes,
 * absolute overrides, dangling symlinks, and symlink escapes outside baseDir.
 * Pass `rejectSymlinkLeaf: true` for output targets to refuse writing through any symlink leaf.
 */
export function resolveContainedPath(
  baseDir,
  untrustedRelPath,
  { mustExist = false, rejectSymlinkLeaf = false } = {},
) {
  assertNoNullByte(baseDir, 'baseDir');
  assertNoNullByte(untrustedRelPath, 'reference path');

  if (path.isAbsolute(untrustedRelPath)) {
    throw new Pilot2DError(
      `Path containment violation: absolute path "${untrustedRelPath}" is not allowed`,
      2,
      'PATH_TRAVERSAL',
    );
  }
  // Reject Windows drive-letter or backslash traversal segments too
  if (/^[a-zA-Z]:/.test(untrustedRelPath) || untrustedRelPath.includes('\\')) {
    throw new Pilot2DError(
      `Path containment violation: disallowed path syntax "${untrustedRelPath}"`,
      2,
      'PATH_TRAVERSAL',
    );
  }

  const normalizedSegments = untrustedRelPath.split('/');
  if (normalizedSegments.some((seg) => seg === '..')) {
    throw new Pilot2DError(
      `Path containment violation: parent traversal in "${untrustedRelPath}"`,
      2,
      'PATH_TRAVERSAL',
    );
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, untrustedRelPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Pilot2DError(
      `Path containment violation: "${untrustedRelPath}" escapes root directory`,
      2,
      'PATH_TRAVERSAL',
    );
  }

  // Resolve realBase when baseDir exists
  let realBase = resolvedBase;
  let baseExists = false;
  try {
    fs.lstatSync(resolvedBase);
    realBase = fs.realpathSync(resolvedBase);
    baseExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Pilot2DError(
        `Path containment violation: cannot inspect root directory "${baseDir}": ${err.message}`,
        2,
        'SYMLINK_ESCAPE',
      );
    }
  }

  // Walk every relative segment with lstatSync so dangling & escaping symlinks are always caught
  const relSegments = rel.length > 0 ? rel.split(path.sep).filter((s) => s.length > 0) : [];
  let cursor = resolvedBase;
  let leafExists = relSegments.length === 0 && baseExists;
  let leafRealPath = baseExists ? realBase : null;

  for (let i = 0; i < relSegments.length; i += 1) {
    const isLeaf = i === relSegments.length - 1;
    cursor = path.join(cursor, relSegments[i]);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (mustExist) {
          throw new Pilot2DError(`File not found: "${untrustedRelPath}"`, 2, 'ENOENT');
        }
        leafExists = false;
        break;
      }
      throw new Pilot2DError(
        `Path containment violation: cannot inspect "${untrustedRelPath}": ${err.message}`,
        2,
        'SYMLINK_ESCAPE',
      );
    }

    if (stat.isSymbolicLink()) {
      if (isLeaf && rejectSymlinkLeaf) {
        throw new Pilot2DError(
          `Path containment violation: refusing to write through symlink "${untrustedRelPath}"`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      let realCursor;
      try {
        realCursor = fs.realpathSync(cursor);
      } catch {
        throw new Pilot2DError(
          `Path containment violation: dangling symlink "${untrustedRelPath}" is not allowed`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      const realRel = path.relative(realBase, realCursor);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Pilot2DError(
          `Path containment violation: symlink "${untrustedRelPath}" escapes root directory`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (isLeaf) {
        leafExists = true;
        leafRealPath = realCursor;
      }
    } else if (isLeaf) {
      const realCursor = fs.realpathSync(cursor);
      const realRel = path.relative(realBase, realCursor);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Pilot2DError(
          `Path containment violation: "${untrustedRelPath}" escapes root directory`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      leafExists = true;
      leafRealPath = realCursor;
    }
  }

  if (mustExist && !leafExists) {
    throw new Pilot2DError(`File not found: "${untrustedRelPath}"`, 2, 'ENOENT');
  }

  return leafExists && leafRealPath ? leafRealPath : resolvedTarget;
}

/**
 * Safely write a file strictly inside baseDir, rejecting traversal, dangling/escaping
 * ancestor symlinks, and any symlink leaf overwrite.
 */
export function writeFileContained(baseDir, untrustedRelPath, data, encoding) {
  const safePath = resolveContainedPath(baseDir, untrustedRelPath, {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  ensureDir(path.dirname(safePath));
  if (encoding !== undefined) {
    fs.writeFileSync(safePath, data, encoding);
  } else {
    fs.writeFileSync(safePath, data);
  }
  return safePath;
}

/**
 * Recursively check parsed JSON for prototype pollution keys (`__proto__`, `constructor`, `prototype`).
 * Also checks raw JSON text for `"__proto__"` because JSON.parse creates own enumerable `__proto__`
 * properties that `Object.keys` sees in Node, and checks nested arrays/objects.
 */
export function findPrototypePollutionKey(value, pointer = '') {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findPrototypePollutionKey(value[i], `${pointer}/${i}`);
      if (found) return found;
    }
    return null;
  }
  const ownKeys = Object.getOwnPropertyNames(value);
  for (const key of ownKeys) {
    const escapedKey = key.replaceAll('~', '~0').replaceAll('/', '~1');
    const keyPointer = `${pointer}/${escapedKey}`;
    if (FORBIDDEN_KEYS.has(key)) {
      return { path: keyPointer, key };
    }
    const found = findPrototypePollutionKey(value[key], keyPointer);
    if (found) return found;
  }
  return null;
}

/**
 * Parse a JSON string safely with byte cap and prototype pollution detection.
 */
export function parseSafeJson(rawText, sourceLabel = 'JSON') {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_JSON_BYTES) {
    throw new Pilot2DError(
      `${sourceLabel} exceeds maximum allowed size of ${MAX_JSON_BYTES} bytes`,
      1,
      'JSON_TOO_LARGE',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Pilot2DError(`Invalid JSON in ${sourceLabel}: ${err.message}`, 1, 'INVALID_JSON');
  }
  const polluted = findPrototypePollutionKey(parsed);
  if (polluted) {
    const err = new Pilot2DError(
      `Forbidden prototype-pollution key "${polluted.key}" at ${polluted.path}`,
      1,
      'PROTOTYPE_POLLUTION',
    );
    err.validationErrors = [
      { path: polluted.path, message: `Forbidden key "${polluted.key}" is not allowed` },
    ];
    throw err;
  }
  return parsed;
}

/**
 * Safely read and parse a JSON file with size cap and prototype pollution guard.
 */
export function readJsonFileSafe(filePath) {
  assertNoNullByte(filePath, 'JSON file path');
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    throw new Pilot2DError(`Cannot access file "${filePath}": ${err.message}`, 2, 'ENOENT');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular file: "${filePath}"`, 2, 'NOT_FILE');
  }
  if (stat.size > MAX_JSON_BYTES) {
    throw new Pilot2DError(
      `JSON file "${filePath}" (${stat.size} bytes) exceeds ${MAX_JSON_BYTES} byte limit`,
      1,
      'JSON_TOO_LARGE',
    );
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  return parseSafeJson(raw, path.basename(resolved));
}

/**
 * Ensure directory exists cleanly.
 */
export function ensureDir(dirPath) {
  assertNoNullByte(dirPath, 'directory path');
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Sanitize a basename/identifier for safe artifact filenames (no separators or traversal).
 */
export function sanitizeFileStem(name, fallback = 'asset') {
  const cleaned = String(name ?? '')
    .replaceAll(/[^a-zA-Z0-9._-]+/g, '-')
    .replaceAll(/\.{2,}/g, '.')
    .replaceAll(/^[-.]+|[-.]+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback;
}

/**
 * Strictly execute an external binary without shell interpolation.
 */
export function runExecFile(binary, args, options = {}) {
  assertNoNullByte(binary, 'binary');
  if (!Array.isArray(args)) {
    throw new Pilot2DError('runExecFile args must be an array', 2, 'INVALID_ARGS');
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Pilot2DError('runExecFile argument contains invalid value or NUL byte', 2, 'INVALID_ARGS');
    }
  }
  return execFileSync(binary, args, {
    shell: false,
    timeout: options.timeout ?? MAX_COMMAND_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? MAX_COMMAND_BUFFER_BYTES,
    encoding: options.encoding ?? 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    env: options.env ?? process.env,
    cwd: options.cwd,
  });
}

/**
 * Execute an external binary without shell interpolation, returning { status, stdout, stderr, error }
 * without throwing on non-zero exit codes (useful for probing and ffmpeg stderr metrics).
 */
export function spawnFileCapture(binary, args, options = {}) {
  assertNoNullByte(binary, 'binary');
  if (!Array.isArray(args)) {
    throw new Pilot2DError('spawnFileCapture args must be an array', 2, 'INVALID_ARGS');
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Pilot2DError('spawnFileCapture argument contains invalid value or NUL byte', 2, 'INVALID_ARGS');
    }
  }
  return spawnSync(binary, args, {
    shell: false,
    timeout: options.timeout ?? MAX_COMMAND_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? MAX_COMMAND_BUFFER_BYTES,
    encoding: options.encoding ?? 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: options.env ?? process.env,
    cwd: options.cwd,
  });
}

/**
 * Read binary file with optional byte cap.
 */
export function readBinaryFileSafe(filePath, maxBytes = 256 * 1024 * 1024) {
  assertNoNullByte(filePath, 'file path');
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular file: "${filePath}"`, 2, 'NOT_FILE');
  }
  if (stat.size > maxBytes) {
    throw new Pilot2DError(
      `File "${path.basename(resolved)}" exceeds size cap (${stat.size} > ${maxBytes} bytes)`,
      2,
      'FILE_TOO_LARGE',
    );
  }
  return fs.readFileSync(resolved);
}
