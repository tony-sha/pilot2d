import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import {
  ensureDir,
  Pilot2DError,
  readJsonFileSafe,
  spawnFileCapture,
  writeFileContained,
} from '../security/safe-io.mjs';
import { validateReplay } from '../schema/replay.mjs';
import {
  WEB_PERF_REPORT_SCHEMA_URI,
  validateWebPerfReport,
} from '../schema/web-perf.mjs';
import {
  assertSafeDirPath,
  assertSafeHtmlFilePath,
  assertSafeOutDirPath,
  buildLoadingOverlayProbeExpression,
  createCdpClient,
  extractUrlPath,
  findChromeBinary,
  formatRemoteObject,
  sanitizeSmokeText,
  startStaticWebServer,
  terminateProcessCleanly,
  waitForDevToolsWsUrl,
  WEBGL_ERROR_RE,
} from './web-smoke.mjs';

export const DEFAULT_PERF_DURATION_MS = 6_000;
export const DEFAULT_PERF_WARMUP_MS = 1_500;
export const DEFAULT_PERF_TIMEOUT_MS = 45_000;
export const DEFAULT_MAX_HEAP_SLOPE_MB_PER_MIN = 25;
export const DEFAULT_MAX_P99_FRAME_MS = 25;
export const PERF_REPORT_FILE = 'web-perf-report.json';

const METRIC_BUDGET_RE = /^([A-Za-z0-9_.-]{1,64})(<=|>=)([+-]?(?:\d+\.?\d*|\.\d+))$/;
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|software/i;
const FORBIDDEN_METRIC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CUSTOM_METRICS = 64;

const WEBGL_PERF_PROBE_SCRIPT = `(() => {
  if (window.__pilot2dPerfProbe) return;
  const state = {
    rendererName: null,
    webglDrawCalls: 0,
    shaderErrors: [],
    contextLost: false,
    frameDeltas: [],
    measuring: false,
    lastRafTs: null,
  };
  const seenErrors = new Set();
  const watchedCanvases = new WeakSet();
  function recordShaderError(msg) {
    const clean = String(msg || 'WebGL shader/program error').replace(/[\\r\\n]+/g, ' ').trim().slice(0, 400);
    if (!clean || seenErrors.has(clean) || state.shaderErrors.length >= 50) return;
    seenErrors.add(clean);
    state.shaderErrors.push(clean);
  }
  function captureRenderer(gl) {
    if (state.rendererName || !gl) return;
    try {
      const dbg = typeof gl.getExtension === 'function' ? gl.getExtension('WEBGL_debug_renderer_info') : null;
      if (dbg && typeof gl.getParameter === 'function') {
        const val = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
        if (val) state.rendererName = String(val);
      }
      if (!state.rendererName && typeof gl.getParameter === 'function' && gl.RENDERER !== undefined) {
        const val = gl.getParameter(gl.RENDERER);
        if (val) state.rendererName = String(val);
      }
    } catch (_) {}
    try {
      const cv = gl.canvas;
      if (cv && typeof cv.addEventListener === 'function' && !watchedCanvases.has(cv)) {
        watchedCanvases.add(cv);
        cv.addEventListener('webglcontextlost', () => { state.contextLost = true; }, { once: false });
      }
    } catch (_) {}
  }
  function instrumentProto(proto) {
    if (!proto) return;
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'clear']) {
      const orig = proto[name];
      if (typeof orig !== 'function') continue;
      proto[name] = function pilot2dPerfDrawProbe() {
        state.webglDrawCalls += 1;
        captureRenderer(this);
        return orig.apply(this, arguments);
      };
    }
    if (typeof proto.getShaderParameter === 'function') {
      const origSP = proto.getShaderParameter;
      proto.getShaderParameter = function pilot2dPerfSP(shader, pname) {
        const res = origSP.apply(this, arguments);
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
      const origPP = proto.getProgramParameter;
      proto.getProgramParameter = function pilot2dPerfPP(program, pname) {
        const res = origPP.apply(this, arguments);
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

  function tick(ts) {
    if (state.measuring) {
      if (state.lastRafTs !== null) {
        const dt = ts - state.lastRafTs;
        if (dt > 0 && dt < 10000 && state.frameDeltas.length < 20000) {
          state.frameDeltas.push(dt);
        }
      }
      state.lastRafTs = ts;
    } else {
      state.lastRafTs = null;
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  window.__pilot2dPerfProbe = state;
})();`;

/**
 * Strictly parse `--metric-budget <key<=val|key>=val>`.
 */
export function parseMetricBudgetSpec(raw) {
  if (typeof raw !== 'string') {
    throw new Pilot2DError('Invalid --metric-budget: expected <key<=val|key>=val>', 2, 'USAGE_ERROR');
  }
  const m = raw.trim().match(METRIC_BUDGET_RE);
  if (!m) {
    throw new Pilot2DError(
      `Invalid --metric-budget "${raw}": expected <key<=val|key>=val> (key: 1..64 [A-Za-z0-9_.-])`,
      2,
      'USAGE_ERROR',
    );
  }
  const key = m[1];
  if (FORBIDDEN_METRIC_KEYS.has(key)) {
    throw new Pilot2DError(`Forbidden metric budget key "${key}"`, 2, 'USAGE_ERROR');
  }
  const op = m[2];
  const threshold = Number.parseFloat(m[3]);
  if (!Number.isFinite(threshold)) {
    throw new Pilot2DError(`Invalid threshold in --metric-budget "${raw}"`, 2, 'USAGE_ERROR');
  }
  return { key, op, threshold };
}

function percentileSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[idx];
}

function roundNum(v, digits = 3) {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * Compute ordinary-least-squares linear regression slope in MB/min from `{ tMs, bytes }` samples.
 */
export function computeHeapSlopeMbPerMin(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      heapStartMb: 0,
      heapEndMb: 0,
      heapPeakMb: 0,
      heapSamples: 0,
      heapSlopeMbPerMin: 0,
    };
  }
  const toMb = (b) => b / (1024 * 1024);
  const t0 = samples[0].tMs;
  const xs = samples.map((s) => (s.tMs - t0) / 60_000);
  const ys = samples.map((s) => toMb(s.bytes));

  const heapStartMb = ys[0];
  const heapEndMb = ys[ys.length - 1];
  let heapPeakMb = ys[0];
  for (let i = 1; i < ys.length; i += 1) {
    if (ys[i] > heapPeakMb) heapPeakMb = ys[i];
  }

  if (samples.length < 2) {
    return {
      heapStartMb: roundNum(heapStartMb, 3),
      heapEndMb: roundNum(heapEndMb, 3),
      heapPeakMb: roundNum(heapPeakMb, 3),
      heapSamples: samples.length,
      heapSlopeMbPerMin: 0,
    };
  }

  const n = samples.length;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    num += dx * (ys[i] - meanY);
    den += dx * dx;
  }
  const slope = den > 1e-12 ? num / den : 0;

  return {
    heapStartMb: roundNum(heapStartMb, 3),
    heapEndMb: roundNum(heapEndMb, 3),
    heapPeakMb: roundNum(heapPeakMb, 3),
    heapSamples: n,
    heapSlopeMbPerMin: roundNum(slope, 3),
  };
}

/**
 * Compute retained heap slope in MB/min between pre-window and post-window GC-settled samples.
 */
export function computeGcSettledHeapSlope({
  startBytes,
  endBytes,
  peakBytes = 0,
  elapsedMs,
  heapSamples = 0,
}) {
  const toMb = (b) => b / (1024 * 1024);
  const heapStartMb = toMb(Math.max(0, Number(startBytes) || 0));
  const heapEndMb = toMb(Math.max(0, Number(endBytes) || 0));
  const rawPeakMb = toMb(Math.max(0, Number(peakBytes) || 0));
  const heapPeakMb = Math.max(heapStartMb, heapEndMb, rawPeakMb);
  const elapsedSec = Math.max((Number(elapsedMs) || 0) / 1000, 0.1);
  const slope = ((heapEndMb - heapStartMb) / elapsedSec) * 60;
  return {
    heapStartMb: roundNum(heapStartMb, 3),
    heapEndMb: roundNum(heapEndMb, 3),
    heapPeakMb: roundNum(heapPeakMb, 3),
    heapSamples: Math.max(0, Math.trunc(Number(heapSamples) || 0)),
    heapSlopeMbPerMin: roundNum(slope, 3),
    gcSettled: true,
  };
}

/**
 * Summarize frame delta array into p50/p95/p99/max/avgFps.
 */
export function summarizeFrameDeltas(deltas) {
  const valid = Array.isArray(deltas)
    ? deltas.filter((d) => typeof d === 'number' && Number.isFinite(d) && d > 0)
    : [];
  if (valid.length === 0) {
    return {
      frameCount: 0,
      p50FrameMs: 0,
      p95FrameMs: 0,
      p99FrameMs: 0,
      maxFrameMs: 0,
      avgFps: 0,
    };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  let sum = 0;
  for (const d of valid) sum += d;
  const avgMs = sum / valid.length;
  return {
    frameCount: valid.length,
    p50FrameMs: roundNum(percentileSorted(sorted, 0.5), 2),
    p95FrameMs: roundNum(percentileSorted(sorted, 0.95), 2),
    p99FrameMs: roundNum(percentileSorted(sorted, 0.99), 2),
    maxFrameMs: roundNum(sorted[sorted.length - 1], 2),
    avgFps: avgMs > 0.001 ? roundNum(1000 / avgMs, 2) : 0,
  };
}

/**
 * Filter a raw `window.__PILOT2D_PERF__` snapshot into finite numeric key->value pairs,
 * rejecting prototype-pollution keys and capping at 64 keys.
 */
export function sanitizeCustomPerfSnapshot(rawObj) {
  const out = Object.create(null);
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return out;
  let count = 0;
  for (const key of Object.getOwnPropertyNames(rawObj)) {
    if (count >= MAX_CUSTOM_METRICS) break;
    if (FORBIDDEN_METRIC_KEYS.has(key)) continue;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) continue;
    const val = rawObj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
      count += 1;
    }
  }
  return out;
}

function summarizeCustomMetricSeries(seriesMap) {
  const out = {};
  const keys = [...seriesMap.keys()].sort().slice(0, MAX_CUSTOM_METRICS);
  for (const key of keys) {
    const vals = seriesMap.get(key);
    if (!vals || vals.length === 0) continue;
    const sorted = [...vals].sort((a, b) => a - b);
    out[key] = {
      samples: vals.length,
      last: roundNum(vals[vals.length - 1], 4),
      min: roundNum(sorted[0], 4),
      median: roundNum(percentileSorted(sorted, 0.5), 4),
      p95: roundNum(percentileSorted(sorted, 0.95), 4),
      max: roundNum(sorted[sorted.length - 1], 4),
    };
  }
  return out;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function keyNameToCdp(keyName) {
  const lower = String(keyName || '').toLowerCase();
  const map = {
    space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
    enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
    return: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
    tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    left: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    right: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    up: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    down: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    shift: { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 },
    ctrl: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
    control: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
    alt: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
  };
  if (map[lower]) return map[lower];
  if (lower.length === 1 && lower >= 'a' && lower <= 'z') {
    const upper = lower.toUpperCase();
    return { key: lower, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
  }
  if (lower.length === 1 && lower >= '0' && lower <= '9') {
    return { key: lower, code: `Digit${lower}`, windowsVirtualKeyCode: lower.charCodeAt(0) };
  }
  return { key: String(keyName), code: String(keyName), windowsVirtualKeyCode: 0 };
}

async function dispatchReplayTape(cdp, sessionId, replay, durationMs) {
  if (!replay || !Array.isArray(replay.checkpoints)) return;
  const fps = typeof replay.fixedPhysicsFps === 'number' && replay.fixedPhysicsFps > 0
    ? replay.fixedPhysicsFps
    : 60;
  const frameMs = 1000 / fps;
  const events = [];
  for (const cp of replay.checkpoints) {
    if (!Array.isArray(cp.inputTape)) continue;
    for (const entry of cp.inputTape) {
      if (entry && typeof entry.frame === 'number') {
        events.push(entry);
      }
    }
  }
  events.sort((a, b) => a.frame - b.frame);
  const start = Date.now();
  const held = new Set();

  for (const entry of events) {
    const targetMs = Math.min(durationMs, entry.frame * frameMs);
    const wait = targetMs - (Date.now() - start);
    if (wait > 0) await delay(wait);
    if (Date.now() - start > durationMs) break;

    if (Array.isArray(entry.holdKeys)) {
      const want = new Set(entry.holdKeys.map(String));
      for (const oldKey of [...held]) {
        if (!want.has(oldKey)) {
          held.delete(oldKey);
          const desc = keyNameToCdp(oldKey);
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...desc }, sessionId).catch(() => {});
        }
      }
      for (const newKey of want) {
        if (!held.has(newKey)) {
          held.add(newKey);
          const desc = keyNameToCdp(newKey);
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...desc }, sessionId).catch(() => {});
        }
      }
    }
    if (Array.isArray(entry.pressKeys)) {
      for (const pk of entry.pressKeys) {
        const desc = keyNameToCdp(pk);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...desc }, sessionId).catch(() => {});
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...desc }, sessionId).catch(() => {});
      }
    }
    if (Array.isArray(entry.aimVec) && entry.aimVec.length === 2) {
      const x = entry.aimVec[0] >= 0 && entry.aimVec[0] <= 1 ? entry.aimVec[0] * 1280 : entry.aimVec[0];
      const y = entry.aimVec[1] >= 0 && entry.aimVec[1] <= 1 ? entry.aimVec[1] * 720 : entry.aimVec[1];
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y) }, sessionId).catch(() => {});
    }
  }
  for (const oldKey of [...held]) {
    const desc = keyNameToCdp(oldKey);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...desc }, sessionId).catch(() => {});
  }
}

/**
 * Run headless Chrome CDP WebGL2 performance, heap-slope, and custom metric budget checks.
 */
export async function runWebPerf({
  webDir = null,
  htmlFile = null,
  scriptPath = null,
  durationMs = DEFAULT_PERF_DURATION_MS,
  warmupMs = DEFAULT_PERF_WARMUP_MS,
  maxHeapSlopeMbPerMin = DEFAULT_MAX_HEAP_SLOPE_MB_PER_MIN,
  maxP99FrameMs = DEFAULT_MAX_P99_FRAME_MS,
  strictFps = false,
  metricBudgets = [],
  timeoutMs = DEFAULT_PERF_TIMEOUT_MS,
  outDir = null,
  chromeBin = null,
  dryRun = false,
  chromeProbeFn = spawnFileCapture,
  perfRunnerImpl = null,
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
  if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 300_000) {
    throw new Pilot2DError('--duration-ms must be an integer in [100, 300000]', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(warmupMs) || warmupMs < 0 || warmupMs > 120_000) {
    throw new Pilot2DError('--warmup-ms must be an integer in [0, 120000]', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000) {
    throw new Pilot2DError('--timeout-ms must be an integer in [1000, 300000]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxHeapSlopeMbPerMin) || maxHeapSlopeMbPerMin < 0) {
    throw new Pilot2DError('--max-heap-slope-mb-per-min must be a non-negative number', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxP99FrameMs) || maxP99FrameMs < 0) {
    throw new Pilot2DError('--max-p99-frame-ms must be a non-negative number', 2, 'USAGE_ERROR');
  }

  const parsedBudgets = (metricBudgets || []).map((entry) =>
    typeof entry === 'string' ? parseMetricBudgetSpec(entry) : entry,
  );
  for (const b of parsedBudgets) {
    if (!b || typeof b.key !== 'string' || (b.op !== '<=' && b.op !== '>=') || !Number.isFinite(b.threshold)) {
      throw new Pilot2DError('Invalid metric budget entry', 2, 'USAGE_ERROR');
    }
  }

  let replay = null;
  if (scriptPath) {
    const rawReplay = readJsonFileSafe(scriptPath);
    const repCheck = validateReplay(rawReplay);
    if (!repCheck.ok) {
      const err = new Pilot2DError(
        `Invalid replay script (${repCheck.errors.length} error(s))`,
        1,
        'VALIDATION_ERROR',
      );
      err.validationErrors = repCheck.errors;
      throw err;
    }
    replay = rawReplay;
  }

  const mode = hasFile ? 'file' : 'http';
  let safeWebDir = null;
  let safeHtmlFile = null;
  let targetName = '';

  if (mode === 'file') {
    safeHtmlFile = assertSafeHtmlFilePath(htmlFile, '--file');
    targetName = path.basename(safeHtmlFile);
  } else {
    safeWebDir = assertSafeDirPath(webDir, '--dir');
    const idxPath = path.join(safeWebDir, 'index.html');
    if (!fs.existsSync(idxPath) || fs.lstatSync(idxPath).isSymbolicLink()) {
      throw new Pilot2DError('Web export directory is missing index.html', 2, 'ENOENT');
    }
    targetName = path.basename(safeWebDir);
  }

  const safeOutDir = outDir ? assertSafeOutDirPath(outDir, '--out') : null;

  if (dryRun) {
    const chromeInfo = findChromeBinary(chromeBin, { probeFn: chromeProbeFn });
    return {
      ok: true,
      dryRun: true,
      executed: false,
      mode,
      targetName,
      durationMs,
      warmupMs,
      maxHeapSlopeMbPerMin,
      maxP99FrameMs,
      strictFps: Boolean(strictFps),
      metricBudgets: parsedBudgets,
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

  const chromeInfo = perfRunnerImpl
    ? { found: true, path: 'chrome-mock', version: 'Chrome Mock' }
    : findChromeBinary(chromeBin, { probeFn: chromeProbeFn });
  if (!chromeInfo.found || !chromeInfo.path) {
    throw new Pilot2DError(
      'Chrome/Chromium binary not found. Install Google Chrome or pass --chrome-bin <path>.',
      2,
      'CHROME_MISSING',
    );
  }

  const serverHandle = mode === 'http'
    ? await startStaticWebServer({ rootDir: safeWebDir })
    : null;
  const targetUrl = mode === 'file' ? pathToFileURL(safeHtmlFile).href : serverHandle.url;
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-chrome-perf-'));
  let chromeProc = null;
  let cdp = null;

  const consoleErrors = [];
  const pageErrors = [];
  const webglErrors = [];
  const httpErrors = [];
  const warnings = [];
  const heapSamplesRaw = [];
  const customSeries = new Map();
  let frameDeltas = [];
  let rendererName = null;
  let bootMs = null;
  let bootTimedOut = false;
  let bootCanvasFound = false;
  let bootWebglDrawCalls = 0;
  let bootOverlayHidden = false;
  let gcSettledHeap = null;

  const redactList = [
    ...(safeWebDir ? [safeWebDir] : []),
    ...(safeHtmlFile ? [safeHtmlFile, path.dirname(safeHtmlFile)] : []),
    ...(safeOutDir ? [safeOutDir] : []),
    tmpProfile,
  ];

  try {
    if (typeof perfRunnerImpl === 'function') {
      const injected = await perfRunnerImpl({
        mode,
        url: targetUrl,
        durationMs,
        warmupMs,
        strictFps: Boolean(strictFps),
        replay,
      });
      rendererName = injected.rendererName ? sanitizeSmokeText(injected.rendererName, redactList) : null;
      if (injected.bootMs !== undefined && injected.bootMs !== null && Number.isFinite(Number(injected.bootMs))) {
        bootMs = Math.max(0, Math.round(Number(injected.bootMs)));
      }
      if (injected.bootTimedOut) {
        bootTimedOut = true;
        bootCanvasFound = Boolean(injected.canvasFound);
        bootWebglDrawCalls = Math.max(0, Math.trunc(Number(injected.webglDrawCalls ?? 0)));
        bootOverlayHidden = Boolean(injected.loadingOverlayHidden);
      }
      frameDeltas = Array.isArray(injected.frameDeltas) ? injected.frameDeltas : [];
      for (const hs of injected.heapSamples ?? []) {
        if (hs && Number.isFinite(hs.tMs) && Number.isFinite(hs.bytes)) {
          heapSamplesRaw.push(hs);
        }
      }
      if (
        injected.gcSettled &&
        Number.isFinite(injected.heapStartBytes) &&
        Number.isFinite(injected.heapEndBytes)
      ) {
        let peakBytes = Number.isFinite(injected.heapPeakBytes) ? injected.heapPeakBytes : 0;
        for (const hs of heapSamplesRaw) {
          if (hs.bytes > peakBytes) peakBytes = hs.bytes;
        }
        gcSettledHeap = computeGcSettledHeapSlope({
          startBytes: injected.heapStartBytes,
          endBytes: injected.heapEndBytes,
          peakBytes,
          elapsedMs: Number.isFinite(injected.elapsedMs) ? injected.elapsedMs : durationMs,
          heapSamples: heapSamplesRaw.length || 2,
        });
      }
      for (const snap of injected.customSnapshots ?? []) {
        const clean = sanitizeCustomPerfSnapshot(snap);
        for (const [k, v] of Object.entries(clean)) {
          if (!customSeries.has(k)) customSeries.set(k, []);
          customSeries.get(k).push(v);
        }
      }
      for (const e of injected.consoleErrors ?? []) consoleErrors.push(sanitizeSmokeText(e, redactList));
      for (const e of injected.pageErrors ?? []) pageErrors.push(sanitizeSmokeText(e, redactList));
      for (const e of injected.webglErrors ?? []) webglErrors.push(sanitizeSmokeText(e, redactList));
      for (const e of injected.httpErrors ?? []) httpErrors.push(sanitizeSmokeText(e, redactList));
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
      await cdp.send('Performance.enable', {}, sessionId);
      await cdp.send('HeapProfiler.enable', {}, sessionId).catch(() => {});
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: WEBGL_PERF_PROBE_SCRIPT }, sessionId);

      const seenShaderErrors = new Set();
      let glLostRecorded = false;

      cdp.on('Runtime.consoleAPICalled', (params, sid) => {
        if (sid !== sessionId || params.type !== 'error') return;
        const text = (params.args || []).map(formatRemoteObject).filter(Boolean).join(' ');
        const clean = sanitizeSmokeText(text || 'console.error', redactList);
        consoleErrors.push(clean);
        if (WEBGL_ERROR_RE.test(clean)) webglErrors.push(clean);
      });

      cdp.on('Runtime.exceptionThrown', (params, sid) => {
        if (sid !== sessionId) return;
        const details = params.exceptionDetails || {};
        const desc = details.exception?.description || details.text || 'Uncaught exception';
        const clean = sanitizeSmokeText(desc, redactList);
        pageErrors.push(clean);
        if (WEBGL_ERROR_RE.test(clean)) webglErrors.push(clean);
      });

      cdp.on('Log.entryAdded', (params, sid) => {
        if (sid !== sessionId) return;
        const entry = params.entry || {};
        if (entry.level === 'error') {
          const clean = sanitizeSmokeText(entry.text || 'browser log error', redactList);
          if (WEBGL_ERROR_RE.test(clean)) webglErrors.push(clean);
          if (entry.source === 'network' && /^Failed to load resource: the server responded with a status of \d+/i.test(clean)) {
            return;
          }
          consoleErrors.push(clean);
        }
      });

      cdp.on('Network.responseReceived', (params, sid) => {
        if (sid !== sessionId) return;
        const resp = params.response || {};
        if (resp.status >= 400) {
          httpErrors.push(`${resp.status} ${sanitizeSmokeText(extractUrlPath(resp.url || ''), redactList)}`);
        }
      });

      const navStart = Date.now();
      await cdp.send('Page.navigate', { url: targetUrl }, sessionId);
      const deadline = navStart + timeoutMs;

      // Gate warmupMs on canvas readiness, first WebGL2 draw call, and hidden loading overlay
      const overlayHiddenExpr = buildLoadingOverlayProbeExpression();
      const readinessProbeExpr = `(() => {
        const c = document.querySelector('canvas');
        const overlayHidden = ${overlayHiddenExpr};
        const rect = c ? c.getBoundingClientRect() : null;
        const p = window.__pilot2dPerfProbe || null;
        const drawCalls = p ? Math.max(0, Math.trunc(Number(p.webglDrawCalls || 0))) : 0;
        return {
          hasCanvas: Boolean(c && rect && rect.width > 0 && rect.height > 0),
          loadingOverlayHidden: overlayHidden,
          webglDrawCalls: drawCalls,
        };
      })()`;

      let bootReady = false;
      while (Date.now() < deadline) {
        try {
          const evalRes = await cdp.send(
            'Runtime.evaluate',
            { expression: readinessProbeExpr, returnByValue: true },
            sessionId,
            5000,
          );
          const v = evalRes?.result?.value;
          if (v) {
            if (v.hasCanvas) bootCanvasFound = true;
            bootWebglDrawCalls = Math.max(
              bootWebglDrawCalls,
              Math.max(0, Math.trunc(Number(v.webglDrawCalls || 0))),
            );
            bootOverlayHidden = Boolean(v.loadingOverlayHidden);
            if (bootCanvasFound && bootWebglDrawCalls > 0 && bootOverlayHidden) {
              bootReady = true;
              bootMs = Math.max(0, Date.now() - navStart);
              break;
            }
          }
        } catch {
          // Page may still be navigating
        }
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        await delay(Math.min(150, rem));
      }

      if (!bootReady) {
        bootTimedOut = true;
        bootMs = Math.max(0, Date.now() - navStart);
      } else {
        if (warmupMs > 0) {
          await delay(warmupMs);
        }

        const sampleJsHeapBytes = async () => {
          const metricsRes = await cdp.send('Performance.getMetrics', {}, sessionId, 5000).catch(() => null);
          if (metricsRes && Array.isArray(metricsRes.metrics)) {
            const heapEntry = metricsRes.metrics.find((m) => m.name === 'JSHeapUsedSize');
            if (heapEntry && Number.isFinite(heapEntry.value)) {
              return heapEntry.value;
            }
          }
          return null;
        };

        const sampleCustomPerf = async () => {
          const snapRes = await cdp.send(
            'Runtime.evaluate',
            {
              expression: `(() => { const p = window.__PILOT2D_PERF__; return (p && typeof p === 'object' && !Array.isArray(p)) ? p : null; })()`,
              returnByValue: true,
            },
            sessionId,
            5000,
          ).catch(() => null);
          const snap = snapRes?.result?.value;
          if (snap) {
            const clean = sanitizeCustomPerfSnapshot(snap);
            for (const [k, v] of Object.entries(clean)) {
              if (!customSeries.has(k)) customSeries.set(k, []);
              customSeries.get(k).push(v);
            }
          }
        };

        const collectGarbageAndSettle = async () => {
          try {
            await cdp.send('HeapProfiler.collectGarbage', {}, sessionId, 10_000);
            await delay(50);
            await cdp.send('HeapProfiler.collectGarbage', {}, sessionId, 10_000);
            return true;
          } catch {
            return false;
          }
        };

        // Pre-window GC settle -> baseline JS heap (t0)
        const gcPreOk = await collectGarbageAndSettle();
        const gcStartBytes = await sampleJsHeapBytes();
        const t0 = Date.now();
        if (gcStartBytes !== null) {
          heapSamplesRaw.push({ tMs: t0, bytes: gcStartBytes });
        }

        // Reset rAF delta buffer and start uninterrupted measurement window (no mid-window GC)
        await cdp.send(
          'Runtime.evaluate',
          {
            expression: `(() => { if (window.__pilot2dPerfProbe) { window.__pilot2dPerfProbe.frameDeltas = []; window.__pilot2dPerfProbe.lastRafTs = null; window.__pilot2dPerfProbe.measuring = true; } })()`,
            returnByValue: true,
          },
          sessionId,
          5000,
        ).catch(() => {});

        const measureStart = Date.now();
        const measureEnd = measureStart + durationMs;

        const sampleMidWindow = async () => {
          const bytes = await sampleJsHeapBytes();
          if (bytes !== null) {
            heapSamplesRaw.push({ tMs: Date.now(), bytes });
          }
          await sampleCustomPerf();
        };

        const replayPromise = replay ? dispatchReplayTape(cdp, sessionId, replay, durationMs) : Promise.resolve();

        await sampleCustomPerf();
        while (Date.now() < measureEnd) {
          const remaining = measureEnd - Date.now();
          await delay(Math.min(500, Math.max(50, remaining)));
          await sampleMidWindow();
        }
        await replayPromise;
        await sampleMidWindow();

        // Stop rAF recording at t1 BEFORE post-window GC
        const t1 = Date.now();
        const finalEval = await cdp.send(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const st = window.__pilot2dPerfProbe || null;
              if (!st) return null;
              st.measuring = false;
              let r = st.rendererName;
              if (!r) {
                try {
                  const c = document.querySelector('canvas');
                  const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
                  if (gl) {
                    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
                    r = (dbg && gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || null;
                  }
                } catch (_) {}
              }
              return {
                rendererName: r ? String(r) : null,
                frameDeltas: st.frameDeltas.slice(0, 20000),
                shaderErrors: st.shaderErrors.slice(0, 50),
                contextLost: Boolean(st.contextLost),
              };
            })()`,
            returnByValue: true,
          },
          sessionId,
          5000,
        ).catch(() => null);

        // Post-window GC settle -> retained JS heap sample
        const gcPostOk = await collectGarbageAndSettle();
        const gcEndBytes = await sampleJsHeapBytes();
        if (gcEndBytes !== null) {
          heapSamplesRaw.push({ tMs: t1, bytes: gcEndBytes });
        }

        if (gcPreOk && gcPostOk && gcStartBytes !== null && gcEndBytes !== null) {
          let peakBytes = 0;
          for (const hs of heapSamplesRaw) {
            if (hs.bytes > peakBytes) peakBytes = hs.bytes;
          }
          gcSettledHeap = computeGcSettledHeapSlope({
            startBytes: gcStartBytes,
            endBytes: gcEndBytes,
            peakBytes,
            elapsedMs: Math.max(0, t1 - t0),
            heapSamples: heapSamplesRaw.length,
          });
        }

        const fv = finalEval?.result?.value;
        if (fv) {
          if (fv.rendererName) rendererName = sanitizeSmokeText(fv.rendererName, redactList);
          if (Array.isArray(fv.frameDeltas)) frameDeltas = fv.frameDeltas;
          if (Array.isArray(fv.shaderErrors)) {
            for (const se of fv.shaderErrors) {
              const clean = sanitizeSmokeText(se, redactList);
              if (clean && !seenShaderErrors.has(clean)) {
                seenShaderErrors.add(clean);
                webglErrors.push(clean);
              }
            }
          }
          if (fv.contextLost && !glLostRecorded) {
            glLostRecorded = true;
            webglErrors.push('WebGL context lost');
          }
        }
      }
    }
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) await terminateProcessCleanly(chromeProc);
    try {
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    if (serverHandle) await serverHandle.close();
  }

  const softwareRenderer = Boolean(rendererName && SOFTWARE_RENDERER_RE.test(rendererName));
  const frames = summarizeFrameDeltas(frameDeltas);
  const heap = gcSettledHeap || computeHeapSlopeMbPerMin(heapSamplesRaw);
  const customMetrics = summarizeCustomMetricSeries(customSeries);

  const findings = [];
  const advisories = [];

  if (bootTimedOut) {
    findings.push({
      code: 'PERF_BOOT_TIMEOUT',
      message: `Page did not become WebGL2-ready within ${timeoutMs}ms (canvas=${bootCanvasFound}, webglDrawCalls=${bootWebglDrawCalls}, loadingOverlayHidden=${bootOverlayHidden})`,
    });
  }
  if (consoleErrors.length > 0 || pageErrors.length > 0 || httpErrors.length > 0) {
    findings.push({
      code: 'PERF_CONSOLE_OR_PAGE_ERROR',
      message: `Console/page/HTTP errors observed (console=${consoleErrors.length}, page=${pageErrors.length}, http=${httpErrors.length})`,
    });
  }
  if (webglErrors.length > 0) {
    findings.push({
      code: 'PERF_WEBGL_ERROR',
      message: `WebGL errors observed (${webglErrors.length})`,
    });
  }
  if (!bootTimedOut && frames.frameCount === 0) {
    findings.push({
      code: 'PERF_NO_FRAMES',
      message: 'No requestAnimationFrame samples recorded after warmup',
    });
  }
  if (!bootTimedOut && heap.heapSlopeMbPerMin > maxHeapSlopeMbPerMin) {
    findings.push({
      code: 'PERF_HEAP_LEAK',
      message: `Heap slope ${heap.heapSlopeMbPerMin} MB/min exceeds max ${maxHeapSlopeMbPerMin} MB/min`,
    });
  }

  const metricBudgetResults = [];
  if (!bootTimedOut) {
    for (const b of parsedBudgets) {
      const stats = Object.prototype.hasOwnProperty.call(customMetrics, b.key) ? customMetrics[b.key] : null;
      if (!stats) {
        metricBudgetResults.push({
          key: b.key,
          op: b.op,
          threshold: b.threshold,
          observed: null,
          ok: false,
        });
        findings.push({
          code: 'PERF_CUSTOM_METRIC_MISSING',
          message: `Custom metric "${b.key}" missing from window.__PILOT2D_PERF__`,
        });
        continue;
      }
      const observed = b.op === '<=' ? stats.max : stats.min;
      const okBudget = b.op === '<=' ? observed <= b.threshold : observed >= b.threshold;
      metricBudgetResults.push({
        key: b.key,
        op: b.op,
        threshold: b.threshold,
        observed,
        ok: okBudget,
      });
      if (!okBudget) {
        findings.push({
          code: 'PERF_CUSTOM_METRIC_BUDGET',
          message: `Custom metric "${b.key}" ${b.op === '<=' ? 'max' : 'min'} (${observed}) violated budget ${b.key}${b.op}${b.threshold}`,
        });
      }
    }
  }

  if (!bootTimedOut && frames.frameCount > 0 && frames.p99FrameMs > maxP99FrameMs) {
    if (softwareRenderer && !strictFps) {
      advisories.push({
        code: 'PERF_FRAME_TIME_ADVISORY',
        status: 'advisory-software-renderer',
        message: `p99 frame time ${frames.p99FrameMs}ms exceeds ${maxP99FrameMs}ms on software renderer (${rendererName || 'software'})`,
      });
    } else {
      findings.push({
        code: 'PERF_FRAME_TIME_EXCEEDED',
        message: `p99 frame time ${frames.p99FrameMs}ms exceeds max ${maxP99FrameMs}ms`,
      });
    }
  }

  const ok = findings.length === 0;
  const report = {
    $schema: WEB_PERF_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    mode,
    targetName: sanitizeSmokeText(targetName, redactList),
    chromeVersion: chromeInfo.version ? sanitizeSmokeText(chromeInfo.version, redactList) : null,
    rendererName,
    softwareRenderer,
    strictFps: Boolean(strictFps),
    ...(bootMs !== null ? { bootMs } : {}),
    warmupMs,
    durationMs,
    frames,
    heap,
    customMetrics,
    metricBudgets: metricBudgetResults,
    budgets: {
      maxHeapSlopeMbPerMin,
      maxP99FrameMs,
    },
    consoleErrors: consoleErrors.slice(0, 200),
    pageErrors: pageErrors.slice(0, 200),
    webglErrors: webglErrors.slice(0, 200),
    httpErrors: httpErrors.slice(0, 200),
    advisories: advisories.slice(0, 200),
    findings: findings.slice(0, 500),
    warnings: warnings.slice(0, 200),
  };

  const validation = validateWebPerfReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated web-perf-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_WEB_PERF_REPORT',
    );
  }

  if (safeOutDir) {
    ensureDir(safeOutDir);
    writeFileContained(safeOutDir, PERF_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  return {
    ...report,
    reportFile: safeOutDir ? PERF_REPORT_FILE : null,
    exitCode: ok ? 0 : 1,
  };
}
