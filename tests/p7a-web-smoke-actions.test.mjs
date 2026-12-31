import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  assertSafeActionsFilePath,
  computePngDiffRatio,
  containsHostPath,
  findChromeBinary,
  mapActionKeyToCdp,
  resolveClickCoordinates,
  validateWebSmokeActions,
  validateWebSmokeReport,
  WEB_SMOKE_ACTIONS_SCHEMA_URI,
  WEB_SMOKE_REPORT_SCHEMA_URI,
} from '../src/index.mjs';
import { createImage, fillRect } from '../src/imaging/png.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');
const FAKE_MAC_PREFIX = '/' + 'Users';
const HAS_CHROME = findChromeBinary().found;
const HAS_WEBSOCKET = typeof globalThis.WebSocket === 'function';
const LIVE_CHROME_SKIP_REASON = !HAS_CHROME
  ? 'Chrome/Chromium binary unavailable'
  : (!HAS_WEBSOCKET ? 'Requires Node.js built-in WebSocket (Node >= 22)' : false);
const ARCHIVE_DIR = process.env.PILOT2D_ARCHIVE_P7A_DIR || '';

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
}

function makeTempDir(prefix = 'pilot2d-p7a-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listChromeSmokeProcesses() {
  if (process.platform === 'win32') return [];
  const res = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8', shell: false });
  if (res.error || res.status !== 0) return [];
  const out = [];
  for (const line of (res.stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const args = match[2];
    if (pid === process.pid) continue;
    if (args.includes('pilot2d-chrome-smoke-')) {
      const profMatch = args.match(/--user-data-dir=([^\s]*pilot2d-chrome-smoke-[^\s]+)/);
      out.push({ pid, profile: profMatch ? profMatch[1] : null, args });
    }
  }
  return out;
}

function listChromePidsForProfile(profilePath) {
  return listChromeSmokeProcesses().filter((p) => p.profile === profilePath);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildInteractiveWebGl2Html({ title = 'pilot2d interactive fixture', staticOnly = false } = {}) {
  const safeStatic = staticOnly ? 'true' : 'false';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="icon" href="data:,">
<title>${title}</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #141928; }
  canvas { display: block; width: 100%; height: 100%; outline: none; }
  #status { position: fixed; inset: 0; display: none; }
</style>
</head>
<body>
<canvas id="canvas" width="1280" height="720" tabindex="0"></canvas>
<div id="status" hidden></div>
<script>
(() => {
  const IS_STATIC = ${safeStatic};
  const canvas = document.getElementById('canvas');
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
  if (!gl) throw new Error('WebGL2 unavailable');

  const vsSrc = \`#version 300 es
    in vec2 aPos;
    void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
  \`;
  const fsSrc = \`#version 300 es
    precision mediump float;
    uniform vec4 uColor;
    out vec4 outColor;
    void main() { outColor = uColor; }
  \`;
  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader fail');
    return s;
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link fail');

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  const locPos = gl.getAttribLocation(prog, 'aPos');
  const locColor = gl.getUniformLocation(prog, 'uColor');
  gl.enableVertexAttribArray(locPos);
  gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

  let started = false;
  let playerX = -0.35;
  let keyRightDown = false;
  let moveBoost = 0;

  function drawRect(cx, cy, halfW, halfH, r, g, b) {
    const verts = new Float32Array([
      cx - halfW, cy - halfH,
      cx + halfW, cy - halfH,
      cx - halfW, cy + halfH,
      cx - halfW, cy + halfH,
      cx + halfW, cy - halfH,
      cx + halfW, cy + halfH,
    ]);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
    gl.uniform4f(locColor, r, g, b, 1.0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  canvas.addEventListener('pointerdown', () => {
    if (IS_STATIC) return;
    started = true;
    canvas.focus();
  });
  canvas.addEventListener('mousedown', () => {
    if (IS_STATIC) return;
    started = true;
    canvas.focus();
  });
  window.addEventListener('keydown', (e) => {
    if (IS_STATIC) return;
    if (e.code === 'ArrowRight' || e.key === 'ArrowRight') {
      keyRightDown = true;
      moveBoost += 0.25;
    }
    if (e.code === 'Enter' || e.code === 'Space') {
      started = true;
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'ArrowRight' || e.key === 'ArrowRight') {
      keyRightDown = false;
    }
  });

  function frame() {
    if (keyRightDown) {
      playerX = Math.min(0.65, playerX + 0.045);
    } else if (moveBoost > 0) {
      playerX = Math.min(0.65, playerX + 0.05);
      moveBoost = Math.max(0, moveBoost - 0.05);
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    if (!started) {
      gl.clearColor(0.08, 0.10, 0.18, 1.0);
    } else {
      gl.clearColor(0.09, 0.16, 0.14, 1.0);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(prog);

    // Ground platform & backdrop bands
    drawRect(0.0, -0.78, 1.0, 0.22, 0.18, 0.22, 0.30);
    drawRect(0.0, 0.85, 1.0, 0.15, 0.12, 0.15, 0.24);

    if (!started) {
      // Idle Start button panel centered at (0.5, 0.5)
      drawRect(0.0, 0.0, 0.36, 0.24, 0.88, 0.45, 0.18);
      drawRect(0.0, 0.0, 0.32, 0.19, 0.98, 0.72, 0.28);
      drawRect(0.0, 0.0, 0.08, 0.08, 0.15, 0.12, 0.10);
    } else {
      // Active stage markers + player avatar shifted by ArrowRight
      drawRect(-0.55, -0.1, 0.08, 0.38, 0.24, 0.42, 0.52);
      drawRect(0.55, -0.1, 0.08, 0.38, 0.24, 0.42, 0.52);
      // Player block (bright cyan/gold)
      drawRect(playerX, -0.32, 0.14, 0.24, 0.22, 0.86, 0.78);
      drawRect(playerX + 0.05, -0.22, 0.03, 0.04, 0.98, 0.95, 0.80);
    }

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>
`;
}

function makeBaseSmokeReport(overrides = {}) {
  return {
    $schema: WEB_SMOKE_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: '2026-12-29T10:00:00.000Z',
    ok: true,
    mode: 'http',
    targetDirName: 'web-dist',
    chromeVersion: 'Google Chrome 159.0.0.0',
    bootMs: 520,
    settleMs: 300,
    canvasFound: true,
    canvasSize: [1280, 720],
    webglDrawCalls: 4,
    loadingOverlayHidden: true,
    coopCoep: false,
    screenshotFile: 'smoke-screenshot.png',
    nonBlank: true,
    luminanceStdDev: 30.2,
    luminanceMean: 62.5,
    uniqueColorSample: 12,
    consoleErrors: [],
    pageErrors: [],
    webglErrors: [],
    httpErrors: [],
    warnings: [],
    ...overrides,
  };
}

test('S1: validateWebSmokeActions accepts valid scripts and strictly rejects malformed inputs', () => {
  const valid = {
    $schema: WEB_SMOKE_ACTIONS_SCHEMA_URI,
    schemaVersion: 1,
    defaultWaitAfterActionMs: 60,
    maxTotalActionMs: 15000,
    steps: [
      { type: 'screenshot', name: '01-idle' },
      { type: 'click', x: 0.5, y: 0.5, button: 'left', clickCount: 1, holdMs: 40, target: 'canvas' },
      { type: 'click', x: 320, y: 240, coordMode: 'pixel', target: 'viewport' },
      { type: 'keydown', key: 'ArrowRight' },
      { type: 'waitMs', ms: 120 },
      { type: 'keyup', key: 'ArrowRight' },
      { type: 'keypress', key: 'Space', holdMs: 150 },
      {
        type: 'screenshot',
        name: '02-moved',
        assertDiffFrom: '01-idle',
        minDiffRatio: 0.02,
        maxDiffRatio: 0.95,
        roi: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
      },
      {
        type: 'assertDiff',
        from: '__initial__',
        to: '02-moved',
        minDiffRatio: 0.01,
        roi: { x: 0, y: 0, w: 640, h: 360, coordMode: 'pixel' },
      },
    ],
  };
  assert.deepEqual(validateWebSmokeActions(valid), { ok: true, errors: [] });

  // Prototype pollution
  const polluted = JSON.parse('{"steps":[{"type":"waitMs","ms":10}],"__proto__":{"polluted":true}}');
  assert.equal(validateWebSmokeActions(polluted).ok, false);

  // Unknown keys
  assert.equal(validateWebSmokeActions({ ...valid, extra: true }).ok, false);
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'waitMs', ms: 10, bogus: 1 }] }).ok, false);

  // Bad step counts
  assert.equal(validateWebSmokeActions({ steps: [] }).ok, false);
  assert.equal(
    validateWebSmokeActions({ steps: Array.from({ length: 65 }, () => ({ type: 'waitMs', ms: 0 })) }).ok,
    false,
  );

  // Out-of-range coordinates & params
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'click', x: 1.5, y: 0.5 }] }).ok, false);
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'click', x: 5000, y: 10, coordMode: 'pixel' }] }).ok, false);
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'click', x: 0.5, y: 0.5, clickCount: 4 }] }).ok, false);
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'keypress', key: 'Space', holdMs: 5 }] }).ok, false);
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'waitMs', ms: 20000 }] }).ok, false);

  // Invalid / duplicate screenshot names & forward/undefined references
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'screenshot', name: '../escape' }] }).ok, false);
  assert.equal(validateWebSmokeActions({ steps: [{ type: 'screenshot', name: '__initial__' }] }).ok, false);
  assert.equal(
    validateWebSmokeActions({
      steps: [
        { type: 'screenshot', name: 'dup' },
        { type: 'screenshot', name: 'dup' },
      ],
    }).ok,
    false,
  );
  assert.equal(
    validateWebSmokeActions({
      steps: [
        { type: 'screenshot', name: 'first', assertDiffFrom: 'later', minDiffRatio: 0.01 },
        { type: 'screenshot', name: 'later' },
      ],
    }).ok,
    false,
  );
  assert.equal(
    validateWebSmokeActions({
      steps: [
        { type: 'screenshot', name: 'only' },
        { type: 'assertDiff', from: 'only', to: 'missing', minDiffRatio: 0.01 },
      ],
    }).ok,
    false,
  );

  // Threshold bounds
  assert.equal(
    validateWebSmokeActions({
      steps: [
        { type: 'screenshot', name: 'a' },
        { type: 'assertDiff', from: '__initial__', to: 'a', minDiffRatio: 0 },
      ],
    }).ok,
    false,
  );
  assert.equal(
    validateWebSmokeActions({
      steps: [
        { type: 'screenshot', name: 'a' },
        { type: 'assertDiff', from: '__initial__', to: 'a', minDiffRatio: 0.8, maxDiffRatio: 0.2 },
      ],
    }).ok,
    false,
  );
  assert.equal(
    validateWebSmokeActions({
      steps: [
        { type: 'screenshot', name: 'a' },
        { type: 'assertDiff', from: '__initial__', to: 'a' },
      ],
    }).ok,
    false,
  );
  assert.equal(
    validateWebSmokeActions({
      steps: [{ type: 'screenshot', name: 'a', minDiffRatio: 0.1 }],
    }).ok,
    false,
  );

  // CLI validate web-smoke-actions
  const root = makeTempDir('pilot2d-p7a-cli-');
  try {
    const validPath = path.join(root, 'valid.json');
    const badPath = path.join(root, 'bad.json');
    const linkPath = path.join(root, 'link.json');
    fs.writeFileSync(validPath, JSON.stringify(valid), 'utf8');
    fs.writeFileSync(badPath, JSON.stringify({ steps: [{ type: 'screenshot', name: 'a', assertDiffFrom: 'nope', minDiffRatio: 0.1 }] }), 'utf8');
    fs.symlinkSync(validPath, linkPath);

    assert.equal(runCli(['validate', 'web-smoke-actions', validPath, '--json']).status, 0);
    assert.equal(runCli(['validate', 'web-smoke-actions', badPath, '--json']).status, 1);

    // P2-2: CLI validate web-smoke-actions must reject symlinked paths (exit 2, SYMLINK_ESCAPE)
    const linkValidate = runCli(['validate', 'web-smoke-actions', linkPath, '--json']);
    assert.equal(linkValidate.status, 2, linkValidate.stdout + linkValidate.stderr);
    const linkValidateJson = JSON.parse(linkValidate.stdout);
    assert.equal(linkValidateJson.error.code, 'SYMLINK_ESCAPE');

    assert.throws(
      () => assertSafeActionsFilePath(linkPath),
      (err) => err.exitCode === 2 && err.code === 'SYMLINK_ESCAPE',
    );
    assert.throws(
      () => assertSafeActionsFilePath(badPath),
      (err) => err.exitCode === 2 && err.code === 'INVALID_WEB_SMOKE_ACTIONS',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('S2 helpers: key mapping, click coordinate mapping (including OOPIF), and pixel diff with ROI', () => {
  const enter = mapActionKeyToCdp('Enter');
  assert.equal(enter.code, 'Enter');
  assert.equal(enter.windowsVirtualKeyCode, 13);
  assert.equal(enter.text, '\r');

  const space = mapActionKeyToCdp('Space');
  assert.equal(space.key, ' ');
  assert.equal(space.code, 'Space');
  assert.equal(space.windowsVirtualKeyCode, 32);

  const arrow = mapActionKeyToCdp('ArrowRight');
  assert.equal(arrow.code, 'ArrowRight');
  assert.equal(arrow.windowsVirtualKeyCode, 39);
  assert.equal(arrow.text, undefined);

  const keyA = mapActionKeyToCdp('KeyA');
  assert.equal(keyA.key, 'a');
  assert.equal(keyA.code, 'KeyA');
  assert.equal(keyA.windowsVirtualKeyCode, 65);

  const digit5 = mapActionKeyToCdp('Digit5');
  assert.equal(digit5.key, '5');
  assert.equal(digit5.code, 'Digit5');
  assert.equal(digit5.windowsVirtualKeyCode, 53);

  // P2-1: Object.prototype keys must never match NAMED_CDP_KEYS
  for (const protoKey of ['toString', 'valueOf', 'hasOwnProperty', 'constructor', '__proto__']) {
    const mapped = mapActionKeyToCdp(protoKey);
    assert.deepEqual(mapped, {
      key: protoKey,
      code: protoKey,
      windowsVirtualKeyCode: 0,
      nativeVirtualKeyCode: 0,
    });
  }

  // Coordinate mapping: direct canvas, OOPIF offset sum, viewport, pixel, edge clamp
  const direct = resolveClickCoordinates(
    { x: 0.5, y: 0.5, target: 'canvas', coordMode: 'normalized' },
    { viewportRect: { width: 1280, height: 720 }, canvasRect: { left: 100, top: 60, width: 800, height: 400 } },
  );
  assert.deepEqual(direct, { x: 500, y: 260 });

  const oopif = resolveClickCoordinates(
    { x: 0.5, y: 0.5, target: 'canvas', coordMode: 'normalized' },
    {
      viewportRect: { width: 1280, height: 720 },
      iframeRect: { left: 40, top: 20, width: 1000, height: 600 },
      canvasRect: { left: 10, top: 30, width: 800, height: 400 },
    },
  );
  assert.deepEqual(oopif, { x: 450, y: 250 });

  const vpEdge = resolveClickCoordinates(
    { x: 1, y: 1, target: 'viewport', coordMode: 'normalized' },
    { viewportRect: { width: 1280, height: 720 } },
  );
  assert.deepEqual(vpEdge, { x: 1279, y: 719 });

  // Pure-Node pixel diff with L1 RGB threshold (> 24) and ROI
  const imgA = createImage(10, 10, [100, 100, 100, 255]);
  const imgB = createImage(10, 10, [100, 100, 100, 255]);
  assert.equal(computePngDiffRatio(imgA, imgB).diffRatio, 0);

  // Exactly 24 L1 delta -> NOT counted
  fillRect(imgB, 0, 0, 2, 2, [108, 108, 108, 255]);
  assert.equal(computePngDiffRatio(imgA, imgB).changedPixels, 0);

  // 25 L1 delta inside (5,5)-(10,10) -> counted!
  fillRect(imgB, 5, 5, 5, 5, [109, 108, 108, 255]);
  const fullDiff = computePngDiffRatio(imgA, imgB);
  assert.equal(fullDiff.changedPixels, 25);
  assert.equal(fullDiff.diffRatio, 0.25);

  const roiHit = computePngDiffRatio(imgA, imgB, { x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  assert.equal(roiHit.diffRatio, 1);
  const roiMiss = computePngDiffRatio(imgA, imgB, { x: 0, y: 0, w: 5, h: 5, coordMode: 'pixel' });
  assert.equal(roiMiss.diffRatio, 0);

  assert.throws(() => computePngDiffRatio(createImage(4, 4), createImage(5, 4)));
});

test('S4: validateWebSmokeReport preserves backwards compatibility and guards actions summary', () => {
  assert.deepEqual(validateWebSmokeReport(makeBaseSmokeReport()), { ok: true, errors: [] });

  const withActions = makeBaseSmokeReport({
    actions: {
      scriptName: 'steps.json',
      stepsTotal: 4,
      stepsExecuted: 4,
      durationMs: 650,
      screenshots: [{ name: '01-idle', file: 'actions/01-idle.png', width: 1280, height: 720, bytes: 1234 }],
      assertions: [
        {
          stepIndex: 3,
          type: 'screenshot',
          from: '01-idle',
          to: '02-moved',
          diffRatio: 0.42,
          minDiffRatio: 0.02,
          maxDiffRatio: null,
          roi: null,
          passed: true,
          code: null,
        },
      ],
      passed: true,
      errorCode: null,
    },
  });
  assert.deepEqual(validateWebSmokeReport(withActions), { ok: true, errors: [] });

  // Reject host paths and traversal inside actions
  const leakedScript = makeBaseSmokeReport({
    actions: { ...withActions.actions, scriptName: `${FAKE_MAC_PREFIX}/alice/steps.json` },
  });
  assert.equal(validateWebSmokeReport(leakedScript).ok, false);

  const badShotFile = makeBaseSmokeReport({
    actions: {
      ...withActions.actions,
      screenshots: [{ name: '01-idle', file: '../escape.png', width: 1280, height: 720, bytes: 1234 }],
    },
  });
  assert.equal(validateWebSmokeReport(badShotFile).ok, false);

  // P2-3: reject stepsExecuted > stepsTotal, "__initial__" screenshot name, and minDiffRatio > maxDiffRatio
  const tooManyExecuted = makeBaseSmokeReport({
    actions: { ...withActions.actions, stepsTotal: 2, stepsExecuted: 3 },
  });
  assert.equal(validateWebSmokeReport(tooManyExecuted).ok, false);

  const reservedShotName = makeBaseSmokeReport({
    actions: {
      ...withActions.actions,
      screenshots: [{ name: '__initial__', file: 'actions/init.png', width: 1280, height: 720, bytes: 1234 }],
    },
  });
  assert.equal(validateWebSmokeReport(reservedShotName).ok, false);

  const invertedThresholds = makeBaseSmokeReport({
    actions: {
      ...withActions.actions,
      assertions: [
        {
          ...withActions.actions.assertions[0],
          minDiffRatio: 0.75,
          maxDiffRatio: 0.25,
        },
      ],
    },
  });
  assert.equal(validateWebSmokeReport(invertedThresholds).ok, false);
});

test('S5 (live Chrome): HTTP click + ArrowRight + assertDiff PASS & zero orphan PIDs', { skip: LIVE_CHROME_SKIP_REASON }, () => {
  const root = makeTempDir('pilot2d-p7a-http-');
  const webDir = path.join(root, 'web');
  const outDir = path.join(root, 'out');
  const actionsPath = path.join(root, 'steps.json');
  try {
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), buildInteractiveWebGl2Html(), 'utf8');
    fs.writeFileSync(
      actionsPath,
      JSON.stringify({
        schemaVersion: 1,
        defaultWaitAfterActionMs: 120,
        maxTotalActionMs: 20000,
        steps: [
          { type: 'screenshot', name: '01-idle' },
          { type: 'click', x: 0.5, y: 0.5, target: 'canvas' },
          { type: 'keypress', key: 'ArrowRight', holdMs: 250 },
          { type: 'waitMs', ms: 180 },
          { type: 'screenshot', name: '02-moved', assertDiffFrom: '01-idle', minDiffRatio: 0.02 },
        ],
      }),
      'utf8',
    );

    const beforeProfiles = new Set(listChromeSmokeProcesses().map((p) => p.profile).filter(Boolean));
    const res = runCli([
      'web', 'smoke',
      '--dir', webDir,
      '--out', outDir,
      '--actions', actionsPath,
      '--timeout-ms', '20000',
      '--settle-ms', '300',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.actions.passed, true);
    assert.equal(json.actions.scriptName, 'steps.json');
    assert.equal(json.actions.stepsExecuted, 5);
    assert.equal(json.actions.assertions.length, 1);
    assert.ok(json.actions.assertions[0].diffRatio >= 0.02, `diffRatio=${json.actions.assertions[0].diffRatio}`);

    const reportPath = path.join(outDir, 'web-smoke-report.json');
    const reportRaw = fs.readFileSync(reportPath, 'utf8');
    assert.equal(containsHostPath(reportRaw), false);
    assert.equal(runCli(['validate', 'web-smoke-report', reportPath, '--json']).status, 0);

    const idlePng = path.join(outDir, 'actions', '01-idle.png');
    const movedPng = path.join(outDir, 'actions', '02-moved.png');
    assert.ok(fs.existsSync(idlePng) && fs.statSync(idlePng).size > 1000);
    assert.ok(fs.existsSync(movedPng) && fs.statSync(movedPng).size > 1000);

    const leaked = listChromeSmokeProcesses().filter((p) => p.profile && !beforeProfiles.has(p.profile));
    assert.equal(leaked.length, 0, `Surviving Chrome PIDs: ${JSON.stringify(leaked)}`);

    if (ARCHIVE_DIR) {
      fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
      fs.copyFileSync(idlePng, path.join(ARCHIVE_DIR, '01-idle.png'));
      fs.copyFileSync(movedPng, path.join(ARCHIVE_DIR, '02-moved.png'));
      fs.copyFileSync(reportPath, path.join(ARCHIVE_DIR, 'web-smoke-actions-report.json'));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('S5 (live Chrome): negative assertDiff fails exit 1 & action timeout fails exit 1 with 0 orphan PIDs', { skip: LIVE_CHROME_SKIP_REASON }, () => {
  const root = makeTempDir('pilot2d-p7a-neg-');
  const webDir = path.join(root, 'web');
  const outDiff = path.join(root, 'out-diff');
  const outTimeout = path.join(root, 'out-timeout');
  const diffActions = path.join(root, 'diff-fail.json');
  const timeoutActions = path.join(root, 'timeout.json');
  try {
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), buildInteractiveWebGl2Html({ staticOnly: true }), 'utf8');
    fs.writeFileSync(
      diffActions,
      JSON.stringify({
        steps: [
          { type: 'screenshot', name: 'static-a' },
          { type: 'click', x: 0.5, y: 0.5 },
          { type: 'screenshot', name: 'static-b', assertDiffFrom: 'static-a', minDiffRatio: 0.05 },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      timeoutActions,
      JSON.stringify({
        maxTotalActionMs: 700,
        steps: [{ type: 'waitMs', ms: 5000 }],
      }),
      'utf8',
    );

    const beforeProfiles = new Set(listChromeSmokeProcesses().map((p) => p.profile).filter(Boolean));
    const diffRes = runCli([
      'web', 'smoke',
      '--dir', webDir,
      '--out', outDiff,
      '--actions', diffActions,
      '--timeout-ms', '20000',
      '--settle-ms', '200',
      '--json',
    ]);
    assert.equal(diffRes.status, 1, diffRes.stdout + diffRes.stderr);
    const diffJson = JSON.parse(diffRes.stdout);
    assert.equal(diffJson.ok, false);
    assert.equal(diffJson.actions.passed, false);
    assert.equal(diffJson.actions.errorCode, 'WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED');
    assert.equal(diffJson.actions.assertions[0].code, 'WEB_SMOKE_ACTION_ASSERT_DIFF_FAILED');

    const toRes = runCli([
      'web', 'smoke',
      '--dir', webDir,
      '--out', outTimeout,
      '--actions', timeoutActions,
      '--action-timeout-ms', '700',
      '--timeout-ms', '20000',
      '--settle-ms', '200',
      '--json',
    ]);
    assert.equal(toRes.status, 1, toRes.stdout + toRes.stderr);
    const toJson = JSON.parse(toRes.stdout);
    assert.equal(toJson.ok, false);
    assert.equal(toJson.actions.passed, false);
    assert.equal(toJson.actions.errorCode, 'WEB_SMOKE_ACTION_TIMEOUT');

    const leaked = listChromeSmokeProcesses().filter((p) => p.profile && !beforeProfiles.has(p.profile));
    assert.equal(leaked.length, 0, `Surviving Chrome PIDs: ${JSON.stringify(leaked)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('S5 (live Chrome): --sandbox-iframe OOPIF click + keypress PASS & 0 orphan PIDs', { skip: LIVE_CHROME_SKIP_REASON }, () => {
  const root = makeTempDir('pilot2d-p7a-oopif-');
  const webDir = path.join(root, 'web');
  const outDir = path.join(root, 'out');
  const actionsPath = path.join(root, 'oopif-steps.json');
  try {
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), buildInteractiveWebGl2Html({ title: 'OOPIF test' }), 'utf8');
    fs.writeFileSync(
      actionsPath,
      JSON.stringify({
        defaultWaitAfterActionMs: 120,
        steps: [
          { type: 'screenshot', name: 'sandbox-before' },
          { type: 'click', x: 0.5, y: 0.5, target: 'canvas' },
          { type: 'keypress', key: 'ArrowRight', holdMs: 250 },
          { type: 'waitMs', ms: 180 },
          { type: 'screenshot', name: 'sandbox-after-click', assertDiffFrom: 'sandbox-before', minDiffRatio: 0.02 },
        ],
      }),
      'utf8',
    );

    const beforeProfiles = new Set(listChromeSmokeProcesses().map((p) => p.profile).filter(Boolean));
    const res = runCli([
      'web', 'smoke',
      '--dir', webDir,
      '--sandbox-iframe',
      '--out', outDir,
      '--actions', actionsPath,
      '--timeout-ms', '20000',
      '--settle-ms', '300',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.sandboxIframe, true);
    assert.equal(json.actions.passed, true);
    assert.ok(json.actions.assertions[0].diffRatio >= 0.02, `diffRatio=${json.actions.assertions[0].diffRatio}`);

    const afterPng = path.join(outDir, 'actions', 'sandbox-after-click.png');
    assert.ok(fs.existsSync(afterPng) && fs.statSync(afterPng).size > 1000);
    if (ARCHIVE_DIR) {
      fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
      fs.copyFileSync(afterPng, path.join(ARCHIVE_DIR, 'sandbox-after-click.png'));
    }

    const leaked = listChromeSmokeProcesses().filter((p) => p.profile && !beforeProfiles.has(p.profile));
    assert.equal(leaked.length, 0, `Surviving Chrome PIDs: ${JSON.stringify(leaked)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('S5 (live Chrome): --file (file://) interactive page click + assertDiff PASS & 0 orphan PIDs', { skip: LIVE_CHROME_SKIP_REASON }, () => {
  const root = makeTempDir('pilot2d-p7a-file-');
  const htmlPath = path.join(root, 'game-single.html');
  const outDir = path.join(root, 'out');
  const actionsPath = path.join(root, 'file-steps.json');
  try {
    fs.writeFileSync(htmlPath, buildInteractiveWebGl2Html({ title: 'file:// test' }), 'utf8');
    fs.writeFileSync(
      actionsPath,
      JSON.stringify({
        defaultWaitAfterActionMs: 120,
        steps: [
          { type: 'screenshot', name: 'file-idle' },
          { type: 'click', x: 0.5, y: 0.5, target: 'canvas' },
          { type: 'waitMs', ms: 150 },
          { type: 'screenshot', name: 'file-clicked', assertDiffFrom: 'file-idle', minDiffRatio: 0.02 },
        ],
      }),
      'utf8',
    );

    const beforeProfiles = new Set(listChromeSmokeProcesses().map((p) => p.profile).filter(Boolean));
    const res = runCli([
      'web', 'smoke',
      '--file', htmlPath,
      '--out', outDir,
      '--actions', actionsPath,
      '--timeout-ms', '20000',
      '--settle-ms', '250',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.mode, 'file');
    assert.equal(json.actions.passed, true);
    assert.ok(json.actions.assertions[0].diffRatio >= 0.02, `diffRatio=${json.actions.assertions[0].diffRatio}`);

    const reportRaw = fs.readFileSync(path.join(outDir, 'web-smoke-report.json'), 'utf8');
    assert.equal(containsHostPath(reportRaw), false);

    const leaked = listChromeSmokeProcesses().filter((p) => p.profile && !beforeProfiles.has(p.profile));
    assert.equal(leaked.length, 0, `Surviving Chrome PIDs: ${JSON.stringify(leaked)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-1 (live Chrome): --sandbox-iframe OOPIF keypress before any click reaches canvas & window with exit 0 & 0 orphan PIDs', { skip: LIVE_CHROME_SKIP_REASON }, () => {
  const root = makeTempDir('pilot2d-p7a-oopif-key-');
  const webDir = path.join(root, 'web');
  const outDir = path.join(root, 'out');
  const actionsPath = path.join(root, 'oopif-key-only.json');
  try {
    fs.mkdirSync(webDir, { recursive: true });
    // Page specifically requires BOTH window AND canvas keydown+keyup to fire with ZERO prior click!
    const canvasKeyHtml = buildInteractiveWebGl2Html({ title: 'OOPIF key-only test' })
      .replace(
        "if (e.code === 'Enter' || e.code === 'Space') {\n      started = true;\n    }",
        "if (e.code === 'Space') winKeyDown = true; checkAll();",
      )
      .replace(
        "window.addEventListener('keydown', (e) => {",
        [
          "let winKeyDown = false, winKeyUp = false, cvKeyDown = false, cvKeyUp = false;",
          "function checkAll() { if (winKeyDown && winKeyUp && cvKeyDown && cvKeyUp) started = true; }",
          "canvas.addEventListener('keydown', (e) => { if (!IS_STATIC && e.code === 'Space') { cvKeyDown = true; checkAll(); } });",
          "canvas.addEventListener('keyup', (e) => { if (!IS_STATIC && e.code === 'Space') { cvKeyUp = true; checkAll(); } });",
          "window.addEventListener('keyup', (e) => { if (!IS_STATIC && e.code === 'Space') { winKeyUp = true; checkAll(); } });",
          "window.addEventListener('keydown', (e) => {",
        ].join('\n  '),
      );
    fs.writeFileSync(path.join(webDir, 'index.html'), canvasKeyHtml, 'utf8');
    fs.writeFileSync(
      actionsPath,
      JSON.stringify({
        defaultWaitAfterActionMs: 100,
        steps: [
          { type: 'screenshot', name: 'oopif-key-before' },
          { type: 'keypress', key: 'Space', holdMs: 180 },
          { type: 'keypress', key: 'ArrowRight', holdMs: 250 },
          { type: 'waitMs', ms: 180 },
          { type: 'screenshot', name: 'oopif-key-after', assertDiffFrom: 'oopif-key-before', minDiffRatio: 0.05 },
        ],
      }),
      'utf8',
    );

    const beforeProfiles = new Set(listChromeSmokeProcesses().map((p) => p.profile).filter(Boolean));
    const res = runCli([
      'web', 'smoke',
      '--dir', webDir,
      '--sandbox-iframe',
      '--out', outDir,
      '--actions', actionsPath,
      '--timeout-ms', '20000',
      '--settle-ms', '300',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.sandboxIframe, true);
    assert.equal(json.actions.passed, true);
    assert.ok(json.actions.assertions[0].diffRatio > 0.05, `diffRatio=${json.actions.assertions[0].diffRatio}`);

    const leaked = listChromeSmokeProcesses().filter((p) => p.profile && !beforeProfiles.has(p.profile));
    assert.equal(leaked.length, 0, `Surviving Chrome PIDs: ${JSON.stringify(leaked)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('S3/S5 (live Chrome): SIGTERM anti-orphan kills entire Chrome process group and deletes temp profile', { skip: LIVE_CHROME_SKIP_REASON || (process.platform === 'win32' ? 'POSIX process group test' : false) }, async () => {
  const root = makeTempDir('pilot2d-p7a-sigterm-');
  const webDir = path.join(root, 'web');
  const outDir = path.join(root, 'out');
  const actionsPath = path.join(root, 'wait-steps.json');
  try {
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), buildInteractiveWebGl2Html({ title: 'SIGTERM test' }), 'utf8');
    fs.writeFileSync(
      actionsPath,
      JSON.stringify({
        steps: [{ type: 'waitMs', ms: 10000 }],
      }),
      'utf8',
    );

    const beforeProfiles = new Set(listChromeSmokeProcesses().map((p) => p.profile).filter(Boolean));
    const child = spawn(
      process.execPath,
      [
        BIN,
        'web', 'smoke',
        '--dir', webDir,
        '--out', outDir,
        '--actions', actionsPath,
        '--timeout-ms', '20000',
        '--settle-ms', '200',
        '--json',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], shell: false },
    );

    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    let detectedProfile = null;
    const pollStart = Date.now();
    while (Date.now() - pollStart < 12_000) {
      if (child.exitCode !== null) break;
      const procs = listChromeSmokeProcesses().filter((p) => p.profile && !beforeProfiles.has(p.profile));
      if (procs.length > 0) {
        detectedProfile = procs[0].profile;
        break;
      }
      await sleep(100);
    }

    assert.ok(detectedProfile, 'Expected live headless Chrome process with ephemeral pilot2d-chrome-smoke-* profile');
    // Give Chrome a moment to finish spawning renderer/GPU children
    await sleep(600);
    child.kill('SIGTERM');
    const exitInfo = await exitPromise;
    assert.ok(exitInfo.code === 143 || exitInfo.signal === 'SIGTERM', `Unexpected exit: ${JSON.stringify(exitInfo)}`);

    await sleep(200);
    const survivors = listChromePidsForProfile(detectedProfile);
    assert.equal(survivors.length, 0, `Expected 0 surviving Chrome PIDs for ${detectedProfile}, got: ${JSON.stringify(survivors)}`);
    assert.equal(fs.existsSync(detectedProfile), false, `Expected temp profile ${detectedProfile} to be deleted`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
