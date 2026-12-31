import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  readJsonFileSafe,
  resolveContainedPath,
  spawnFileCapture,
  writeFileContained,
} from '../security/safe-io.mjs';
import { decodePng } from '../imaging/png.mjs';
import { containsHostPath } from '../schema/export.mjs';
import {
  validateWebSmokeReport,
  WEB_SMOKE_REPORT_SCHEMA_URI,
} from '../schema/web-smoke.mjs';
import {
  DEFAULT_MAX_TOTAL_ACTION_MS,
  DEFAULT_WAIT_AFTER_ACTION_MS,
  INITIAL_BASELINE_NAME,
  validateWebSmokeActions,
} from '../schema/web-smoke-actions.mjs';

export const DEFAULT_SMOKE_TIMEOUT_MS = 30_000;
export const DEFAULT_SMOKE_SETTLE_MS = 1_500;
export const SMOKE_SCREENSHOT_FILE = 'smoke-screenshot.png';
export const SMOKE_REPORT_FILE = 'web-smoke-report.json';

const CHROME_CANDIDATES = Object.freeze([
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  'google-chrome',
  'chromium',
  'chromium-browser',
  'chrome',
]);

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pck': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
});

export const WEBGL_ERROR_RE = /\b(?:webgl|shader|gl_invalid|context lost|program link|compile error|fragment shader|vertex shader)\b/i;
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/;
const ENCODED_TRAVERSAL_RE = /%2e%2e|%5c|%00/i;

const WEBGL_SMOKE_PROBE_SCRIPT = `(() => {
  if (window.__pilot2dSmokeProbe) return;
  const state = {
    webglDrawCalls: 0,
    firstDrawMs: null,
    shaderErrors: [],
    contextLost: false,
  };
  const seenErrors = new Set();
  const watchedCanvases = new WeakSet();
  function recordShaderError(msg) {
    const clean = String(msg || 'WebGL shader/program error').replace(/[\\r\\n]+/g, ' ').trim().slice(0, 400);
    if (!clean || seenErrors.has(clean) || state.shaderErrors.length >= 50) return;
    seenErrors.add(clean);
    state.shaderErrors.push(clean);
  }
  function noteDraw(gl) {
    state.webglDrawCalls += 1;
    if (state.firstDrawMs === null) {
      state.firstDrawMs = Math.round(performance.now());
    }
    try {
      const cv = gl && gl.canvas;
      if (cv && typeof cv.addEventListener === 'function' && !watchedCanvases.has(cv)) {
        watchedCanvases.add(cv);
        cv.addEventListener('webglcontextlost', () => {
          state.contextLost = true;
        }, { once: false });
      }
    } catch (_) {
      // Passive probe must never affect rendering.
    }
  }
  const drawMethods = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'];
  function instrumentProto(proto) {
    if (!proto) return;
    for (const name of drawMethods) {
      const orig = proto[name];
      if (typeof orig !== 'function') continue;
      proto[name] = function pilot2dDrawProbe() {
        noteDraw(this);
        return orig.apply(this, arguments);
      };
    }
    if (typeof proto.getShaderParameter === 'function') {
      const origShaderParam = proto.getShaderParameter;
      proto.getShaderParameter = function pilot2dShaderParamProbe(shader, pname) {
        const res = origShaderParam.apply(this, arguments);
        try {
          if (pname === this.COMPILE_STATUS && res === false) {
            const log = typeof this.getShaderInfoLog === 'function' ? this.getShaderInfoLog(shader) : '';
            recordShaderError(log || 'Shader compile error');
          }
        } catch (_) {}
        return res;
      };
    }
    if (typeof proto.getProgramParameter === 'function') {
      const origProgramParam = proto.getProgramParameter;
      proto.getProgramParameter = function pilot2dProgramParamProbe(program, pname) {
        const res = origProgramParam.apply(this, arguments);
        try {
          if (pname === this.LINK_STATUS && res === false) {
            const log = typeof this.getProgramInfoLog === 'function' ? this.getProgramInfoLog(program) : '';
            recordShaderError(log || 'Program link error');
          }
        } catch (_) {}
        return res;
      };
    }
  }
  if (typeof WebGL2RenderingContext !== 'undefined') instrumentProto(WebGL2RenderingContext.prototype);
  if (typeof WebGLRenderingContext !== 'undefined') instrumentProto(WebGLRenderingContext.prototype);
  window.__pilot2dSmokeProbe = state;
})();`;

export const LOADING_OVERLAY_SELECTOR = '#status, [data-pilot2d-status], #status-progress, [role="status"]';

export function buildLoadingOverlayProbeExpression() {
  return `(() => {
        const isElemOrAncestorHidden = (el) => {
          if (!el || el.isConnected === false) return true;
          const isRoleStatus = Boolean(el.matches && el.matches('[role="status"]'));
          const opacityThreshold = isRoleStatus ? 0.05 : 0.01;
          let cur = el;
          while (cur && cur !== document.documentElement) {
            if (cur.hidden || (cur.classList && cur.classList.contains('hidden'))) return true;
            if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') return true;
            const cs = getComputedStyle(cur);
            if (cs.display === 'none' || cs.visibility === 'hidden') return true;
            const opacity = Number.parseFloat(cs.opacity);
            if (Number.isFinite(opacity) && opacity <= opacityThreshold) return true;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (!r || r.width <= 0 || r.height <= 0) return true;
          if (isRoleStatus && (r.width <= 2 || r.height <= 2)) return true;
          return false;
        };
        const overlayEls = document.querySelectorAll('${LOADING_OVERLAY_SELECTOR}');
        let overlayHidden = true;
        for (const el of overlayEls) {
          if (!isElemOrAncestorHidden(el)) {
            overlayHidden = false;
            break;
          }
        }
        return overlayHidden;
      })()`;
}

function safeDecodeUriFragment(text) {
  if (!text.includes('%')) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/%[0-9A-Fa-f]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

export function sanitizeSmokeText(raw, extraPaths = []) {
  let out = String(raw ?? '').replaceAll(/[\r\n]+/g, ' ').trim();
  const home = os.homedir();
  for (const p of [...extraPaths, home]) {
    if (p && typeof p === 'string' && p.length > 1) {
      out = out.replaceAll(p, '<redacted>');
      const encoded = encodeURI(p);
      if (encoded !== p) {
        out = out.replaceAll(encoded, '<redacted>');
      }
    }
  }
  out = out.replaceAll(/file:\/\/[^\s"'<>|]+/gi, (rawFileUrl) => {
    const decoded = safeDecodeUriFragment(rawFileUrl);
    for (const p of [...extraPaths, home]) {
      if (p && typeof p === 'string' && p.length > 1 && decoded.includes(p)) {
        return '<file-url>';
      }
    }
    return '<file-url>';
  });
  if (out.includes('%')) {
    const decoded = safeDecodeUriFragment(out);
    for (const p of [...extraPaths, home]) {
      if (p && typeof p === 'string' && p.length > 1 && decoded.includes(p)) {
        out = decoded.replaceAll(p, '<redacted>');
      }
    }
    if (containsHostPath(decoded)) {
      out = decoded;
    }
  }
  if (containsHostPath(out)) {
    out = out
      .replaceAll(/[A-Za-z]:\\[^\s"'<>|]+/g, '<host-path>')
      .replaceAll(/\/(?:Users|home|private\/var\/folders|var\/folders)\/[^\s"'<>|]+/gi, '<host-path>');
  }
  return out.slice(0, 500);
}

export function assertSafeDirPath(targetPath, label) {
  assertNoNullByte(targetPath, label);
  const resolved = path.resolve(targetPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`Directory not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isDirectory()) {
    throw new Pilot2DError(`Expected directory for ${label}`, 2, 'NOT_DIR');
  }
  return resolved;
}

export function assertSafeHtmlFilePath(targetPath, label = '--file') {
  assertNoNullByte(targetPath, label);
  const resolved = path.resolve(targetPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`HTML file not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular HTML file for ${label}`, 2, 'NOT_FILE');
  }
  // Verify containment via safe-io helper (rejects symlink leaf and ancestor escapes)
  const contained = resolveContainedPath(path.dirname(resolved), path.basename(resolved), {
    mustExist: true,
    rejectSymlinkLeaf: true,
  });
  const ext = path.extname(contained).toLowerCase();
  if (ext !== '.html' && ext !== '.htm') {
    throw new Pilot2DError(`Expected .html or .htm file for ${label}`, 2, 'INVALID_EXTENSION');
  }
  return contained;
}

export function assertSafeOutDirPath(targetPath, label = '--out') {
  assertNoNullByte(targetPath, label);
  const resolved = path.resolve(targetPath);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError(`Expected directory for ${label}`, 2, 'NOT_DIR');
    }
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
  }
  return resolved;
}

export function assertSafeActionsFilePath(targetPath, label = '--actions') {
  assertNoNullByte(targetPath, label);
  const resolved = path.resolve(targetPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`Actions file not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular JSON file for ${label}`, 2, 'NOT_FILE');
  }
  const contained = resolveContainedPath(path.dirname(resolved), path.basename(resolved), {
    mustExist: true,
    rejectSymlinkLeaf: true,
  });
  let data;
  try {
    data = readJsonFileSafe(contained);
  } catch (err) {
    if (err instanceof Pilot2DError) {
      const wrapped = new Pilot2DError(err.message, 2, 'INVALID_WEB_SMOKE_ACTIONS');
      if (err.validationErrors) wrapped.validationErrors = err.validationErrors;
      throw wrapped;
    }
    throw err;
  }
  const validation = validateWebSmokeActions(data);
  if (!validation.ok) {
    const err = new Pilot2DError(
      `Invalid web smoke actions file (${validation.errors.length} error(s))`,
      2,
      'INVALID_WEB_SMOKE_ACTIONS',
    );
    err.validationErrors = validation.errors;
    throw err;
  }
  return { filePath: contained, spec: data };
}

const NAMED_CDP_KEYS = Object.freeze(Object.assign(Object.create(null), {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33, nativeVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 34 },
  Shift: { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 },
  ShiftLeft: { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 },
  ShiftRight: { key: 'Shift', code: 'ShiftRight', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 },
  Control: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17 },
  ControlLeft: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17 },
  ControlRight: { key: 'Control', code: 'ControlRight', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17 },
  Alt: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18 },
  AltLeft: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18 },
  AltRight: { key: 'Alt', code: 'AltRight', windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18 },
  Meta: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91, nativeVirtualKeyCode: 91 },
  MetaLeft: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91, nativeVirtualKeyCode: 91 },
  MetaRight: { key: 'Meta', code: 'MetaRight', windowsVirtualKeyCode: 92, nativeVirtualKeyCode: 92 },
}));

const MOUSE_BUTTON_MASKS = Object.freeze(Object.assign(Object.create(null), {
  left: 1,
  right: 2,
  middle: 4,
}));

const ASCII_PUNCT_MAP = Object.freeze(Object.assign(Object.create(null), {
  '-': { code: 'Minus', vk: 189 },
  '=': { code: 'Equal', vk: 187 },
  '[': { code: 'BracketLeft', vk: 219 },
  ']': { code: 'BracketRight', vk: 221 },
  '\\': { code: 'Backslash', vk: 220 },
  ';': { code: 'Semicolon', vk: 186 },
  "'": { code: 'Quote', vk: 222 },
  ',': { code: 'Comma', vk: 188 },
  '.': { code: 'Period', vk: 190 },
  '/': { code: 'Slash', vk: 191 },
  '`': { code: 'Backquote', vk: 192 },
}));

/**
 * Map a W3C/Godot key name (e.g. `ArrowRight`, `KeyA`, `Digit1`, `Enter`, `Space`, `a`)
 * to CDP `Input.dispatchKeyEvent` parameters.
 */
export function mapActionKeyToCdp(rawKey) {
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    throw new Pilot2DError('Invalid key name', 2, 'INVALID_WEB_SMOKE_ACTIONS');
  }
  if (Object.hasOwn(NAMED_CDP_KEYS, rawKey)) {
    return { ...NAMED_CDP_KEYS[rawKey] };
  }
  const keyCodeMatch = rawKey.match(/^Key([A-Z])$/);
  if (keyCodeMatch) {
    const upper = keyCodeMatch[1];
    const lower = upper.toLowerCase();
    const vk = upper.charCodeAt(0);
    return { key: lower, code: `Key${upper}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: lower };
  }
  const digitCodeMatch = rawKey.match(/^Digit([0-9])$/);
  if (digitCodeMatch) {
    const d = digitCodeMatch[1];
    const vk = d.charCodeAt(0);
    return { key: d, code: `Digit${d}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: d };
  }
  const fnMatch = rawKey.match(/^F([1-9]|1[0-2])$/);
  if (fnMatch) {
    const n = Number.parseInt(fnMatch[1], 10);
    const vk = 111 + n;
    return { key: rawKey, code: rawKey, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  }
  if (rawKey.length === 1) {
    const ch = rawKey;
    const codePt = ch.charCodeAt(0);
    if (ch >= 'a' && ch <= 'z') {
      const upper = ch.toUpperCase();
      const vk = upper.charCodeAt(0);
      return { key: ch, code: `Key${upper}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: ch };
    }
    if (ch >= 'A' && ch <= 'Z') {
      const vk = ch.charCodeAt(0);
      return { key: ch, code: `Key${ch}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: ch };
    }
    if (ch >= '0' && ch <= '9') {
      const vk = ch.charCodeAt(0);
      return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: ch };
    }
    if (Object.hasOwn(ASCII_PUNCT_MAP, ch)) {
      const info = ASCII_PUNCT_MAP[ch];
      return { key: ch, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk, text: ch };
    }
    if (codePt >= 32 && codePt <= 126) {
      return { key: ch, code: '', windowsVirtualKeyCode: codePt, nativeVirtualKeyCode: codePt, text: ch };
    }
  }
  return { key: rawKey, code: rawKey, windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0 };
}

/**
 * Resolve click coordinates into top-level viewport CSS pixels.
 * When `target === 'canvas'` inside a sandboxed OOPIF iframe, sums `iframeRect.left/top`
 * with the inner `<canvas>` bounding rect so normalized `(0.5, 0.5)` clicks dead-center.
 */
export function resolveClickCoordinates(step, { viewportRect, canvasRect = null, iframeRect = null } = {}) {
  const vpW = Math.max(1, Number(viewportRect?.width ?? 1280));
  const vpH = Math.max(1, Number(viewportRect?.height ?? 720));
  const target = step?.target ?? 'canvas';
  const coordMode = step?.coordMode ?? 'normalized';

  let originX = 0;
  let originY = 0;
  let baseW = vpW;
  let baseH = vpH;

  if (target === 'canvas') {
    if (canvasRect && Number(canvasRect.width) > 0 && Number(canvasRect.height) > 0) {
      originX = Number(iframeRect?.left ?? 0) + Number(canvasRect.left ?? 0);
      originY = Number(iframeRect?.top ?? 0) + Number(canvasRect.top ?? 0);
      baseW = Number(canvasRect.width);
      baseH = Number(canvasRect.height);
    } else if (iframeRect && Number(iframeRect.width) > 0 && Number(iframeRect.height) > 0) {
      originX = Number(iframeRect.left ?? 0);
      originY = Number(iframeRect.top ?? 0);
      baseW = Number(iframeRect.width);
      baseH = Number(iframeRect.height);
    }
  }

  let x;
  let y;
  if (coordMode === 'pixel') {
    x = originX + Number(step.x);
    y = originY + Number(step.y);
  } else {
    const rawX = Number(step.x);
    const rawY = Number(step.y);
    x = originX + (rawX >= 1 ? Math.max(0, baseW - 1) : rawX * baseW);
    y = originY + (rawY >= 1 ? Math.max(0, baseH - 1) : rawY * baseH);
  }

  x = Math.max(0, Math.min(vpW - 1, Math.round(x * 100) / 100));
  y = Math.max(0, Math.min(vpH - 1, Math.round(y * 100) / 100));
  return { x, y };
}

/**
 * Pure-Node RGB L1 pixel-diff ratio between two decoded RGBA8 images.
 * Counts pixels where `|r1-r2| + |g1-g2| + |b1-b2| > channelDeltaThreshold` (default `24`).
 */
export function computePngDiffRatio(imgA, imgB, roi = null, channelDeltaThreshold = 24) {
  if (!imgA || !imgB || !imgA.data || !imgB.data) {
    throw new Pilot2DError('Missing image buffer for pixel diff', 2, 'DIFF_ERROR');
  }
  if (imgA.width !== imgB.width || imgA.height !== imgB.height) {
    throw new Pilot2DError(
      `Image dimensions mismatch for pixel diff (${imgA.width}x${imgA.height} vs ${imgB.width}x${imgB.height})`,
      2,
      'DIFF_ERROR',
    );
  }
  const { width, height } = imgA;
  let x0 = 0;
  let y0 = 0;
  let x1 = width;
  let y1 = height;
  if (roi) {
    if (roi.coordMode === 'pixel') {
      x0 = Math.floor(Number(roi.x));
      y0 = Math.floor(Number(roi.y));
      x1 = Math.ceil(Number(roi.x) + Number(roi.w));
      y1 = Math.ceil(Number(roi.y) + Number(roi.h));
    } else {
      x0 = Math.floor(Number(roi.x) * width);
      y0 = Math.floor(Number(roi.y) * height);
      x1 = Math.ceil((Number(roi.x) + Number(roi.w)) * width);
      y1 = Math.ceil((Number(roi.y) + Number(roi.h)) * height);
    }
    x0 = Math.max(0, Math.min(width, x0));
    y0 = Math.max(0, Math.min(height, y0));
    x1 = Math.max(0, Math.min(width, x1));
    y1 = Math.max(0, Math.min(height, y1));
  }
  if (x1 <= x0 || y1 <= y0) {
    throw new Pilot2DError('Clamped ROI for pixel diff is empty', 2, 'DIFF_ERROR');
  }

  const dataA = imgA.data;
  const dataB = imgB.data;
  let changedPixels = 0;
  const totalPixels = (x1 - x0) * (y1 - y0);

  for (let y = y0; y < y1; y += 1) {
    const rowBase = y * width;
    for (let x = x0; x < x1; x += 1) {
      const i = (rowBase + x) * 4;
      const dr = Math.abs(dataA[i] - dataB[i]);
      const dg = Math.abs(dataA[i + 1] - dataB[i + 1]);
      const db = Math.abs(dataA[i + 2] - dataB[i + 2]);
      if (dr + dg + db > channelDeltaThreshold) {
        changedPixels += 1;
      }
    }
  }

  return {
    diffRatio: Number((changedPixels / totalPixels).toFixed(6)),
    changedPixels,
    totalPixels,
    roiPx: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
  };
}

/**
 * Discover a local Chrome/Chromium executable (read-only `--version` probe, `shell: false`).
 */
export function findChromeBinary(explicitBin = null, { probeFn = spawnFileCapture } = {}) {
  const envBin = !explicitBin && probeFn === spawnFileCapture && typeof process.env.PILOT2D_CHROME_BIN === 'string' && process.env.PILOT2D_CHROME_BIN.length > 0
    ? process.env.PILOT2D_CHROME_BIN
    : null;
  const candidates = explicitBin ? [explicitBin] : (envBin ? [envBin] : CHROME_CANDIDATES);
  for (const cand of candidates) {
    if (typeof cand !== 'string' || cand.length === 0) continue;
    try {
      assertNoNullByte(cand, '--chrome-bin');
    } catch {
      if (explicitBin) throw new Pilot2DError('Invalid --chrome-bin path', 2, 'INVALID_PATH');
      continue;
    }
    if (cand.startsWith('/') || path.isAbsolute(cand)) {
      if (!fs.existsSync(cand)) continue;
    }
    const res = probeFn(cand, ['--version'], { timeout: 5000 });
    if (res && !res.error && res.status === 0) {
      const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      const firstLine = text.split('\n').find((l) => l.trim().length > 0) ?? null;
      return { found: true, path: cand, version: firstLine };
    }
  }
  return { found: false, path: null, version: null };
}

/**
 * Read-only Chrome readiness summary for `pilot2d doctor --json` (no host paths exposed).
 */
export function probeChromeSummary({ probeFn = spawnFileCapture } = {}) {
  const info = findChromeBinary(null, { probeFn });
  return {
    found: info.found,
    version: info.version ? sanitizeSmokeText(info.version) : null,
    binary: info.found ? 'detected' : null,
  };
}

/**
 * Compute fast deterministic luminance stats from a decoded RGBA8 image.
 */
export function analyzeFrameLuminance(image) {
  const { width, height, data } = image;
  const totalPixels = width * height;
  if (totalPixels <= 0) {
    return { nonBlank: false, luminanceMean: 0, luminanceStdDev: 0, uniqueColorSample: 0 };
  }
  const targetSamples = Math.min(totalPixels, 16_384);
  const stride = Math.max(1, Math.floor(totalPixels / targetSamples));
  let count = 0;
  let sum = 0;
  let sumSq = 0;
  const seenColors = new Set();

  for (let p = 0; p < totalPixels; p += stride) {
    const i = p * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += lum;
    sumSq += lum * lum;
    if (seenColors.size < 4096) {
      // Exact 24-bit packed RGB color sample
      seenColors.add((r << 16) | (g << 8) | b);
    }
    count += 1;
  }

  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  const stdDev = Math.sqrt(variance);
  const uniqueColorSample = seenColors.size;
  const nonBlank = stdDev >= 1.5 || uniqueColorSample >= 8;

  return {
    nonBlank,
    luminanceMean: Number(mean.toFixed(2)),
    luminanceStdDev: Number(stdDev.toFixed(2)),
    uniqueColorSample,
  };
}

export const SANDBOX_HOST_ROUTE = '/__pilot2d_sandbox_host__.html';

function buildSandboxIframeHostHtml(iframeSrc = '/') {
  const safeSrc = String(iframeSrc).replaceAll('"', '&quot;');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="icon" href="data:,">
<title>pilot2d Sandbox Frame</title>
<style>
html, body, iframe {
  margin: 0;
  padding: 0;
  border: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #000;
}
iframe { display: block; }
</style>
</head>
<body>
<iframe id="pilot2d-sandbox-frame" sandbox="allow-scripts" src="${safeSrc}"></iframe>
</body>
</html>
`;
}

/**
 * Start a strictly contained, loopback-only (`127.0.0.1:0`) static HTTP server.
 * Rejects `..`, URL-encoded `%2e%2e`, `\`, NUL, and symlinks with HTTP `403`.
 */
export async function startStaticWebServer({ rootDir, coopCoep = false, sandboxIframe = false, singleHtmlEntry = null } = {}) {
  const safeRoot = assertSafeDirPath(rootDir, '--dir');
  const realRoot = fs.realpathSync(safeRoot);
  const sockets = new Set();

  function setSecurityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (sandboxIframe) {
      // Required so an opaque-origin <iframe sandbox="allow-scripts"> (Origin: null)
      // can fetch sibling index.js / index.wasm / index.pck from the host server.
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    if (coopCoep) {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    }
  }

  function sendText(res, code, message) {
    setSecurityHeaders(res);
    res.statusCode = code;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(message);
  }

  const server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed');
      return;
    }

    const rawUrl = String(req.url || '/');
    const qIdx = rawUrl.indexOf('?');
    const hIdx = rawUrl.indexOf('#');
    const cutEnd = Math.min(qIdx >= 0 ? qIdx : rawUrl.length, hIdx >= 0 ? hIdx : rawUrl.length);
    const rawPathname = rawUrl.slice(0, cutEnd);

    if (
      rawPathname.includes('\0') ||
      rawPathname.includes('\\') ||
      ENCODED_TRAVERSAL_RE.test(rawPathname) ||
      rawPathname.includes('..')
    ) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(rawPathname);
    } catch {
      sendText(res, 400, 'Bad Request');
      return;
    }

    if (
      !decoded.startsWith('/') ||
      decoded.includes('\0') ||
      decoded.includes('\\') ||
      ENCODED_TRAVERSAL_RE.test(decoded) ||
      decoded.split('/').some((seg) => seg === '..')
    ) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    let relPath = decoded.replace(/^\/+/, '');
    if (sandboxIframe && `/${relPath}` === SANDBOX_HOST_ROUTE) {
      const targetSrc = singleHtmlEntry ? `/${singleHtmlEntry}` : '/';
      const body = Buffer.from(buildSandboxIframeHostHtml(targetSrc), 'utf8');
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Length', String(body.length));
      if (method === 'HEAD') {
        res.end();
        return;
      }
      res.end(body);
      return;
    }
    if (relPath.length === 0) relPath = singleHtmlEntry || 'index.html';

    let filePath;
    try {
      filePath = resolveContainedPath(realRoot, relPath, {
        mustExist: false,
        rejectSymlinkLeaf: true,
      });
    } catch (err) {
      if (err instanceof Pilot2DError && (err.code === 'PATH_TRAVERSAL' || err.code === 'SYMLINK_ESCAPE')) {
        sendText(res, 403, 'Forbidden');
        return;
      }
      sendText(res, 400, 'Bad Request');
      return;
    }

    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        sendText(res, 404, 'Not Found');
        return;
      }
      sendText(res, 403, 'Forbidden');
      return;
    }

    if (stat.isSymbolicLink()) {
      sendText(res, 403, 'Forbidden');
      return;
    }
    if (stat.isDirectory()) {
      const idxRel = `${relPath.replace(/\/+$/, '')}/index.html`;
      try {
        filePath = resolveContainedPath(realRoot, idxRel, {
          mustExist: false,
          rejectSymlinkLeaf: true,
        });
        stat = fs.lstatSync(filePath);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          sendText(res, 404, 'Not Found');
          return;
        }
        sendText(res, 403, 'Forbidden');
        return;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        sendText(res, 403, 'Forbidden');
        return;
      }
    } else if (!stat.isFile()) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    setSecurityHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(stat.size));
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendText(res, 500, 'Internal Server Error');
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/`;

  return {
    port,
    url,
    server,
    async close() {
      for (const sock of sockets) {
        try {
          sock.destroy();
        } catch {
          // Ignore
        }
      }
      sockets.clear();
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch {
          // Ignore
        }
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function assertLoopbackWsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Pilot2DError('Invalid DevTools WebSocket URL', 2, 'CDP_ERROR');
  }
  if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1') {
    throw new Pilot2DError('Refusing non-loopback DevTools WebSocket URL', 2, 'CDP_ERROR');
  }
  return parsed.toString();
}

export function createCdpClient(wsUrl) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Pilot2DError('Node.js built-in WebSocket is required (Node >= 22)', 2, 'NODE_UNSUPPORTED');
  }
  const safeWsUrl = assertLoopbackWsUrl(wsUrl);
  const ws = new globalThis.WebSocket(safeWsUrl);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  let closed = false;

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || 'CDP command failed'));
      } else {
        entry.resolve(msg.result ?? {});
      }
    } else if (typeof msg.method === 'string') {
      const cbs = listeners.get(msg.method);
      if (cbs) {
        for (const cb of cbs) {
          try {
            cb(msg.params ?? {}, msg.sessionId ?? null);
          } catch {
            // Isolate listener errors
          }
        }
      }
    }
  });

  ws.addEventListener('close', () => {
    closed = true;
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP WebSocket closed'));
    }
    pending.clear();
  });

  const openPromise = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Pilot2DError('Failed to connect to Chrome DevTools WebSocket', 2, 'CDP_ERROR')), { once: true });
  });

  return {
    async ready() {
      await openPromise;
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    send(method, params = {}, sessionId = undefined, timeoutMs = 15_000) {
      if (closed) return Promise.reject(new Error('CDP WebSocket already closed'));
      const id = nextId;
      nextId += 1;
      const payload = { id, method, params, ...(sessionId ? { sessionId } : {}) };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout waiting for ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify(payload));
      });
    },
    close() {
      if (!closed) {
        closed = true;
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    },
  };
}

export function waitForDevToolsWsUrl(proc, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    let stderrBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Pilot2DError('Timed out waiting for headless Chrome DevTools endpoint', 2, 'CHROME_TIMEOUT'));
      }
    }, timeoutMs);

    const onData = (chunk) => {
      stderrBuf += String(chunk);
      const m = stderrBuf.match(DEVTOOLS_WS_RE);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(m[1]);
      }
      if (stderrBuf.length > 64 * 1024) {
        stderrBuf = stderrBuf.slice(-32 * 1024);
      }
    };

    const onExit = (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(new Pilot2DError(`Headless Chrome exited early (code=${code})`, 2, 'CHROME_EXITED'));
      }
    };

    const onError = (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(new Pilot2DError(`Failed to spawn Chrome: ${err.message}`, 2, 'CHROME_SPAWN_ERROR'));
      }
    };

    function cleanup() {
      proc.stderr?.removeListener('data', onData);
      proc.removeListener('exit', onExit);
      proc.removeListener('error', onError);
    }

    proc.stderr?.on('data', onData);
    proc.once('exit', onExit);
    proc.once('error', onError);
  });
}

export function killProcessGroupImmediate(proc, { useProcessGroup = true } = {}) {
  if (!proc) return;
  if (useProcessGroup && process.platform !== 'win32' && Number.isInteger(proc.pid) && proc.pid > 0) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
      return;
    } catch (err) {
      if (err?.code === 'ESRCH') {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // Already exited
          }
        }
        return;
      }
    }
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Ignore
    }
  }
}

export async function terminateProcessCleanly(proc, { useProcessGroup = false } = {}) {
  if (!proc) return;
  if (useProcessGroup && process.platform !== 'win32') {
    await new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = () => {
        if (!done) {
          done = true;
          if (timer) clearTimeout(timer);
          proc.removeListener('exit', finish);
          proc.removeListener('close', finish);
          resolve();
        }
      };
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.once('exit', finish);
        proc.once('close', finish);
      }
      killProcessGroupImmediate(proc, { useProcessGroup: true });
      if (proc.exitCode !== null || proc.signalCode !== null) {
        finish();
        return;
      }
      timer = setTimeout(finish, 1500);
    });
    return;
  }
  if (proc.exitCode !== null || proc.killed) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    proc.once('exit', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const forceTimer = setTimeout(() => {
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
      setTimeout(finish, 300);
    }, 2000);
    proc.once('exit', () => clearTimeout(forceTimer));
  });
}

async function removeDirWithRetry(dirPath, attempts = 5, retryDelayMs = 40) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return;
    } catch {
      // Child process may still be releasing a file descriptor briefly after SIGKILL
    }
    if (i < attempts - 1) {
      await delay(retryDelayMs);
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractUrlPath(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.pathname || '/';
  } catch {
    return sanitizeSmokeText(rawUrl).slice(0, 120) || '/';
  }
}

export function formatRemoteObject(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.description === 'string' && obj.description.length > 0) return obj.description;
  if (obj.value !== undefined) return String(obj.value);
  return obj.type || '';
}

/**
 * Run headless Chrome WebGL2 smoke verification against a Godot 4 Web export directory
 * (`webDir`, served via ephemeral loopback HTTP) or standalone HTML file (`htmlFile`,
 * navigated directly over `file://`).
 */
export async function runWebSmoke({
  webDir = null,
  htmlFile = null,
  outDir = null,
  timeoutMs = DEFAULT_SMOKE_TIMEOUT_MS,
  settleMs = DEFAULT_SMOKE_SETTLE_MS,
  coopCoep = false,
  sandboxIframe = false,
  chromeBin = null,
  actionsFile = null,
  actionTimeoutMs = null,
  dryRun = false,
  chromeProbeFn = spawnFileCapture,
  smokeRunnerImpl = null,
} = {}) {
  const hasDir = webDir !== null && webDir !== undefined && webDir !== '';
  const hasFile = htmlFile !== null && htmlFile !== undefined && htmlFile !== '';
  if (hasDir && hasFile) {
    throw new Pilot2DError(
      'Cannot combine --dir and --file. Pass either --dir <webExportDir> or --file <single.html>.',
      2,
      'CONFLICTING_FLAGS',
    );
  }
  if (!hasDir && !hasFile) {
    throw new Pilot2DError(
      'Missing required target: pass either --dir <webExportDir> or --file <single.html>.',
      2,
      'USAGE_ERROR',
    );
  }

  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 180_000) {
    throw new Pilot2DError('--timeout-ms must be an integer in [1000, 180000]', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > 60_000) {
    throw new Pilot2DError('--settle-ms must be an integer in [0, 60000]', 2, 'USAGE_ERROR');
  }
  if (actionTimeoutMs !== null && actionTimeoutMs !== undefined) {
    if (!Number.isInteger(actionTimeoutMs) || actionTimeoutMs < 500 || actionTimeoutMs > 120_000) {
      throw new Pilot2DError('--action-timeout-ms must be an integer in [500, 120000]', 2, 'USAGE_ERROR');
    }
  }

  const hasActions = actionsFile !== null && actionsFile !== undefined && actionsFile !== '';
  const actionsLoaded = hasActions ? assertSafeActionsFilePath(actionsFile, '--actions') : null;

  const mode = hasFile ? 'file' : 'http';
  let safeWebDir = null;
  let safeHtmlFile = null;
  let targetDirName = '';

  if (mode === 'file') {
    safeHtmlFile = assertSafeHtmlFilePath(htmlFile, '--file');
    targetDirName = path.basename(safeHtmlFile);
  } else {
    safeWebDir = assertSafeDirPath(webDir, '--dir');
    const indexHtmlPath = path.join(safeWebDir, 'index.html');
    const hasIndexHtml = fs.existsSync(indexHtmlPath) && !fs.lstatSync(indexHtmlPath).isSymbolicLink();
    if (!hasIndexHtml) {
      throw new Pilot2DError('Web export directory is missing index.html', 2, 'ENOENT');
    }
    targetDirName = path.basename(safeWebDir);
  }

  const safeOutDir = outDir ? assertSafeOutDirPath(outDir, '--out') : null;

  if (dryRun) {
    const chromeInfo = findChromeBinary(chromeBin, { probeFn: chromeProbeFn });
    return {
      ok: true,
      dryRun: true,
      executed: false,
      mode,
      targetDirName,
      coopCoep: mode === 'http' ? Boolean(coopCoep) : false,
      sandboxIframe: Boolean(sandboxIframe),
      timeoutMs,
      settleMs,
      ...(actionsLoaded
        ? {
            actionsFileName: path.basename(actionsLoaded.filePath),
            plannedActionSteps: actionsLoaded.spec.steps.length,
            actionTimeoutMs: actionTimeoutMs ?? actionsLoaded.spec.maxTotalActionMs ?? DEFAULT_MAX_TOTAL_ACTION_MS,
          }
        : {}),
      chromeFound: chromeInfo.found,
      chromeVersion: chromeInfo.version ? sanitizeSmokeText(chromeInfo.version) : null,
      plannedChromeFlags: [
        '--headless=new',
        '--remote-debugging-port=0',
        '--window-size=1280,720',
        '--mute-audio',
        '--enable-webgl',
        '--use-gl=angle',
        '--use-angle=swiftshader',
      ],
    };
  }

  if (!safeOutDir) {
    throw new Pilot2DError('Missing required flag --out <dir>', 2, 'USAGE_ERROR');
  }

  const chromeInfo = findChromeBinary(chromeBin, { probeFn: chromeProbeFn });
  if (!chromeInfo.found || !chromeInfo.path) {
    throw new Pilot2DError(
      'Chrome/Chromium binary not found. Install Google Chrome or pass --chrome-bin <path>.',
      2,
      'CHROME_MISSING',
    );
  }

  ensureDir(safeOutDir);
  const useHttpServer = mode === 'http' || Boolean(sandboxIframe);
  const serverHandle = useHttpServer
    ? await startStaticWebServer({
        rootDir: mode === 'file' ? path.dirname(safeHtmlFile) : safeWebDir,
        coopCoep: mode === 'http' ? Boolean(coopCoep) : false,
        sandboxIframe: Boolean(sandboxIframe),
        singleHtmlEntry: mode === 'file' ? path.basename(safeHtmlFile) : null,
      })
    : null;
  const targetUrl = sandboxIframe
    ? `${serverHandle.url.replace(/\/$/, '')}${SANDBOX_HOST_ROUTE}`
    : (mode === 'file' ? pathToFileURL(safeHtmlFile).href : serverHandle.url);
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-chrome-smoke-'));
  let chromeProc = null;
  let cdp = null;

  const consoleErrors = [];
  const pageErrors = [];
  const webglErrors = [];
  const httpErrors = [];
  const warnings = [];
  let bootMs = 0;
  let canvasFound = false;
  let canvasSize = null;
  let webglDrawCalls = 0;
  let loadingOverlayHidden = false;
  let pngBuffer = null;

  const redactList = [
    ...(safeWebDir ? [safeWebDir] : []),
    ...(safeHtmlFile ? [safeHtmlFile, path.dirname(safeHtmlFile)] : []),
    ...(actionsLoaded ? [actionsLoaded.filePath, path.dirname(actionsLoaded.filePath)] : []),
    safeOutDir,
    tmpProfile,
  ];
  let decodedInitialPng = null;
  let actionsReport = null;
  const useProcessGroup = process.platform !== 'win32';
  let cleanupPromise = null;
  let signalHandling = false;

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('exit', onProcessExit);
      if (cdp) {
        cdp.close();
        cdp = null;
      }
      if (chromeProc) {
        const proc = chromeProc;
        chromeProc = null;
        await terminateProcessCleanly(proc, { useProcessGroup });
        try { proc.stdout?.destroy(); } catch { /* Ignore */ }
        try { proc.stderr?.destroy(); } catch { /* Ignore */ }
        try { proc.stdout?.unref?.(); } catch { /* Ignore */ }
        try { proc.stderr?.unref?.(); } catch { /* Ignore */ }
        try { proc.unref?.(); } catch { /* Ignore */ }
      }
      await removeDirWithRetry(tmpProfile);
      if (serverHandle) {
        try {
          await serverHandle.close();
        } catch {
          // Ignore
        }
      }
    })();
    return cleanupPromise;
  };

  function handleTerminationSignal(signal) {
    if (signalHandling) return;
    signalHandling = true;
    killProcessGroupImmediate(chromeProc, { useProcessGroup });
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    cleanup()
      .catch(() => {})
      .finally(() => {
        if (process.listenerCount(signal) === 0) {
          process.exit(exitCode);
        }
      });
  }

  function onSigInt() {
    handleTerminationSignal('SIGINT');
  }

  function onSigTerm() {
    handleTerminationSignal('SIGTERM');
  }

  function onProcessExit() {
    if (chromeProc) {
      killProcessGroupImmediate(chromeProc, { useProcessGroup });
    }
    try {
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on synchronous exit
    }
  }

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('exit', onProcessExit);

  try {
    if (typeof smokeRunnerImpl === 'function') {
      const injected = await smokeRunnerImpl({
        mode,
        url: targetUrl,
        serverPort: serverHandle ? serverHandle.port : null,
        chromePath: chromeInfo.path,
        chromeVersion: chromeInfo.version,
        timeoutMs,
        settleMs,
        coopCoep: mode === 'http' ? Boolean(coopCoep) : false,
        sandboxIframe: Boolean(sandboxIframe),
      });
      bootMs = Math.max(0, Number(injected.bootMs ?? 0));
      canvasFound = Boolean(injected.canvasFound);
      canvasSize = Array.isArray(injected.canvasSize) ? injected.canvasSize : null;
      webglDrawCalls = Math.max(0, Math.trunc(Number(injected.webglDrawCalls ?? 0)));
      loadingOverlayHidden = Boolean(injected.loadingOverlayHidden);
      pngBuffer = injected.pngBuffer ?? null;
      for (const e of injected.consoleErrors ?? []) consoleErrors.push(sanitizeSmokeText(e, redactList));
      for (const e of injected.pageErrors ?? []) pageErrors.push(sanitizeSmokeText(e, redactList));
      for (const e of injected.webglErrors ?? []) webglErrors.push(sanitizeSmokeText(e, redactList));
      for (const e of injected.httpErrors ?? []) {
        httpErrors.push({
          urlPath: sanitizeSmokeText(e.urlPath, redactList),
          status: Number(e.status ?? 0),
          reason: sanitizeSmokeText(e.reason ?? 'HTTP error', redactList),
        });
      }
      for (const w of injected.warnings ?? []) warnings.push(sanitizeSmokeText(w, redactList));
    } else {
      const chromeArgs = [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${tmpProfile}`,
        '--window-size=1280,720',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--mute-audio',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        'about:blank',
      ];

      chromeProc = spawn(chromeInfo.path, chromeArgs, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: useProcessGroup,
      });

      const wsUrl = await waitForDevToolsWsUrl(chromeProc, Math.min(timeoutMs, 15_000));
      cdp = createCdpClient(wsUrl);
      await cdp.ready();

      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', {
        targetId: created.targetId,
        flatten: true,
      });

      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Log.enable', {}, sessionId);
      await cdp.send('Network.enable', {}, sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: WEBGL_SMOKE_PROBE_SCRIPT }, sessionId);

      const seenHttpErrorUrls = new Set();
      const seenShaderErrors = new Set();
      const requestUrlLabels = new Map();
      let glLostRecorded = false;
      const frameContexts = new Map();
      const attachedChildSessions = new Set();
      let mainFrameId = null;
      let sandboxFrameId = null;
      let activeProbeSessionId = sandboxIframe ? null : sessionId;

      const isTrackedSession = (sid) => sid === sessionId || attachedChildSessions.has(sid);

      cdp.on('Target.attachedToTarget', async (params, sid) => {
        if (!sandboxIframe || sid !== sessionId) return;
        const childSid = params.sessionId;
        const info = params.targetInfo || {};
        if (!childSid) return;
        if (info.type === 'iframe' || info.type === 'page') {
          attachedChildSessions.add(childSid);
          activeProbeSessionId = childSid;
          try {
            await cdp.send('Runtime.enable', {}, childSid);
            await cdp.send('Log.enable', {}, childSid);
            await cdp.send('Network.enable', {}, childSid);
            await cdp.send('Page.enable', {}, childSid);
            await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: WEBGL_SMOKE_PROBE_SCRIPT }, childSid);
          } catch {
            // Child session may close during navigation
          }
          if (params.waitingForDebugger) {
            try {
              await cdp.send('Runtime.runIfWaitingForDebugger', {}, childSid);
            } catch {
              // Ignore
            }
          }
        } else if (params.waitingForDebugger) {
          try {
            await cdp.send('Runtime.runIfWaitingForDebugger', {}, childSid);
          } catch {
            // Ignore
          }
        }
      });

      if (sandboxIframe) {
        await cdp.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        }, sessionId);
      }

      cdp.on('Runtime.executionContextCreated', (params, sid) => {
        if (!isTrackedSession(sid)) return;
        const ctx = params.context || {};
        const fid = ctx.auxData?.frameId;
        if (fid && ctx.auxData?.isDefault && typeof ctx.id === 'number') {
          frameContexts.set(fid, ctx.id);
        }
      });
      cdp.on('Runtime.executionContextDestroyed', (params, sid) => {
        if (!isTrackedSession(sid)) return;
        const destroyedId = params.executionContextId;
        for (const [fid, cid] of frameContexts.entries()) {
          if (cid === destroyedId) frameContexts.delete(fid);
        }
      });
      cdp.on('Page.frameAttached', (params, sid) => {
        if (sid !== sessionId || !sandboxIframe) return;
        if (params.frameId && params.parentFrameId && params.parentFrameId === mainFrameId && !sandboxFrameId) {
          sandboxFrameId = params.frameId;
        }
      });

      cdp.on('Network.requestWillBeSent', (params, sid) => {
        if (!isTrackedSession(sid) || !params.requestId) return;
        const reqUrl = String(params.request?.url || '');
        if (!reqUrl) return;
        if (reqUrl.startsWith('file:')) {
          try {
            const parsed = new URL(reqUrl);
            const base = safeDecodeUriFragment(path.basename(parsed.pathname || ''));
            requestUrlLabels.set(params.requestId, base || 'file');
          } catch {
            requestUrlLabels.set(params.requestId, 'file');
          }
        } else {
          requestUrlLabels.set(params.requestId, extractUrlPath(reqUrl));
        }
      });

      cdp.on('Runtime.consoleAPICalled', (params, sid) => {
        if (!isTrackedSession(sid)) return;
        if (params.type === 'error') {
          const text = (params.args || []).map(formatRemoteObject).filter(Boolean).join(' ');
          const clean = sanitizeSmokeText(text || 'console.error', redactList);
          consoleErrors.push(clean);
          if (WEBGL_ERROR_RE.test(clean)) {
            webglErrors.push(clean);
          }
        }
      });

      cdp.on('Runtime.exceptionThrown', (params, sid) => {
        if (!isTrackedSession(sid)) return;
        const details = params.exceptionDetails || {};
        const desc = details.exception?.description || details.text || 'Uncaught exception';
        const clean = sanitizeSmokeText(desc, redactList);
        pageErrors.push(clean);
        if (WEBGL_ERROR_RE.test(clean)) {
          webglErrors.push(clean);
        }
      });

      cdp.on('Log.entryAdded', (params, sid) => {
        if (!isTrackedSession(sid)) return;
        const entry = params.entry || {};
        if (entry.level === 'error') {
          const clean = sanitizeSmokeText(entry.text || 'browser log error', redactList);
          if (WEBGL_ERROR_RE.test(clean)) {
            webglErrors.push(clean);
          }
          // Skip redundant generic network status text already captured via Network.responseReceived
          if (
            entry.source === 'network' &&
            /^Failed to load resource: the server responded with a status of \d+/i.test(clean)
          ) {
            return;
          }
          consoleErrors.push(clean);
        }
      });

      cdp.on('Network.responseReceived', (params, sid) => {
        if (!isTrackedSession(sid)) return;
        const resp = params.response || {};
        if (resp.status >= 400) {
          const urlPath = sanitizeSmokeText(extractUrlPath(resp.url || ''), redactList);
          const key = `${resp.status}:${urlPath}`;
          if (!seenHttpErrorUrls.has(key)) {
            seenHttpErrorUrls.add(key);
            httpErrors.push({
              urlPath,
              status: Number(resp.status),
              reason: sanitizeSmokeText(resp.statusText || 'HTTP error', redactList),
            });
          }
        }
      });

      cdp.on('Network.loadingFailed', (params, sid) => {
        if (!isTrackedSession(sid)) return;
        if (params.canceled) return;
        const label = (params.requestId && requestUrlLabels.get(params.requestId)) || params.type || 'resource';
        httpErrors.push({
          urlPath: sanitizeSmokeText(label, redactList),
          status: 0,
          reason: sanitizeSmokeText(params.errorText || 'loading failed', redactList),
        });
      });

      const navStart = Date.now();
      await cdp.send('Page.navigate', { url: targetUrl }, sessionId);

      const resolveProbeTarget = async () => {
        if (!sandboxIframe) return { targetSessionId: sessionId, contextId: undefined };
        // Prefer OOPIF child session attached via Target.setAutoAttach (Chrome 159 opaque-origin iframe)
        if (activeProbeSessionId) {
          return { targetSessionId: activeProbeSessionId, contextId: undefined };
        }
        try {
          const ft = await cdp.send('Page.getFrameTree', {}, sessionId, 3000);
          const root = ft?.frameTree;
          if (root?.frame?.id) mainFrameId = root.frame.id;
          const child = root?.childFrames?.[0]?.frame;
          if (child?.id) sandboxFrameId = child.id;
        } catch {
          // Ignore transient navigation errors
        }
        const ctxId = sandboxFrameId ? frameContexts.get(sandboxFrameId) : undefined;
        if (ctxId !== undefined) {
          return { targetSessionId: sessionId, contextId: ctxId };
        }
        return null;
      };

      const deadline = navStart + timeoutMs;
      let loadDone = false;
      cdp.on('Page.loadEventFired', (_, sid) => {
        if (sid === sessionId) loadDone = true;
      });

      const overlayHiddenExpr = buildLoadingOverlayProbeExpression();
      const probeExpr = `(() => {
        const c = document.querySelector('canvas');
        const overlayHidden = ${overlayHiddenExpr};
        const rect = c ? c.getBoundingClientRect() : null;
        const p = window.__pilot2dSmokeProbe || null;
        const drawCalls = p ? Math.max(0, Math.trunc(Number(p.webglDrawCalls || 0))) : 0;
        const shaderErrors = p && Array.isArray(p.shaderErrors) ? p.shaderErrors.slice(0, 50) : [];
        let glLost = Boolean(p && p.contextLost);
        let hasGl = drawCalls > 0;
        if (c && drawCalls > 0) {
          try {
            const gl = c.getContext('webgl2') || c.getContext('webgl');
            if (gl) {
              hasGl = true;
              glLost = glLost || Boolean(gl.isContextLost && gl.isContextLost());
            }
          } catch (e) {
            glLost = true;
          }
        }
        return {
          hasCanvas: Boolean(c),
          width: rect ? Math.round(rect.width) : 0,
          height: rect ? Math.round(rect.height) : 0,
          loadingOverlayHidden: overlayHidden,
          webglDrawCalls: drawCalls,
          shaderErrors,
          hasGl,
          glLost,
        };
      })()`;

      const applyProbeValue = (v) => {
        if (!v) return;
        if (v.hasCanvas && v.width > 0 && v.height > 0) {
          canvasFound = true;
          canvasSize = [v.width, v.height];
        }
        webglDrawCalls = Math.max(webglDrawCalls, Math.max(0, Math.trunc(Number(v.webglDrawCalls || 0))));
        loadingOverlayHidden = Boolean(v.loadingOverlayHidden);
        if (Array.isArray(v.shaderErrors)) {
          for (const rawErr of v.shaderErrors) {
            const clean = sanitizeSmokeText(rawErr, redactList);
            if (clean && !seenShaderErrors.has(clean)) {
              seenShaderErrors.add(clean);
              webglErrors.push(clean);
            }
          }
        }
        if (v.glLost && !glLostRecorded) {
          glLostRecorded = true;
          webglErrors.push('WebGL context lost');
        }
      };

      let ready = false;
      while (Date.now() < deadline) {
        try {
          const target = await resolveProbeTarget();
          if (!target) {
            await delay(150);
            continue;
          }
          const evalRes = await cdp.send(
            'Runtime.evaluate',
            {
              expression: probeExpr,
              returnByValue: true,
              ...(target.contextId !== undefined ? { contextId: target.contextId } : {}),
            },
            target.targetSessionId,
            5000,
          );
          const v = evalRes?.result?.value;
          applyProbeValue(v);
          if (canvasFound && webglDrawCalls > 0 && loadingOverlayHidden) {
            ready = true;
            bootMs = Math.max(0, Date.now() - navStart);
            break;
          }
          // Fast-exit on broken non-canvas HTML pages once load completes and errors fired
          if (loadDone && !v?.hasCanvas && (pageErrors.length > 0 || consoleErrors.length > 0) && Date.now() - navStart >= 600) {
            bootMs = Math.max(0, Date.now() - navStart);
            break;
          }
        } catch {
          // Page may still be navigating
        }
        await delay(250);
      }

      if (!ready && bootMs === 0) {
        bootMs = Math.max(0, Date.now() - navStart);
        if (!canvasFound) {
          warnings.push('No visible <canvas> element became ready before timeout.');
        } else {
          if (webglDrawCalls <= 0) {
            warnings.push('No WebGL draw calls were observed before timeout.');
          }
          if (!loadingOverlayHidden) {
            warnings.push('Loading overlay (#status / [data-pilot2d-status] / #status-progress / [role="status"]) did not hide before timeout.');
          }
        }
      }

      if (settleMs > 0) {
        await delay(settleMs);
      }

      try {
        const target = await resolveProbeTarget();
        if (target) {
          const finalEval = await cdp.send(
            'Runtime.evaluate',
            {
              expression: probeExpr,
              returnByValue: true,
              ...(target.contextId !== undefined ? { contextId: target.contextId } : {}),
            },
            target.targetSessionId,
            5000,
          );
          applyProbeValue(finalEval?.result?.value);
        }
      } catch {
        // Keep previously collected probe state
      }

      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId, 15_000);
      if (shot?.data) {
        pngBuffer = Buffer.from(shot.data, 'base64');
      }

      if (actionsLoaded) {
        const spec = actionsLoaded.spec;
        const scriptName = sanitizeSmokeText(path.basename(actionsLoaded.filePath), redactList);
        const defaultWait = spec.defaultWaitAfterActionMs ?? DEFAULT_WAIT_AFTER_ACTION_MS;
        const maxTotalMs = actionTimeoutMs ?? spec.maxTotalActionMs ?? DEFAULT_MAX_TOTAL_ACTION_MS;
        const actionsStart = Date.now();
        const actionDeadline = actionsStart + maxTotalMs;
        const screenshots = [];
        const assertions = [];
        let stepsExecuted = 0;
        let actionsPassed = true;
        let errorCode = null;
        const capturedImages = new Map();
        const heldKeys = new Map();

        const resolveKeyDispatchSession = async (timeoutBudgetMs) => {
          if (!sandboxIframe) return sessionId;
          // Focus host <iframe> on main session (no fake click!)
          await cdp.send(
            'Runtime.evaluate',
            { expression: `(() => { const f = document.querySelector('iframe'); if (f && typeof f.focus === 'function') f.focus(); })()` },
            sessionId,
            timeoutBudgetMs,
          ).catch(() => {});
          const target = await resolveProbeTarget();
          const keySessionId = target?.targetSessionId || sessionId;
          // Focus inner window & canvas on the OOPIF session without dispatching any fake mouse click
          await cdp.send(
            'Runtime.evaluate',
            {
              expression: `(() => {
                if (typeof window.focus === 'function') window.focus();
                const c = document.querySelector('canvas');
                if (c) {
                  if (!c.hasAttribute('tabindex')) c.setAttribute('tabindex', '0');
                  if (typeof c.focus === 'function') c.focus();
                }
              })()`,
              ...(target?.contextId !== undefined ? { contextId: target.contextId } : {}),
            },
            keySessionId,
            timeoutBudgetMs,
          ).catch(() => {});
          return keySessionId;
        };

        const waitWithDeadline = async (ms) => {
          const targetEnd = Date.now() + Math.max(0, ms);
          while (Date.now() < targetEnd) {
            if (signalHandling) return false;
            if (Date.now() >= actionDeadline) return false;
            const stepWait = Math.min(100, targetEnd - Date.now(), Math.max(1, actionDeadline - Date.now()));
            await delay(stepWait);
          }
          return Date.now() <= actionDeadline && !signalHandling;
        };

        const runDiffAssertion = (stepIndex, type, fromName, toName, step) => {
          const imgA = capturedImages.get(fromName);
          const imgB = capturedImages.get(toName);
          if (!imgA || !imgB) {
            const msg = `WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED: missing image for diff (${fromName} -> ${toName})`;
            warnings.push(sanitizeSmokeText(msg, redactList));
            assertions.push({
              stepIndex,
              type,
              from: fromName,
              to: toName,
              diffRatio: null,
              minDiffRatio: step.minDiffRatio ?? null,
              maxDiffRatio: step.maxDiffRatio ?? null,
              roi: step.roi ?? null,
              passed: false,
              code: 'WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED',
            });
            actionsPassed = false;
            if (!errorCode) errorCode = 'WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED';
            return;
          }
          const diff = computePngDiffRatio(imgA, imgB, step.roi ?? null, 24);
          const minOk = step.minDiffRatio === undefined || diff.diffRatio >= step.minDiffRatio;
          const maxOk = step.maxDiffRatio === undefined || diff.diffRatio <= step.maxDiffRatio;
          const okAssert = minOk && maxOk;
          const code = okAssert ? null : 'WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED';
          assertions.push({
            stepIndex,
            type,
            from: fromName,
            to: toName,
            diffRatio: diff.diffRatio,
            minDiffRatio: step.minDiffRatio ?? null,
            maxDiffRatio: step.maxDiffRatio ?? null,
            roi: step.roi ?? null,
            passed: okAssert,
            code,
          });
          if (!okAssert) {
            actionsPassed = false;
            if (!errorCode) errorCode = 'WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED';
            const bounds = [
              step.minDiffRatio !== undefined ? `min=${step.minDiffRatio}` : null,
              step.maxDiffRatio !== undefined ? `max=${step.maxDiffRatio}` : null,
            ].filter(Boolean).join(', ');
            warnings.push(
              sanitizeSmokeText(
                `WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED: step[${stepIndex}] ${fromName}->${toName} diffRatio=${diff.diffRatio} (${bounds})`,
                redactList,
              ),
            );
          }
        };

        const bootReadyForActions = canvasFound && webglDrawCalls > 0 && loadingOverlayHidden;
        if (!bootReadyForActions) {
          actionsPassed = false;
          errorCode = 'WEB_SMOKE_BOOT_NOT_READY';
          warnings.push('Skipped --actions because initial boot readiness gate did not pass.');
        } else {
          if (pngBuffer && Buffer.isBuffer(pngBuffer) && pngBuffer.length > 0) {
            decodedInitialPng = decodePng(pngBuffer);
            capturedImages.set(INITIAL_BASELINE_NAME, decodedInitialPng);
          }

          try {
            for (let i = 0; i < spec.steps.length; i += 1) {
              if (signalHandling || Date.now() >= actionDeadline) {
                if (!signalHandling) {
                  actionsPassed = false;
                  errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                  warnings.push(
                    sanitizeSmokeText(
                      `WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms before step[${i}]`,
                      redactList,
                    ),
                  );
                }
                break;
              }

              const step = spec.steps[i];
              const remainingMs = () => Math.max(500, Math.min(15_000, actionDeadline - Date.now()));
              const isLastStep = i === spec.steps.length - 1;

              if (step.type === 'click') {
                const vpRes = await cdp.send(
                  'Runtime.evaluate',
                  {
                    expression: `(() => {
                      const iframe = document.getElementById('pilot2d-sandbox-frame');
                      const ir = iframe ? iframe.getBoundingClientRect() : null;
                      const c = document.querySelector('canvas');
                      const cr = c ? c.getBoundingClientRect() : null;
                      return {
                        viewportRect: { left: 0, top: 0, width: window.innerWidth || 1280, height: window.innerHeight || 720 },
                        iframeRect: ir ? { left: ir.left, top: ir.top, width: ir.width, height: ir.height } : null,
                        canvasRect: cr ? { left: cr.left, top: cr.top, width: cr.width, height: cr.height } : null,
                      };
                    })()`,
                    returnByValue: true,
                  },
                  sessionId,
                  remainingMs(),
                );
                const rects = vpRes?.result?.value || {
                  viewportRect: { left: 0, top: 0, width: 1280, height: 720 },
                  iframeRect: null,
                  canvasRect: null,
                };
                if (sandboxIframe && !rects.canvasRect) {
                  const target = await resolveProbeTarget();
                  if (target) {
                    try {
                      const innerRes = await cdp.send(
                        'Runtime.evaluate',
                        {
                          expression: `(() => {
                            const c = document.querySelector('canvas');
                            const r = c ? c.getBoundingClientRect() : null;
                            return r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
                          })()`,
                          returnByValue: true,
                          ...(target.contextId !== undefined ? { contextId: target.contextId } : {}),
                        },
                        target.targetSessionId,
                        remainingMs(),
                      );
                      if (innerRes?.result?.value) {
                        rects.canvasRect = innerRes.result.value;
                      }
                    } catch {
                      // Fall back to iframeRect / viewportRect
                    }
                  }
                }
                const { x, y } = resolveClickCoordinates(step, rects);
                const button = step.button ?? 'left';
                const buttonMask = Object.hasOwn(MOUSE_BUTTON_MASKS, button) ? MOUSE_BUTTON_MASKS[button] : 1;
                const clickCount = step.clickCount ?? 1;
                const holdMs = step.holdMs ?? 40;

                await cdp.send(
                  'Input.dispatchMouseEvent',
                  { type: 'mouseMoved', x, y, button: 'none', buttons: 0 },
                  sessionId,
                  remainingMs(),
                );
                for (let c = 1; c <= clickCount; c += 1) {
                  await cdp.send(
                    'Input.dispatchMouseEvent',
                    { type: 'mousePressed', x, y, button, buttons: buttonMask, clickCount: c },
                    sessionId,
                    remainingMs(),
                  );
                  if (holdMs > 0) {
                    const okWait = await waitWithDeadline(holdMs);
                    if (!okWait) {
                      await cdp.send(
                        'Input.dispatchMouseEvent',
                        { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: c },
                        sessionId,
                        1500,
                      ).catch(() => {});
                      actionsPassed = false;
                      if (!signalHandling && !errorCode) {
                        errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                        warnings.push(`WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms during click holdMs`);
                      }
                      break;
                    }
                  }
                  await cdp.send(
                    'Input.dispatchMouseEvent',
                    { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: c },
                    sessionId,
                    remainingMs(),
                  );
                }
                stepsExecuted += 1;
                if (errorCode === 'WEB_SMOKE_ACTION_TIMEOUT') break;
                if (!isLastStep && defaultWait > 0) {
                  const okPost = await waitWithDeadline(defaultWait);
                  if (!okPost && !signalHandling) {
                    actionsPassed = false;
                    errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                    warnings.push(`WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms after step[${i}]`);
                    break;
                  }
                }
              } else if (step.type === 'keypress') {
                const cdpKey = mapActionKeyToCdp(step.key);
                const holdMs = step.holdMs ?? 120;
                const keyId = cdpKey.code || cdpKey.key;
                const dispatchSessionId = await resolveKeyDispatchSession(remainingMs());
                await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...cdpKey }, dispatchSessionId, remainingMs());
                heldKeys.set(keyId, { cdpKey, dispatchSessionId });
                const okWait = await waitWithDeadline(holdMs);
                const upParams = {
                  type: 'keyUp',
                  key: cdpKey.key,
                  code: cdpKey.code,
                  windowsVirtualKeyCode: cdpKey.windowsVirtualKeyCode,
                  nativeVirtualKeyCode: cdpKey.nativeVirtualKeyCode,
                };
                await cdp.send('Input.dispatchKeyEvent', upParams, dispatchSessionId, 1500).catch(() => {});
                heldKeys.delete(keyId);
                stepsExecuted += 1;
                if (!okWait) {
                  if (!signalHandling) {
                    actionsPassed = false;
                    errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                    warnings.push(`WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms during keypress holdMs`);
                  }
                  break;
                }
                if (!isLastStep && defaultWait > 0) {
                  const okPost = await waitWithDeadline(defaultWait);
                  if (!okPost && !signalHandling) {
                    actionsPassed = false;
                    errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                    warnings.push(`WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms after step[${i}]`);
                    break;
                  }
                }
              } else if (step.type === 'keydown') {
                const cdpKey = mapActionKeyToCdp(step.key);
                const keyId = cdpKey.code || cdpKey.key;
                const dispatchSessionId = await resolveKeyDispatchSession(remainingMs());
                await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...cdpKey }, dispatchSessionId, remainingMs());
                heldKeys.set(keyId, { cdpKey, dispatchSessionId });
                stepsExecuted += 1;
                if (!isLastStep && defaultWait > 0) {
                  const okPost = await waitWithDeadline(defaultWait);
                  if (!okPost && !signalHandling) {
                    actionsPassed = false;
                    errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                    warnings.push(`WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms after step[${i}]`);
                    break;
                  }
                }
              } else if (step.type === 'keyup') {
                const cdpKey = mapActionKeyToCdp(step.key);
                const keyId = cdpKey.code || cdpKey.key;
                const heldEntry = heldKeys.get(keyId);
                const dispatchSessionId = heldEntry?.dispatchSessionId ?? await resolveKeyDispatchSession(remainingMs());
                const upParams = {
                  type: 'keyUp',
                  key: cdpKey.key,
                  code: cdpKey.code,
                  windowsVirtualKeyCode: cdpKey.windowsVirtualKeyCode,
                  nativeVirtualKeyCode: cdpKey.nativeVirtualKeyCode,
                };
                await cdp.send('Input.dispatchKeyEvent', upParams, dispatchSessionId, remainingMs());
                heldKeys.delete(keyId);
                stepsExecuted += 1;
                if (!isLastStep && defaultWait > 0) {
                  const okPost = await waitWithDeadline(defaultWait);
                  if (!okPost && !signalHandling) {
                    actionsPassed = false;
                    errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                    warnings.push(`WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms after step[${i}]`);
                    break;
                  }
                }
              } else if (step.type === 'waitMs') {
                const okWait = await waitWithDeadline(step.ms);
                if (!okWait) {
                  if (!signalHandling) {
                    actionsPassed = false;
                    errorCode = 'WEB_SMOKE_ACTION_TIMEOUT';
                    warnings.push(`WEB_SMOKE_ACTION_TIMEOUT: exceeded maxTotalActionMs=${maxTotalMs}ms during waitMs(${step.ms})`);
                  }
                  break;
                }
                stepsExecuted += 1;
              } else if (step.type === 'screenshot') {
                const actShot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId, remainingMs());
                if (!actShot?.data) {
                  throw new Pilot2DError(`Empty screenshot data for action step "${step.name}"`, 2, 'CDP_ERROR');
                }
                const buf = Buffer.from(actShot.data, 'base64');
                const relFile = `actions/${step.name}.png`;
                writeFileContained(safeOutDir, relFile, buf);
                const decoded = decodePng(buf);
                capturedImages.set(step.name, decoded);
                screenshots.push({
                  name: step.name,
                  file: relFile,
                  width: decoded.width,
                  height: decoded.height,
                  bytes: buf.length,
                });
                stepsExecuted += 1;
                if (step.assertDiffFrom !== undefined) {
                  runDiffAssertion(i, 'screenshot', step.assertDiffFrom, step.name, step);
                }
              } else if (step.type === 'assertDiff') {
                runDiffAssertion(i, 'assertDiff', step.from, step.to, step);
                stepsExecuted += 1;
              }
            }
          } finally {
            // Always release every key still marked held on the exact CDP session that received keyDown
            for (const [keyId, entry] of heldKeys.entries()) {
              const { cdpKey, dispatchSessionId } = entry;
              try {
                await cdp.send(
                  'Input.dispatchKeyEvent',
                  {
                    type: 'keyUp',
                    key: cdpKey.key,
                    code: cdpKey.code,
                    windowsVirtualKeyCode: cdpKey.windowsVirtualKeyCode,
                    nativeVirtualKeyCode: cdpKey.nativeVirtualKeyCode,
                  },
                  dispatchSessionId,
                  1500,
                );
              } catch {
                // Ignore errors if CDP session already closed
              }
              heldKeys.delete(keyId);
            }
          }
        }

        actionsReport = {
          scriptName,
          stepsTotal: spec.steps.length,
          stepsExecuted,
          durationMs: Math.max(0, Date.now() - actionsStart),
          screenshots,
          assertions,
          passed: actionsPassed,
          errorCode,
        };
      }
    }
  } finally {
    await cleanup();
  }

  let screenshotFile = null;
  let frameStats = {
    nonBlank: false,
    luminanceMean: 0,
    luminanceStdDev: 0,
    uniqueColorSample: 0,
  };

  if (pngBuffer && Buffer.isBuffer(pngBuffer) && pngBuffer.length > 0) {
    writeFileContained(safeOutDir, SMOKE_SCREENSHOT_FILE, pngBuffer);
    screenshotFile = SMOKE_SCREENSHOT_FILE;
    const decoded = decodedInitialPng || decodePng(pngBuffer);
    frameStats = analyzeFrameLuminance(decoded);
  }

  const baseOk =
    canvasFound &&
    webglDrawCalls > 0 &&
    loadingOverlayHidden &&
    frameStats.nonBlank &&
    consoleErrors.length === 0 &&
    pageErrors.length === 0 &&
    webglErrors.length === 0 &&
    httpErrors.length === 0;
  const ok = actionsReport ? (baseOk && actionsReport.passed) : baseOk;

  const report = {
    $schema: WEB_SMOKE_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    mode,
    targetDirName: sanitizeSmokeText(targetDirName, redactList),
    chromeVersion: chromeInfo.version ? sanitizeSmokeText(chromeInfo.version, redactList) : null,
    bootMs: Math.round(bootMs),
    settleMs,
    canvasFound,
    canvasSize,
    webglDrawCalls,
    loadingOverlayHidden,
    coopCoep: mode === 'http' ? Boolean(coopCoep) : false,
    screenshotFile,
    nonBlank: frameStats.nonBlank,
    luminanceStdDev: frameStats.luminanceStdDev,
    luminanceMean: frameStats.luminanceMean,
    uniqueColorSample: frameStats.uniqueColorSample,
    consoleErrors: consoleErrors.slice(0, 200),
    pageErrors: pageErrors.slice(0, 200),
    webglErrors: webglErrors.slice(0, 200),
    httpErrors: httpErrors.slice(0, 200),
    warnings: warnings.slice(0, 200),
    ...(actionsReport ? { actions: actionsReport } : {}),
  };

  const validation = validateWebSmokeReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated web-smoke-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_WEB_SMOKE_REPORT',
    );
  }

  writeFileContained(safeOutDir, SMOKE_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    ...report,
    ...(sandboxIframe ? { sandboxIframe: true } : {}),
    reportFile: SMOKE_REPORT_FILE,
    exitCode: ok ? 0 : 1,
  };
}
