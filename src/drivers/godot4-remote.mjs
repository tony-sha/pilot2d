import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  assertNoNullByte,
  ensureDir,
  parseSafeJson,
  Pilot2DError,
  resolveContainedPath,
  runExecFile,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  checkRemoteGpuBusy,
  DEFAULT_REMOTE_BUSY_PROCS,
  encodePowerShellUtf16LE,
  SSH_KEEPALIVE_ARGS,
  validateBusyProcPattern,
  validateSshHost,
  validateWindowsPath,
} from '../asset/comfyui-remote.mjs';
import { evaluateRun } from '../gate/evaluate.mjs';
import { composeReport } from '../visual/contact-sheet.mjs';
import { lintDeAi } from '../lint/de-ai.mjs';
import {
  buildOverrideCfgContent,
  buildPreflightGdScript,
  classifyGodotStderrErrors,
  mergeSessionTelemetry,
  parsePreflightDiagnostics,
  partitionReplaySessions,
  resolveWarmupFrames,
} from './godot4-common.mjs';

export const DEFAULT_REMOTE_WORK_ROOT = 'D:\\Pilot2DWork';
export const DEFAULT_REMOTE_GODOT_DIR = 'D:\\DevTools\\Godot';
export const ALLOWED_SYNC_MODES = Object.freeze(['delta', 'full']);
export const ALLOWED_REMOTE_RENDERING_DRIVERS = Object.freeze(['auto', 'vulkan', 'd3d12', 'opengl3']);
export const DEFAULT_REMOTE_VERIFY_BUSY_PROCS = Object.freeze([
  ...new Set([...DEFAULT_REMOTE_BUSY_PROCS, 'Godot*']),
]);

export const MAX_SYNC_FILES = 20_000;
export const MAX_SYNC_FILE_BYTES = 256 * 1024 * 1024; // 256 MiB
export const MAX_PULL_FILES = 256;
export const MAX_PULL_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_PULL_ARCHIVE_BYTES = 256 * 1024 * 1024; // 256 MiB
export const MAX_TAR_HEADERS = 1024;
export const ALLOWED_PULL_EXTENSIONS = Object.freeze(['.png', '.json', '.log', '.txt']);

export const DEFAULT_EXCLUDED_SEGMENTS = Object.freeze([
  '.git',
  '.godot',
  'node_modules',
  '.ds_store',
  'thumbs.db',
  '.pilot2d-run',
]);

const SYNC_EXCLUDE_NAMES_LOWER = new Set(DEFAULT_EXCLUDED_SEGMENTS);

export const PROTECTED_REMOTE_ROOT_SEGMENTS_LOWER = new Set([
  '.godot',
  '.pilot2d-run',
  '.git',
  'node_modules',
]);

const ASSET_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.svg', '.bmp', '.tga', '.exr',
  '.wav', '.ogg', '.mp3',
  '.glb', '.gltf', '.obj', '.fbx',
  '.ttf', '.otf', '.fnt',
  '.tres', '.res', '.gdshader', '.import',
]);

const PULL_EXT_SET = new Set(ALLOWED_PULL_EXTENSIONS);
const SAFE_WIN_PATH_RE = /^[A-Za-z]:\\[A-Za-z0-9._ ()\\-]*$/;
const HOST_HOME_PREFIX = '/Use' + 'rs/';

/**
 * Quote a single argument for Windows CommandLineToArgvW (single-pass backslash escaping).
 */
export function quoteWinArg(arg) {
  if (arg === null || arg === undefined || String(arg).length === 0) return '""';
  const str = String(arg);
  const escaped = str
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Encode a validated string into a PowerShell Base64 UTF-8 expression,
 * making the PowerShell transport layer immune to quoting/encoding bypasses.
 */
function psBase64StringExpr(value) {
  const b64 = Buffer.from(String(value), 'utf8').toString('base64');
  return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`;
}

/**
 * Validate sync mode (`delta` or `full`).
 */
export function validateSyncMode(mode = 'delta') {
  if (typeof mode !== 'string' || !ALLOWED_SYNC_MODES.includes(mode)) {
    throw new Pilot2DError(
      `Invalid --sync-mode "${mode}". Expected: ${ALLOWED_SYNC_MODES.join(' or ')}`,
      2,
      'INVALID_SYNC_MODE',
    );
  }
  return mode;
}

/**
 * Validate remote rendering driver (`auto`, `vulkan`, `d3d12`, `opengl3`).
 */
export function validateRemoteRenderingDriver(driver = 'auto') {
  if (typeof driver !== 'string' || !ALLOWED_REMOTE_RENDERING_DRIVERS.includes(driver)) {
    throw new Pilot2DError(
      `Invalid --remote-rendering-driver "${driver}". Expected: ${ALLOWED_REMOTE_RENDERING_DRIVERS.join(', ')}`,
      2,
      'INVALID_RENDERING_DRIVER',
    );
  }
  return driver;
}

/**
 * Validate a drive-anchored printable-ASCII Windows directory path using shared validateWindowsPath.
 * Rejects all non-ASCII characters (including Unicode curly quotes and dashes), traversal, and metacharacters.
 */
export function validateRemoteWindowsDir(winPath, label = '--remote-dir') {
  const safe = validateWindowsPath(winPath);
  if (safe !== safe.trim()) {
    throw new Pilot2DError(
      `Invalid ${label} "${winPath}": leading/trailing whitespace is not allowed`,
      2,
      'INVALID_WINDOWS_PATH',
    );
  }
  if (!SAFE_WIN_PATH_RE.test(safe) || safe.slice(3).startsWith('\\') || safe.slice(3).includes('\\\\')) {
    throw new Pilot2DError(
      `Invalid ${label} "${winPath}": expected strict printable-ASCII drive-anchored Windows path (e.g. D:\\Pilot2DWork\\project)`,
      2,
      'INVALID_WINDOWS_PATH',
    );
  }
  const segments = safe.slice(3).split('\\').filter((s) => s.length > 0);
  if (segments.some((s) => s === '.' || s === '..' || s.trim().length === 0)) {
    throw new Pilot2DError(
      `Invalid ${label} "${winPath}": ".", "..", and whitespace-only path segments are not allowed`,
      2,
      'INVALID_WINDOWS_PATH',
    );
  }
  return safe;
}

/**
 * Validate a drive-anchored printable-ASCII Windows Godot executable path using shared validateWindowsPath.
 */
export function validateRemoteGodotBin(winPath) {
  const safe = validateRemoteWindowsDir(winPath, '--remote-godot-bin');
  if (!/\.exe$/i.test(safe)) {
    throw new Pilot2DError(
      `Invalid --remote-godot-bin "${winPath}": expected drive-anchored Windows .exe path`,
      2,
      'INVALID_WINDOWS_PATH',
    );
  }
  return safe;
}

/**
 * Merge DEFAULT_REMOTE_VERIFY_BUSY_PROCS + PILOT2D_EXTRA_BUSY_PROCS + CLI busyProcs,
 * validating every entry with validateBusyProcPattern.
 */
export function resolveRemoteVerifyBusyProcs(extraBusyProcesses) {
  const envRaw = process.env.PILOT2D_EXTRA_BUSY_PROCS ?? '';
  const parseList = (raw) => {
    if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return [];
  };
  const merged = [];
  const seen = new Set();
  const candidates = [
    ...DEFAULT_REMOTE_VERIFY_BUSY_PROCS,
    ...parseList(envRaw),
    ...parseList(extraBusyProcesses),
  ];
  for (const pat of candidates) {
    validateBusyProcPattern(pat);
    if (!seen.has(pat)) {
      seen.add(pat);
      merged.push(pat);
    }
  }
  return merged;
}

/**
 * Produce a safe Windows folder slug from a local project directory path.
 */
export function sanitizeProjectSlug(projectDir) {
  const base = path.basename(path.resolve(String(projectDir || 'project')));
  const cleaned = base
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/\.{2,}/g, '.')
    .replaceAll(/^[._-]+|[._-]+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'project';
}

export function sanitizeGpuName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes(HOST_HOME_PREFIX) || trimmed.includes('\\')) {
    return null;
  }
  return trimmed.slice(0, 200);
}

function joinWinPath(...parts) {
  return parts
    .filter((p) => typeof p === 'string' && p.length > 0)
    .map((p, idx) => {
      let s = p.replaceAll('/', '\\');
      if (idx > 0) s = s.replace(/^\\+/, '');
      if (idx < parts.length - 1) s = s.replace(/\\+$/, '');
      return s;
    })
    .join('\\');
}

function buildSshEncodedPsArgs(host, psScript) {
  const encodedCommand = encodePowerShellUtf16LE(psScript);
  return {
    encodedCommand,
    sshArgs: [
      ...SSH_KEEPALIVE_ARGS,
      host,
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodedCommand,
    ],
  };
}

export function isAssetRelPath(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  return ASSET_EXTENSIONS.has(ext);
}

export { isAssetRelPath as isAssetAffectingPath };

export function isSafeManagedRelPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.includes(':')) return false;
  if (relPath.startsWith('/')) return false;
  const segs = relPath.split('/');
  if (segs.some((s) => s.length === 0 || s === '.' || s === '..')) return false;
  if (PROTECTED_REMOTE_ROOT_SEGMENTS_LOWER.has(segs[0].toLowerCase())) return false;
  return true;
}

/**
 * Scan local project directory for SHA-256 delta sync.
 * Excludes `.git`, `.godot`, `node_modules`, `.DS_Store`, `Thumbs.db`, `.pilot2d-run`.
 * Fails closed on escaping or dangling symlinks; skips internal symlinks without following.
 */
export function scanLocalProjectForSync(
  projectDir,
  { maxFiles = MAX_SYNC_FILES, maxFileBytes = MAX_SYNC_FILE_BYTES } = {},
) {
  assertNoNullByte(projectDir, 'project directory');
  const resolvedProject = path.resolve(projectDir);
  if (!fs.existsSync(resolvedProject) || !fs.statSync(resolvedProject).isDirectory()) {
    throw new Pilot2DError('Project directory not found', 2, 'ENOENT');
  }
  const realRoot = fs.realpathSync(resolvedProject);
  const files = {};
  const assetEntries = [];
  let fileCount = 0;
  let totalBytes = 0;

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SYNC_EXCLUDE_NAMES_LOWER.has(entry.name.toLowerCase())) continue;
      const absPath = path.join(dir, entry.name);
      const relPosix = path.relative(resolvedProject, absPath).split(path.sep).join('/');
      const stat = fs.lstatSync(absPath);

      if (stat.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = fs.realpathSync(absPath);
        } catch {
          throw new Pilot2DError(
            `Path containment violation: dangling symlink "${relPosix}" in project directory`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        const relCheck = path.relative(realRoot, realTarget);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          throw new Pilot2DError(
            `Path containment violation: symlink "${relPosix}" escapes project directory`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        // Internal symlinks are skipped cleanly so tar uploads never carry symlink entries
        continue;
      }

      if (stat.isDirectory()) {
        walk(absPath);
      } else if (stat.isFile()) {
        fileCount += 1;
        if (fileCount > maxFiles) {
          throw new Pilot2DError(
            `Project exceeds maximum sync file cap (${maxFiles})`,
            2,
            'SYNC_LIMIT_EXCEEDED',
          );
        }
        if (stat.size > maxFileBytes) {
          throw new Pilot2DError(
            `File "${relPosix}" (${stat.size} bytes) exceeds sync file cap (${maxFileBytes} bytes)`,
            2,
            'FILE_TOO_LARGE',
          );
        }
        // Double-check containment with shared safe-io helper
        resolveContainedPath(resolvedProject, relPosix, { mustExist: true, rejectSymlinkLeaf: true });
        const data = fs.readFileSync(absPath);
        const sha256 = crypto.createHash('sha256').update(data).digest('hex');
        files[relPosix] = { sha256, size: data.length };
        totalBytes += data.length;
        if (isAssetRelPath(relPosix)) {
          assetEntries.push(`${relPosix}:${sha256}`);
        }
      }
    }
  }

  walk(resolvedProject);

  const orderedFiles = {};
  for (const key of Object.keys(files).sort()) {
    orderedFiles[key] = files[key];
  }
  const assetDigest = crypto
    .createHash('sha256')
    .update(assetEntries.sort().join('\n'), 'utf8')
    .digest('hex');

  return {
    version: 1,
    projectSlug: sanitizeProjectSlug(resolvedProject),
    fileCount,
    totalBytes,
    assetDigest,
    files: orderedFiles,
  };
}

/**
 * Compute deterministic delta or full sync plan.
 * Deletions are strictly managed-only: ONLY paths present in `remoteManifest.files`
 * and absent from `localManifest.files` (never `.godot/` or unmanaged files).
 */
export function computeDeltaSyncPlan(localManifest, remoteManifest = null, mode = 'delta') {
  const safeMode = validateSyncMode(mode);
  const localFiles = localManifest?.files && typeof localManifest.files === 'object'
    ? localManifest.files
    : {};
  const remoteFiles = remoteManifest?.files && typeof remoteManifest.files === 'object'
    ? remoteManifest.files
    : {};

  const localKeys = Object.keys(localFiles).sort();
  const toUpload = [];
  const unchanged = [];
  let bytesToUpload = 0;

  for (const key of localKeys) {
    if (!isSafeManagedRelPath(key)) {
      throw new Pilot2DError(`Unsafe local sync path "${key}"`, 2, 'PATH_TRAVERSAL');
    }
    const localEntry = localFiles[key];
    const remoteEntry = Object.hasOwn(remoteFiles, key) ? remoteFiles[key] : null;
    if (
      safeMode === 'full' ||
      !remoteEntry ||
      remoteEntry.sha256 !== localEntry.sha256 ||
      remoteEntry.size !== localEntry.size
    ) {
      toUpload.push(key);
      bytesToUpload += Number(localEntry.size ?? 0);
    } else {
      unchanged.push(key);
    }
  }

  const toDelete = [];
  for (const key of Object.keys(remoteFiles).sort()) {
    if (Object.hasOwn(localFiles, key)) continue;
    // Never delete unmanaged paths, .godot/, .pilot2d-run/, or traversal paths
    if (!isSafeManagedRelPath(key)) continue;
    toDelete.push(key);
  }

  const assetChanged =
    safeMode === 'full' ||
    !remoteManifest?.hasGodotImported ||
    Boolean(remoteManifest?.importPending) ||
    remoteManifest?.assetDigest !== localManifest?.assetDigest ||
    toUpload.some((k) => isAssetRelPath(k)) ||
    toDelete.some((k) => isAssetRelPath(k));

  return {
    mode: safeMode,
    toUpload,
    toDelete,
    unchanged,
    bytesToUpload,
    filesUploaded: toUpload.length,
    filesDeleted: toDelete.length,
    needsImport: assetChanged,
  };
}

// ---------------------------------------------------------------------------
// Pure-Node POSIX ustar Tar Builder & Parser (zero external tar issues)
// ---------------------------------------------------------------------------

function writeTarString(buf, offset, length, str) {
  const bytes = Buffer.from(str, 'utf8');
  bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function writeTarOctal(buf, offset, length, value) {
  const maxStr = length - 1;
  const octal = value.toString(8).padStart(maxStr, '0');
  if (octal.length > maxStr) {
    throw new Pilot2DError(`Tar numeric field overflow: ${value}`, 2, 'TAR_ERROR');
  }
  buf.write(octal, offset, maxStr, 'ascii');
  buf[offset + maxStr] = 0;
}

function splitUstarPath(posixPath) {
  const fullBytes = Buffer.byteLength(posixPath, 'utf8');
  if (fullBytes <= 100) {
    return { name: posixPath, prefix: '' };
  }
  let idx = posixPath.lastIndexOf('/');
  while (idx > 0) {
    const prefix = posixPath.slice(0, idx);
    const name = posixPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
    idx = posixPath.lastIndexOf('/', idx - 1);
  }
  throw new Pilot2DError(`Tar path exceeds POSIX ustar limits: "${posixPath}"`, 2, 'TAR_ERROR');
}

/**
 * Build a POSIX ustar tar archive Buffer from `{ name, data, mode?, type? }` entries.
 * Used both for deterministic SSH upload streams and adversarial tar pull tests.
 */
export function buildTarBuffer(entries) {
  const chunks = [];
  for (const entry of entries) {
    const cleanName = String(entry.name);
    const header = Buffer.alloc(512, 0);
    const typeFlag = entry.type === 'symlink'
      ? '2'
      : entry.type === 'hardlink'
        ? '1'
        : entry.type === 'dir'
          ? '5'
          : entry.type === 'pax'
            ? 'x'
            : entry.type === 'longname'
              ? 'L'
              : '0';
    const data = (typeFlag === '0' || typeFlag === 'x' || typeFlag === 'L')
      ? (Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? ''))
      : Buffer.alloc(0);

    const { name, prefix } = splitUstarPath(cleanName);
    writeTarString(header, 0, 100, name);
    writeTarOctal(header, 100, 8, entry.mode ?? (typeFlag === '5' ? 0o755 : 0o644));
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, data.length);
    writeTarOctal(header, 136, 12, Math.floor(Date.now() / 1000));
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header[156] = typeFlag.charCodeAt(0);
    if (entry.linkname) {
      writeTarString(header, 157, 100, String(entry.linkname));
    }
    writeTarString(header, 257, 6, 'ustar\0');
    writeTarString(header, 263, 2, '00');
    writeTarString(header, 345, 155, prefix);

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    const sumStr = sum.toString(8).padStart(6, '0');
    header.write(sumStr, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0)); // end-of-archive blocks
  return Buffer.concat(chunks);
}

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function readTarOctal(buf, start, length) {
  const raw = readTarString(buf, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Pilot2DError(`Invalid octal field in tar header: "${raw}"`, 2, 'TAR_INVALID');
  }
  return Number.parseInt(raw, 8);
}

/**
 * Parse POSIX PAX extended headers strictly on raw UTF-8 byte lengths.
 * Fails closed on any malformed record or prototype-pollution key.
 */
export function parsePaxHeaders(dataBuf) {
  const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
  const overrides = Object.create(null);
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp <= pos) {
      throw new Pilot2DError('Malformed PAX header: missing space delimiter', 2, 'TAR_INVALID');
    }
    const lenText = buf.subarray(pos, sp).toString('ascii');
    if (!/^[1-9][0-9]*$/.test(lenText)) {
      throw new Pilot2DError(`Malformed PAX header length: "${lenText}"`, 2, 'TAR_INVALID');
    }
    const len = Number.parseInt(lenText, 10);
    const recEnd = pos + len;
    if (!Number.isSafeInteger(len) || len <= (sp - pos) + 1 || recEnd > buf.length) {
      throw new Pilot2DError(`Malformed PAX header: invalid record length ${len}`, 2, 'TAR_INVALID');
    }
    if (buf[recEnd - 1] !== 0x0a) {
      throw new Pilot2DError('Malformed PAX header: missing trailing newline', 2, 'TAR_INVALID');
    }
    const recStr = buf.subarray(sp + 1, recEnd - 1).toString('utf8');
    const eq = recStr.indexOf('=');
    if (eq <= 0) {
      throw new Pilot2DError('Malformed PAX header: missing "=" delimiter', 2, 'TAR_INVALID');
    }
    const key = recStr.slice(0, eq);
    const val = recStr.slice(eq + 1);
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Pilot2DError(`Forbidden PAX header key "${key}"`, 2, 'TAR_INVALID');
    }
    overrides[key] = val;
    pos = recEnd;
  }
  return overrides;
}

/**
 * Parse a tar archive Buffer into raw entries `{ name, type, size, data }` without writing to disk.
 * Hard-caps total headers processed, entry count, and per-file size to block tar/metadata bombs.
 */
export function parseTarBuffer(
  tarBuf,
  { maxEntries = MAX_PULL_FILES, maxFileBytes = MAX_PULL_FILE_BYTES, maxHeaders = MAX_TAR_HEADERS } = {},
) {
  if (!Buffer.isBuffer(tarBuf)) {
    throw new Pilot2DError('Expected Buffer for tar archive parsing', 2, 'TAR_INVALID');
  }
  const entries = [];
  let offset = 0;
  let headersProcessed = 0;
  let pendingLongName = null;
  let pendingPax = null;
  let globalPax = Object.create(null);

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    headersProcessed += 1;
    if (headersProcessed > maxHeaders) {
      throw new Pilot2DError(
        `Pulled tar archive exceeds maximum header cap (${maxHeaders})`,
        2,
        'PULL_LIMIT_EXCEEDED',
      );
    }

    const storedChecksum = readTarOctal(header, 148, 8);
    let calcSum = 0;
    for (let i = 0; i < 512; i += 1) {
      calcSum += (i >= 148 && i < 156) ? 0x20 : header[i];
    }
    if (storedChecksum !== calcSum) {
      throw new Pilot2DError('Tar header checksum mismatch', 2, 'TAR_INVALID');
    }

    const baseName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const size = readTarOctal(header, 124, 12);
    const typeChar = String.fromCharCode(header[156] || 0);
    offset += 512;

    if (size < 0 || size > maxFileBytes) {
      throw new Pilot2DError(
        `Tar entry "${baseName}" exceeds size cap (${size} > ${maxFileBytes} bytes)`,
        2,
        'PULL_FILE_TOO_LARGE',
      );
    }

    const dataEnd = offset + size;
    if (dataEnd > tarBuf.length) {
      throw new Pilot2DError('Truncated tar archive entry', 2, 'TAR_INVALID');
    }
    const data = Buffer.from(tarBuf.subarray(offset, dataEnd));
    offset += Math.ceil(size / 512) * 512;

    if (typeChar === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeChar === 'x') {
      pendingPax = parsePaxHeaders(data);
      continue;
    }
    if (typeChar === 'g') {
      globalPax = Object.assign(Object.create(null), globalPax, parsePaxHeaders(data));
      continue;
    }

    let name = prefix ? `${prefix}/${baseName}` : baseName;
    if (pendingLongName !== null) {
      name = pendingLongName;
      pendingLongName = null;
    }
    const pax = pendingPax
      ? Object.assign(Object.create(null), globalPax, pendingPax)
      : globalPax;
    pendingPax = null;
    if (typeof pax.path === 'string') name = pax.path;

    let type = 'other';
    if (typeChar === '0' || typeChar === '\0') type = 'file';
    else if (typeChar === '5') type = 'dir';
    else if (typeChar === '2') type = 'symlink';
    else if (typeChar === '1') type = 'hardlink';

    entries.push({ name, type, size, data });
    if (entries.length > maxEntries + 64) {
      throw new Pilot2DError(
        `Pulled tar archive exceeds maximum entry cap (${maxEntries})`,
        2,
        'PULL_LIMIT_EXCEEDED',
      );
    }
  }

  return entries;
}

function normalizePulledEntryName(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new Pilot2DError('Pulled artifact has empty filename', 2, 'TAR_INVALID');
  }
  if (rawName.includes('\0') || /[\x00-\x1f\x7f]/.test(rawName)) {
    throw new Pilot2DError(`Pulled artifact contains control character: "${rawName}"`, 2, 'PATH_TRAVERSAL');
  }
  if (rawName.includes('\\') || /^[A-Za-z]:/.test(rawName) || rawName.startsWith('/')) {
    throw new Pilot2DError(`Pulled artifact contains forbidden absolute/Windows path: "${rawName}"`, 2, 'PATH_TRAVERSAL');
  }
  let cleaned = rawName;
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  cleaned = cleaned.replace(/\/+$/, '');
  if (cleaned === '' || cleaned === '.') return null;
  const segs = cleaned.split('/');
  if (segs.some((s) => s.length === 0 || s === '.' || s === '..')) {
    throw new Pilot2DError(`Pulled artifact contains traversal segment: "${rawName}"`, 2, 'PATH_TRAVERSAL');
  }
  return cleaned;
}

/**
 * Strictly validate pulled artifact tar entries before writing to local outDir.
 * Rejects traversal, drive letters, symlinks/hardlinks, disallowed extensions,
 * oversized files (> 50 MiB), duplicate paths, and > 256 files.
 */
export function validatePulledArtifactEntries(
  entries,
  outDir = null,
  { maxFiles = MAX_PULL_FILES, maxFileBytes = MAX_PULL_FILE_BYTES } = {},
) {
  if (!Array.isArray(entries)) {
    throw new Pilot2DError('Expected array of pulled artifact entries', 2, 'TAR_INVALID');
  }

  const validated = [];
  const seenNames = new Set();

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      throw new Pilot2DError('Invalid pulled artifact entry', 2, 'TAR_INVALID');
    }
    if (entry.type === 'symlink' || entry.type === 'hardlink' || entry.type === '2' || entry.type === '1') {
      throw new Pilot2DError(
        `Pulled archive contains forbidden link entry "${entry.name}"`,
        2,
        'SYMLINK_ESCAPE',
      );
    }
    if (entry.type !== 'file' && entry.type !== 'dir' && entry.type !== '0' && entry.type !== '\0' && entry.type !== '5') {
      throw new Pilot2DError(
        `Pulled archive contains unsupported entry type "${entry.type}" for "${entry.name}"`,
        2,
        'TAR_INVALID',
      );
    }

    const cleanName = normalizePulledEntryName(entry.name);
    if (cleanName === null) {
      // Root '.' directory entry from `tar -cf - -C dir .`
      continue;
    }

    if (outDir) {
      resolveContainedPath(outDir, cleanName, { mustExist: false, rejectSymlinkLeaf: true });
    }

    if (entry.type === 'dir' || entry.type === '5') {
      continue;
    }

    const ext = path.posix.extname(cleanName).toLowerCase();
    if (!PULL_EXT_SET.has(ext)) {
      throw new Pilot2DError(
        `Pulled artifact "${cleanName}" has disallowed extension "${ext || '(none)'}" (allowed: ${ALLOWED_PULL_EXTENSIONS.join(', ')})`,
        2,
        'DISALLOWED_EXTENSION',
      );
    }

    const dataLen = Buffer.isBuffer(entry.data) ? entry.data.length : 0;
    const declaredSize = Number(entry.size ?? dataLen);
    if (!Number.isFinite(declaredSize) || declaredSize < 0 || declaredSize > maxFileBytes || dataLen > maxFileBytes) {
      throw new Pilot2DError(
        `Pulled artifact "${cleanName}" exceeds size limit (${Math.max(declaredSize, dataLen)} > ${maxFileBytes} bytes)`,
        2,
        'PULL_FILE_TOO_LARGE',
      );
    }

    if (seenNames.has(cleanName)) {
      throw new Pilot2DError(`Duplicate pulled artifact path "${cleanName}"`, 2, 'TAR_INVALID');
    }
    seenNames.add(cleanName);

    validated.push({
      name: cleanName,
      type: 'file',
      size: declaredSize,
      data: Buffer.isBuffer(entry.data) ? entry.data : Buffer.alloc(0),
    });

    if (validated.length > maxFiles) {
      throw new Pilot2DError(
        `Pulled artifacts exceed maximum file count (${maxFiles})`,
        2,
        'PULL_LIMIT_EXCEEDED',
      );
    }
  }

  return validated;
}

// ---------------------------------------------------------------------------
// PowerShell Scripts (UTF-16LE -EncodedCommand, zero untrusted interpolation)
// ---------------------------------------------------------------------------

/**
 * Build static PowerShell probe script for remote Godot 4 discovery, tar.exe check,
 * optional nvidia-smi VRAM readback, and optional sync-manifest inspection.
 */
export function buildRemoteProbePowerShell({
  remoteGodotBin = null,
  remoteGodotDir = DEFAULT_REMOTE_GODOT_DIR,
  remoteDir = null,
} = {}) {
  const safeGodotDir = validateRemoteWindowsDir(remoteGodotDir, 'remoteGodotDir');
  const safeGodotBin = remoteGodotBin ? validateRemoteGodotBin(remoteGodotBin) : null;
  const safeRemoteDir = remoteDir ? validateRemoteWindowsDir(remoteDir, 'remoteDir') : null;

  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$godotDir = ${psBase64StringExpr(safeGodotDir)}`,
    `$explicitBin = ${safeGodotBin ? psBase64StringExpr(safeGodotBin) : '$null'}`,
    `$remoteDir = ${safeRemoteDir ? psBase64StringExpr(safeRemoteDir) : '$null'}`,
    "$tarExe = 'C:\\Windows\\System32\\tar.exe'",
    "$tarFound = Test-Path -LiteralPath $tarExe",
    "if (-not $tarFound) { $cmd = Get-Command tar.exe -ErrorAction SilentlyContinue; if ($cmd) { $tarExe = $cmd.Source; $tarFound = $true } }",
    '$godotExe = $null',
    '$godotVersion = $null',
    'if ($explicitBin) {',
    '  if (Test-Path -LiteralPath $explicitBin) { $godotExe = $explicitBin }',
    '} elseif (Test-Path -LiteralPath $godotDir) {',
    "  $cand = Get-ChildItem -LiteralPath $godotDir -Recurse -File -Filter '*win64*console*.exe' -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -First 1",
    "  if (-not $cand) { $cand = Get-ChildItem -LiteralPath $godotDir -Recurse -File -Filter '*win64*.exe' -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -First 1 }",
    "  if (-not $cand) { $cand = Get-ChildItem -LiteralPath $godotDir -Recurse -File -Filter 'godot*.exe' -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -First 1 }",
    '  if ($cand) { $godotExe = $cand.FullName }',
    '}',
    'if ($godotExe) {',
    '  try {',
    "    $vOut = & $godotExe '--version' 2>&1 | Out-String",
    "    $godotVersion = (($vOut -split \"`r?`n\") | Where-Object { $_.Trim().Length -gt 0 } | Select-Object -First 1).Trim()",
    '  } catch { $godotVersion = $null }',
    '}',
    '$gpuName = $null; $vramTotalMb = $null; $vramFreeMb = $null',
    'try {',
    "  $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue",
    '  if ($smi) {',
    "    $nv = & nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader,nounits 2>$null | Select-Object -First 1",
    '    if ($nv) {',
    "      $parts = $nv -split ','",
    '      if ($parts.Count -ge 3) {',
    '        $gpuName = $parts[0].Trim()',
    '        $vramTotalMb = [int]($parts[1].Trim())',
    '        $vramFreeMb = [int]($parts[2].Trim())',
    '      }',
    '    }',
    '  }',
    '} catch {}',
    '$hasGodotImported = $false',
    '$hasClassCache = $false',
    '$importPending = $false',
    '$syncManifest = $null',
    'if ($remoteDir) {',
    "  $hasGodotImported = Test-Path -LiteralPath (Join-Path $remoteDir '.godot\\imported')",
    "  $hasClassCache = Test-Path -LiteralPath (Join-Path $remoteDir '.godot\\global_script_class_cache.cfg')",
    "  $importPending = Test-Path -LiteralPath (Join-Path $remoteDir '.pilot2d-run\\import-pending.flag')",
    "  $mPath = Join-Path $remoteDir '.pilot2d-run\\sync-manifest.json'",
    '  if (Test-Path -LiteralPath $mPath) {',
    '    try { $syncManifest = Get-Content -LiteralPath $mPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $syncManifest = $null }',
    '  }',
    '}',
    '$result = @{',
    '  tarFound = [bool]$tarFound',
    '  godotFound = [bool]$godotExe',
    '  godotBin = $godotExe',
    '  godotVersion = $godotVersion',
    '  gpuName = $gpuName',
    '  vramTotalMb = $vramTotalMb',
    '  vramFreeMb = $vramFreeMb',
    '  hasGodotImported = [bool]$hasGodotImported',
    '  hasClassCache = [bool]$hasClassCache',
    '  importPending = [bool]$importPending',
    '  syncManifest = $syncManifest',
    '}',
    'ConvertTo-Json -InputObject $result -Compress -Depth 6',
  ];

  return lines.join('\n');
}

/**
 * Build the UTF-16LE-ready PowerShell remote verify runner script.
 * ALL dynamic replay/session/scene/arg parameters are read from
 * `<remoteDir>\.pilot2d-run\run-manifest.json` via ConvertFrom-Json — ZERO raw interpolation!
 */
export function buildRemoteVerifyPowerShell({ remoteDir }) {
  const safeRemoteDir = validateRemoteWindowsDir(remoteDir, 'remoteDir');

  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$remoteDir = ${psBase64StringExpr(safeRemoteDir)}`,
    '$remoteFull = [System.IO.Path]::GetFullPath($remoteDir)',
    "$rootWithSep = $remoteFull.TrimEnd('\\') + '\\'",
    "$runRoot = Join-Path $remoteFull '.pilot2d-run'",
    "$importFlagPath = Join-Path $runRoot 'import-pending.flag'",
    "$manifestPath = Join-Path $runRoot 'run-manifest.json'",
    "if (-not (Test-Path -LiteralPath $manifestPath)) { throw 'Missing .pilot2d-run/run-manifest.json' }",
    '$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '$godotBin = [string]$manifest.godotBin',
    "if (-not $godotBin -or -not (Test-Path -LiteralPath $godotBin)) { throw 'REMOTE_GODOT_NOT_FOUND' }",
    'function Quote-WinArg([string]$a) {',
    "  if ($null -eq $a -or $a.Length -eq 0) { return '\"\"' }",
    "  $s = [regex]::Replace($a, '(\\\\*)\\\"', '$1$1\\\"')",
    "  $s = [regex]::Replace($s, '(\\\\+)$', '$1$1')",
    "  return '\"' + $s + '\"'",
    '}',
    'function Invoke-TrackedProcess([string]$exe, [string[]]$argList, [int]$timeoutMs, [System.Collections.ArrayList]$pidList) {',
    '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
    '  $psi.FileName = $exe',
    "  $psi.Arguments = (($argList | ForEach-Object { Quote-WinArg ([string]$_) }) -join ' ')",
    '  $psi.WorkingDirectory = $remoteFull',
    '  $psi.UseShellExecute = $false',
    '  $psi.CreateNoWindow = $true',
    '  $psi.RedirectStandardOutput = $true',
    '  $psi.RedirectStandardError = $true',
    '  $sw = [System.Diagnostics.Stopwatch]::StartNew()',
    '  $proc = New-Object System.Diagnostics.Process',
    '  $proc.StartInfo = $psi',
    '  [void]$proc.Start()',
    '  [void]$pidList.Add($proc.Id)',
    '  $outTask = $proc.StandardOutput.ReadToEndAsync()',
    '  $errTask = $proc.StandardError.ReadToEndAsync()',
    '  $finished = $proc.WaitForExit($timeoutMs)',
    '  $timedOut = $false',
    '  if (-not $finished) {',
    '    $timedOut = $true',
    '    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}',
    '    try { & taskkill.exe /T /F /PID $proc.Id 2>$null | Out-Null } catch {}',
    '    try { [void]$proc.WaitForExit(3000) } catch {}',
    '  }',
    '  [void]$pidList.Remove($proc.Id)',
    '  $sw.Stop()',
    '  $stdout = ""',
    '  $stderr = ""',
    '  try { if ($outTask.Wait(2000)) { $stdout = $outTask.Result } } catch {}',
    '  try { if ($errTask.Wait(2000)) { $stderr = $errTask.Result } } catch {}',
    '  $exitCode = if ($timedOut) { -1 } else { $proc.ExitCode }',
    '  $proc.Dispose()',
    '  return @{ exitCode = $exitCode; timedOut = $timedOut; durationMs = [Math]::Round($sw.Elapsed.TotalMilliseconds, 1); stdout = $stdout; stderr = $stderr }',
    '}',
    '$utf8NoBom = New-Object System.Text.UTF8Encoding($false)',
    '$activePids = New-Object System.Collections.ArrayList',
    '$totalSw = [System.Diagnostics.Stopwatch]::StartNew()',
    // Managed-only deletion strictly inside $remoteFull (case-insensitive protected segments + reparse check)
    "$protectedSegs = @('.godot', '.pilot2d-run', '.git', 'node_modules')",
    'if ($manifest.deleteFiles) {',
    '  foreach ($rel in $manifest.deleteFiles) {',
    '    $rs = [string]$rel',
    "    if ([string]::IsNullOrWhiteSpace($rs) -or $rs.Contains('..') -or $rs.Contains(':') -or $rs.StartsWith('/') -or $rs.StartsWith('\\')) { continue }",
    "    $firstSeg = ($rs -split '[\\\\/]')[0].ToLowerInvariant()",
    '    if ($protectedSegs -contains $firstSeg) { continue }',
    "    $target = [System.IO.Path]::GetFullPath((Join-Path $remoteFull ($rs -replace '/', '\\')))",
    '    if (-not $target.StartsWith($rootWithSep, [System.StringComparison]::OrdinalIgnoreCase)) { continue }',
    '    if (Test-Path -LiteralPath $target) {',
    '      $item = Get-Item -LiteralPath $target -Force',
    '      if (-not $item.PSIsContainer -and -not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {',
    '        Remove-Item -LiteralPath $target -Force',
    '      }',
    '    }',
    '  }',
    '}',
    // Fresh .pilot2d-run/out and sessions directories
    "$outDir = Join-Path $runRoot 'out'",
    "$sessDir = Join-Path $runRoot 'sessions'",
    'if (Test-Path -LiteralPath $outDir) { Remove-Item -LiteralPath $outDir -Recurse -Force }',
    'if (Test-Path -LiteralPath $sessDir) { Remove-Item -LiteralPath $sessDir -Recurse -Force }',
    'New-Item -ItemType Directory -Path $outDir -Force | Out-Null',
    'New-Item -ItemType Directory -Path $sessDir -Force | Out-Null',
    "$overridePath = Join-Path $remoteFull 'override.cfg'",
    '$hadOverride = $false',
    '$origOverrideBytes = $null',
    '$importOk = $false',
    '$runResult = @{ ok = $false; phase = "preflight"; preflight = $null; importRan = $false; import = $null; sessions = @(); durationMs = 0 }',
    'try {',
    "  $importedDir = Join-Path $remoteFull '.godot\\imported'",
    "  $classCachePath = Join-Path $remoteFull '.godot\\global_script_class_cache.cfg'",
    '  $shouldImport = ([bool]$manifest.needsImport) -or (Test-Path -LiteralPath $importFlagPath) -or (-not (Test-Path -LiteralPath $importedDir)) -or (-not (Test-Path -LiteralPath $classCachePath))',
    '  if ($shouldImport) {',
    '    $runResult.phase = "import"',
    "    $impRes = Invoke-TrackedProcess $godotBin @('--headless', '--audio-driver', 'Dummy', '--path', $remoteFull, '--import', '--quit') ([Math]::Max(60000, [int]$manifest.timeoutMs)) $activePids",
    '    $runResult.importRan = $true',
    '    $runResult.import = $impRes',
    '    if ($impRes.timedOut -or $impRes.exitCode -ne 0) {',
    '      $runResult.phase = "import"',
    '      $runResult.ok = $false',
    '      $importOk = $false',
    '    } else {',
    '      if (Test-Path -LiteralPath $importFlagPath) { Remove-Item -LiteralPath $importFlagPath -Force }',
    '      $importOk = $true',
    '    }',
    '  } else {',
    '    $importOk = $true',
    '  }',
    '  if ($importOk) {',
    '    $preflightTimeout = [Math]::Min([int]$manifest.timeoutMs, 60000)',
    '    if ([int]$manifest.scriptCount -gt 0) {',
    '      $runResult.phase = "preflight"',
    "      $pfScript = Join-Path $runRoot 'preflight.gd'",
    "      $pfList = Join-Path $runRoot 'scripts.txt'",
    "      $pfRes = Invoke-TrackedProcess $godotBin @('--headless', '--audio-driver', 'Dummy', '--path', $remoteFull, '--script', $pfScript, '--', ('--pilot2d-list=' + $pfList)) $preflightTimeout $activePids",
    '      $runResult.preflight = $pfRes',
    "      if ($pfRes.timedOut -or $pfRes.exitCode -ne 0 -or ($pfRes.stdout + \"`n\" + $pfRes.stderr) -match '(SCRIPT ERROR:|Parse Error:|Compile Error:|PILOT2D_PREFLIGHT_ERROR:)') {",
    '        $runResult.phase = "preflight"',
    '        $runResult.ok = $false',
    '      } else { $runResult.phase = "sessions" }',
    '    } else {',
    '      $runResult.preflight = @{ exitCode = 0; timedOut = $false; durationMs = 0; stdout = ""; stderr = "" }',
    '      $runResult.phase = "sessions"',
    '    }',
    '  }',
    '  if ($runResult.phase -eq "sessions" -and $importOk) {',
    '    if (Test-Path -LiteralPath $overridePath) {',
    '      $ovItem = Get-Item -LiteralPath $overridePath -Force',
    '      if ($ovItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_ESCAPE" }',
    '      $hadOverride = $true',
    '      $origOverrideBytes = [System.IO.File]::ReadAllBytes($overridePath)',
    '    }',
    '    [System.IO.File]::WriteAllText($overridePath, [string]$manifest.overrideCfgContent, $utf8NoBom)',
    '    $sessionResults = New-Object System.Collections.ArrayList',
    '    $sIdx = 0',
    '    foreach ($sess in $manifest.sessions) {',
    '      $sessManifestPath = Join-Path $sessDir ("session-$sIdx.json")',
    '      $sessTelRel = "session-telemetry-$sIdx.json"',
    '      $sessObj = @{ seed = $manifest.seed; warmupFrames = $manifest.warmupFrames; debugOverlay = [bool]$manifest.debugOverlay; debugCollisions = [bool]$manifest.debugCollisions; outDir = $outDir; telemetryFile = $sessTelRel; checkpoints = $sess.checkpoints }',
    '      if ($manifest.filmstrips) { $sessObj.filmstrips = $manifest.filmstrips }',
    '      if ($null -ne $manifest.fixedPhysicsFps) { $sessObj.fixedPhysicsFps = [int]$manifest.fixedPhysicsFps }',
    '      [System.IO.File]::WriteAllText($sessManifestPath, (ConvertTo-Json -InputObject $sessObj -Depth 12), $utf8NoBom)',
    "      $argsList = New-Object System.Collections.ArrayList",
    "      [void]$argsList.Add('--path'); [void]$argsList.Add($remoteFull)",
    "      [void]$argsList.Add('--fixed-fps'); [void]$argsList.Add([string]$manifest.fixedFps)",
    "      if ($manifest.renderingDriver -and [string]$manifest.renderingDriver -ne 'auto') {",
    "        [void]$argsList.Add('--rendering-driver'); [void]$argsList.Add([string]$manifest.renderingDriver)",
    '      }',
    "      [void]$argsList.Add('--')",
    '      foreach ($la in $sess.launchArgs) { [void]$argsList.Add([string]$la) }',
    "      [void]$argsList.Add('--pilot2d-session=' + $sessManifestPath)",
    "      [void]$argsList.Add('--pilot2d-out=' + $outDir)",
    '      $r = Invoke-TrackedProcess $godotBin ($argsList.ToArray([string])) ([int]$manifest.timeoutMs) $activePids',
    '      $r.index = $sIdx',
    '      $r.telemetryFile = $sessTelRel',
    '      [void]$sessionResults.Add($r)',
    '      $sIdx += 1',
    '    }',
    '    $runResult.sessions = @($sessionResults)',
    '    $runResult.ok = $true',
    '    $runResult.phase = "done"',
    '  }',
    '} finally {',
    '  foreach ($leftPid in @($activePids)) {',
    '    try { Stop-Process -Id $leftPid -Force -ErrorAction SilentlyContinue } catch {}',
    '  }',
    '  if (Test-Path -LiteralPath $overridePath) {',
    '    $ovCheck = Get-Item -LiteralPath $overridePath -Force',
    '    if (-not ($ovCheck.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {',
    '      if ($hadOverride -and $null -ne $origOverrideBytes) {',
    '        [System.IO.File]::WriteAllBytes($overridePath, $origOverrideBytes)',
    '      } else {',
    '        Remove-Item -LiteralPath $overridePath -Force',
    '      }',
    '    }',
    '  } elseif ($hadOverride -and $null -ne $origOverrideBytes) {',
    '    [System.IO.File]::WriteAllBytes($overridePath, $origOverrideBytes)',
    '  }',
    '}',
    '$totalSw.Stop()',
    '$runResult.durationMs = [Math]::Round($totalSw.Elapsed.TotalMilliseconds, 1)',
    "$resPath = Join-Path $outDir 'remote-run-result.json'",
    '[System.IO.File]::WriteAllText($resPath, (ConvertTo-Json -InputObject $runResult -Depth 12), $utf8NoBom)',
    // Promote staged sync manifest ONLY after preflight and import succeed
    "$stagedSync = Join-Path $runRoot 'sync-manifest.next.json'",
    "$activeSync = Join-Path $runRoot 'sync-manifest.json'",
    'if ($importOk -and $runResult.phase -ne "preflight" -and $runResult.phase -ne "import" -and (Test-Path -LiteralPath $stagedSync)) { Move-Item -LiteralPath $stagedSync -Destination $activeSync -Force }',
    'ConvertTo-Json -InputObject @{ ok = $runResult.ok; phase = $runResult.phase; durationMs = $runResult.durationMs; importRan = $runResult.importRan } -Compress',
  ];

  return lines.join('\n');
}

function buildRemoteExtractTarCommand(remoteDir) {
  const safeRemoteDir = validateRemoteWindowsDir(remoteDir, 'remoteDir');
  return [
    "$ErrorActionPreference = 'Stop'",
    `$d = ${psBase64StringExpr(safeRemoteDir)}`,
    'if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }',
    "$tarExe = 'C:\\Windows\\System32\\tar.exe'",
    "if (-not (Test-Path -LiteralPath $tarExe)) { $c = Get-Command tar.exe -ErrorAction SilentlyContinue; if ($c) { $tarExe = $c.Source } else { throw 'tar.exe not found' } }",
    '& $tarExe -xf - -C $d',
    'if ($LASTEXITCODE -ne 0) { throw "tar extract failed with exit $LASTEXITCODE" }',
  ].join('\n');
}

function buildRemotePullTarCommand(remoteDir) {
  const safeRemoteDir = validateRemoteWindowsDir(remoteDir, 'remoteDir');
  const remoteOutDir = joinWinPath(safeRemoteDir, '.pilot2d-run', 'out');
  return [
    "$ErrorActionPreference = 'Stop'",
    `$o = ${psBase64StringExpr(remoteOutDir)}`,
    "if (-not (Test-Path -LiteralPath $o)) { throw 'Missing remote out directory' }",
    "$tarExe = 'C:\\Windows\\System32\\tar.exe'",
    "if (-not (Test-Path -LiteralPath $tarExe)) { $c = Get-Command tar.exe -ErrorAction SilentlyContinue; if ($c) { $tarExe = $c.Source } else { throw 'tar.exe not found' } }",
    '& $tarExe -cf - -C $o .',
    'if ($LASTEXITCODE -ne 0) { throw "tar pull failed with exit $LASTEXITCODE" }',
  ].join('\n');
}

function runSshPushTar({ host, remoteDir, tarBuffer, spawnImpl = spawn, timeoutMs = 120_000 }) {
  const psScript = buildRemoteExtractTarCommand(remoteDir);
  const { sshArgs } = buildSshEncodedPsArgs(host, psScript);

  return new Promise((resolve, reject) => {
    const child = spawnImpl('ssh', sshArgs, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });

    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill?.('SIGTERM'); } catch {}
      reject(new Pilot2DError(`Timed out syncing project tar to "${host}"`, 2, 'REMOTE_SYNC_TIMEOUT'));
    }, timeoutMs);

    child.stderr?.on?.('data', (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on?.('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Pilot2DError(`SSH sync spawn error: ${err.message}`, 2, 'REMOTE_SYNC_FAILED'));
    });
    child.on?.('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Pilot2DError(`Remote sync tar extract failed on "${host}" (exit ${code}): ${stderr.trim()}`, 2, 'REMOTE_SYNC_FAILED'));
      } else {
        resolve({ bytesSent: tarBuffer.length });
      }
    });

    child.stdin?.end?.(tarBuffer);
  });
}

function runSshPullTar({ host, remoteDir, spawnImpl = spawn, timeoutMs = 120_000, maxBytes = MAX_PULL_ARCHIVE_BYTES }) {
  const psScript = buildRemotePullTarCommand(remoteDir);
  const { sshArgs } = buildSshEncodedPsArgs(host, psScript);

  return new Promise((resolve, reject) => {
    const child = spawnImpl('ssh', sshArgs, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks = [];
    let totalBytes = 0;
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill?.('SIGTERM'); } catch {}
      reject(new Pilot2DError(`Timed out pulling artifacts from "${host}"`, 2, 'REMOTE_PULL_TIMEOUT'));
    }, timeoutMs);

    child.stdout?.on?.('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill?.('SIGTERM'); } catch {}
        reject(new Pilot2DError(`Pulled archive exceeds ${maxBytes} byte limit`, 2, 'PULL_FILE_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    });
    child.stderr?.on?.('data', (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on?.('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Pilot2DError(`SSH pull spawn error: ${err.message}`, 2, 'REMOTE_PULL_FAILED'));
    });
    child.on?.('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Pilot2DError(`Remote artifact pull failed on "${host}" (exit ${code}): ${stderr.trim()}`, 2, 'REMOTE_PULL_FAILED'));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Remote Probe & Doctor Integration
// ---------------------------------------------------------------------------

/**
 * Probe remote Windows GPU host for busy processes, portable Godot 4 Win64, tar.exe,
 * and optional nvidia-smi GPU info.
 */
export function probeRemoteGodot({
  host,
  remoteGodotBin = null,
  remoteGodotDir = DEFAULT_REMOTE_GODOT_DIR,
  remoteDir = null,
  busyProcs,
  extraBusyProcesses,
  allowBusy = false,
  dryRun = false,
  execFileImpl = runExecFile,
  checkGpuBusyImpl = checkRemoteGpuBusy,
} = {}) {
  const safeHost = validateSshHost(host);
  const safeGodotDir = validateRemoteWindowsDir(remoteGodotDir, 'remoteGodotDir');
  const safeGodotBin = remoteGodotBin ? validateRemoteGodotBin(remoteGodotBin) : null;
  const safeRemoteDir = remoteDir ? validateRemoteWindowsDir(remoteDir, 'remoteDir') : null;
  const checkedPatterns = resolveRemoteVerifyBusyProcs(extraBusyProcesses ?? busyProcs);

  const gpuCheck = checkGpuBusyImpl({
    host: safeHost,
    extraBusyProcesses: checkedPatterns,
    execFileImpl,
    dryRun,
  });

  if (gpuCheck.busy && !allowBusy) {
    const err = new Pilot2DError(
      `REMOTE_GPU_BUSY: Refusing to run on "${safeHost}" while active processes are running: ${gpuCheck.activeProcesses.join(', ')}. Pass --allow-busy to override.`,
      1,
      'REMOTE_GPU_BUSY',
    );
    err.activeProcesses = gpuCheck.activeProcesses;
    throw err;
  }

  const psScript = buildRemoteProbePowerShell({
    remoteGodotBin: safeGodotBin,
    remoteGodotDir: safeGodotDir,
    remoteDir: safeRemoteDir,
  });
  const { encodedCommand, sshArgs } = buildSshEncodedPsArgs(safeHost, psScript);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      host: safeHost,
      remoteGodotDir: safeGodotDir,
      remoteGodotBin: safeGodotBin,
      checkedPatterns,
      gpuBusy: {
        busy: false,
        dryRun: true,
        activeProcesses: [],
        checkedPatterns,
      },
      encodedCommand,
      sshArgs,
    };
  }

  let stdout;
  try {
    stdout = execFileImpl('ssh', sshArgs, { shell: false, timeout: 30_000, encoding: 'utf8' });
  } catch (err) {
    throw new Pilot2DError(
      `Failed to probe remote Godot on "${safeHost}": ${err?.message ?? String(err)}`,
      2,
      'REMOTE_PROBE_FAILED',
    );
  }

  const parsed = parseSafeJson(String(stdout ?? '{}').trim() || '{}', 'remote godot probe');
  const godotFound = Boolean(parsed.godotFound && parsed.godotBin);
  if (!godotFound) {
    throw new Pilot2DError(
      `REMOTE_GODOT_NOT_FOUND: Portable Godot 4 Win64 not found on "${safeHost}" (searched ${safeGodotBin ?? safeGodotDir})`,
      2,
      'REMOTE_GODOT_NOT_FOUND',
    );
  }

  return {
    ok: true,
    dryRun: false,
    host: safeHost,
    tarFound: Boolean(parsed.tarFound),
    godotFound: true,
    godotBin: String(parsed.godotBin),
    godotVersion: typeof parsed.godotVersion === 'string' ? parsed.godotVersion : null,
    gpuName: sanitizeGpuName(parsed.gpuName),
    vramTotalMb: typeof parsed.vramTotalMb === 'number' ? parsed.vramTotalMb : null,
    vramFreeMb: typeof parsed.vramFreeMb === 'number' ? parsed.vramFreeMb : null,
    hasGodotImported: Boolean(parsed.hasGodotImported),
    ...(typeof parsed.hasClassCache === 'boolean' ? { hasClassCache: parsed.hasClassCache } : {}),
    importPending: Boolean(parsed.importPending),
    syncManifest: parsed.syncManifest && typeof parsed.syncManifest === 'object' ? parsed.syncManifest : null,
    checkedPatterns,
    gpuBusy: {
      busy: Boolean(gpuCheck.busy),
      activeProcesses: Array.isArray(gpuCheck.activeProcesses) ? gpuCheck.activeProcesses : [],
      allowBusy: Boolean(allowBusy),
      checkedPatterns,
    },
  };
}

// ---------------------------------------------------------------------------
// Full Remote Windows GPU Verification Pipeline
// ---------------------------------------------------------------------------

export function assertSafeOutputDir(outDir) {
  assertNoNullByte(outDir, 'output directory');
  const resolved = path.resolve(outDir);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(
        'Path containment violation: refusing to write verification output through symlink directory',
        2,
        'SYMLINK_ESCAPE',
      );
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError('Output path exists and is not a directory', 2, 'NOT_DIR');
    }
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect output directory: ${err.message}`, 2, 'IO_ERROR');
    }
  }
  return resolved;
}

/**
 * Execute full remote Windows GPU verification via SSH (`shell: false`, UTF-16LE PowerShell):
 * 1. Validate local project, replay/gate paths, SSH host, Windows paths, sync/driver options.
 * 2. Check remote GPU busy guard (incl. `Godot*`) & probe portable Godot 4 Win64.
 * 3. Compute SHA-256 delta sync plan & push tar archive over SSH stdin.
 * 4. Run single UTF-16LE `-EncodedCommand` remote runner reading `.pilot2d-run/run-manifest.json`.
 * 5. Pull `<remoteDir>\.pilot2d-run\out` tar over SSH stdout with strict entry validation.
 * 6. Merge telemetry with sanitized `remote` metadata, evaluate gate, and compose reports.
 */
export async function verifyGodot4Remote({
  host,
  projectDir,
  replay,
  gate,
  artBible = null,
  outDir,
  remoteDir = null,
  remoteGodotBin = null,
  remoteGodotDir = DEFAULT_REMOTE_GODOT_DIR,
  remoteRenderingDriver = 'auto',
  syncMode = 'delta',
  busyProcs,
  extraBusyProcesses,
  allowBusy = false,
  timeoutMs = 60_000,
  warmupFrames: cliWarmupFrames = undefined,
  video = false,
  dryRun = false,
  debugOverlay = false,
  debugCollisions = false,
  strictFps = false,
  deAi = true,
  deAiRulesPath = null,
  execFileImpl = runExecFile,
  spawnImpl = spawn,
  checkGpuBusyImpl = checkRemoteGpuBusy,
}) {
  const safeHost = validateSshHost(host);
  const safeSyncMode = validateSyncMode(syncMode);
  const safeRenderingDriver = validateRemoteRenderingDriver(remoteRenderingDriver);
  const safeGodotDir = validateRemoteWindowsDir(remoteGodotDir, 'remoteGodotDir');
  const safeGodotBin = remoteGodotBin ? validateRemoteGodotBin(remoteGodotBin) : null;
  const checkedPatterns = resolveRemoteVerifyBusyProcs(extraBusyProcesses ?? busyProcs);
  const effectiveWarmupFrames = resolveWarmupFrames({ cliWarmupFrames, replay, gate });

  assertNoNullByte(projectDir, 'project directory');
  const resolvedProject = path.resolve(projectDir);
  if (!fs.existsSync(resolvedProject) || !fs.statSync(resolvedProject).isDirectory()) {
    throw new Pilot2DError('Godot project directory not found', 2, 'ENOENT');
  }
  resolveContainedPath(resolvedProject, 'project.godot', { mustExist: true });

  const resolvedOut = assertSafeOutputDir(outDir);
  for (const cp of replay.checkpoints) {
    resolveContainedPath(resolvedOut, cp.capture, { mustExist: false, rejectSymlinkLeaf: true });
    if (Array.isArray(cp.filmstrips)) {
      for (const fsItem of cp.filmstrips) {
        resolveContainedPath(resolvedOut, fsItem.output, { mustExist: false, rejectSymlinkLeaf: true });
      }
    }
  }
  if (Array.isArray(replay.filmstrips)) {
    for (const fsItem of replay.filmstrips) {
      resolveContainedPath(resolvedOut, fsItem.output, { mustExist: false, rejectSymlinkLeaf: true });
    }
  }
  resolveContainedPath(resolvedOut, 'telemetry.json', { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(resolvedOut, 'gate-result.json', { mustExist: false, rejectSymlinkLeaf: true });

  const slug = sanitizeProjectSlug(resolvedProject);
  const safeRemoteDir = validateRemoteWindowsDir(
    remoteDir ?? joinWinPath(DEFAULT_REMOTE_WORK_ROOT, slug),
    '--remote-dir',
  );

  // Scan local project safely (containment + SHA-256)
  const localManifest = scanLocalProjectForSync(resolvedProject);

  // De-AI prose & UI guard (default ON; bypass with --no-de-ai)
  let deAiReport = null;
  if (deAi !== false) {
    const deAiRes = lintDeAi({ projectDir: resolvedProject, rulesPath: deAiRulesPath });
    deAiReport = deAiRes.report;
    if (!deAiRes.ok) {
      const failures = deAiRes.report.findings.map(
        (f) => `[de-ai:${f.ruleId}] ${f.file}:${f.line} matched "${f.matched}"`,
      );
      return {
        ok: false,
        exitCode: 1,
        ...(dryRun ? { dryRun: true } : {}),
        mode: 'remote-gpu',
        phase: 'de-ai',
        driver: 'godot4',
        host: safeHost,
        deAiReport,
        deAiFindings: deAiRes.report.findings,
        failures,
      };
    }
  }

  const gdScripts = Object.keys(localManifest.files)
    .filter((f) => f.endsWith('.gd'))
    .sort()
    .map((f) => `res://${f}`);
  const sessions = partitionReplaySessions(replay);
  const [resW, resH] = replay.resolution;

  // In --dry-run, perform zero SSH spawns and return complete deterministic plan
  if (dryRun) {
    const syncPlan = computeDeltaSyncPlan(localManifest, null, safeSyncMode);
    const verifyPs = buildRemoteVerifyPowerShell({ remoteDir: safeRemoteDir });
    const probePlan = probeRemoteGodot({
      host: safeHost,
      remoteGodotBin: safeGodotBin,
      remoteGodotDir: safeGodotDir,
      remoteDir: safeRemoteDir,
      extraBusyProcesses: checkedPatterns,
      allowBusy,
      dryRun: true,
      execFileImpl,
      checkGpuBusyImpl,
    });
    return {
      ok: true,
      exitCode: 0,
      dryRun: true,
      mode: 'remote-gpu',
      driver: 'godot4',
      host: safeHost,
      remoteDir: safeRemoteDir,
      remoteGodotDir: safeGodotDir,
      remoteGodotBin: safeGodotBin,
      remoteRenderingDriver: safeRenderingDriver,
      syncMode: safeSyncMode,
      checkedPatterns,
      allowBusy: Boolean(allowBusy),
      warmupFrames: effectiveWarmupFrames,
      scriptCount: gdScripts.length,
      sessionsPlanned: sessions.length,
      syncPlan: {
        mode: syncPlan.mode,
        filesToUpload: syncPlan.filesUploaded,
        filesToDelete: syncPlan.filesDeleted,
        unchangedFiles: syncPlan.unchanged.length,
        bytesToUpload: syncPlan.bytesToUpload,
        needsImport: syncPlan.needsImport,
      },
      sshProbeArgsPreview: probePlan.sshArgs,
      verifyEncodedCommandBytes: encodePowerShellUtf16LE(verifyPs).length,
    };
  }

  // 1. Busy guard + remote probe
  const probe = probeRemoteGodot({
    host: safeHost,
    remoteGodotBin: safeGodotBin,
    remoteGodotDir: safeGodotDir,
    remoteDir: safeRemoteDir,
    extraBusyProcesses: checkedPatterns,
    allowBusy,
    dryRun: false,
    execFileImpl,
    checkGpuBusyImpl,
  });

  if (!probe.tarFound) {
    throw new Pilot2DError(
      `Remote host "${safeHost}" is missing tar.exe (required for delta sync and artifact pull)`,
      2,
      'REMOTE_TAR_NOT_FOUND',
    );
  }

  // 2. Compute SHA-256 delta sync plan against remote manifest
  const remoteHasImportCache = Boolean(probe.hasGodotImported && probe.hasClassCache !== false);
  const remoteManifestState = probe.syncManifest
    ? { ...probe.syncManifest, hasGodotImported: remoteHasImportCache, importPending: probe.importPending }
    : { files: {}, assetDigest: null, hasGodotImported: remoteHasImportCache, importPending: probe.importPending };
  const syncPlan = computeDeltaSyncPlan(localManifest, remoteManifestState, safeSyncMode);

  // Build override.cfg preserving any local project override.cfg content safely
  let existingOverrideText = '';
  const localOvPath = resolveContainedPath(resolvedProject, 'override.cfg', {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  if (fs.existsSync(localOvPath)) {
    existingOverrideText = fs.readFileSync(localOvPath, 'utf8');
  }
  const overrideCfgContent = buildOverrideCfgContent(resW, resH, existingOverrideText);

  // Build run-manifest.json (ALL untrusted replay/scene/checkpoint strings live strictly in JSON!)
  const runManifest = {
    version: 1,
    godotBin: probe.godotBin,
    renderingDriver: safeRenderingDriver,
    seed: replay.seed,
    fixedFps: replay.fixedFps ?? replay.fixedPhysicsFps ?? 60,
    ...(replay.fixedPhysicsFps !== undefined ? { fixedPhysicsFps: replay.fixedPhysicsFps } : {}),
    debugOverlay: Boolean(debugOverlay || replay.debugOverlay),
    debugCollisions: Boolean(debugCollisions || replay.debugCollisions),
    ...(Array.isArray(replay.filmstrips) && replay.filmstrips.length > 0
      ? { filmstrips: replay.filmstrips }
      : {}),
    warmupFrames: effectiveWarmupFrames,
    timeoutMs,
    needsImport: syncPlan.needsImport,
    scriptCount: gdScripts.length,
    deleteFiles: syncPlan.toDelete,
    overrideCfgContent,
    sessions: sessions.map((s) => ({
      launchArgs: s.launchArgs,
      checkpoints: s.checkpoints,
    })),
  };

  const nextSyncManifest = {
    version: 1,
    projectSlug: localManifest.projectSlug,
    assetDigest: localManifest.assetDigest,
    fileCount: localManifest.fileCount,
    totalBytes: localManifest.totalBytes,
    files: localManifest.files,
  };

  // Assemble POSIX ustar tar payload: delta project files + .pilot2d-run metadata
  const tarEntries = [];
  for (const relPath of syncPlan.toUpload) {
    const absPath = resolveContainedPath(resolvedProject, relPath, {
      mustExist: true,
      rejectSymlinkLeaf: true,
    });
    tarEntries.push({ name: relPath, data: fs.readFileSync(absPath) });
  }
  tarEntries.push({
    name: '.pilot2d-run/run-manifest.json',
    data: Buffer.from(JSON.stringify(runManifest, null, 2), 'utf8'),
  });
  tarEntries.push({
    name: '.pilot2d-run/preflight.gd',
    data: Buffer.from(buildPreflightGdScript(), 'utf8'),
  });
  tarEntries.push({
    name: '.pilot2d-run/scripts.txt',
    data: Buffer.from(gdScripts.join('\n') + (gdScripts.length > 0 ? '\n' : ''), 'utf8'),
  });
  tarEntries.push({
    name: '.pilot2d-run/sync-manifest.next.json',
    data: Buffer.from(JSON.stringify(nextSyncManifest, null, 2), 'utf8'),
  });
  if (syncPlan.needsImport) {
    tarEntries.push({
      name: '.pilot2d-run/import-pending.flag',
      data: Buffer.from(nextSyncManifest.assetDigest + '\n', 'utf8'),
    });
  }

  const syncStart = Date.now();
  const uploadTar = buildTarBuffer(tarEntries);
  await runSshPushTar({
    host: safeHost,
    remoteDir: safeRemoteDir,
    tarBuffer: uploadTar,
    spawnImpl,
    timeoutMs: Math.max(60_000, timeoutMs * 2),
  });
  const syncMs = Date.now() - syncStart;

  // 3. Execute single UTF-16LE -EncodedCommand remote runner
  const runStart = Date.now();
  const verifyPs = buildRemoteVerifyPowerShell({ remoteDir: safeRemoteDir });
  const { sshArgs: verifySshArgs } = buildSshEncodedPsArgs(safeHost, verifyPs);
  const runTimeoutMs = Math.max(60_000, timeoutMs * Math.max(2, sessions.length + 2));
  try {
    execFileImpl('ssh', verifySshArgs, { shell: false, timeout: runTimeoutMs, encoding: 'utf8' });
  } catch (err) {
    throw new Pilot2DError(
      `Remote Godot verification execution failed on "${safeHost}": ${err?.message ?? String(err)}`,
      2,
      'REMOTE_RUN_FAILED',
    );
  }
  const remoteRunMs = Date.now() - runStart;

  // 4. Pull and strictly validate remote artifact archive
  const pullStart = Date.now();
  const pulledTar = await runSshPullTar({
    host: safeHost,
    remoteDir: safeRemoteDir,
    spawnImpl,
    timeoutMs: Math.max(60_000, timeoutMs * 2),
  });
  const rawEntries = parseTarBuffer(pulledTar);
  const validEntries = validatePulledArtifactEntries(rawEntries, resolvedOut);

  ensureDir(resolvedOut);
  const pulledByName = new Map();
  for (const entry of validEntries) {
    pulledByName.set(entry.name, entry);
  }

  // Parse remote-run-result.json before writing user artifacts
  const remoteResEntry = pulledByName.get('remote-run-result.json');
  if (!remoteResEntry) {
    throw new Pilot2DError(
      'Remote run did not return remote-run-result.json',
      2,
      'REMOTE_RESULT_MISSING',
    );
  }
  const remoteResult = parseSafeJson(remoteResEntry.data.toString('utf8'), 'remote-run-result.json');

  // Persist non-internal pulled artifacts (PNG captures, logs, etc.) safely via writeFileContained
  const writtenArtifacts = [];
  for (const entry of validEntries) {
    if (entry.name === 'remote-run-result.json' || /^session-telemetry-\d+\.json$/.test(entry.name)) {
      continue;
    }
    writeFileContained(resolvedOut, entry.name, entry.data);
    writtenArtifacts.push(entry.name);
  }
  const pullMs = Date.now() - pullStart;

  // Handle remote preflight failure cleanly (exit 1 with structured diagnostics)
  const rawGodotVer = probe.godotVersion ?? '4.x';
  const engineVersionDefault = `godot-${String(rawGodotVer).split(/\s+/)[0]}`;

  if (remoteResult.phase === 'preflight' && !remoteResult.ok) {
    const pf = remoteResult.preflight ?? {};
    const parsedPf = parsePreflightDiagnostics(
      pf.stdout ?? '',
      pf.stderr ?? '',
      pf.timedOut ? -1 : (pf.exitCode ?? 1),
      gdScripts.length,
    );
    return {
      ok: false,
      exitCode: 1,
      phase: 'preflight',
      driver: 'godot4',
      mode: 'remote-gpu',
      engineVersion: rawGodotVer,
      preflight: parsedPf,
      failures: parsedPf.errors,
    };
  }

  if (remoteResult.phase === 'import' && !remoteResult.ok) {
    const imp = remoteResult.import ?? {};
    const reason = imp.timedOut
      ? 'Remote Godot headless --import timed out'
      : `Remote Godot headless --import exited with status ${imp.exitCode ?? 1}`;
    const detail = `${imp.stderr ?? ''}\n${imp.stdout ?? ''}`.trim();
    return {
      ok: false,
      exitCode: 1,
      phase: 'import',
      driver: 'godot4',
      mode: 'remote-gpu',
      engineVersion: rawGodotVer,
      failures: detail ? [reason, detail.slice(0, 1000)] : [reason],
    };
  }

  // 5. Merge per-session telemetry using the EXACT shared local helper
  const remoteSessions = Array.isArray(remoteResult.sessions) ? remoteResult.sessions : [];
  const sessionResults = [];
  const stderrErrors = [];
  let extraRuntimeErrors = 0;
  let extraWarnings = 0;

  for (const rs of remoteSessions) {
    const sIdx = rs?.index ?? sessionResults.length;
    if (rs?.timedOut) {
      extraRuntimeErrors += 1;
      stderrErrors.push(`Remote Godot session ${sIdx} timed out`);
    }
    const classified = classifyGodotStderrErrors(rs?.stderr ?? '', rs?.stdout ?? '');
    extraWarnings += classified.warnings;
    if (classified.errors.length > 0) {
      extraRuntimeErrors += classified.errors.length;
    }
    if (!rs?.timedOut && rs?.exitCode !== 0 && classified.errors.length === 0) {
      extraRuntimeErrors += 1;
      stderrErrors.push(`Remote Godot session ${sIdx} exited with non-zero status ${rs?.exitCode}`);
    }

    const telName = typeof rs?.telemetryFile === 'string' ? rs.telemetryFile : `session-telemetry-${sIdx}.json`;
    const telEntry = pulledByName.get(telName);
    if (!telEntry) {
      extraRuntimeErrors += 1;
      stderrErrors.push(...classified.errors, `Remote Godot session ${sIdx} did not emit session telemetry`);
      continue;
    }

    const st = parseSafeJson(telEntry.data.toString('utf8'), telName);
    sessionResults.push({
      telemetry: st,
      detectedErrs: classified.errors,
      warningCount: 0,
    });
  }

  const remoteMeta = {
    mode: 'remote-gpu',
    hostAlias: safeHost,
    gpuName: sanitizeGpuName(probe.gpuName),
    renderingDriver: safeRenderingDriver,
    syncMode: safeSyncMode,
    filesUploaded: syncPlan.filesUploaded,
    filesDeleted: syncPlan.filesDeleted,
    bytesTransferred: syncPlan.bytesToUpload,
    syncMs: Number(syncMs.toFixed(1)),
    remoteRunMs: Number(remoteRunMs.toFixed(1)),
    pullMs: Number(pullMs.toFixed(1)),
  };

  const merged = mergeSessionTelemetry({
    replay,
    warmupFrames: effectiveWarmupFrames,
    engineVersion: engineVersionDefault,
    sessionResults,
    extraRuntimeErrors,
    extraWarnings,
    stderrErrors,
    remoteMeta,
    runner: 'godot4',
  });

  if (!merged.ok || !merged.telemetry) {
    return {
      ok: false,
      exitCode: 1,
      phase: 'runtime',
      driver: 'godot4',
      mode: 'remote-gpu',
      engineVersion: merged.engineVersion,
      runtimeErrors: merged.totalRuntimeErrors,
      failures: merged.stderrErrors.length > 0 ? merged.stderrErrors : ['No checkpoints captured from remote Godot session'],
    };
  }

  const { telemetry, renderingDriver, renderingMethod, engineVersion } = merged;
  writeFileContained(resolvedOut, 'telemetry.json', JSON.stringify(telemetry, null, 2) + '\n', 'utf8');

  // 6. Evaluate gate + compose report artifacts locally
  const gateResult = evaluateRun({
    telemetry,
    gate,
    artBible,
    replay,
    framesDir: resolvedOut,
    strictFps: Boolean(strictFps),
  });
  if (merged.stderrErrors.length > 0) {
    gateResult.stderrErrors = merged.stderrErrors;
  }
  writeFileContained(resolvedOut, 'gate-result.json', JSON.stringify(gateResult, null, 2) + '\n', 'utf8');

  const shouldVideo = Boolean(video || (gate.outputs?.videoClipSec ?? 0) > 0);
  const composed = composeReport({
    telemetry,
    framesDir: resolvedOut,
    outDir: resolvedOut,
    gateResult,
    replay,
    video: shouldVideo,
  });

  return {
    ok: gateResult.ok,
    exitCode: gateResult.ok ? 0 : 1,
    phase: gateResult.ok ? 'done' : 'gate',
    driver: 'godot4',
    mode: 'remote-gpu',
    engineVersion,
    renderingDriver: renderingDriver ?? safeRenderingDriver,
    renderingMethod,
    checkedScripts: gdScripts.length,
    sessionsExecuted: sessions.length,
    remote: remoteMeta,
    telemetry,
    gateResult,
    outputs: {
      telemetry: 'telemetry.json',
      gateResult: 'gate-result.json',
      ...composed.outputs,
    },
    failures: gateResult.failures,
  };
}
