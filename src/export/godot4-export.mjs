import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  assertNoNullByte,
  ensureDir,
  escapeMarkup,
  Pilot2DError,
  sanitizeFileStem,
  spawnFileCapture,
} from '../security/safe-io.mjs';
import {
  ALLOWED_ANDROID_FORMATS,
  ALLOWED_EXPORT_MODES,
  ALLOWED_EXPORT_TARGETS,
  ALLOWED_WEB_THEMES,
  containsHostPath,
  EXPORT_REPORT_SCHEMA_URI,
  validateAppId,
  validateAppVersion,
  validateExportReport,
} from '../schema/export.mjs';
import {
  inspectZipEntriesSafe,
  redactHomePath,
  resolveExportToolchainInternal,
  resolveGodotDataDir,
} from './templates.mjs';
import { bundleSingleHtml, injectSandboxShimIntoWebExport } from './single-html.mjs';
import { encodePng } from '../imaging/png.mjs';

const TARGET_SET = new Set(ALLOWED_EXPORT_TARGETS);
const MODE_SET = new Set(ALLOWED_EXPORT_MODES);
const ANDROID_FORMAT_SET = new Set(ALLOWED_ANDROID_FORMATS);
const WEB_THEME_SET = new Set(ALLOWED_WEB_THEMES);

export const DEFAULT_WEB_MAX_GZIP_MB = 30;
export const MAX_WEB_SHELL_BYTES = 1024 * 1024; // 1 MiB
export const MAX_PCK_FILE_COUNT = 200_000;
export const MAX_PCK_PATH_LEN = 4096;
export const MAX_PCK_BYTES = 512 * 1024 * 1024; // 512 MiB
const UID_SCAN_SKIP_DIRS = new Set(['.git', '.godot', 'node_modules']);
const EXPORT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const PRESET_NAMES = Object.freeze({
  web: 'Pilot2D Web',
  macos: 'Pilot2D macOS',
  windows: 'Pilot2D Windows',
  ios: 'Pilot2D iOS',
  android: 'Pilot2D Android',
});

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const SIGN_IDENTITY_RE = /^[A-Za-z0-9._()/:+\-, ]{1,128}$/;
const KEY_ALIAS_RE = /^[A-Za-z0-9._-]{1,64}$/;

const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]); // \0asm
const GDPC_MAGIC = Buffer.from('GDPC', 'ascii');
const MZ_MAGIC = Buffer.from('MZ', 'ascii');
const PE_MAGIC = Buffer.from([0x50, 0x45, 0x00, 0x00]); // PE\0\0
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function defaultExecCapture(binary, args, options = {}) {
  return spawnFileCapture(binary, args, {
    timeout: options.timeout ?? 300_000,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    ...(options.env ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function readHeaderBytes(filePath, count, offset = 0) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(count);
    const read = fs.readSync(fd, buf, 0, count, offset);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function toRelPosix(baseDir, absPath) {
  return path.relative(baseDir, absPath).split(path.sep).join('/');
}

export const DEFAULT_INCLUDE_FILTER = '*.json';
export const DEFAULT_EXCLUDE_FILTER = 'pilot2d/*,tests/*,docs/*';

const ANDROID_SECRET_ENV_KEYS = Object.freeze([
  'PILOT2D_ANDROID_KEYSTORE_PASS',
  'PILOT2D_ANDROID_KEY_PASS',
  'GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD',
  'GODOT_ANDROID_KEYSTORE_DEBUG_PASSWORD',
]);

function stripAndroidSecretEnv(envObj) {
  const clean = { ...(envObj || {}) };
  for (const key of ANDROID_SECRET_ENV_KEYS) {
    delete clean[key];
  }
  return clean;
}

function sanitizeDiagnostic(msg, extraPaths = [], secrets = []) {
  let out = String(msg ?? '').trim();
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.replaceAll(s, '[REDACTED]');
    }
  }
  const home = os.homedir();
  for (const p of [...extraPaths, home]) {
    if (p && typeof p === 'string' && p.length > 1) {
      out = out.replaceAll(p, '<redacted>');
    }
  }
  if (containsHostPath(out)) {
    out = out
      .replaceAll(/[A-Za-z]:\\[^\s"'<>|]+/g, '<host-path>')
      .replaceAll(/\/(?:Users|home|private\/var\/folders|var\/folders)\/[^\s"'<>|]+/gi, '<host-path>');
  }
  return out.slice(0, 500);
}

/**
 * Guard: every Godot child invocation in export mode MUST be pure headless with Dummy audio.
 */
export function assertHeadlessGodotArgs(args) {
  if (!Array.isArray(args) || !args.includes('--headless')) {
    throw new Pilot2DError(
      'Safety violation: Godot export invocation must include --headless',
      2,
      'HEADLESS_REQUIRED',
    );
  }
  const idx = args.indexOf('--audio-driver');
  if (idx < 0 || args[idx + 1] !== 'Dummy') {
    throw new Pilot2DError(
      'Safety violation: Godot export invocation must include --audio-driver Dummy',
      2,
      'HEADLESS_REQUIRED',
    );
  }
}

/**
 * Parse and validate `--targets` CSV (`web,macos,windows,ios,android` or `all`).
 */
export function parseExportTargets(rawTargets) {
  if (typeof rawTargets !== 'string' || rawTargets.trim().length === 0) {
    throw new Pilot2DError(
      `Missing or empty --targets. Expected comma-separated list of: ${ALLOWED_EXPORT_TARGETS.join(', ')} or "all"`,
      2,
      'INVALID_TARGET',
    );
  }
  const trimmed = rawTargets.trim().toLowerCase();
  if (trimmed === 'all') {
    return [...ALLOWED_EXPORT_TARGETS];
  }
  const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Pilot2DError(
      `Invalid --targets "${rawTargets}". Expected: ${ALLOWED_EXPORT_TARGETS.join(', ')} or "all"`,
      2,
      'INVALID_TARGET',
    );
  }
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    if (part === 'all') {
      for (const t of ALLOWED_EXPORT_TARGETS) {
        if (!seen.has(t)) {
          seen.add(t);
          out.push(t);
        }
      }
      continue;
    }
    if (!TARGET_SET.has(part)) {
      throw new Pilot2DError(
        `Unknown export target "${part}". Expected: ${ALLOWED_EXPORT_TARGETS.join(', ')} or "all"`,
        2,
        'INVALID_TARGET',
      );
    }
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

/**
 * Safely escape/validate a Godot INI double-quoted string value.
 * Rejects CR, LF, NUL, double-quote, and backslash characters to prevent INI injection.
 */
export function escapeGodotIniString(value, label = 'value') {
  if (typeof value !== 'string') {
    throw new Pilot2DError(`Invalid ${label}: expected string`, 2, 'INVALID_PRESET_VALUE');
  }
  if (
    value.includes('\r') ||
    value.includes('\n') ||
    value.includes('\0') ||
    value.includes('"') ||
    value.includes('\\')
  ) {
    throw new Pilot2DError(
      `Invalid ${label}: contains forbidden INI/escape characters (newline, NUL, quote, or backslash)`,
      2,
      'INVALID_PRESET_VALUE',
    );
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Pilot2DError(`Invalid ${label}: contains control characters`, 2, 'INVALID_PRESET_VALUE');
  }
  return `"${value}"`;
}

function escapeGodotPathString(value, label = 'path') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Pilot2DError(`Invalid ${label}: expected non-empty path string`, 2, 'INVALID_PRESET_VALUE');
  }
  const normalized = value.replaceAll('\\', '/');
  return escapeGodotIniString(normalized, label);
}

/**
 * Validate a directory path exists (or can be created) and is NOT a symlink.
 */
function assertNotSymlinkPath(targetPath, label) {
  assertNoNullByte(targetPath, label);
  const resolved = path.resolve(targetPath);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(
        `Path containment violation: refusing to use symlink for ${label}`,
        2,
        'SYMLINK_ESCAPE',
      );
    }
    return { exists: true, stat, resolved };
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err.code === 'ENOENT') {
      return { exists: false, stat: null, resolved };
    }
    throw new Pilot2DError(`Cannot inspect ${label}: ${err.message}`, 2, 'IO_ERROR');
  }
}

/**
 * Validate a strict ASCII export slug (`/^[a-z0-9][a-z0-9._-]{0,63}$/`).
 */
/**
 * Derive an Apple/macOS/iOS-safe reverse-DNS default `--app-id` from an export slug.
 * Strictly emits lowercase `[a-z0-9-]` with zero underscores, starting with an ASCII letter.
 */
export function deriveDefaultAppIdFromSlug(slug) {
  let safe = String(slug ?? '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!safe) {
    safe = 'app';
  } else if (!/^[a-z]/.test(safe)) {
    safe = `app-${safe}`;
  }
  safe = safe.slice(0, 32).replace(/-+$/, '');
  if (!safe || !/^[a-z]/.test(safe)) safe = 'app';
  return `com.pilot2d.${safe}`;
}

export function validateExportSlug(slug) {
  if (typeof slug !== 'string' || !EXPORT_SLUG_RE.test(slug)) {
    throw new Pilot2DError(
      `Invalid --slug "${String(slug ?? '')}". Expected lowercase ASCII /^[a-z0-9][a-z0-9._-]{0,63}$/`,
      2,
      'INVALID_SLUG',
    );
  }
  return slug;
}

function sanitizeAsciiSlugCandidate(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const asciiOnly = raw.replaceAll(/[^\x20-\x7e]/g, '');
  const stem = sanitizeFileStem(asciiOnly, '').toLowerCase();
  const trimmed = stem.replace(/^[^a-z0-9]+/, '').slice(0, 64).replace(/[._-]+$/, '');
  return EXPORT_SLUG_RE.test(trimmed) ? trimmed : '';
}

/**
 * Snapshot relative POSIX paths of all non-symlink `*.uid` files inside `projectDir`
 * (skipping `.git`, `.godot`, `node_modules` and rejecting symlink escapes).
 */
export function snapshotUidFiles(projectDir) {
  const realRoot = fs.realpathSync(path.resolve(projectDir));
  const result = new Set();

  function walk(absDir) {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (UID_SCAN_SKIP_DIRS.has(entry.name)) continue;
      const absPath = path.join(absDir, entry.name);
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink()) {
        let targetReal;
        try {
          targetReal = fs.realpathSync(absPath);
        } catch {
          throw new Pilot2DError(
            `Path containment violation: dangling symlink "${entry.name}" inside project`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        const relEsc = path.relative(realRoot, targetReal);
        if (relEsc.startsWith('..') || path.isAbsolute(relEsc)) {
          throw new Pilot2DError(
            `Path containment violation: symlink "${entry.name}" escapes project root`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        continue;
      }
      if (st.isDirectory()) {
        walk(absPath);
      } else if (st.isFile() && entry.name.endsWith('.uid')) {
        result.add(toRelPosix(realRoot, absPath));
      }
    }
  }

  walk(realRoot);
  return result;
}

/**
 * Remove only newly created non-symlink `*.uid` files not present in `preSnapshot`.
 */
export function cleanupNewUidFiles(projectDir, preSnapshot) {
  const removed = [];
  if (!preSnapshot || typeof preSnapshot.has !== 'function') return removed;
  const realRoot = fs.realpathSync(path.resolve(projectDir));

  function walk(absDir) {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (UID_SCAN_SKIP_DIRS.has(entry.name)) continue;
      const absPath = path.join(absDir, entry.name);
      let st;
      try {
        st = fs.lstatSync(absPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(absPath);
      } else if (st.isFile() && entry.name.endsWith('.uid')) {
        const rel = toRelPosix(realRoot, absPath);
        if (!preSnapshot.has(rel)) {
          try {
            fs.unlinkSync(absPath);
            removed.push(rel);
          } catch {
            // Best-effort cleanup
          }
        }
      }
    }
  }

  walk(realRoot);
  return removed;
}

/**
 * Build a self-contained, zero-external-CDN branded Godot 4 HTML loading shell.
 */
export function buildBrandedWebShellHtml({ theme = 'default', title = '' } = {}) {
  if (!WEB_THEME_SET.has(theme)) {
    throw new Pilot2DError(
      `Invalid --web-theme "${String(theme ?? '')}". Expected: ${ALLOWED_WEB_THEMES.join(', ')}`,
      2,
      'INVALID_WEB_THEME',
    );
  }
  const safeTitle = typeof title === 'string' && title.trim().length > 0
    ? escapeMarkup(title.trim())
    : '$GODOT_PROJECT_NAME';

  const palettes = {
    default: {
      bg: '#111318',
      bgRadial: '#1c2230',
      fg: '#e6e9ef',
      muted: '#8f99ab',
      accent: '#4b90e2',
      track: '#232a38',
      border: '#2d3548',
      noticeBg: '#1c171b',
      noticeBorder: '#8b3a3a',
      font: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      letterSpacing: '0.06em',
    },
    minimal: {
      bg: '#16171a',
      bgRadial: '#1b1d22',
      fg: '#eceef2',
      muted: '#8b919c',
      accent: '#d0d7de',
      track: '#2c3038',
      border: '#323741',
      noticeBg: '#1e1b1c',
      noticeBorder: '#a04545',
      font: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      letterSpacing: '0.12em',
    },
    noir: {
      bg: '#0d0d10',
      bgRadial: '#19161b',
      fg: '#e8e0d0',
      muted: '#9b8f82',
      accent: '#a63a3a',
      track: '#231e21',
      border: '#352d30',
      noticeBg: '#1a1113',
      noticeBorder: '#8f2e2e',
      font: 'Georgia, "Times New Roman", "Noto Serif", serif',
      letterSpacing: '0.16em',
    },
  };
  const p = palettes[theme];

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, user-scalable=no, initial-scale=1.0">
<link rel="icon" href="data:,">
<title>${safeTitle}</title>
$GODOT_HEAD_INCLUDE
<style>
*, *::before, *::after { box-sizing: border-box; }
html, body, #canvas {
  margin: 0;
  padding: 0;
  border: 0;
  width: 100%;
  height: 100%;
}
body {
  background: radial-gradient(circle at 50% 42%, ${p.bgRadial} 0%, ${p.bg} 72%);
  color: ${p.fg};
  font-family: ${p.font};
  overflow: hidden;
  touch-action: none;
}
#canvas {
  display: block;
}
#canvas:focus {
  outline: none;
}
#status {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: radial-gradient(circle at 50% 42%, ${p.bgRadial} 0%, ${p.bg} 74%);
  padding: 2rem;
  z-index: 10;
  transition: opacity 260ms ease;
}
#status.hidden {
  opacity: 0;
  pointer-events: none;
}
.loader-frame {
  width: min(420px, 86vw);
  text-align: center;
  padding: 2rem 1.75rem;
  border: 1px solid ${p.border};
  background: rgba(0, 0, 0, 0.28);
}
.loader-title {
  margin: 0 0 1.25rem;
  font-size: 1.15rem;
  font-weight: 500;
  letter-spacing: ${p.letterSpacing};
  text-transform: uppercase;
  color: ${p.fg};
}
#status-progress-bar {
  position: relative;
  width: 100%;
  height: 4px;
  background: ${p.track};
  overflow: hidden;
}
#status-progress-fill {
  height: 100%;
  width: 0%;
  background: ${p.accent};
  transition: width 120ms linear;
}
#status-progress-bar.indeterminate #status-progress-fill {
  width: 34%;
  animation: pilot2d-slide 1.2s ease-in-out infinite;
}
@keyframes pilot2d-slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}
#status-caption {
  margin-top: 0.75rem;
  font-size: 0.75rem;
  letter-spacing: 0.08em;
  color: ${p.muted};
}
#status-notice {
  display: none;
  margin-top: 1.25rem;
  width: 100%;
  padding: 0.9rem 1rem;
  border: 1px solid ${p.noticeBorder};
  background: ${p.noticeBg};
  color: ${p.fg};
  font-size: 0.85rem;
  line-height: 1.45;
  text-align: left;
  white-space: pre-wrap;
  word-break: break-word;
}
#status-notice.visible {
  display: block;
}
</style>
</head>
<body data-pilot2d-theme="${theme}">
<canvas id="canvas">Your browser does not support HTML5 canvas.</canvas>
<div id="status" role="status" aria-live="polite">
  <div class="loader-frame">
    <h1 class="loader-title">${safeTitle}</h1>
    <div id="status-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
      <div id="status-progress-fill"></div>
    </div>
    <div id="status-caption">Loading...</div>
    <div id="status-notice" role="alert"></div>
  </div>
</div>
<script src="$GODOT_URL"></script>
<script>
(function () {
  'use strict';
  const GODOT_CONFIG = $GODOT_CONFIG;
  const GODOT_THREADS_ENABLED = $GODOT_THREADS_ENABLED;
  const canvasEl = document.getElementById('canvas');
  if (canvasEl && typeof canvasEl.focus === 'function') {
    const origCanvasFocus = canvasEl.focus.bind(canvasEl);
    canvasEl.focus = function pilot2dGuardedFocus() {
      if (typeof navigator !== 'undefined' && navigator.userActivation && !navigator.userActivation.hasBeenActive) {
        return;
      }
      return origCanvasFocus.apply(canvasEl, arguments);
    };
    if (typeof canvasEl.addEventListener === 'function') {
      canvasEl.addEventListener('pointerdown', function () {
        origCanvasFocus();
      });
    }
  }
  if (window.__pilot2dOpaqueOrigin && GODOT_CONFIG && typeof GODOT_CONFIG === 'object') {
    GODOT_CONFIG.persistentPaths = [];
  }
  if (
    GODOT_CONFIG &&
    typeof GODOT_CONFIG === 'object' &&
    typeof navigator !== 'undefined' &&
    navigator.userActivation &&
    !navigator.userActivation.hasBeenActive
  ) {
    GODOT_CONFIG.focusCanvas = false;
  }
  const engine = new Engine(GODOT_CONFIG);

  const statusEl = document.getElementById('status');
  const barEl = document.getElementById('status-progress-bar');
  const fillEl = document.getElementById('status-progress-fill');
  const captionEl = document.getElementById('status-caption');
  const noticeEl = document.getElementById('status-notice');

  function setStatusHidden() {
    if (statusEl) statusEl.classList.add('hidden');
  }

  function displayFailureNotice(err) {
    const message = err instanceof Error ? err.message : String(err || 'Unknown startup error');
    console.error('[pilot2d-web]', message);
    if (barEl) barEl.style.display = 'none';
    if (captionEl) captionEl.textContent = 'Startup failed';
    if (noticeEl) {
      noticeEl.textContent = message;
      noticeEl.classList.add('visible');
    }
  }

  const missing = Engine.getMissingFeatures({ threads: GODOT_THREADS_ENABLED });
  if (missing.length !== 0) {
    displayFailureNotice('Missing required Web features:\\n' + missing.join('\\n'));
    return;
  }

  engine.startGame({
    onProgress: function (current, total) {
      if (current > 0 && total > 0) {
        const pct = Math.max(0, Math.min(100, Math.round((current / total) * 100)));
        if (barEl) {
          barEl.classList.remove('indeterminate');
          barEl.setAttribute('aria-valuenow', String(pct));
        }
        if (fillEl) fillEl.style.width = pct + '%';
        if (captionEl) captionEl.textContent = pct + '%';
      } else {
        if (barEl) barEl.classList.add('indeterminate');
      }
    },
  }).then(setStatusHidden, displayFailureNotice);
}());
</script>
</body>
</html>
`;
}

/**
 * Pure-Node bounded parser for Godot GDPC v2/v3/v4 `.pck` archives.
 * Accepts a file path string or Buffer; returns `{ formatVersion, fileCount, totalEmbeddedBytes, topAssets }`.
 */
export function inspectGodotPck(
  pckInput,
  {
    maxFileCount = MAX_PCK_FILE_COUNT,
    maxPathLen = MAX_PCK_PATH_LEN,
    maxBytes = MAX_PCK_BYTES,
  } = {},
) {
  let buf;
  if (Buffer.isBuffer(pckInput)) {
    if (pckInput.length > maxBytes) {
      throw new Pilot2DError(
        `PCK buffer exceeds size limit (${pckInput.length} > ${maxBytes} bytes)`,
        2,
        'PCK_TOO_LARGE',
      );
    }
    buf = pckInput;
  } else if (typeof pckInput === 'string' && pckInput.length > 0) {
    assertNoNullByte(pckInput, 'pckPath');
    const stat = fs.lstatSync(pckInput);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Pilot2DError('Refusing to inspect non-regular or symlinked .pck file', 2, 'PCK_INVALID');
    }
    if (stat.size > maxBytes) {
      throw new Pilot2DError(
        `PCK file exceeds size limit (${stat.size} > ${maxBytes} bytes)`,
        2,
        'PCK_TOO_LARGE',
      );
    }
    buf = fs.readFileSync(pckInput);
  } else {
    throw new Pilot2DError('Invalid .pck input: expected file path or Buffer', 2, 'PCK_INVALID');
  }

  if (buf.length < 32) {
    throw new Pilot2DError('Truncated .pck header (< 32 bytes)', 2, 'PCK_INVALID');
  }
  if (!buf.subarray(0, 4).equals(GDPC_MAGIC)) {
    throw new Pilot2DError('Invalid .pck file: missing GDPC magic', 2, 'PCK_INVALID');
  }

  const formatVersion = buf.readUInt32LE(4);
  if (formatVersion !== 2 && formatVersion !== 3 && formatVersion !== 4) {
    throw new Pilot2DError(
      `Unsupported GDPC format version ${formatVersion} (expected 2, 3, or 4)`,
      2,
      'PCK_UNSUPPORTED_VERSION',
    );
  }

  const flags = buf.readUInt32LE(20);
  if ((flags & 1) !== 0) {
    throw new Pilot2DError(
      'Encrypted Godot .pck directory is not supported for asset auditing',
      2,
      'PCK_ENCRYPTED',
    );
  }

  let dirOffset;
  if (formatVersion === 2) {
    // Header: 4 (magic) + 4*5 (ver/flags) + 8 (fileBase) + 16*4 (reserved) = 96 bytes
    dirOffset = 96;
    if (buf.length < dirOffset + 4) {
      throw new Pilot2DError('Truncated GDPC v2 header or directory count', 2, 'PCK_INVALID');
    }
  } else {
    // GDPC v3/v4: 4 (magic) + 4*5 (ver/flags) + 8 (fileBase) + 8 (dirOffset) + 16*4 (reserved) = 104 bytes
    if (buf.length < 104) {
      throw new Pilot2DError(`Truncated GDPC v${formatVersion} header (< 104 bytes)`, 2, 'PCK_INVALID');
    }
    const dirOffsetBig = buf.readBigUInt64LE(32);
    if (dirOffsetBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Pilot2DError('GDPC directory offset exceeds safe integer range', 2, 'PCK_INVALID');
    }
    dirOffset = Number(dirOffsetBig);
    if (dirOffset < 104 || dirOffset + 4 > buf.length) {
      throw new Pilot2DError(
        `GDPC v${formatVersion} directory offset out of bounds (${dirOffset} / ${buf.length})`,
        2,
        'PCK_INVALID',
      );
    }
  }

  let pos = dirOffset;
  const fileCount = buf.readUInt32LE(pos);
  pos += 4;
  if (fileCount > maxFileCount) {
    throw new Pilot2DError(
      `GDPC fileCount ${fileCount} exceeds safety limit of ${maxFileCount}`,
      2,
      'PCK_INVALID',
    );
  }

  const assets = [];
  let totalEmbeddedBytes = 0;

  for (let i = 0; i < fileCount; i += 1) {
    if (pos + 4 > buf.length) {
      throw new Pilot2DError(`Truncated GDPC entry path length at index ${i}`, 2, 'PCK_INVALID');
    }
    const pathLen = buf.readUInt32LE(pos);
    pos += 4;
    if (pathLen === 0 || pathLen > maxPathLen || pos + pathLen > buf.length) {
      throw new Pilot2DError(
        `Invalid or out-of-bounds GDPC path length (${pathLen}) at index ${i}`,
        2,
        'PCK_INVALID',
      );
    }
    const rawPathBuf = buf.subarray(pos, pos + pathLen);
    pos += pathLen;

    // Strip trailing NUL padding bytes used by Godot for 4-byte alignment
    let end = rawPathBuf.length;
    while (end > 0 && rawPathBuf[end - 1] === 0) {
      end -= 1;
    }
    const decoded = rawPathBuf.subarray(0, end).toString('utf8');
    if (decoded.length === 0 || decoded.includes('\0') || decoded.includes('\\')) {
      throw new Pilot2DError(`Invalid GDPC entry path at index ${i}`, 2, 'PCK_INVALID');
    }
    const withoutScheme = decoded.startsWith('res://') ? decoded.slice('res://'.length) : decoded;
    if (withoutScheme.startsWith('/') || withoutScheme.split('/').some((seg) => seg === '..' || seg === '')) {
      throw new Pilot2DError(`Unsafe GDPC entry path at index ${i}`, 2, 'PCK_INVALID');
    }
    if (containsHostPath(withoutScheme)) {
      throw new Pilot2DError(`GDPC entry path contains host path prefix at index ${i}`, 2, 'PCK_INVALID');
    }

    // 8 (offset) + 8 (size) + 16 (md5) + 4 (flags) = 36 bytes
    if (pos + 36 > buf.length) {
      throw new Pilot2DError(`Truncated GDPC entry metadata at index ${i}`, 2, 'PCK_INVALID');
    }
    const sizeBig = buf.readBigUInt64LE(pos + 8);
    if (sizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Pilot2DError(`GDPC entry size exceeds safe integer range at index ${i}`, 2, 'PCK_INVALID');
    }
    const entryFlags = buf.readUInt32LE(pos + 32);
    pos += 36;

    const sizeBytes = Number(sizeBig);
    // Skip deleted/removal markers (bit 1)
    if ((entryFlags & 2) === 0) {
      totalEmbeddedBytes += sizeBytes;
      assets.push({
        path: `res://${withoutScheme}`,
        sizeBytes,
      });
    }
  }

  assets.sort((a, b) => (b.sizeBytes - a.sizeBytes) || a.path.localeCompare(b.path));
  const topAssets = assets.slice(0, 10);

  return {
    formatVersion,
    fileCount,
    totalEmbeddedBytes,
    topAssets,
  };
}

function computeWebAudit({ webDir, maxGzipMb = DEFAULT_WEB_MAX_GZIP_MB, webTheme = 'default' }) {
  const transferNames = ['index.html', 'index.js', 'index.wasm', 'index.pck'];
  let rawTransferBytes = 0;
  let gzipEstimateBytes = 0;
  for (const name of transferNames) {
    const filePath = path.join(webDir, name);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const data = fs.readFileSync(filePath);
      rawTransferBytes += data.length;
      gzipEstimateBytes += zlib.gzipSync(data, { level: 6 }).length;
    }
  }

  const maxGzipBytes = Math.round(maxGzipMb * 1024 * 1024);
  const pckPath = path.join(webDir, 'index.pck');
  let pckFormatVersion = null;
  let pckFileCount = 0;
  let topPckAssets = [];
  let pckAuditWarning = null;
  if (fs.existsSync(pckPath) && fs.statSync(pckPath).isFile()) {
    try {
      const pckInfo = inspectGodotPck(pckPath);
      pckFormatVersion = pckInfo.formatVersion;
      pckFileCount = pckInfo.fileCount;
      topPckAssets = pckInfo.topAssets;
    } catch (err) {
      pckAuditWarning = `Skipped .pck directory audit: ${sanitizeDiagnostic(err?.message ?? String(err), [webDir])}`;
    }
  }

  return {
    audit: {
      rawTransferBytes,
      gzipEstimateBytes,
      maxGzipBytes,
      overBudget: gzipEstimateBytes > maxGzipBytes,
      pckFormatVersion,
      pckFileCount,
      topPckAssets,
      webTheme,
    },
    warning: pckAuditWarning,
  };
}

/**
 * Detect project metadata (`appName`, `slug`, `renderingMethod`, `needsImport`) from `<project>/project.godot`.
 */
export function detectProjectMetadata(projectDir, { slugOverride = null } = {}) {
  const projCheck = assertNotSymlinkPath(projectDir, '--project');
  if (!projCheck.exists || !projCheck.stat.isDirectory()) {
    throw new Pilot2DError(`Project directory not found: "${path.basename(String(projectDir))}"`, 2, 'ENOENT');
  }
  const resolvedProj = projCheck.resolved;
  const projectGodotPath = path.join(resolvedProj, 'project.godot');
  const godotFileCheck = assertNotSymlinkPath(projectGodotPath, 'project.godot');
  if (!godotFileCheck.exists || !godotFileCheck.stat.isFile()) {
    throw new Pilot2DError('Project is missing project.godot', 2, 'PROJECT_INVALID');
  }

  const text = fs.readFileSync(projectGodotPath, 'utf8');
  const nameMatch = text.match(/^\s*config\/name\s*=\s*"([^"\r\n]*)"/m);
  const rawName = nameMatch ? nameMatch[1].trim() : path.basename(resolvedProj);
  const appName = rawName.length > 0 ? rawName : 'Pilot2D Game';

  let slug;
  if (slugOverride !== null && slugOverride !== undefined) {
    slug = validateExportSlug(slugOverride);
  } else {
    slug =
      sanitizeAsciiSlugCandidate(rawName) ||
      sanitizeAsciiSlugCandidate(path.basename(resolvedProj)) ||
      'pilot2d-app';
  }

  const rendererMatch = text.match(/^\s*renderer\/rendering_method\s*=\s*"([^"\r\n]*)"/m);
  const renderingMethod = rendererMatch ? rendererMatch[1].trim() : 'forward_plus';

  const importedDir = path.join(resolvedProj, '.godot', 'imported');
  const classCache = path.join(resolvedProj, '.godot', 'global_script_class_cache.cfg');
  const needsImport = !fs.existsSync(importedDir) || !fs.existsSync(classCache);

  return {
    projectDir: resolvedProj,
    appName,
    slug,
    renderingMethod,
    needsImport,
  };
}

function createTempExportIconPng(size = 1024) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const cx = (x - size / 2) / (size / 2);
      const cy = (y - size / 2) / (size / 2);
      const r = Math.hypot(cx, cy);
      // Simple dark slate background with a warm amber disc
      if (r < 0.52) {
        data[idx] = 224;
        data[idx + 1] = 152;
        data[idx + 2] = 64;
        data[idx + 3] = 255;
      } else {
        data[idx] = 24;
        data[idx + 1] = 28;
        data[idx + 2] = 36;
        data[idx + 3] = 255;
      }
    }
  }
  return encodePng({ width: size, height: size, data });
}

function injectProjectConfigIcon(projectGodotText, resPath) {
  if (/^\s*config\/icon\s*=\s*"[^"]+"/m.test(projectGodotText)) {
    return { text: projectGodotText, modified: false };
  }
  const appHeaderRe = /^\[application\]\s*$/m;
  if (appHeaderRe.test(projectGodotText)) {
    return {
      text: projectGodotText.replace(appHeaderRe, `[application]\n\nconfig/icon="${resPath}"`),
      modified: true,
    };
  }
  return {
    text: `${projectGodotText.trimEnd()}\n\n[application]\n\nconfig/icon="${resPath}"\n`,
    modified: true,
  };
}

function injectEtc2AstcSetting(projectGodotText) {
  if (/^\s*textures\/vram_compression\/import_etc2_astc\s*=\s*true\b/m.test(projectGodotText)) {
    return { text: projectGodotText, modified: false };
  }
  if (/^\s*textures\/vram_compression\/import_etc2_astc\s*=\s*false\b/m.test(projectGodotText)) {
    return {
      text: projectGodotText.replace(
        /^\s*textures\/vram_compression\/import_etc2_astc\s*=\s*false\b/m,
        'textures/vram_compression/import_etc2_astc=true',
      ),
      modified: true,
    };
  }
  const renderingHeaderRe = /^\[rendering\]\s*$/m;
  if (renderingHeaderRe.test(projectGodotText)) {
    return {
      text: projectGodotText.replace(
        renderingHeaderRe,
        '[rendering]\n\ntextures/vram_compression/import_etc2_astc=true',
      ),
      modified: true,
    };
  }
  return {
    text: `${projectGodotText.trimEnd()}\n\n[rendering]\n\ntextures/vram_compression/import_etc2_astc=true\n`,
    modified: true,
  };
}

/**
 * Compute an integer Android versionCode from a dotted version string (e.g. `1.2.3` -> `10203`).
 */
export function computeVersionCode(version) {
  const parts = validateAppVersion(version).split('.').map((n) => Number.parseInt(n, 10));
  const major = parts[0] ?? 1;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  const code = major * 10000 + minor * 100 + patch;
  return Math.max(1, Math.min(2_100_000_000, code));
}

/**
 * Generate a safe Godot 4 `export_presets.cfg` covering the requested targets.
 * Passwords are NEVER embedded in `export_presets.cfg` — release signing uses env vars.
 */
export function buildExportPresetsCfg({
  targets,
  appName = 'Pilot2D App',
  appId = 'com.example.pilot2d',
  version = '1.0.0',
  embedPck = false,
  appleTeamId = '',
  appleSignIdentity = '-',
  androidFormat = 'apk',
  androidKeystorePath = '',
  androidKeyAlias = '',
  includeFilter = DEFAULT_INCLUDE_FILTER,
  excludeFilter = DEFAULT_EXCLUDE_FILTER,
  customHtmlShellPath = '',
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Pilot2DError('At least one target is required to build export_presets.cfg', 2, 'INVALID_TARGET');
  }
  const safeAppId = validateAppId(appId);
  const safeVersion = validateAppVersion(version);
  if (!ANDROID_FORMAT_SET.has(androidFormat)) {
    throw new Pilot2DError(
      `Invalid --android-format "${androidFormat}". Expected: ${ALLOWED_ANDROID_FORMATS.join(', ')}`,
      2,
      'INVALID_ANDROID_FORMAT',
    );
  }
  if (appleTeamId && !TEAM_ID_RE.test(appleTeamId)) {
    throw new Pilot2DError(
      `Invalid --apple-team-id "${appleTeamId}". Expected 10 uppercase alphanumeric characters.`,
      2,
      'INVALID_APPLE_TEAM_ID',
    );
  }
  const safeSignIdentity = appleSignIdentity || '-';
  if (!SIGN_IDENTITY_RE.test(safeSignIdentity)) {
    throw new Pilot2DError(
      `Invalid --apple-sign-identity "${safeSignIdentity}". Contains disallowed characters.`,
      2,
      'INVALID_SIGN_IDENTITY',
    );
  }
  if (androidKeyAlias && !KEY_ALIAS_RE.test(androidKeyAlias)) {
    throw new Pilot2DError(
      `Invalid --android-key-alias "${androidKeyAlias}". Expected alphanumeric/._- (max 64 chars).`,
      2,
      'INVALID_KEY_ALIAS',
    );
  }

  const qAppName = escapeGodotIniString(appName, 'appName');
  const qAppId = escapeGodotIniString(safeAppId, 'appId');
  const qVersion = escapeGodotIniString(safeVersion, 'version');
  const effectiveIosTeamId = appleTeamId || '0000000000';
  const qTeamId = escapeGodotIniString(effectiveIosTeamId, 'appleTeamId');
  const qSignId = escapeGodotIniString(safeSignIdentity, 'appleSignIdentity');
  const qIncludeFilter = escapeGodotIniString(includeFilter, 'includeFilter');
  const qExcludeFilter = escapeGodotIniString(excludeFilter, 'excludeFilter');
  const versionCode = computeVersionCode(safeVersion);

  const sections = [];
  targets.forEach((target, idx) => {
    if (!TARGET_SET.has(target)) {
      throw new Pilot2DError(`Unsupported target "${target}"`, 2, 'INVALID_TARGET');
    }
    const header = [
      `[preset.${idx}]`,
      '',
      `name=${escapeGodotIniString(PRESET_NAMES[target], 'presetName')}`,
    ];

    if (target === 'web') {
      sections.push(
        [
          ...header,
          'platform="Web"',
          'runnable=true',
          'advanced_options=false',
          'dedicated_server=false',
          'custom_features=""',
          'export_filter="all_resources"',
          `include_filter=${qIncludeFilter}`,
          `exclude_filter=${qExcludeFilter}`,
          'export_path=""',
          'encryption_include_filters=""',
          'encryption_exclude_filters=""',
          'encrypt_pck=false',
          'encrypt_directory=false',
          '',
          `[preset.${idx}.options]`,
          '',
          'custom_template/debug=""',
          'custom_template/release=""',
          'variant/extensions_support=false',
          'variant/thread_support=false',
          'vram_texture_compression/for_desktop=true',
          'vram_texture_compression/for_mobile=false',
          'html/export_icon=true',
          `html/custom_html_shell=${customHtmlShellPath ? escapeGodotPathString(customHtmlShellPath, 'webShellPath') : '""'}`,
          'html/head_include=""',
          'html/canvas_resize_policy=2',
          'html/focus_canvas_on_start=true',
          'html/experimental_virtual_keyboard=false',
          'progressive_web_app/enabled=false',
        ].join('\n'),
      );
    } else if (target === 'macos') {
      const codesignMode = safeSignIdentity === '-' ? 3 : 3;
      sections.push(
        [
          ...header,
          'platform="macOS"',
          'runnable=true',
          'advanced_options=false',
          'dedicated_server=false',
          'custom_features=""',
          'export_filter="all_resources"',
          `include_filter=${qIncludeFilter}`,
          `exclude_filter=${qExcludeFilter}`,
          'export_path=""',
          'encryption_include_filters=""',
          'encryption_exclude_filters=""',
          'encrypt_pck=false',
          'encrypt_directory=false',
          '',
          `[preset.${idx}.options]`,
          '',
          'export/distribution_type=1',
          'binary_format/architecture="universal"',
          'custom_template/debug=""',
          'custom_template/release=""',
          `application/bundle_identifier=${qAppId}`,
          `application/short_version=${qVersion}`,
          `application/version=${qVersion}`,
          `application/signature=""`,
          `application/display_name=${qAppName}`,
          `codesign/codesign=${codesignMode}`,
          `codesign/identity=${qSignId}`,
          'codesign/certificate_file=""',
          'codesign/certificate_password=""',
          'codesign/provisioning_profile=""',
          'codesign/entitlements/custom_file=""',
          'notarization/notarization=0',
          'privacy/camera_usage_description=""',
          'privacy/microphone_usage_description=""',
        ].join('\n'),
      );
    } else if (target === 'windows') {
      sections.push(
        [
          ...header,
          'platform="Windows Desktop"',
          'runnable=true',
          'advanced_options=false',
          'dedicated_server=false',
          'custom_features=""',
          'export_filter="all_resources"',
          `include_filter=${qIncludeFilter}`,
          `exclude_filter=${qExcludeFilter}`,
          'export_path=""',
          'encryption_include_filters=""',
          'encryption_exclude_filters=""',
          'encrypt_pck=false',
          'encrypt_directory=false',
          '',
          `[preset.${idx}.options]`,
          '',
          'custom_template/debug=""',
          'custom_template/release=""',
          'binary_format/architecture="x86_64"',
          `binary_format/embed_pck=${embedPck ? 'true' : 'false'}`,
          'texture_format/s3tc_bptc=true',
          'texture_format/etc2_astc=false',
          'codesign/enable=false',
          'application/modify_resources=false',
          `application/file_version=${qVersion}`,
          `application/product_version=${qVersion}`,
          `application/product_name=${qAppName}`,
        ].join('\n'),
      );
    } else if (target === 'ios') {
      sections.push(
        [
          ...header,
          'platform="iOS"',
          'runnable=true',
          'advanced_options=false',
          'dedicated_server=false',
          'custom_features=""',
          'export_filter="all_resources"',
          `include_filter=${qIncludeFilter}`,
          `exclude_filter=${qExcludeFilter}`,
          'export_path=""',
          'encryption_include_filters=""',
          'encryption_exclude_filters=""',
          'encrypt_pck=false',
          'encrypt_directory=false',
          '',
          `[preset.${idx}.options]`,
          '',
          'custom_template/debug=""',
          'custom_template/release=""',
          'architectures/arm64=true',
          `application/app_store_team_id=${qTeamId}`,
          `application/bundle_identifier=${qAppId}`,
          `application/short_version=${qVersion}`,
          `application/version=${qVersion}`,
          `application/signature=""`,
          'application/min_ios_version="14.0"',
          'application/export_project_only=true',
          'capabilities/access_wifi=false',
          'capabilities/push_notifications=false',
        ].join('\n'),
      );
    } else if (target === 'android') {
      const useGradle = androidFormat === 'aab';
      const exportFormatVal = androidFormat === 'aab' ? 1 : 0;
      const qKeystore = androidKeystorePath
        ? escapeGodotPathString(androidKeystorePath, 'androidKeystorePath')
        : '""';
      const qAlias = androidKeyAlias ? escapeGodotIniString(androidKeyAlias, 'androidKeyAlias') : '""';
      sections.push(
        [
          ...header,
          'platform="Android"',
          'runnable=true',
          'advanced_options=false',
          'dedicated_server=false',
          'custom_features=""',
          'export_filter="all_resources"',
          `include_filter=${qIncludeFilter}`,
          `exclude_filter=${qExcludeFilter}`,
          'export_path=""',
          'encryption_include_filters=""',
          'encryption_exclude_filters=""',
          'encrypt_pck=false',
          'encrypt_directory=false',
          '',
          `[preset.${idx}.options]`,
          '',
          'custom_template/debug=""',
          'custom_template/release=""',
          `gradle_build/use_gradle_build=${useGradle ? 'true' : 'false'}`,
          `gradle_build/export_format=${exportFormatVal}`,
          'architectures/armeabi-v7a=false',
          'architectures/arm64-v8a=true',
          'architectures/x86=false',
          'architectures/x86_64=false',
          `version/code=${versionCode}`,
          `version/name=${qVersion}`,
          `package/unique_name=${qAppId}`,
          `package/name=${qAppName}`,
          'package/signed=true',
          `keystore/release=${qKeystore}`,
          `keystore/release_user=${qAlias}`,
          'keystore/release_password=""',
          'keystore/debug=""',
          'keystore/debug_user=""',
          'keystore/debug_password=""',
        ].join('\n'),
      );
    }
  });

  return sections.join('\n\n') + '\n';
}

function buildIsolatedGodotEditorSettings({ javaHome, androidSdk, debugKeystorePath }) {
  const lines = [
    '[gd_resource type="EditorSettings" format=3]',
    '',
    '[resource]',
  ];
  if (javaHome) {
    lines.push(`export/android/java_sdk_path = ${escapeGodotPathString(javaHome, 'javaHome')}`);
  }
  if (androidSdk) {
    lines.push(`export/android/android_sdk_path = ${escapeGodotPathString(androidSdk, 'androidSdk')}`);
  }
  if (debugKeystorePath) {
    lines.push(`export/android/debug_keystore = ${escapeGodotPathString(debugKeystorePath, 'debugKeystorePath')}`);
    lines.push('export/android/debug_keystore_user = "androiddebugkey"');
    lines.push('export/android/debug_keystore_pass = "android"');
  }
  return lines.join('\n') + '\n';
}

function createIsolatedGodotEnv({
  realTemplatesDir,
  minorVersion,
  javaHome,
  androidSdk,
  debugKeystorePath,
  baseEnv = process.env,
  platform = process.platform,
}) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-godot-home-'));
  const isoEnv = {
    ...baseEnv,
    ...(platform === 'linux' ? { XDG_DATA_HOME: path.join(tmpHome, '.local', 'share') } : {}),
  };
  const godotDataDir = resolveGodotDataDir({ homeDir: tmpHome, platform, env: isoEnv });
  ensureDir(godotDataDir);

  // Reuse official export_templates via symlink (zero copying of 1.26 GB)
  const realTemplatesParent = path.dirname(realTemplatesDir);
  if (fs.existsSync(realTemplatesParent)) {
    fs.symlinkSync(realTemplatesParent, path.join(godotDataDir, 'export_templates'));
  }

  const settingsContent = buildIsolatedGodotEditorSettings({
    javaHome,
    androidSdk,
    debugKeystorePath,
  });
  fs.writeFileSync(path.join(godotDataDir, `editor_settings-${minorVersion}.tres`), settingsContent, 'utf8');

  const pathParts = [];
  if (javaHome) pathParts.push(path.join(javaHome, 'bin'));
  if (androidSdk) pathParts.push(path.join(androidSdk, 'platform-tools'));
  if (baseEnv.PATH) pathParts.push(baseEnv.PATH);

  const env = {
    ...isoEnv,
    HOME: tmpHome,
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    ...(androidSdk ? { ANDROID_HOME: androidSdk, ANDROID_SDK_ROOT: androidSdk } : {}),
    PATH: pathParts.join(path.delimiter),
  };

  return {
    tmpHome,
    env,
    cleanup() {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    },
  };
}

function ensureDebugKeystore({ debugKeystorePath, keytoolBin, execFileImpl }) {
  if (fs.existsSync(debugKeystorePath)) {
    return { path: debugKeystorePath, created: false };
  }
  if (!keytoolBin) {
    throw new Pilot2DError(
      'keytool not found (OpenJDK 17+ required to generate Android debug keystore)',
      2,
      'JAVA_MISSING',
    );
  }
  ensureDir(path.dirname(debugKeystorePath));
  const passEnv = { ...process.env, PILOT2D_DEBUG_KSPASS: 'android' };
  const res = execFileImpl(
    keytoolBin,
    [
      '-genkeypair',
      '-v',
      '-keystore', debugKeystorePath,
      '-storetype', 'JKS',
      '-storepass:env', 'PILOT2D_DEBUG_KSPASS',
      '-keypass:env', 'PILOT2D_DEBUG_KSPASS',
      '-alias', 'androiddebugkey',
      '-keyalg', 'RSA',
      '-keysize', '2048',
      '-validity', '10000',
      '-dname', 'CN=Android Debug,O=Android,C=US',
    ],
    { timeout: 60_000, env: passEnv },
  );
  if (!res || res.error || res.status !== 0 || !fs.existsSync(debugKeystorePath)) {
    throw new Pilot2DError(
      `Failed to generate cached Android debug keystore: ${res?.error?.message ?? String(res?.stderr || '').trim()}`,
      2,
      'KEYSTORE_ERROR',
    );
  }
  return { path: debugKeystorePath, created: true };
}

function zipDirectoryContents({ cwd, outputZipPath, entries, execFileImpl }) {
  if (fs.existsSync(outputZipPath)) {
    fs.unlinkSync(outputZipPath);
  }
  const res = execFileImpl('zip', ['-qr', outputZipPath, ...entries], {
    cwd,
    timeout: 180_000,
  });
  if (!res || res.error || res.status !== 0 || !fs.existsSync(outputZipPath)) {
    throw new Pilot2DError(
      `Failed to create zip archive: ${res?.error?.message ?? String(res?.stderr || '').trim()}`,
      2,
      'ZIP_FAILED',
    );
  }
}

/**
 * Verify exported Web bundle (`index.html`, `\0asm` `index.wasm`, `GDPC` `index.pck`, and `.zip`).
 */
export function verifyWebArtifact({ webDir, zipPath }) {
  const indexHtml = path.join(webDir, 'index.html');
  const indexWasm = path.join(webDir, 'index.wasm');
  const indexPck = path.join(webDir, 'index.pck');
  const errors = [];

  if (!fs.existsSync(indexHtml) || fs.statSync(indexHtml).size === 0) {
    errors.push('Missing or empty index.html');
  }
  let wasmMagicOk = false;
  if (!fs.existsSync(indexWasm)) {
    errors.push('Missing index.wasm');
  } else {
    wasmMagicOk = readHeaderBytes(indexWasm, 4).equals(WASM_MAGIC);
    if (!wasmMagicOk) errors.push('index.wasm missing \\0asm WebAssembly magic');
  }
  let pckMagicOk = false;
  if (!fs.existsSync(indexPck)) {
    errors.push('Missing index.pck');
  } else {
    pckMagicOk = readHeaderBytes(indexPck, 4).equals(GDPC_MAGIC);
    if (!pckMagicOk) errors.push('index.pck missing GDPC magic');
  }
  let zipValid = false;
  let zipEntries = 0;
  if (!fs.existsSync(zipPath)) {
    errors.push('Missing web bundle zip');
  } else {
    zipValid = readHeaderBytes(zipPath, 4).equals(ZIP_MAGIC);
    if (!zipValid) {
      errors.push('Web bundle zip missing PK header magic');
    } else {
      const entries = inspectZipEntriesSafe(zipPath);
      zipEntries = entries.length;
      const names = new Set(entries.map((e) => e.name));
      for (const req of ['index.html', 'index.wasm', 'index.pck']) {
        if (!names.has(req)) errors.push(`Web bundle zip missing ${req}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    verification: {
      indexHtml: fs.existsSync(indexHtml),
      wasmMagicOk,
      pckMagicOk,
      zipValid,
      zipEntries,
    },
  };
}

/**
 * Pure-Node bounded Mach-O / universal fat header architecture reader.
 * Supports fat32/fat64 (BE/LE) and single-arch 32/64-bit (BE/LE) headers with zero external tools.
 */
const MAX_FAT_ARCH_ENTRIES = 32;
const MACHO_ARCH_ORDER = Object.freeze(['arm64', 'x86_64', 'i386', 'arm']);

function mapMachOCpuType(cpuType) {
  switch (cpuType >>> 0) {
    case 0x0100000c: return 'arm64';
    case 0x01000007: return 'x86_64';
    case 0x00000007: return 'i386';
    case 0x0000000c: return 'arm';
    default: return null;
  }
}

export function parseMachOArchitectures(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    return [];
  }
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.length < 8) {
    return [];
  }

  const magicBE = view.readUInt32BE(0);
  const found = new Set();

  const isFat32BE = magicBE === 0xcafebabe;
  const isFat32LE = magicBE === 0xbebafeca;
  const isFat64BE = magicBE === 0xcafebabf;
  const isFat64LE = magicBE === 0xbfbafeca;

  if (isFat32BE || isFat32LE || isFat64BE || isFat64LE) {
    const isBE = isFat32BE || isFat64BE;
    const entrySize = (isFat64BE || isFat64LE) ? 32 : 20;
    const nfatArch = isBE ? view.readUInt32BE(4) : view.readUInt32LE(4);
    if (nfatArch === 0 || nfatArch > MAX_FAT_ARCH_ENTRIES) {
      return [];
    }
    if (view.length < 8 + nfatArch * entrySize) {
      return [];
    }
    for (let i = 0; i < nfatArch; i += 1) {
      const entryOffset = 8 + i * entrySize;
      const cpuType = isBE ? view.readUInt32BE(entryOffset) : view.readUInt32LE(entryOffset);
      const arch = mapMachOCpuType(cpuType);
      if (arch) found.add(arch);
    }
  } else if (magicBE === 0xfeedfacf || magicBE === 0xcffaedfe) {
    if (view.length < 32) {
      return [];
    }
    const isBE = magicBE === 0xfeedfacf;
    const cpuType = isBE ? view.readUInt32BE(4) : view.readUInt32LE(4);
    const arch = mapMachOCpuType(cpuType);
    if (arch) found.add(arch);
  } else if (magicBE === 0xfeedface || magicBE === 0xcefaedfe) {
    if (view.length < 28) {
      return [];
    }
    const isBE = magicBE === 0xfeedface;
    const cpuType = isBE ? view.readUInt32BE(4) : view.readUInt32LE(4);
    const arch = mapMachOCpuType(cpuType);
    if (arch) found.add(arch);
  } else {
    return [];
  }

  return MACHO_ARCH_ORDER.filter((arch) => found.has(arch));
}

export function inspectMachOArchitectures(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return [];
  }
  assertNoNullByte(filePath, 'machOPath');
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return [];
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return [];
  }
  // Max fat_header (8) + MAX_FAT_ARCH_ENTRIES (32) * fat_arch_64 (32) = 1032 bytes
  const headerBuf = readHeaderBytes(filePath, 8 + MAX_FAT_ARCH_ENTRIES * 32, 0);
  return parseMachOArchitectures(headerBuf);
}

/**
 * Verify exported macOS Universal `.app` zip (pure-Node Mach-O header check for `arm64`+`x86_64`, `codesign --verify`).
 */
export function verifyMacosArtifact({ zipPath, execFileImpl = defaultExecCapture }) {
  const errors = [];
  if (!fs.existsSync(zipPath)) {
    return { ok: false, errors: ['Missing macOS zip artifact'], verification: { zipValid: false } };
  }
  const zipMagicOk = readHeaderBytes(zipPath, 4).equals(ZIP_MAGIC);
  if (!zipMagicOk) {
    return { ok: false, errors: ['macOS zip missing PK header magic'], verification: { zipValid: false } };
  }

  let entries = [];
  try {
    entries = inspectZipEntriesSafe(zipPath);
  } catch (err) {
    return { ok: false, errors: [err.message], verification: { zipValid: false } };
  }
  const appRoot = entries.find((e) => /^[^/]+\.app\//.test(e.name))?.name.split('/')[0] ?? null;
  if (!appRoot) {
    return { ok: false, errors: ['macOS zip missing .app bundle'], verification: { zipValid: true, hasAppBundle: false } };
  }

  if (process.platform !== 'darwin') {
    return {
      ok: true,
      errors: [],
      verification: {
        zipValid: true,
        hasAppBundle: true,
        zipEntries: entries.length,
        lipoChecked: false,
        codesignChecked: false,
      },
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-macos-verify-'));
  try {
    const unzipRes = execFileImpl('unzip', ['-q', '-o', zipPath, '-d', tmpDir], { timeout: 120_000 });
    if (!unzipRes || unzipRes.error || unzipRes.status !== 0) {
      errors.push('Failed to unpack macOS zip for verification');
      return { ok: false, errors, verification: { zipValid: true, hasAppBundle: true } };
    }
    const appPath = path.join(tmpDir, appRoot);
    const macosBinDir = path.join(appPath, 'Contents', 'MacOS');
    if (!fs.existsSync(macosBinDir)) {
      errors.push('macOS .app missing Contents/MacOS directory');
      return { ok: false, errors, verification: { zipValid: true, hasAppBundle: true } };
    }
    const bins = fs.readdirSync(macosBinDir);
    const mainBin = bins.length > 0 ? path.join(macosBinDir, bins[0]) : null;
    if (!mainBin) {
      errors.push('macOS .app missing executable inside Contents/MacOS');
      return { ok: false, errors, verification: { zipValid: true, hasAppBundle: true } };
    }

    const archs = inspectMachOArchitectures(mainBin);
    const hasArm64 = archs.includes('arm64');
    const hasX86_64 = archs.includes('x86_64');
    if (!hasArm64 || !hasX86_64) {
      errors.push(`macOS binary not verified universal (arm64=${hasArm64}, x86_64=${hasX86_64})`);
    }

    const signRes = execFileImpl('codesign', ['--verify', '--deep', '--strict', appPath], { timeout: 30_000 });
    const codesignOk = Boolean(signRes && signRes.status === 0);
    if (!codesignOk) {
      errors.push('codesign --verify --deep --strict failed on macOS .app');
    }

    return {
      ok: errors.length === 0,
      errors,
      verification: {
        zipValid: true,
        hasAppBundle: true,
        zipEntries: entries.length,
        hasArm64,
        hasX86_64,
        codesignOk,
        archs,
      },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Verify exported Windows Desktop `.exe` (`MZ` + `PE\0\0`), optional `.pck` (`GDPC`), and `.zip`.
 */
export function verifyWindowsArtifact({ exePath, pckPath, zipPath, embedPck = false }) {
  const errors = [];
  let mzOk = false;
  let peOk = false;
  let machineHex = null;
  if (!fs.existsSync(exePath)) {
    errors.push('Missing Windows .exe binary');
  } else {
    const stat = fs.statSync(exePath);
    if (stat.size < 0x40) {
      errors.push('Windows .exe truncated (< 64 bytes)');
    } else {
      const dosHdr = readHeaderBytes(exePath, 0x40, 0);
      mzOk = dosHdr.subarray(0, 2).equals(MZ_MAGIC);
      if (!mzOk) {
        errors.push('Windows .exe missing MZ DOS header');
      } else {
        const eLfanew = dosHdr.readUInt32LE(0x3c);
        if (eLfanew + 6 > stat.size) {
          errors.push('Windows .exe invalid PE header offset');
        } else {
          const peHdr = readHeaderBytes(exePath, 6, eLfanew);
          peOk = peHdr.subarray(0, 4).equals(PE_MAGIC);
          if (!peOk) {
            errors.push('Windows .exe missing PE\\0\\0 signature');
          } else {
            machineHex = '0x' + peHdr.readUInt16LE(4).toString(16);
          }
        }
      }
    }
  }

  let pckMagicOk = true;
  if (!embedPck) {
    if (!fs.existsSync(pckPath)) {
      pckMagicOk = false;
      errors.push('Missing Windows .pck file');
    } else {
      pckMagicOk = readHeaderBytes(pckPath, 4).equals(GDPC_MAGIC);
      if (!pckMagicOk) errors.push('Windows .pck missing GDPC magic');
    }
  }

  let zipValid = false;
  let zipEntries = 0;
  if (!fs.existsSync(zipPath)) {
    errors.push('Missing Windows zip bundle');
  } else {
    try {
      const entries = inspectZipEntriesSafe(zipPath, {
        maxEntries: 64,
        maxUncompressedBytes: 2 * 1024 * 1024 * 1024,
      });
      zipValid = true;
      zipEntries = entries.length;
      const names = new Set(entries.map((e) => e.name));
      const reqExe = path.basename(exePath);
      if (!names.has(reqExe)) {
        errors.push(`Windows zip bundle missing ${reqExe}`);
      }
      if (!embedPck) {
        const reqPck = path.basename(pckPath);
        if (!names.has(reqPck)) {
          errors.push(`Windows zip bundle missing ${reqPck}`);
        }
      }
    } catch (err) {
      errors.push(`Invalid Windows zip bundle: ${err?.message ?? String(err)}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    verification: {
      mzOk,
      peOk,
      machine: machineHex,
      embedPck,
      pckMagicOk,
      zipValid,
      ...(zipValid ? { zipEntries } : {}),
    },
  };
}

/**
 * Verify exported iOS `.xcodeproj` and optionally run headless `xcodebuild` Simulator build.
 */
export function verifyIosArtifact({
  iosDir,
  slug,
  mode = 'release',
  appleTeamId = '',
  noIosSimBuild = false,
  xcodeReady = false,
  execFileImpl = defaultExecCapture,
}) {
  const errors = [];
  const entries = fs.existsSync(iosDir) ? fs.readdirSync(iosDir) : [];
  const xcodeprojName = entries.find((n) => n.endsWith('.xcodeproj')) ?? null;
  const pckName = entries.find((n) => n.endsWith('.pck')) ?? null;

  if (!xcodeprojName) {
    errors.push('Missing exported .xcodeproj directory');
    return {
      ok: false,
      errors,
      artifactType: 'ios-xcodeproj',
      artifactAbsPath: null,
      verification: { hasXcodeproj: false, simBuildAttempted: false, simBuildPassed: false },
    };
  }

  const xcodeprojPath = path.join(iosDir, xcodeprojName);
  const pbxprojPath = path.join(xcodeprojPath, 'project.pbxproj');
  const hasPbxproj = fs.existsSync(pbxprojPath);
  if (!hasPbxproj) {
    errors.push('Exported .xcodeproj missing project.pbxproj');
  }

  let pckMagicOk = false;
  if (pckName) {
    pckMagicOk = readHeaderBytes(path.join(iosDir, pckName), 4).equals(GDPC_MAGIC);
    if (!pckMagicOk) errors.push(`iOS pack ${pckName} missing GDPC magic`);
  } else {
    errors.push('Missing exported iOS .pck file');
  }

  const shouldCompileCheck = !noIosSimBuild && !appleTeamId && xcodeReady && hasPbxproj;
  let simBuildAttempted = false;
  let simBuildPassed = false;
  let deviceBuildPassed = false;
  let builtSdk = null;
  let builtArch = null;
  let scheme = null;
  let machoVerified = false;
  let fileSummary = null;
  let simSliceMismatch = null;

  if (shouldCompileCheck) {
    const tmpDerivedData = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-ios-dd-'));
    try {
      const listRes = execFileImpl('xcodebuild', ['-list', '-json', '-project', xcodeprojPath], {
        timeout: 60_000,
      });
      if (listRes && listRes.status === 0 && listRes.stdout) {
        try {
          const parsed = JSON.parse(String(listRes.stdout));
          const schemes = parsed?.project?.schemes ?? [];
          scheme = schemes[0] ?? slug;
        } catch {
          scheme = slug;
        }
      } else {
        scheme = slug;
      }

      // Inspect simulator slice archs inside exported xcframeworks.
      // Official Godot 4.8.stable ships x86_64-only simulator libgodot.a alongside arm64-only AccessKit simulator slice.
      const detectArchs = (libPath) => {
        if (!fs.existsSync(libPath)) return null;
        const lipoRes = execFileImpl('lipo', ['-info', libPath], { timeout: 15_000 });
        if (!lipoRes || lipoRes.status !== 0) return null;
        const lipoOut = `${lipoRes.stdout || ''}\n${lipoRes.stderr || ''}`;
        const archs = new Set();
        if (/\barm64\b/.test(lipoOut)) archs.add('arm64');
        if (/\bx86_64\b/.test(lipoOut)) archs.add('x86_64');
        return archs.size > 0 ? archs : null;
      };

      const xcfName = entries.find((n) => n.endsWith('.xcframework') && !n.includes('AccessKit') && !n.includes('MoltenVK') && !n.includes('camera')) ?? null;
      const godotSimArchs = xcfName
        ? detectArchs(path.join(iosDir, xcfName, 'ios-arm64_x86_64-simulator', 'libgodot.a'))
        : null;
      const accessKitSimArchs = detectArchs(path.join(iosDir, 'AccessKit.xcframework', 'ios-arm64-simulator', 'libaccesskit.a'));

      let chosenSdk = 'iphonesimulator';
      let chosenArch = 'arm64';
      if (godotSimArchs && accessKitSimArchs) {
        const common = ['arm64', 'x86_64'].filter((a) => godotSimArchs.has(a) && accessKitSimArchs.has(a));
        if (common.length > 0) {
          chosenArch = common[0];
        } else {
          // Upstream template simulator slice mismatch -> compile real arm64 iphoneos unsigned .app
          chosenSdk = 'iphoneos';
          chosenArch = 'arm64';
          simSliceMismatch = `Simulator slice mismatch in Godot template (libgodot=${[...godotSimArchs].join(',')}, AccessKit=${[...accessKitSimArchs].join(',')}); built real arm64 iphoneos .app instead.`;
        }
      } else if (godotSimArchs) {
        chosenArch = godotSimArchs.has('arm64') ? 'arm64' : 'x86_64';
      }

      simBuildAttempted = chosenSdk === 'iphonesimulator';
      builtSdk = chosenSdk;
      builtArch = chosenArch;

      const configuration = mode === 'debug' ? 'Debug' : 'Release';
      const buildRes = execFileImpl(
        'xcodebuild',
        [
          '-project', xcodeprojPath,
          '-scheme', scheme,
          '-sdk', chosenSdk,
          '-configuration', configuration,
          '-derivedDataPath', tmpDerivedData,
          'CODE_SIGNING_ALLOWED=NO',
          `ARCHS=${chosenArch}`,
          'ONLY_ACTIVE_ARCH=YES',
          'build',
        ],
        { timeout: 600_000, maxBuffer: 64 * 1024 * 1024 },
      );

      if (!buildRes || buildRes.error || buildRes.status !== 0) {
        const tail = sanitizeDiagnostic(String(buildRes?.stderr || buildRes?.stdout || '').slice(-400), [tmpDerivedData, iosDir]);
        errors.push(`xcodebuild ${chosenSdk} build failed: ${tail || 'non-zero exit'}`);
      } else {
        const productsDir = path.join(tmpDerivedData, 'Build', 'Products', `${configuration}-${chosenSdk}`);
        const builtApps = fs.existsSync(productsDir)
          ? fs.readdirSync(productsDir).filter((n) => n.endsWith('.app'))
          : [];
        if (builtApps.length === 0) {
          errors.push(`xcodebuild succeeded but no ${chosenSdk} .app was found`);
        } else {
          const appName = builtApps[0];
          const appDir = path.join(productsDir, appName);
          const exeCandidate = path.join(appDir, path.basename(appName, '.app'));
          const binaryPath = fs.existsSync(exeCandidate) ? exeCandidate : null;
          if (!binaryPath) {
            errors.push(`${chosenSdk} .app missing main executable`);
          } else {
            const fileRes = execFileImpl('file', [binaryPath], { timeout: 15_000 });
            const rawFileOut = sanitizeDiagnostic(String(fileRes?.stdout || '').trim(), [tmpDerivedData, iosDir, appDir]);
            machoVerified = Boolean(fileRes && fileRes.status === 0 && /Mach-O/i.test(rawFileOut));
            fileSummary = rawFileOut ? rawFileOut.replace(/^[^:]+:\s*/, '') : null;
            if (!machoVerified) {
              errors.push(`${chosenSdk} .app executable failed Mach-O check`);
            } else if (chosenSdk === 'iphonesimulator') {
              simBuildPassed = true;
            } else {
              deviceBuildPassed = true;
            }
          }
        }
      }
    } finally {
      fs.rmSync(tmpDerivedData, { recursive: true, force: true });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    artifactType: appleTeamId
      ? 'ios-device-xcodeproj'
      : (simBuildPassed ? 'ios-sim-app' : (deviceBuildPassed ? 'ios-device-xcodeproj' : 'ios-xcodeproj')),
    artifactAbsPath: xcodeprojPath,
    verification: {
      hasXcodeproj: true,
      hasPbxproj,
      pckMagicOk,
      simBuildAttempted,
      simBuildPassed,
      deviceBuildPassed,
      ...(builtSdk ? { xcodeSdk: builtSdk } : {}),
      ...(builtArch ? { arch: builtArch } : {}),
      scheme,
      machoVerified,
      ...(fileSummary ? { machoType: fileSummary } : {}),
      ...(simSliceMismatch ? { simSliceMismatch } : {}),
      ...(appleTeamId ? { appleTeamConfigured: true } : {}),
    },
  };
}

/**
 * Verify exported Android `.apk` or `.aab` structure + `apksigner verify` (for APK).
 */
export function verifyAndroidArtifact({
  artifactPath,
  androidFormat = 'apk',
  apksignerBin = null,
  javaHome = null,
  secrets = [],
  execFileImpl = defaultExecCapture,
}) {
  const errors = [];
  if (!fs.existsSync(artifactPath)) {
    return {
      ok: false,
      errors: [`Missing Android ${androidFormat.toUpperCase()} artifact`],
      verification: { zipValid: false },
    };
  }
  const zipMagicOk = readHeaderBytes(artifactPath, 4).equals(ZIP_MAGIC);
  if (!zipMagicOk) {
    return {
      ok: false,
      errors: [`Android ${androidFormat.toUpperCase()} missing PK zip magic`],
      verification: { zipValid: false },
    };
  }

  let entries = [];
  try {
    entries = inspectZipEntriesSafe(artifactPath);
  } catch (err) {
    return { ok: false, errors: [err.message], verification: { zipValid: false } };
  }
  const nameSet = new Set(entries.map((e) => e.name));

  const requiredEntries = androidFormat === 'aab'
    ? [
        'base/manifest/AndroidManifest.xml',
        'base/dex/classes.dex',
        'base/lib/arm64-v8a/libgodot_android.so',
      ]
    : [
        'AndroidManifest.xml',
        'classes.dex',
        'lib/arm64-v8a/libgodot_android.so',
      ];
  const missingEntries = requiredEntries.filter((e) => !nameSet.has(e));
  for (const m of missingEntries) {
    errors.push(`Android ${androidFormat.toUpperCase()} missing required entry: ${m}`);
  }

  let apksignerChecked = false;
  let apksignerVerified = false;
  if (androidFormat === 'apk' && apksignerBin) {
    apksignerChecked = true;
    const signEnv = {
      ...stripAndroidSecretEnv(process.env),
      ...(javaHome ? { JAVA_HOME: javaHome, PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH || ''}` } : {}),
    };
    const res = execFileImpl(apksignerBin, ['verify', artifactPath], {
      timeout: 60_000,
      env: signEnv,
    });
    apksignerVerified = Boolean(res && !res.error && res.status === 0);
    if (!apksignerVerified) {
      errors.push(`apksigner verify failed: ${sanitizeDiagnostic(res?.stderr || res?.stdout || 'non-zero exit', [], secrets)}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    verification: {
      zipValid: true,
      zipEntries: entries.length,
      hasManifest: !missingEntries.some((m) => m.includes('AndroidManifest.xml')),
      hasClassesDex: !missingEntries.some((m) => m.includes('classes.dex')),
      hasArm64GodotLib: !missingEntries.some((m) => m.includes('libgodot_android.so')),
      apksignerChecked,
      apksignerVerified,
    },
  };
}

function collectRelFiles(outDir, absPaths) {
  const out = [];
  for (const p of absPaths) {
    if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
      out.push({
        path: toRelPosix(outDir, p),
        sizeBytes: fs.statSync(p).size,
        sha256: sha256File(p),
      });
    }
  }
  return out;
}

/**
 * Run headless Godot 4 cross-platform export across `web`, `macos`, `windows`, `ios`, `android`.
 * Guarantees:
 *  - Pure `--headless --audio-driver Dummy` (ZERO GUI spawns)
 *  - Original `<project>/export_presets.cfg` restored byte-for-byte in `finally`
 *  - Isolated Godot editor settings for Android (never mutates user's real Godot settings)
 *  - Keystore passwords read ONLY from env vars (never CLI argv)
 *  - Zero host absolute paths inside generated `export-report.json`
 */
export function exportGodot4Project({
  projectDir,
  targets: rawTargets = 'all',
  outDir = null,
  mode = 'release',
  appId = null,
  version = '1.0.0',
  embedPck = false,
  appleTeamId = '',
  appleSignIdentity = '-',
  noIosSimBuild = false,
  androidFormat = 'apk',
  androidKeystore = null,
  androidKeyAlias = null,
  includeFilter = DEFAULT_INCLUDE_FILTER,
  excludeFilter = DEFAULT_EXCLUDE_FILTER,
  javaHome = null,
  androidSdk = null,
  godotBin = null,
  slug = null,
  webTheme = 'default',
  webShell = null,
  webMaxGzipMb = DEFAULT_WEB_MAX_GZIP_MB,
  singleHtml = false,
  dryRun = false,
  env = process.env,
  homeDir = os.homedir(),
  execFileImpl = defaultExecCapture,
} = {}) {
  const startAll = Date.now();
  const targets = Array.isArray(rawTargets) ? rawTargets : parseExportTargets(rawTargets);
  if (targets.length === 0) {
    throw new Pilot2DError('At least one export target is required', 2, 'INVALID_TARGET');
  }
  for (const t of targets) {
    if (!TARGET_SET.has(t)) {
      throw new Pilot2DError(`Unknown export target "${t}"`, 2, 'INVALID_TARGET');
    }
  }
  if (!MODE_SET.has(mode)) {
    throw new Pilot2DError(`Invalid --mode "${mode}". Expected: ${ALLOWED_EXPORT_MODES.join(', ')}`, 2, 'INVALID_MODE');
  }
  if (!ANDROID_FORMAT_SET.has(androidFormat)) {
    throw new Pilot2DError(
      `Invalid --android-format "${androidFormat}". Expected: ${ALLOWED_ANDROID_FORMATS.join(', ')}`,
      2,
      'INVALID_ANDROID_FORMAT',
    );
  }

  if (singleHtml && !targets.includes('web')) {
    throw new Pilot2DError(
      'Flag --single-html requires "web" to be included in --targets.',
      2,
      'INVALID_FLAGS',
    );
  }
  if (!WEB_THEME_SET.has(webTheme)) {
    throw new Pilot2DError(
      `Invalid --web-theme "${String(webTheme ?? '')}". Expected: ${ALLOWED_WEB_THEMES.join(', ')}`,
      2,
      'INVALID_WEB_THEME',
    );
  }
  if (webShell && webTheme !== 'default') {
    throw new Pilot2DError(
      'Cannot combine --web-shell with a non-default --web-theme. Choose either --web-shell or --web-theme.',
      2,
      'CONFLICTING_FLAGS',
    );
  }
  if (typeof webMaxGzipMb !== 'number' || !Number.isFinite(webMaxGzipMb) || webMaxGzipMb <= 0 || webMaxGzipMb > 1024) {
    throw new Pilot2DError(
      `Invalid --web-max-gzip-mb "${String(webMaxGzipMb ?? '')}". Expected a positive number <= 1024.`,
      2,
      'INVALID_BUDGET',
    );
  }

  let resolvedCustomWebShell = '';
  let auditWebTheme = webTheme;
  if (webShell) {
    const shellCheck = assertNotSymlinkPath(webShell, '--web-shell');
    if (!shellCheck.exists || !shellCheck.stat.isFile()) {
      throw new Pilot2DError('Custom --web-shell HTML file not found', 2, 'ENOENT');
    }
    if (shellCheck.stat.size > MAX_WEB_SHELL_BYTES) {
      throw new Pilot2DError(
        `Custom --web-shell exceeds size limit (${shellCheck.stat.size} > ${MAX_WEB_SHELL_BYTES} bytes)`,
        2,
        'FILE_TOO_LARGE',
      );
    }
    resolvedCustomWebShell = shellCheck.resolved;
    auditWebTheme = 'custom';
  }

  const meta = detectProjectMetadata(projectDir, { slugOverride: slug });
  const resolvedOut = outDir
    ? assertNotSymlinkPath(outDir, '--out').resolved
    : path.join(meta.projectDir, 'dist');
  if (outDir) {
    assertNotSymlinkPath(outDir, '--out');
  }

  const resolvedAppId = appId ? validateAppId(appId) : validateAppId(deriveDefaultAppIdFromSlug(meta.slug));
  const resolvedVersion = validateAppVersion(version);

  const presetsPath = path.join(meta.projectDir, 'export_presets.cfg');
  assertNotSymlinkPath(presetsPath, 'export_presets.cfg');
  const projectGodotPath = path.join(meta.projectDir, 'project.godot');
  assertNotSymlinkPath(projectGodotPath, 'project.godot');

  const releaseStorePass = typeof env.PILOT2D_ANDROID_KEYSTORE_PASS === 'string'
    ? env.PILOT2D_ANDROID_KEYSTORE_PASS
    : '';
  const releaseKeyPass = typeof env.PILOT2D_ANDROID_KEY_PASS === 'string'
    ? env.PILOT2D_ANDROID_KEY_PASS
    : '';
  const activeSecrets = [
    releaseStorePass,
    releaseKeyPass,
    process.env.PILOT2D_ANDROID_KEYSTORE_PASS,
    process.env.PILOT2D_ANDROID_KEY_PASS,
  ].filter((s) => typeof s === 'string' && s.length > 0);
  const cleanDiag = (msg, extraPaths = []) => sanitizeDiagnostic(msg, extraPaths, activeSecrets);

  if (androidKeystore) {
    const ksCheck = assertNotSymlinkPath(androidKeystore, '--android-keystore');
    if (!ksCheck.exists || !ksCheck.stat.isFile()) {
      throw new Pilot2DError('Android keystore file not found', 2, 'ENOENT');
    }
    if (!releaseStorePass && !releaseKeyPass && !dryRun) {
      throw new Pilot2DError(
        'Missing PILOT2D_ANDROID_KEYSTORE_PASS environment variable (passwords are never accepted via CLI flags).',
        2,
        'KEYSTORE_PASS_MISSING',
      );
    }
  }
  if (androidFormat === 'aab' && !androidKeystore && !dryRun) {
    throw new Pilot2DError(
      'AAB export requires --android-keystore and PILOT2D_ANDROID_KEYSTORE_PASS env var.',
      2,
      'KEYSTORE_REQUIRED',
    );
  }

  let tempWebShellDir = null;
  let effectiveWebShellPath = resolvedCustomWebShell;
  if (!dryRun && targets.includes('web') && !effectiveWebShellPath && webTheme !== 'default') {
    tempWebShellDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-webshell-'));
    effectiveWebShellPath = path.join(tempWebShellDir, `shell-${webTheme}.html`);
    fs.writeFileSync(
      effectiveWebShellPath,
      buildBrandedWebShellHtml({ theme: webTheme, title: meta.appName }),
      'utf8',
    );
  }

  const presetsContent = buildExportPresetsCfg({
    targets,
    appName: meta.appName,
    appId: resolvedAppId,
    version: resolvedVersion,
    embedPck,
    appleTeamId,
    appleSignIdentity,
    androidFormat,
    androidKeystorePath: androidKeystore ? path.resolve(androidKeystore) : '',
    androidKeyAlias: androidKeyAlias || (androidKeystore ? 'release' : ''),
    includeFilter,
    excludeFilter,
    customHtmlShellPath: effectiveWebShellPath,
  });

  const toolchain = resolveExportToolchainInternal({
    godotBin,
    javaHome,
    androidSdk,
    homeDir,
    env,
    execFileImpl,
  });

  if (dryRun) {
    const plannedCommands = targets.map((t) => {
      const exportFlag = (t === 'android' && !androidKeystore) || mode === 'debug'
        ? '--export-debug'
        : '--export-release';
      const relOut = t === 'web'
        ? `web/index.html`
        : t === 'macos'
          ? `macos/${meta.slug}-macos.zip`
          : t === 'windows'
            ? `windows/${meta.slug}.exe`
            : t === 'ios'
              ? `ios/${meta.slug}.xcodeproj`
              : `android/${meta.slug}.${androidFormat}`;
      return [
        'godot',
        '--headless',
        '--audio-driver', 'Dummy',
        '--path', '<project>',
        exportFlag,
        PRESET_NAMES[t],
        relOut,
      ];
    });
    return {
      ok: true,
      dryRun: true,
      executed: false,
      projectSlug: meta.slug,
      appId: resolvedAppId,
      version: resolvedVersion,
      mode,
      targets,
      webTheme: auditWebTheme,
      webMaxGzipMb,
      singleHtml: Boolean(singleHtml),
      ...(singleHtml ? { plannedSingleHtmlFile: `web/${meta.slug}-single.html` } : {}),
      outDir: redactHomePath(resolvedOut, homeDir),
      templatesReady: toolchain.templatesReady,
      needsImport: meta.needsImport,
      presetsPreviewBytes: Buffer.byteLength(presetsContent, 'utf8'),
      plannedCommands,
    };
  }

  if (!toolchain.godot.found) {
    if (tempWebShellDir) fs.rmSync(tempWebShellDir, { recursive: true, force: true });
    throw new Pilot2DError('Godot 4 binary not found. Install Godot 4.8 or pass --godot-bin <path>.', 2, 'GODOT_MISSING');
  }
  if (!toolchain.templatesReady) {
    if (tempWebShellDir) fs.rmSync(tempWebShellDir, { recursive: true, force: true });
    throw new Pilot2DError(
      `Godot ${toolchain.templatesVersion} export templates missing (${toolchain.missingTemplates.join(', ')}). Run "pilot2d templates install".`,
      2,
      'TEMPLATES_MISSING',
    );
  }
  if (targets.includes('android')) {
    if (!toolchain.java.ready) {
      if (tempWebShellDir) fs.rmSync(tempWebShellDir, { recursive: true, force: true });
      throw new Pilot2DError('OpenJDK 17+ (with keytool) not found. Pass --java-home or set JAVA_HOME.', 2, 'JAVA_MISSING');
    }
    if (!toolchain.android.ready) {
      if (tempWebShellDir) fs.rmSync(tempWebShellDir, { recursive: true, force: true });
      throw new Pilot2DError('Android SDK (with build-tools apksigner and platform) not found. Pass --android-sdk or set ANDROID_HOME.', 2, 'ANDROID_SDK_MISSING');
    }
  }

  ensureDir(resolvedOut);
  const hadExistingPresets = fs.existsSync(presetsPath);
  const prevPresetsBackup = hadExistingPresets ? fs.readFileSync(presetsPath) : null;
  let preExportUidSet = null;
  try {
    preExportUidSet = snapshotUidFiles(meta.projectDir);
  } catch (err) {
    if (tempWebShellDir) fs.rmSync(tempWebShellDir, { recursive: true, force: true });
    throw err;
  }
  let prevProjectGodotBackup = null;
  let projectGodotModified = false;
  let tempIconPaths = [];

  let isolatedEnvHandle = null;
  const topWarnings = [];
  const topErrors = [];
  const topNotes = [];
  const targetResults = [];

  if (targets.includes('web') && meta.renderingMethod === 'forward_plus') {
    topWarnings.push('Project uses forward_plus rendering method; Web export targets WebGL2 (gl_compatibility recommended for widest browser support).');
  }

  try {
    fs.writeFileSync(presetsPath, presetsContent, 'utf8');

    // Godot 4.8 requires import_etc2_astc=true for mobile (iOS/Android) exports,
    // and iOS requires a non-empty app icon (config/icon) to populate all icon slots.
    // Temporarily patch in-memory-backed project.godot and restore byte-for-byte in finally.
    if (targets.includes('ios') || targets.includes('android')) {
      const origProjBuf = fs.readFileSync(projectGodotPath);
      let nextText = origProjBuf.toString('utf8');
      let modified = false;

      const patchedEtc = injectEtc2AstcSetting(nextText);
      if (patchedEtc.modified) {
        nextText = patchedEtc.text;
        modified = true;
        topNotes.push('Temporarily enabled textures/vram_compression/import_etc2_astc=true during mobile export and restored project.godot.');
      }

      if (targets.includes('ios')) {
        const iconMatch = nextText.match(/^\s*config\/icon\s*=\s*"([^"]+)"/m);
        const existingIconRel = iconMatch ? iconMatch[1].replace(/^res:\/\//, '') : null;
        const hasValidIcon = existingIconRel && fs.existsSync(path.join(meta.projectDir, existingIconRel));
        if (!hasValidIcon) {
          let chosenRel = null;
          let chosenAbs = null;
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const candidateRel = `.pilot2d-export-icon-${process.pid}-${crypto.randomBytes(4).toString('hex')}.png`;
            const candidateAbs = path.join(meta.projectDir, candidateRel);
            const occupied = [candidateAbs, `${candidateAbs}.import`, `${candidateAbs}.uid`].some((p) => {
              try {
                fs.lstatSync(p);
                return true;
              } catch (err) {
                return err?.code !== 'ENOENT';
              }
            });
            if (!occupied) {
              chosenRel = candidateRel;
              chosenAbs = candidateAbs;
              break;
            }
          }
          if (!chosenAbs || !chosenRel) {
            throw new Pilot2DError('Could not allocate unique temporary export icon path', 2, 'IO_ERROR');
          }
          assertNotSymlinkPath(chosenAbs, 'temporary export icon');
          fs.writeFileSync(chosenAbs, createTempExportIconPng(1024));
          tempIconPaths = [chosenAbs, `${chosenAbs}.import`, `${chosenAbs}.uid`];
          const patchedIcon = injectProjectConfigIcon(nextText, `res://${chosenRel}`);
          if (patchedIcon.modified) {
            nextText = patchedIcon.text;
            modified = true;
            topNotes.push('Generated temporary 1024x1024 placeholder app icon for iOS export (set config/icon in project.godot for custom icon).');
          }
        }
      }

      if (modified) {
        prevProjectGodotBackup = origProjBuf;
        fs.writeFileSync(projectGodotPath, nextText, 'utf8');
        projectGodotModified = true;
      }
    }

    let debugKeystorePath = toolchain.debugKeystore.path;
    if (targets.includes('android') && !androidKeystore) {
      ensureDebugKeystore({
        debugKeystorePath,
        keytoolBin: toolchain.java.keytoolBin,
        execFileImpl,
      });
    }

    const sanitizedBaseEnv = stripAndroidSecretEnv(env);
    if (targets.includes('android')) {
      isolatedEnvHandle = createIsolatedGodotEnv({
        realTemplatesDir: toolchain.templatesDir,
        minorVersion: toolchain.godot.minorVersion,
        javaHome: toolchain.java.home,
        androidSdk: toolchain.android.sdkRoot,
        debugKeystorePath,
        baseEnv: sanitizedBaseEnv,
      });
    }

    const baseGodotEnv = stripAndroidSecretEnv(isolatedEnvHandle ? isolatedEnvHandle.env : sanitizedBaseEnv);

    // Auto-import when `.godot/imported` or `.godot/global_script_class_cache.cfg` is missing
    if (meta.needsImport) {
      const importArgs = ['--headless', '--audio-driver', 'Dummy', '--path', meta.projectDir, '--import', '--quit'];
      assertHeadlessGodotArgs(importArgs);
      const impRes = execFileImpl(toolchain.godot.path, importArgs, {
        timeout: 180_000,
        env: baseGodotEnv,
      });
      if (!impRes || impRes.error || impRes.status !== 0) {
        throw new Pilot2DError(
          `Godot headless --import failed: ${cleanDiag(impRes?.stderr || impRes?.stdout || impRes?.error?.message, [meta.projectDir, resolvedOut])}`,
          2,
          'IMPORT_FAILED',
        );
      }
      topNotes.push('Auto-ran headless --import before exporting.');
    }

    for (const target of targets) {
      const tStart = Date.now();
      const targetWarnings = [];
      const targetErrors = [];
      const targetNotes = [];
      let status = 'failed';
      let artifactType = null;
      let artifactAbsPath = null;
      let verification = {};
      let webAudit;
      let singleHtmlFile;
      let singleHtmlBytes;
      let files = [];
      let signed = false;
      let signMode = 'none';

      try {
        if (target === 'web') {
          const webDir = path.join(resolvedOut, 'web');
          ensureDir(webDir);
          const htmlOut = path.join(webDir, 'index.html');
          const zipOut = path.join(webDir, `${meta.slug}-web.zip`);
          const exportFlag = mode === 'debug' ? '--export-debug' : '--export-release';
          const args = ['--headless', '--audio-driver', 'Dummy', '--path', meta.projectDir, exportFlag, PRESET_NAMES.web, htmlOut];
          assertHeadlessGodotArgs(args);
          const res = execFileImpl(toolchain.godot.path, args, { timeout: 300_000, env: baseGodotEnv });
          if (!res || res.error || res.status !== 0) {
            targetErrors.push(`Godot web export failed: ${cleanDiag(res?.stderr || res?.stdout || res?.error?.message, [meta.projectDir, resolvedOut])}`);
          } else {
            injectSandboxShimIntoWebExport({ webDir });
            const singleHtmlName = `${meta.slug}-single.html`;
            const webFiles = fs.readdirSync(webDir).filter(
              (n) => n !== path.basename(zipOut) && n !== singleHtmlName && !n.endsWith('-single.html'),
            );
            zipDirectoryContents({ cwd: webDir, outputZipPath: zipOut, entries: webFiles, execFileImpl });
            const check = verifyWebArtifact({ webDir, zipPath: zipOut });
            verification = check.verification;
            targetErrors.push(...check.errors);
            if (check.ok) {
              let singleHtmlAbsPath = null;
              if (singleHtml) {
                const bundled = bundleSingleHtml({ webDir, slug: meta.slug });
                // Use webDir-joined path so toRelPosix(resolvedOut, ...) stays relative even when
                // resolvedOut traverses macOS /tmp or /var/folders symlinks and leaf already existed.
                singleHtmlAbsPath = path.join(webDir, bundled.fileName);
                singleHtmlFile = toRelPosix(resolvedOut, singleHtmlAbsPath);
                singleHtmlBytes = bundled.sizeBytes;
                targetNotes.push(
                  `Single-file offline HTML bundle created at ${singleHtmlFile} (${bundled.sizeBytes} bytes, wasm=${bundled.wasmGzBytes}gz/${bundled.wasmRawBytes}raw, pck=${bundled.pckGzBytes}gz/${bundled.pckRawBytes}raw, worklets=${bundled.inlinedWorklets.length}).`,
                );
              }
              files = collectRelFiles(resolvedOut, [
                path.join(webDir, 'index.html'),
                path.join(webDir, 'index.wasm'),
                path.join(webDir, 'index.pck'),
                path.join(webDir, 'index.js'),
                zipOut,
                ...(singleHtmlAbsPath ? [singleHtmlAbsPath] : []),
              ]);
              const auditResult = computeWebAudit({
                webDir,
                maxGzipMb: webMaxGzipMb,
                webTheme: auditWebTheme,
              });
              webAudit = auditResult.audit;
              if (auditResult.warning) {
                targetWarnings.push(auditResult.warning);
              }
              if (webAudit.overBudget) {
                const estMb = (webAudit.gzipEstimateBytes / (1024 * 1024)).toFixed(2);
                const maxMb = (webAudit.maxGzipBytes / (1024 * 1024)).toFixed(2);
                const top = webAudit.topPckAssets[0];
                const topHint = top ? ` Largest .pck entry: ${top.path} (${top.sizeBytes} bytes).` : '';
                targetWarnings.push(
                  `Web gzip estimate ${estMb} MiB exceeds budget ${maxMb} MiB.${topHint}`,
                );
              }
              status = 'passed';
              artifactType = 'web-bundle';
              artifactAbsPath = zipOut;
              targetNotes.push('Single-threaded WebGL2 export ready for static hosting.');
            }
          }
          if (meta.renderingMethod === 'forward_plus') {
            targetWarnings.push('Project rendering_method is forward_plus; Web uses WebGL2 fallback.');
          }
        } else if (target === 'macos') {
          const macDir = path.join(resolvedOut, 'macos');
          ensureDir(macDir);
          const zipOut = path.join(macDir, `${meta.slug}-macos.zip`);
          const exportFlag = mode === 'debug' ? '--export-debug' : '--export-release';
          const args = ['--headless', '--audio-driver', 'Dummy', '--path', meta.projectDir, exportFlag, PRESET_NAMES.macos, zipOut];
          assertHeadlessGodotArgs(args);
          const res = execFileImpl(toolchain.godot.path, args, { timeout: 300_000, env: baseGodotEnv });
          if (!res || res.error || res.status !== 0) {
            targetErrors.push(`Godot macOS export failed: ${cleanDiag(res?.stderr || res?.stdout || res?.error?.message, [meta.projectDir, resolvedOut])}`);
          } else {
            const check = verifyMacosArtifact({ zipPath: zipOut, execFileImpl });
            verification = check.verification;
            targetErrors.push(...check.errors);
            if (check.ok) {
              status = 'passed';
              artifactType = 'macos-app-zip';
              artifactAbsPath = zipOut;
              signed = true;
              signMode = appleSignIdentity === '-' ? 'adhoc' : 'developer-id';
              files = collectRelFiles(resolvedOut, [zipOut]);
              if (signMode === 'adhoc') {
                targetNotes.push('Ad-hoc signed universal (arm64 + x86_64) .app bundle.');
              }
            }
          }
        } else if (target === 'windows') {
          const winDir = path.join(resolvedOut, 'windows');
          ensureDir(winDir);
          const exeOut = path.join(winDir, `${meta.slug}.exe`);
          const pckOut = path.join(winDir, `${meta.slug}.pck`);
          const zipOut = path.join(winDir, `${meta.slug}-windows-x64.zip`);
          const exportFlag = mode === 'debug' ? '--export-debug' : '--export-release';
          const args = ['--headless', '--audio-driver', 'Dummy', '--path', meta.projectDir, exportFlag, PRESET_NAMES.windows, exeOut];
          assertHeadlessGodotArgs(args);
          const res = execFileImpl(toolchain.godot.path, args, { timeout: 300_000, env: baseGodotEnv });
          if (!res || res.error || res.status !== 0) {
            targetErrors.push(`Godot Windows export failed: ${cleanDiag(res?.stderr || res?.stdout || res?.error?.message, [meta.projectDir, resolvedOut])}`);
          } else {
            const winEntries = embedPck ? [path.basename(exeOut)] : [path.basename(exeOut), path.basename(pckOut)];
            const existingEntries = winEntries.filter((n) => fs.existsSync(path.join(winDir, n)));
            if (existingEntries.length > 0) {
              zipDirectoryContents({ cwd: winDir, outputZipPath: zipOut, entries: existingEntries, execFileImpl });
            }
            const check = verifyWindowsArtifact({ exePath: exeOut, pckPath: pckOut, zipPath: zipOut, embedPck });
            verification = check.verification;
            targetErrors.push(...check.errors);
            if (check.ok) {
              status = 'passed';
              artifactType = 'windows-exe-zip';
              artifactAbsPath = zipOut;
              files = collectRelFiles(resolvedOut, [exeOut, ...(embedPck ? [] : [pckOut]), zipOut]);
              targetNotes.push('Cross-compiled x86_64 Windows PE executable bundle.');
            }
          }
        } else if (target === 'ios') {
          const iosDir = path.join(resolvedOut, 'ios');
          ensureDir(iosDir);
          const projOut = path.join(iosDir, `${meta.slug}.xcodeproj`);
          const exportFlag = mode === 'debug' ? '--export-debug' : '--export-release';
          const args = ['--headless', '--audio-driver', 'Dummy', '--path', meta.projectDir, exportFlag, PRESET_NAMES.ios, projOut];
          assertHeadlessGodotArgs(args);
          const res = execFileImpl(toolchain.godot.path, args, { timeout: 300_000, env: baseGodotEnv });
          if (!res || res.error || res.status !== 0) {
            targetErrors.push(`Godot iOS export failed: ${cleanDiag(res?.stderr || res?.stdout || res?.error?.message, [meta.projectDir, resolvedOut])}`);
          } else {
            const check = verifyIosArtifact({
              iosDir,
              slug: meta.slug,
              mode,
              appleTeamId,
              noIosSimBuild,
              xcodeReady: toolchain.xcode.ready,
              execFileImpl,
            });
            verification = check.verification;
            targetErrors.push(...check.errors);
            if (check.ok) {
              status = 'passed';
              artifactType = check.artifactType;
              // Record primary artifact as pbxproj file inside xcodeproj for single-file hash/size tracking
              const pbxPath = check.artifactAbsPath ? path.join(check.artifactAbsPath, 'project.pbxproj') : null;
              artifactAbsPath = pbxPath && fs.existsSync(pbxPath) ? pbxPath : null;
              signed = Boolean(appleTeamId);
              signMode = appleTeamId ? 'developer-id' : (check.verification.simBuildPassed ? 'simulator-unsigned' : 'unsigned');
              const pckFile = fs.readdirSync(iosDir).find((n) => n.endsWith('.pck'));
              files = collectRelFiles(resolvedOut, [
                ...(pbxPath ? [pbxPath] : []),
                ...(pckFile ? [path.join(iosDir, pckFile)] : []),
              ]);
              if (check.verification.simBuildPassed) {
                targetNotes.push(`Headless xcodebuild iphonesimulator build verified ${check.verification.arch || 'arm64'} Mach-O .app.`);
              } else if (check.verification.deviceBuildPassed) {
                targetNotes.push(`Headless xcodebuild iphoneos unsigned build verified ${check.verification.arch || 'arm64'} Mach-O .app.`);
              }
              if (check.verification.simSliceMismatch) {
                targetWarnings.push(check.verification.simSliceMismatch);
              }
              if (!appleTeamId) {
                targetNotes.push('Used placeholder Team ID 0000000000 for unsigned iOS .xcodeproj export (pass --apple-team-id for device signing).');
              }
            }
          }
        } else if (target === 'android') {
          const androidDir = path.join(resolvedOut, 'android');
          ensureDir(androidDir);
          const ext = androidFormat === 'aab' ? 'aab' : 'apk';
          const outFile = path.join(androidDir, `${meta.slug}.${ext}`);
          const useDebugSigning = !androidKeystore;
          const exportFlag = useDebugSigning || mode === 'debug' ? '--export-debug' : '--export-release';

          const androidEnv = { ...baseGodotEnv };
          if (androidKeystore) {
            androidEnv.GODOT_ANDROID_KEYSTORE_RELEASE_PATH = path.resolve(androidKeystore);
            androidEnv.GODOT_ANDROID_KEYSTORE_RELEASE_USER = androidKeyAlias || 'release';
            if (releaseStorePass) {
              androidEnv.GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD = releaseStorePass;
            } else if (releaseKeyPass) {
              androidEnv.GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD = releaseKeyPass;
            }
            if (releaseKeyPass && releaseStorePass && releaseKeyPass !== releaseStorePass) {
              androidEnv.PILOT2D_ANDROID_KEY_PASS = releaseKeyPass;
              targetWarnings.push('PILOT2D_ANDROID_KEY_PASS differs from PILOT2D_ANDROID_KEYSTORE_PASS; Godot 4 uses GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD (set from PILOT2D_ANDROID_KEYSTORE_PASS).');
            }
          } else {
            androidEnv.GODOT_ANDROID_KEYSTORE_DEBUG_PATH = debugKeystorePath;
            androidEnv.GODOT_ANDROID_KEYSTORE_DEBUG_USER = 'androiddebugkey';
            androidEnv.GODOT_ANDROID_KEYSTORE_DEBUG_PASSWORD = 'android';
            targetWarnings.push('Android artifact is signed with a local debug keystore (not for store distribution).');
          }

          const args = ['--headless', '--audio-driver', 'Dummy', '--path', meta.projectDir, exportFlag, PRESET_NAMES.android, outFile];
          assertHeadlessGodotArgs(args);
          const res = execFileImpl(toolchain.godot.path, args, { timeout: 300_000, env: androidEnv });
          if (!res || res.error || res.status !== 0) {
            targetErrors.push(`Godot Android export failed: ${cleanDiag(res?.stderr || res?.stdout || res?.error?.message, [meta.projectDir, resolvedOut, debugKeystorePath])}`);
          } else {
            const check = verifyAndroidArtifact({
              artifactPath: outFile,
              androidFormat,
              apksignerBin: toolchain.android.apksignerBin,
              javaHome: toolchain.java.home,
              secrets: activeSecrets,
              execFileImpl,
            });
            verification = check.verification;
            targetErrors.push(...check.errors);
            if (check.ok) {
              status = 'passed';
              artifactType = androidFormat === 'aab' ? 'android-aab' : 'android-apk';
              artifactAbsPath = outFile;
              signed = true;
              signMode = useDebugSigning ? 'debug' : 'release';
              files = collectRelFiles(resolvedOut, [outFile]);
              if (check.verification.apksignerVerified) {
                targetNotes.push('Android arm64-v8a APK verified via apksigner.');
              }
            }
          }
        }
      } catch (err) {
        status = 'failed';
        artifactType = null;
        artifactAbsPath = null;
        singleHtmlFile = undefined;
        singleHtmlBytes = undefined;
        targetErrors.push(cleanDiag(err?.message ?? String(err), [meta.projectDir, resolvedOut]));
      }

      if (targetErrors.length > 0) {
        status = 'failed';
      }

      const artifactExists = artifactAbsPath && fs.existsSync(artifactAbsPath) && fs.statSync(artifactAbsPath).isFile();
      targetResults.push({
        target,
        status,
        artifactType,
        artifactPath: artifactExists ? toRelPosix(resolvedOut, artifactAbsPath) : null,
        sha256: artifactExists ? sha256File(artifactAbsPath) : null,
        sizeBytes: artifactExists ? fs.statSync(artifactAbsPath).size : null,
        durationMs: Math.max(0, Date.now() - tStart),
        signed,
        signMode,
        files,
        verification,
        ...(webAudit ? { webAudit } : {}),
        ...(singleHtmlFile !== undefined ? { singleHtmlFile, singleHtmlBytes } : {}),
        warnings: targetWarnings,
        errors: targetErrors,
        notes: targetNotes,
      });
    }
  } finally {
    // Always restore or remove `<project>/export_presets.cfg` cleanly!
    try {
      if (hadExistingPresets && prevPresetsBackup !== null) {
        fs.writeFileSync(presetsPath, prevPresetsBackup);
      } else if (fs.existsSync(presetsPath)) {
        const stat = fs.lstatSync(presetsPath);
        if (!stat.isSymbolicLink()) {
          fs.unlinkSync(presetsPath);
        }
      }
    } catch {
      // Best-effort restore
    }
    // Always restore `<project>/project.godot` byte-for-byte if temporarily patched!
    try {
      if (projectGodotModified && prevProjectGodotBackup !== null) {
        fs.writeFileSync(projectGodotPath, prevProjectGodotBackup);
      }
    } catch {
      // Best-effort restore
    }
    for (const p of tempIconPaths) {
      try {
        if (fs.existsSync(p)) {
          const stat = fs.lstatSync(p);
          if (!stat.isSymbolicLink()) {
            fs.unlinkSync(p);
          }
        }
      } catch {
        // Best-effort cleanup
      }
    }
    if (isolatedEnvHandle) {
      isolatedEnvHandle.cleanup();
    }
    if (tempWebShellDir) {
      try {
        fs.rmSync(tempWebShellDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
    if (preExportUidSet !== null) {
      try {
        cleanupNewUidFiles(meta.projectDir, preExportUidSet);
      } catch {
        // Best-effort cleanup
      }
    }
  }

  const allOk = targetResults.length > 0 && targetResults.every((r) => r.status === 'passed') && topErrors.length === 0;
  const report = {
    $schema: EXPORT_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    projectSlug: meta.slug,
    appName: meta.appName,
    appId: resolvedAppId,
    version: resolvedVersion,
    mode,
    godotVersion: toolchain.godot.version || 'unknown',
    templatesVersion: toolchain.templatesVersion,
    createdAt: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - startAll),
    ok: allOk,
    targets: targetResults,
    warnings: topWarnings,
    errors: topErrors,
    notes: topNotes,
  };

  const validation = validateExportReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated export-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_EXPORT_REPORT',
    );
  }

  const reportPath = path.join(resolvedOut, 'export-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    ...report,
    reportFile: 'export-report.json',
    exitCode: allOk ? 0 : 1,
  };
}
