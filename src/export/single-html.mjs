import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  assertNoNullByte,
  Pilot2DError,
  resolveContainedPath,
  writeFileContained,
} from '../security/safe-io.mjs';
import { validateExportSlug } from './godot4-export.mjs';

const INDEX_JS_TAG_RE = /<script\b[^>]*\bsrc\s*=\s*(["'])(?:\.\/)?index\.js\1[^>]*>\s*<\/script>/i;
const SIBLING_INDEX_LINK_RE = /<link\b[^>]*\bhref\s*=\s*(["'])(?:\.\/)?index\.[^"']*\1[^>]*>\s*/gi;
const SANDBOX_SHIM_MARKER = 'id="pilot2d-sandbox-shim"';

const OPTIONAL_WORKLET_FILES = Object.freeze([
  'index.audio.worklet.js',
  'index.audio.position.worklet.js',
]);

/**
 * Build compact, zero-dependency opaque-origin sandbox compatibility shim:
 * 1. In-memory localStorage/sessionStorage fallback when native access throws SecurityError.
 * 2. Opaque-origin detection (`window.origin === 'null'`, `file:`, or throwing `indexedDB`)
 *    plus safe `navigator.serviceWorker` stub and `indexedDB` fallback.
 * 3. `AudioWorklet.prototype.addModule` redirection to inline `data:application/javascript;base64,...` URLs.
 */
export function buildOpaqueOriginSandboxShimJs(workletDataUrls = {}) {
  const serializedWorklets = JSON.stringify(workletDataUrls || {}).replace(/</g, () => '\\u003c');
  return `(function () {
  'use strict';
  if (window.__pilot2dSandboxShimInstalled) return;
  window.__pilot2dSandboxShimInstalled = true;

  function createMemoryStorage() {
    const store = Object.create(null);
    return {
      getItem: function (key) {
        const k = String(key);
        return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
      },
      setItem: function (key, value) {
        store[String(key)] = String(value);
      },
      removeItem: function (key) {
        delete store[String(key)];
      },
      clear: function () {
        for (const k of Object.keys(store)) delete store[k];
      },
      key: function (index) {
        const keys = Object.keys(store);
        return index >= 0 && index < keys.length ? keys[index] : null;
      },
      get length() {
        return Object.keys(store).length;
      },
    };
  }

  function ensureStorageFallback(propName) {
    try {
      const s = window[propName];
      const probeKey = '__pilot2d_storage_probe__';
      s.setItem(probeKey, '1');
      s.removeItem(probeKey);
    } catch (_) {
      try {
        const mem = createMemoryStorage();
        Object.defineProperty(window, propName, {
          configurable: true,
          enumerable: true,
          get: function () { return mem; },
        });
      } catch (__) {
        // Ignore non-configurable environments.
      }
    }
  }

  ensureStorageFallback('localStorage');
  ensureStorageFallback('sessionStorage');

  let isOpaque = false;
  try {
    isOpaque = window.origin === 'null' || location.protocol === 'file:';
  } catch (_) {
    isOpaque = true;
  }
  let idbBlocked = false;
  try {
    void window.indexedDB;
  } catch (_) {
    idbBlocked = true;
    isOpaque = true;
  }
  window.__pilot2dOpaqueOrigin = isOpaque;

  if (isOpaque || idbBlocked) {
    try {
      const idbStub = {
        open: function () {
          const req = { error: new DOMException('IndexedDB unavailable in opaque origin', 'SecurityError'), result: null, onerror: null, onsuccess: null, onupgradeneeded: null };
          setTimeout(function () { if (typeof req.onerror === 'function') req.onerror({ target: req }); }, 0);
          return req;
        },
        deleteDatabase: function () {
          const req = { error: null, result: undefined, onerror: null, onsuccess: null };
          setTimeout(function () { if (typeof req.onsuccess === 'function') req.onsuccess({ target: req }); }, 0);
          return req;
        },
      };
      Object.defineProperty(window, 'indexedDB', {
        configurable: true,
        enumerable: true,
        get: function () { return idbStub; },
      });
    } catch (_) {
      // Ignore non-configurable indexedDB.
    }
  }

  let isFramed = false;
  try {
    isFramed = typeof window.self !== 'undefined' && typeof window.top !== 'undefined' && window.self !== window.top;
  } catch (_) {
    isFramed = true;
  }

  if (isOpaque) {
    try {
      const swStub = {
        controller: null,
        ready: new Promise(function () {}),
        register: function () { return Promise.resolve(undefined); },
        getRegistration: function () { return Promise.resolve(undefined); },
        getRegistrations: function () { return Promise.resolve([]); },
        addEventListener: function () {},
        removeEventListener: function () {},
        dispatchEvent: function () { return false; },
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        enumerable: true,
        get: function () { return swStub; },
      });
    } catch (_) {
      // Ignore environments where navigator.serviceWorker cannot be redefined.
    }
  }

  if (isOpaque || isFramed) {
    try {
      if (typeof HTMLElement !== 'undefined' && HTMLElement.prototype && typeof HTMLElement.prototype.focus === 'function') {
        const origFocus = HTMLElement.prototype.focus;
        HTMLElement.prototype.focus = function pilot2dSandboxFocus() {
          if (
            this &&
            typeof this.tagName === 'string' &&
            this.tagName.toUpperCase() === 'CANVAS' &&
            typeof navigator !== 'undefined' &&
            navigator.userActivation &&
            !navigator.userActivation.hasBeenActive
          ) {
            return;
          }
          return origFocus.apply(this, arguments);
        };
      }
    } catch (_) {
      // Ignore environments where HTMLElement.prototype.focus cannot be wrapped.
    }
  }

  const WORKLET_DATA_URLS = ${serializedWorklets};
  const workletKeys = Object.keys(WORKLET_DATA_URLS);
  if (
    workletKeys.length > 0 &&
    typeof AudioWorklet !== 'undefined' &&
    AudioWorklet.prototype &&
    typeof AudioWorklet.prototype.addModule === 'function'
  ) {
    const origAddModule = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = function pilot2dSandboxAddModule(moduleURL, options) {
      const rawUrl = typeof URL !== 'undefined' && moduleURL instanceof URL
        ? moduleURL.href
        : String(moduleURL ?? '');
      let matchedKey = null;
      if (rawUrl) {
        for (let i = 0; i < workletKeys.length; i += 1) {
          const k = workletKeys[i];
          if (rawUrl === k || rawUrl.endsWith('/' + k) || rawUrl.includes('/' + k + '?') || rawUrl.includes('/' + k + '#') || rawUrl.startsWith(k + '?')) {
            matchedKey = k;
            break;
          }
        }
      }
      if (matchedKey) {
        return origAddModule.call(this, WORKLET_DATA_URLS[matchedKey], options);
      }
      return origAddModule.apply(this, arguments);
    };
  }
}());`;
}

/**
 * Inject opaque-origin `GODOT_CONFIG.persistentPaths = []` guard right after
 * `const|let|var GODOT_CONFIG = { ... };` using a string-aware brace-depth scanner
 * so `};` inside strings or nested objects never corrupts generated JS.
 */
export function injectPersistentPathsGuard(html) {
  if (typeof html !== 'string' || html.includes('GODOT_CONFIG.persistentPaths = []')) {
    return html;
  }
  const declRe = /\b(?:const|let|var)\s+GODOT_CONFIG\s*=\s*\{/g;
  const match = html.match(declRe);
  if (!match) return html;
  const startDecl = html.indexOf(match[0]);
  if (startDecl < 0) return html;
  const openBrace = startDecl + match[0].length - 1;

  let depth = 0;
  let inString = '';
  let escaped = false;
  let i = openBrace;
  const n = html.length;
  let closeBrace = -1;

  while (i < n) {
    const ch = html[i];
    const next = i + 1 < n ? html[i + 1] : '';
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inString) {
        inString = '';
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && html[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < n && !(html[i] === '*' && html[i + 1] === '/')) i += 1;
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
    i += 1;
  }

  if (closeBrace < 0) return html;
  let insertAt = closeBrace + 1;
  while (insertAt < n && (html[insertAt] === ' ' || html[insertAt] === '\t')) insertAt += 1;
  if (insertAt < n && html[insertAt] === ';') insertAt += 1;

  const guard = '\nif (window.__pilot2dOpaqueOrigin && GODOT_CONFIG && typeof GODOT_CONFIG === \'object\') { GODOT_CONFIG.persistentPaths = []; }';
  return html.slice(0, insertAt) + guard + html.slice(insertAt);
}

/**
 * Strip any previously injected `<script id="pilot2d-sandbox-shim">...</script>` block
 * cleanly via exact index scan so bundling `--single-html` never duplicates the shim or
 * embedded base64 AudioWorklet payloads.
 */
function stripExistingSandboxShimTag(html) {
  const openToken = `<script ${SANDBOX_SHIM_MARKER}>`;
  let cur = html;
  for (;;) {
    const start = cur.indexOf(openToken);
    if (start < 0) break;
    const closeIdx = cur.indexOf('</script>', start + openToken.length);
    if (closeIdx < 0) break;
    let end = closeIdx + '</script>'.length;
    if (cur[end] === '\r' && cur[end + 1] === '\n') end += 2;
    else if (cur[end] === '\n') end += 1;
    cur = cur.slice(0, start) + cur.slice(end);
  }
  return cur;
}

/**
 * Inject the opaque-origin sandbox shim and base64 `data:` AudioWorklet URLs into a
 * standard Godot 4 Web export directory (`web/index.html`) before `index.js`.
 * Idempotent and callback-safe (preserves `$` patterns verbatim).
 */
export function injectSandboxShimIntoWebExport({ webDir } = {}) {
  const safeWebDir = assertSafeWebDir(webDir);
  const htmlBuf = readContainedRegularFile(safeWebDir, 'index.html', { required: true });
  const html = htmlBuf.toString('utf8');
  if (html.includes(SANDBOX_SHIM_MARKER)) {
    return { injected: false, inlinedWorklets: [] };
  }

  const workletDataUrls = {};
  const inlinedWorklets = [];
  for (const workletName of OPTIONAL_WORKLET_FILES) {
    const workletBuf = readContainedRegularFile(safeWebDir, workletName, { required: false });
    if (workletBuf !== null) {
      workletDataUrls[workletName] = `data:application/javascript;base64,${workletBuf.toString('base64')}`;
      inlinedWorklets.push(workletName);
    }
  }

  const scriptMatch = findActiveIndexScriptTag(html);
  if (!scriptMatch) {
    return { injected: false, inlinedWorklets: [] };
  }

  const shimTag = `<script ${SANDBOX_SHIM_MARKER}>${buildOpaqueOriginSandboxShimJs(workletDataUrls)}</script>\n`;
  let updated =
    html.slice(0, scriptMatch.index) +
    shimTag +
    html.slice(scriptMatch.index);

  updated = injectPersistentPathsGuard(updated);

  writeFileContained(safeWebDir, 'index.html', updated, 'utf8');
  return { injected: true, inlinedWorklets };
}

/**
 * Safely escape `</script` (case-insensitive) and `<!--` sequences inside JS
 * code before embedding it directly inside an HTML `<script>` element.
 * Always uses callback replacers so `$` patterns in JS are preserved verbatim.
 */
export function escapeInlineScript(jsText) {
  return String(jsText ?? '')
    .replace(/<\/script/gi, (match) => `<\\${match.slice(1)}`)
    .replace(/<!--/g, () => '<\\!--');
}

function assertSafeWebDir(webDir) {
  assertNoNullByte(webDir, 'webDir');
  const resolved = path.resolve(webDir);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError('Web export directory not found for single-HTML bundling', 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect web export directory (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError('Path containment violation: refusing symlinked web export directory', 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isDirectory()) {
    throw new Pilot2DError('Expected directory for webDir', 2, 'NOT_DIR');
  }
  return resolved;
}

function readContainedRegularFile(baseDir, relName, { required = true } = {}) {
  const safePath = resolveContainedPath(baseDir, relName, {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  let stat;
  try {
    stat = fs.lstatSync(safePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (!required) return null;
      throw new Pilot2DError(`Missing required web export file: ${relName}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect web export file "${relName}" (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink "${relName}"`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular file for "${relName}"`, 2, 'NOT_FILE');
  }
  return fs.readFileSync(safePath);
}

/**
 * Locate the first active (non-commented) `<script src="(./)index.js"></script>` tag.
 * Masks HTML comments (including unclosed trailing comments) with same-length spaces
 * so reported indices map 1:1 back to the original HTML string.
 */
function findActiveIndexScriptTag(html) {
  const masked = html.replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length));
  const unclosedIdx = masked.indexOf('<!--');
  const searchable = unclosedIdx >= 0
    ? masked.slice(0, unclosedIdx) + ' '.repeat(masked.length - unclosedIdx)
    : masked;
  const match = searchable.match(INDEX_JS_TAG_RE);
  if (!match || match.index === undefined) return null;
  return {
    index: match.index,
    length: match[0].length,
  };
}

function buildSingleHtmlFetchShimScript() {
  return `(function () {
  'use strict';
  const ASSET_MAP = {
    'index.wasm': { id: 'pilot2d-gz-wasm', contentType: 'application/wasm' },
    'index.pck': { id: 'pilot2d-gz-pck', contentType: 'application/octet-stream' },
  };
  const gzByteCache = Object.create(null);

  function getDirPrefix(href) {
    const u = new URL(href);
    const p = u.pathname;
    const idx = p.lastIndexOf('/');
    return idx >= 0 ? p.slice(0, idx + 1) : '/';
  }

  function resolveSameDirAssetName(rawUrl) {
    let resolved;
    try {
      resolved = new URL(rawUrl, location.href);
    } catch (_) {
      return null;
    }
    const isSameScope = location.protocol === 'file:'
      ? (resolved.protocol === 'file:' && resolved.host === location.host)
      : resolved.origin === location.origin;
    if (!isSameScope) return null;
    const baseDir = getDirPrefix(location.href);
    const targetDir = getDirPrefix(resolved.href);
    if (baseDir !== targetDir) return null;
    return resolved.pathname.slice(targetDir.length);
  }

  function getGzBytes(id) {
    if (gzByteCache[id]) return gzByteCache[id];
    const el = document.getElementById(id);
    if (!el) return null;
    const raw = el.textContent || '';
    const clean = /\\s/.test(raw) ? raw.replace(/\\s+/g, '') : raw;
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    gzByteCache[id] = {
      bytes: bytes,
      rawSize: el.getAttribute('data-size') || '',
    };
    return gzByteCache[id];
  }

  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = function pilot2dSingleHtmlFetch(input, init) {
      let rawUrl = '';
      if (typeof input === 'string') {
        rawUrl = input;
      } else if (typeof URL !== 'undefined' && input instanceof URL) {
        rawUrl = input.href;
      } else if (input && typeof input.url === 'string') {
        rawUrl = input.url;
      }
      const assetName = rawUrl ? resolveSameDirAssetName(rawUrl) : null;
      const spec = assetName && Object.prototype.hasOwnProperty.call(ASSET_MAP, assetName)
        ? ASSET_MAP[assetName]
        : null;
      if (spec) {
        const entry = getGzBytes(spec.id);
        if (entry) {
          const headers = { 'Content-Type': spec.contentType };
          if (/^\\d+$/.test(entry.rawSize)) {
            headers['Content-Length'] = entry.rawSize;
          }
          const reqMethod = (init && typeof init.method === 'string' && init.method.length > 0)
            ? init.method
            : (input && typeof input === 'object' && typeof input.method === 'string' && input.method.length > 0
              ? input.method
              : 'GET');
          const upperMethod = reqMethod.toUpperCase();
          if (upperMethod === 'HEAD') {
            return Promise.resolve(new Response(null, { status: 200, statusText: 'OK', headers: headers }));
          }
          if (upperMethod !== 'GET') {
            return origFetch(input, init);
          }
          const stream = new Blob([entry.bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
          return Promise.resolve(new Response(stream, { status: 200, statusText: 'OK', headers: headers }));
        }
      }
      return origFetch(input, init);
    };
  }
}());`;
}

/**
 * Bundle a Godot 4 Web export directory into a single offline double-clickable
 * `<webDir>/<slug>-single.html` using only Node.js built-ins.
 */
export function bundleSingleHtml({ webDir, slug } = {}) {
  const safeWebDir = assertSafeWebDir(webDir);
  const safeSlug = validateExportSlug(slug);
  const outputFileName = `${safeSlug}-single.html`;

  const indexHtmlBuf = readContainedRegularFile(safeWebDir, 'index.html', { required: true });
  const indexJsBuf = readContainedRegularFile(safeWebDir, 'index.js', { required: true });
  const wasmBuf = readContainedRegularFile(safeWebDir, 'index.wasm', { required: true });
  const pckBuf = readContainedRegularFile(safeWebDir, 'index.pck', { required: true });

  const workletDataUrls = {};
  const inlinedWorklets = [];
  for (const workletName of OPTIONAL_WORKLET_FILES) {
    const workletBuf = readContainedRegularFile(safeWebDir, workletName, { required: false });
    if (workletBuf !== null) {
      workletDataUrls[workletName] = `data:application/javascript;base64,${workletBuf.toString('base64')}`;
      inlinedWorklets.push(workletName);
    }
  }

  let strippedLinks = 0;
  const strippedHtml = stripExistingSandboxShimTag(
    indexHtmlBuf.toString('utf8').replace(SIBLING_INDEX_LINK_RE, () => {
      strippedLinks += 1;
      return '';
    }),
  );

  const scriptMatch = findActiveIndexScriptTag(strippedHtml);
  if (!scriptMatch) {
    throw new Pilot2DError(
      'Cannot build single-HTML bundle: index.html is missing a <script src="index.js"></script> tag.',
      2,
      'SINGLE_HTML_SCRIPT_MISSING',
    );
  }

  const wasmGz = zlib.gzipSync(wasmBuf, { level: 9 });
  const pckGz = zlib.gzipSync(pckBuf, { level: 9 });
  const wasmB64 = wasmGz.toString('base64');
  const pckB64 = pckGz.toString('base64');

  const safeEngineJs = escapeInlineScript(indexJsBuf.toString('utf8'));
  const sandboxShimJs = buildOpaqueOriginSandboxShimJs(workletDataUrls);
  const fetchShimJs = buildSingleHtmlFetchShimScript();

  const injection = [
    `<script type="text/plain" id="pilot2d-gz-wasm" data-size="${wasmBuf.length}">${wasmB64}</script>`,
    `<script type="text/plain" id="pilot2d-gz-pck" data-size="${pckBuf.length}">${pckB64}</script>`,
    `<script ${SANDBOX_SHIM_MARKER}>${sandboxShimJs}\n${fetchShimJs}</script>`,
    `<script>${safeEngineJs}</script>`,
  ].join('\n');

  // Index slicing avoids String.prototype.replace special `$&`/`$$` substitution bugs.
  let bundledHtml =
    strippedHtml.slice(0, scriptMatch.index) +
    injection +
    strippedHtml.slice(scriptMatch.index + scriptMatch.length);

  bundledHtml = injectPersistentPathsGuard(bundledHtml);

  const filePath = writeFileContained(safeWebDir, outputFileName, bundledHtml, 'utf8');
  const sizeBytes = Buffer.byteLength(bundledHtml, 'utf8');

  return {
    filePath,
    fileName: outputFileName,
    sizeBytes,
    wasmRawBytes: wasmBuf.length,
    wasmGzBytes: wasmGz.length,
    pckRawBytes: pckBuf.length,
    pckGzBytes: pckGz.length,
    inlinedWorklets,
    strippedLinks,
  };
}
