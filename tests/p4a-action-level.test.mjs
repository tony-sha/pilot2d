import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import {
  buildLoadingOverlayProbeExpression,
  buildSpriteAnimation,
  extractLevelFromTscn,
  formatSpriteFramesTres,
  lintLevelCollision,
  mergeSessionTelemetry,
  naturalCompareNames,
  REPLAY_SCHEMA,
  REPLAY_SCHEMA_V2,
  validateAnimReport,
  validateLevelCollision,
  validateLevelLintReport,
  validateReplay,
} from '../src/index.mjs';
import { validateGate } from '../src/schema/gate.mjs';
import { validateTelemetry } from '../src/schema/telemetry.mjs';
import { evaluateRun } from '../src/gate/evaluate.mjs';
import { createImage, decodePng, encodePng, fillRect } from '../src/imaging/png.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');
const HOST_HOME_PREFIX = '/Use' + 'rs/';

function runCliProc(args, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  delete env.PILOT2D_ALLOW_LOCAL_GUI;
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env,
    timeout: 180_000,
  });
}

function makeCharacterFrame(w, h, offsetX, offsetY, bodyH, bodyColor, { bg = [255, 0, 255, 255], armSide = 0 } = {}) {
  const img = createImage(w, h, bg);
  // Legs / torso / head centered at (offsetX, offsetY) as bottom-center foot point
  const torsoW = 14;
  const footY = offsetY;
  const headSize = 10;
  const bodyTop = Math.max(2, footY - bodyH);
  fillRect(img, offsetX - Math.floor(torsoW / 2), bodyTop + headSize, torsoW, bodyH - headSize - 6, bodyColor);
  fillRect(img, offsetX - Math.floor(headSize / 2), bodyTop, headSize, headSize, [230, 200, 170, 255]);
  // Two boots anchored at bottom
  fillRect(img, offsetX - 6, footY - 6, 5, 6, [45, 40, 38, 255]);
  fillRect(img, offsetX + 1, footY - 6, 5, 6, [45, 40, 38, 255]);
  // Optional arm swing
  if (armSide !== 0) {
    const ax = armSide > 0 ? offsetX + 7 : offsetX - 11;
    fillRect(img, ax, bodyTop + headSize + 2, 4, 10, [200, 150, 90, 255]);
  }
  return img;
}

function makeValidLevel() {
  return {
    $schema: 'pilot2d://schemas/level-collision/v1',
    schemaVersion: 1,
    bounds: { x: 0, y: 0, w: 640, h: 320 },
    gridSize: 16,
    actor: {
      width: 24,
      height: 48,
      maxJumpHeight: 112,
      maxJumpDistance: 160,
      maxStepHeight: 16,
    },
    spawns: [{ id: 'spawn_main', x: 64, y: 272 }],
    goals: [
      { id: 'goal_static', x: 256, y: 192 },
      { id: 'goal_secret', x: 560, y: 272 },
    ],
    solids: [
      // Outer ceiling + left + right walls
      { id: 'ceiling', x: 0, y: 0, w: 640, h: 16 },
      { id: 'wall_left', x: 0, y: 0, w: 16, h: 320 },
      { id: 'wall_right', x: 624, y: 0, w: 16, h: 320 },
      // Floor split by a lethal hazard pit
      { id: 'floor_left', x: 0, y: 272, w: 320, h: 48 },
      { id: 'floor_right', x: 384, y: 272, w: 256, h: 48 },
      // One-way ledge leading to goal_static
      { id: 'ledge_mid', x: 192, y: 192, w: 128, h: 12, oneWay: true },
      // Destructible barrier sealing off floor_right from spawn (and floor_right goal)
      { id: 'weak_wall', x: 448, y: 16, w: 32, h: 256, destructible: true },
    ],
    hazards: [
      // Covers the gap between floor_left and floor_right so falling is lethal (no boundary leak)
      { id: 'pit_spikes', x: 320, y: 296, w: 64, h: 24 },
    ],
    occluders: [
      {
        id: 'occ_left_wall',
        points: [[0, 0], [16, 0], [16, 320], [0, 320]],
        closed: true,
        linkedSolid: 'wall_left',
      },
      {
        id: 'occ_weak_wall',
        points: [[448, 16], [480, 16], [480, 272], [448, 272]],
        closed: true,
        linkedSolid: 'weak_wall',
      },
    ],
  };
}

function bottomOpaqueY(img, rx, ry, rw, rh) {
  for (let y = ry + rh - 1; y >= ry; y -= 1) {
    for (let x = rx; x < rx + rw; x += 1) {
      if (img.data[(y * img.width + x) * 4 + 3] > 8) {
        return y - ry;
      }
    }
  }
  return -1;
}

// =========================================================================
// A1 — pilot2d anim
// =========================================================================

test('A1: natural sort orders frame_2 before frame_10', () => {
  const names = ['frame_10.png', 'frame_2.png', 'frame_1.png', 'frame_03.png'];
  names.sort(naturalCompareNames);
  assert.deepEqual(names, ['frame_1.png', 'frame_2.png', 'frame_03.png', 'frame_10.png']);
});

test('A1: directory mode slices, chroma-keys magenta, applies Foot-Pivot Lock, emits valid SpriteFrames .tres & anim-report/v1', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-anim-dir-'));
  try {
    const inDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(inDir, { recursive: true });

    // Intentionally misaligned bottom offsets & horizontal positions + magenta background
    const offsets = [
      { idx: 1, ox: 22, oy: 48, bh: 30, arm: -1 },
      { idx: 2, ox: 36, oy: 56, bh: 34, arm: 1 },
      { idx: 3, ox: 28, oy: 42, bh: 28, arm: -1 },
      { idx: 10, ox: 40, oy: 58, bh: 32, arm: 1 },
    ];
    for (const f of offsets) {
      const img = makeCharacterFrame(64, 64, f.ox, f.oy, f.bh, [72, 130, 180, 255], { armSide: f.arm });
      fs.writeFileSync(path.join(inDir, `walk_${f.idx}.png`), encodePng(img));
    }

    const res = runCliProc([
      'anim',
      '--input', inDir,
      '--out', outDir,
      '--name', 'hero-walk',
      '--anim-name', 'walk',
      '--fps', '10',
      '--loop', 'true',
      '--matte', 'chroma',
      '--matte-color', '#ff00ff',
      '--pivot', 'bottom-center',
      '--padding', '2',
      '--res-root', 'res://assets/sprites',
      '--emit-frames',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.inputMode, 'directory');
    assert.equal(report.frameCount, 4);
    assert.equal(report.frames[0].sourceName, 'walk_1.png');
    assert.equal(report.frames[3].sourceName, 'walk_10.png');
    assert.equal(report.emittedFrames.length, 4);
    assert.equal(report.matte.mode, 'chroma');
    assert.ok(report.matte.transparentPct > 50);

    // Zero host home paths
    const reportText = fs.readFileSync(path.join(outDir, 'anim-report.json'), 'utf8');
    assert.equal(reportText.includes(HOST_HOME_PREFIX), false);

    // CLI validator accepts anim-report.json
    const valRes = runCliProc(['validate', 'anim-report', path.join(outDir, 'anim-report.json'), '--json']);
    assert.equal(valRes.status, 0, valRes.stderr || valRes.stdout);

    // Every aligned frame's foot bottom lands at EXACTLY cellH - 1 - padding
    const sheet = decodePng(fs.readFileSync(path.join(outDir, 'hero-walk-sheet.png')));
    const [cw, ch] = report.cellSize;
    assert.equal(sheet.width, cw * 4);
    assert.equal(sheet.height, ch);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(bottomOpaqueY(sheet, i * cw, 0, cw, ch), ch - 1 - 2);
      // Top-left corner pixel must be fully transparent after chroma matte
      assert.equal(sheet.data[(0 * sheet.width + i * cw) * 4 + 3], 0);
    }

    // Valid Godot 4 SpriteFrames .tres
    const tres = fs.readFileSync(path.join(outDir, 'hero-walk.tres'), 'utf8');
    assert.match(tres, /\[gd_resource type="SpriteFrames" load_steps=6 format=3\]/);
    assert.match(tres, /path="res:\/\/assets\/sprites\/hero-walk-sheet\.png"/);
    assert.match(tres, /"name": &"walk"/);
    assert.match(tres, /"speed": 10/);
    assert.match(tres, /"loop": true/);
    assert.equal((tres.match(/type="AtlasTexture"/g) || []).length, 4);
    assert.equal(tres.includes(HOST_HOME_PREFIX), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A1: grid sprite sheet mode (--cols/--rows) slices cleanly in row-major order', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-anim-grid-'));
  try {
    const sheet = createImage(96, 96, [255, 0, 255, 255]);
    const colors = [
      [220, 60, 60, 255],
      [60, 200, 90, 255],
      [60, 120, 230, 255],
      [230, 190, 60, 255],
    ];
    for (let r = 0; r < 2; r += 1) {
      for (let c = 0; c < 2; c += 1) {
        fillRect(sheet, c * 48 + 14, r * 48 + 12 + r * 3, 20, 26, colors[r * 2 + c]);
      }
    }
    const sheetPath = path.join(tmp, 'grid.png');
    fs.writeFileSync(sheetPath, encodePng(sheet));
    const outDir = path.join(tmp, 'out');

    const res = buildSpriteAnimation({
      inputPath: sheetPath,
      outDir,
      cols: 2,
      rows: 2,
      name: 'grid-demo',
      matte: 'chroma',
      matteColor: '#ff00ff',
      pivot: 'center',
      padding: 2,
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.inputMode, 'sheet');
    assert.equal(res.report.frameCount, 4);
    assert.equal(res.report.cols, 2);
    assert.equal(res.report.rows, 2);
    assert.equal(validateAnimReport(res.report).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A1: empty frame, centroid drift, indivisible sheet, symlink escape, and res:// injection are blocked', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-anim-neg-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-anim-ext-'));
  try {
    // 1. Empty frame -> exit 1 ANIM_EMPTY_FRAME
    const emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.writeFileSync(path.join(emptyDir, '01.png'), encodePng(makeCharacterFrame(48, 48, 24, 42, 24, [90, 150, 210, 255])));
    fs.writeFileSync(path.join(emptyDir, '02.png'), encodePng(createImage(48, 48, [255, 0, 255, 255])));
    const emptyRes = runCliProc(['anim', '--input', emptyDir, '--out', path.join(tmp, 'out-empty'), '--matte', 'chroma', '--json']);
    assert.equal(emptyRes.status, 1);
    const emptyJson = JSON.parse(emptyRes.stdout);
    assert.deepEqual(emptyJson.metrics.emptyFrames, [1]);
    assert.ok(emptyJson.errors.some((e) => e.code === 'ANIM_EMPTY_FRAME'));

    // 2. Centroid drift -> exit 1 ANIM_CENTROID_DRIFT
    const driftDir = path.join(tmp, 'drift');
    fs.mkdirSync(driftDir, { recursive: true });
    const d0 = createImage(80, 48, [0, 0, 0, 0]);
    fillRect(d0, 4, 10, 18, 30, [200, 160, 100, 255]); // heavy block on far left
    fillRect(d0, 74, 38, 2, 2, [200, 160, 100, 255]); // tiny stray pixel on far right
    const d1 = createImage(80, 48, [0, 0, 0, 0]);
    fillRect(d1, 58, 10, 18, 30, [200, 160, 100, 255]); // heavy block on far right
    fillRect(d1, 4, 38, 2, 2, [200, 160, 100, 255]); // tiny stray pixel on far left
    fs.writeFileSync(path.join(driftDir, '01.png'), encodePng(d0));
    fs.writeFileSync(path.join(driftDir, '02.png'), encodePng(d1));
    const driftRes = runCliProc([
      'anim', '--input', driftDir, '--out', path.join(tmp, 'out-drift'),
      '--max-drift-x', '0.25', '--json',
    ]);
    assert.equal(driftRes.status, 1);
    const driftJson = JSON.parse(driftRes.stdout);
    assert.ok(driftJson.errors.some((e) => e.code === 'ANIM_CENTROID_DRIFT'));
    assert.ok(driftJson.metrics.maxCentroidDriftX > 0.25);

    // 3. Indivisible sheet -> exit 2
    const badSheet = path.join(tmp, 'indivisible.png');
    fs.writeFileSync(badSheet, encodePng(createImage(100, 64, [100, 100, 100, 255])));
    const indivRes = runCliProc(['anim', '--input', badSheet, '--cols', '3', '--out', path.join(tmp, 'out-indiv'), '--json']);
    assert.equal(indivRes.status, 2);
    assert.equal(JSON.parse(indivRes.stdout).error.code, 'ANIM_INDIVISIBLE_SHEET');

    // 4. Symlink frame inside input dir -> exit 2
    const symDir = path.join(tmp, 'sym-in');
    fs.mkdirSync(symDir, { recursive: true });
    const extPng = path.join(outside, 'secret.png');
    fs.writeFileSync(extPng, encodePng(createImage(16, 16, [255, 255, 255, 255])));
    fs.symlinkSync(extPng, path.join(symDir, '01.png'));
    const symInRes = runCliProc(['anim', '--input', symDir, '--out', path.join(tmp, 'out-sym'), '--json']);
    assert.equal(symInRes.status, 2);
    assert.equal(JSON.parse(symInRes.stdout).error.code, 'SYMLINK_ESCAPE');

    // 5. Dangling symlink output -> exit 2, never creates outside file
    const symOut = path.join(tmp, 'sym-out');
    fs.mkdirSync(symOut, { recursive: true });
    const extTarget = path.join(outside, 'pwn-sheet.png');
    fs.symlinkSync(extTarget, path.join(symOut, 'hero-sheet.png'));
    const okIn = path.join(tmp, 'ok-in');
    fs.mkdirSync(okIn, { recursive: true });
    fs.writeFileSync(path.join(okIn, '01.png'), encodePng(makeCharacterFrame(32, 32, 16, 28, 20, [80, 140, 200, 255])));
    const symOutRes = runCliProc(['anim', '--input', okIn, '--name', 'hero', '--out', symOut, '--json']);
    assert.equal(symOutRes.status, 2);
    assert.equal(fs.existsSync(extTarget), false);

    // 6. res:// and name injection -> exit 2
    for (const badRes of [
      'res://../escape',
      'res://a"b',
      'res://a\n[resource]',
      `res://${HOST_HOME_PREFIX}foo`,
    ]) {
      assert.throws(() => formatSpriteFramesTres({
        sheetResPath: `${badRes}/sheet.png`,
        animName: 'idle',
        fps: 12,
        loop: true,
        regions: [{ x: 0, y: 0, w: 16, h: 16 }],
      }), /Unsafe Godot resource path/i);
    }
    const injRes = runCliProc(['anim', '--input', okIn, '--out', path.join(tmp, 'out-inj'), '--name', 'a"b', '--json']);
    assert.equal(injRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// =========================================================================
// A2 — replay/v2 Input-Tape & Pilot2DRunner.gd contract
// =========================================================================

test('A2: replay/v1 remains compatible while replay/v2 validates Input-Tape v2 and rejects invalid payloads', () => {
  const v1 = {
    $schema: REPLAY_SCHEMA,
    name: 'compat-v1',
    seed: 42,
    resolution: [1280, 720],
    fixedFps: 60,
    checkpoints: [
      { id: 'boot', waitFrames: 2, capture: '01.png' },
    ],
  };
  assert.equal(validateReplay(v1).ok, true);

  // V2 fields must NOT silently pass on strict v1 schema
  assert.equal(validateReplay({ ...v1, fixedPhysicsFps: 60 }).ok, false);
  assert.equal(validateReplay({
    ...v1,
    checkpoints: [{ id: 'boot', capture: '01.png', inputTape: [{ frame: 0, holdKeys: ['d'] }] }],
  }).ok, false);

  const v2 = {
    $schema: REPLAY_SCHEMA_V2,
    schemaVersion: 2,
    name: 'action-tape',
    seed: 1337,
    resolution: [1280, 720],
    fixedFps: 60,
    fixedPhysicsFps: 60,
    debugOverlay: true,
    debugCollisions: true,
    checkpoints: [
      {
        id: 'start',
        waitFrames: 2,
        capture: '01-start.png',
      },
      {
        id: 'dash',
        continueFrom: 'start',
        inputTape: [
          { frame: 0, holdKeys: ['d'], aimVec: [1.0, -0.25] },
          { frame: 2, pressActions: ['ui_accept'], pressKeys: ['space'] },
          { frame: 4, holdActions: ['ui_right'], aimVec: [0.5, 0.5] },
          { frame: 8, holdKeys: [], holdActions: [] },
        ],
        capture: '02-dash.png',
        assert: { nonBlank: true, zeroErrors: true, frameDiffFrom: 'start', minDiffRatio: 0.01 },
      },
    ],
  };
  assert.equal(validateReplay(v2).ok, true);

  // Non-monotonic frames rejected
  const badOrder = structuredClone(v2);
  badOrder.checkpoints[1].inputTape = [
    { frame: 5, holdKeys: ['d'] },
    { frame: 3, holdKeys: [] },
  ];
  assert.equal(validateReplay(badOrder).ok, false);

  // Prototype pollution rejected
  const polluted = JSON.parse(
    `{"$schema":"${REPLAY_SCHEMA_V2}","name":"p","seed":1,"resolution":[64,64],"fixedFps":60,"__proto__":{"x":1},"checkpoints":[{"id":"c","capture":"01.png"}]}`,
  );
  assert.equal(validateReplay(polluted).ok, false);

  // Unknown key rejected
  assert.equal(validateReplay({ ...v2, rogueField: true }).ok, false);

  // Bad key/action token rejected
  const badToken = structuredClone(v2);
  badToken.checkpoints[1].inputTape = [{ frame: 0, holdKeys: ['bad key\ninject'] }];
  assert.equal(validateReplay(badToken).ok, false);

  // fixedPhysicsFps range enforced
  assert.equal(validateReplay({ ...v2, fixedPhysicsFps: 10 }).ok, false);
  assert.equal(validateReplay({ ...v2, fixedPhysicsFps: 300 }).ok, false);

  // Pilot2DRunner.gd static contract assertions
  const runnerGd = fs.readFileSync(
    path.resolve('templates/godot4-2d/addons/pilot2d_runtime/pilot2d_runner.gd'),
    'utf8',
  );
  assert.match(runnerGd, /func is_debug_overlay_enabled\(\) -> bool:/);
  assert.match(runnerGd, /func get_aim_vec\(\) -> Vector2:/);
  assert.match(runnerGd, /Engine\.physics_ticks_per_second\s*=/);
  assert.match(runnerGd, /get_tree\(\)\.debug_collisions_hint\s*=\s*true/);
  assert.match(runnerGd, /func _execute_input_tape\(/);
  assert.match(runnerGd, /func _release_all_inputs\(/);
  assert.match(runnerGd, /"maxFrameSpikeMs":/);
  assert.match(runnerGd, /"p99FrameMs":/);
  assert.match(runnerGd, /func _graceful_quit\([\s\S]*?_release_all_inputs\(\)/);
});

// =========================================================================
// A3 — Overlays, frame-pacing telemetry/gate, and [role="status"] smoke
// =========================================================================

test('A3: frame-pacing telemetry/gate schemas, mergeSessionTelemetry, and softwareRenderer honesty vs --strict-fps', () => {
  const gate = {
    $schema: 'pilot2d://schemas/gate/v1',
    name: 'pacing-gate',
    runtime: {
      minAvgFps: 50,
      min1PctLowFps: 30,
      maxRuntimeErrors: 0,
      maxStartupMs: 5000,
      maxDrawCalls: 100,
      maxFrameSpikeMs: 33.3,
      maxP99FrameMs: 25.0,
    },
    visual: {
      nonBlankMinVariance: 1,
      paletteMinCompliantRatio: 0,
      maxUnauthorizedChromaPct: 100,
      roiMinContrastRatio: 1,
      timelineSwitchMinDiffRatio: 0.01,
    },
    outputs: { contactSheet: true, htmlReport: false, videoClipSec: 0 },
  };
  assert.equal(validateGate(gate).ok, true);
  assert.equal(validateGate({ ...gate, runtime: { ...gate.runtime, maxFrameSpikeMs: 0 } }).ok, false);
  assert.equal(validateGate({ ...gate, runtime: { ...gate.runtime, maxP99FrameMs: -1 } }).ok, false);

  const replay = {
    $schema: REPLAY_SCHEMA_V2,
    name: 'merge-test',
    seed: 1,
    resolution: [320, 180],
    fixedFps: 60,
    checkpoints: [{ id: 'c1', capture: 'c1.png' }, { id: 'c2', capture: 'c2.png' }],
  };
  const merged = mergeSessionTelemetry({
    replay,
    warmupFrames: 4,
    sessionResults: [
      {
        telemetry: {
          engineVersion: 'godot-4.8',
          startupMs: 500,
          runtimeErrors: 0,
          avgFps: 60,
          onePercentLowFps: 45,
          maxFrameSpikeMs: 28.4,
          p99FrameMs: 19.2,
          maxDrawCalls: 12,
          checkpoints: [{ id: 'c1', frameFile: 'c1.png', frameIndex: 10, avgFps: 60, drawCalls: 12, errors: 0 }],
        },
      },
      {
        telemetry: {
          engineVersion: 'godot-4.8',
          startupMs: 600,
          runtimeErrors: 0,
          avgFps: 58,
          onePercentLowFps: 40,
          maxFrameSpikeMs: 54.8,
          p99FrameMs: 31.6,
          maxDrawCalls: 18,
          checkpoints: [{ id: 'c2', frameFile: 'c2.png', frameIndex: 20, avgFps: 58, drawCalls: 18, errors: 0 }],
        },
      },
    ],
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.telemetry.maxFrameSpikeMs, 54.8);
  assert.equal(merged.telemetry.p99FrameMs, 31.6);
  assert.equal(validateTelemetry(merged.telemetry).ok, true);

  // Hardware run -> hard FAIL
  const hwFail = evaluateRun({ telemetry: merged.telemetry, gate, strictFps: false });
  assert.equal(hwFail.ok, false);
  assert.equal(hwFail.advisories.length, 0);
  assert.ok(hwFail.failures.some((f) => f.includes('Max frame spike 54.8ms')));
  assert.ok(hwFail.failures.some((f) => f.includes('P99 frame time 31.6ms')));

  // Software renderer advisory -> PASS with honest observed values in advisories[]
  const swTel = {
    ...merged.telemetry,
    remote: {
      mode: 'linux-vm-xvfb',
      hostAlias: 'pilot2d-verify',
      renderingDriver: 'opengl3',
      softwareRenderer: true,
      syncMode: 'delta',
      filesUploaded: 1,
      filesDeleted: 0,
      bytesTransferred: 100,
      syncMs: 10,
      remoteRunMs: 100,
      pullMs: 10,
    },
  };
  const swAdv = evaluateRun({ telemetry: swTel, gate, strictFps: false });
  assert.equal(swAdv.ok, true);
  assert.equal(swAdv.advisories.length, 2);
  assert.deepEqual(swAdv.advisories.map((a) => a.metric).sort(), ['maxFrameSpikeMs', 'maxP99FrameMs']);
  assert.equal(swAdv.advisories[0].status, 'advisory-software-renderer');

  // Software renderer with --strict-fps -> hard FAIL
  const swStrict = evaluateRun({ telemetry: swTel, gate, strictFps: true });
  assert.equal(swStrict.ok, false);
  assert.equal(swStrict.advisories.length, 0);
  assert.ok(swStrict.failures.some((f) => f.includes('54.8ms')));
  assert.ok(swStrict.failures.some((f) => f.includes('31.6ms')));

  // Verify driver propagation in source
  for (const rel of ['src/drivers/godot4.mjs', 'src/drivers/godot4-remote.mjs', 'src/drivers/godot4-linux-vm.mjs']) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.ok(src.includes('debugOverlay'), `${rel} must propagate debugOverlay`);
    assert.ok(src.includes('debugCollisions'), `${rel} must propagate debugCollisions`);
    assert.ok(src.includes('fixedPhysicsFps'), `${rel} must propagate fixedPhysicsFps`);
  }
});

test('A3: web-smoke loadingOverlayHidden checks [role="status"] opacity > 0.05 and visibility', () => {
  const expr = buildLoadingOverlayProbeExpression();
  const evalOverlay = (elSpec) => {
    const el = elSpec
      ? {
          isConnected: elSpec.connected ?? true,
          hidden: false,
          parentElement: null,
          classList: { contains: () => false },
          getAttribute: () => null,
          matches: (sel) => sel === '[role="status"]' && Boolean(elSpec.isRoleStatus),
          getBoundingClientRect: () => ({ width: elSpec.width ?? 100, height: elSpec.height ?? 40 }),
          _cs: {
            display: elSpec.display ?? 'block',
            visibility: elSpec.visibility ?? 'visible',
            opacity: String(elSpec.opacity ?? 1),
          },
        }
      : null;
    const ctx = vm.createContext({
      document: {
        documentElement: {},
        querySelector: () => null,
        querySelectorAll: (sel) => {
          assert.ok(sel.includes('[role="status"]'));
          return el ? [el] : [];
        },
      },
      getComputedStyle: (target) => target._cs,
      Number,
    });
    return vm.runInContext(expr, ctx);
  };

  assert.equal(evalOverlay({ isRoleStatus: true, opacity: 0.2 }), false);
  assert.equal(evalOverlay({ isRoleStatus: true, opacity: 0.06 }), false);
  assert.equal(evalOverlay({ isRoleStatus: true, opacity: 0.05 }), true);
  assert.equal(evalOverlay({ isRoleStatus: true, opacity: 0.02 }), true);
  assert.equal(evalOverlay({ isRoleStatus: true, opacity: 1, display: 'none' }), true);
  assert.equal(evalOverlay({ isRoleStatus: true, opacity: 1, visibility: 'hidden' }), true);
  assert.equal(evalOverlay({ isRoleStatus: true, opacity: 1, connected: false }), true);
  assert.equal(evalOverlay(null), true);
});

// =========================================================================
// A4 — pilot2d level lint
// =========================================================================

test('A4: level lint distinguishes static vs destructible goals and passes valid enclosed level', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-lvl-ok-'));
  try {
    const level = makeValidLevel();
    assert.equal(validateLevelCollision(level).ok, true);
    const levelPath = path.join(tmp, 'level.json');
    const reportPath = path.join(tmp, 'report.json');
    fs.writeFileSync(levelPath, JSON.stringify(level, null, 2));

    const res = runCliProc(['level', 'lint', '--input', levelPath, '--out', reportPath, '--json']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(validateLevelLintReport(report).ok, true);
    const byId = Object.fromEntries(report.goalStatus.map((g) => [g.id, g.status]));
    assert.equal(byId.goal_static, 'static');
    assert.equal(byId.goal_secret, 'destructible');
    assert.equal(report.findings.length, 0);
    assert.equal(fs.readFileSync(reportPath, 'utf8').includes(HOST_HOME_PREFIX), false);

    // Validate both schemas via CLI
    assert.equal(runCliProc(['validate', 'level-collision', levelPath, '--json']).status, 0);
    assert.equal(runCliProc(['validate', 'level-lint-report', reportPath, '--json']).status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A4: level lint catches all 7 negative defect classes and DoS complexity caps', () => {
  const expectCode = (level, expectedCode) => {
    const res = lintLevelCollision(level, { inputFile: 'neg.json' });
    assert.equal(res.ok, false, `Expected failure ${expectedCode}`);
    assert.equal(res.exitCode, 1);
    assert.ok(
      res.report.findings.some((f) => f.code === expectedCode),
      `Expected ${expectedCode}, got: ${res.report.findings.map((f) => f.code).join(', ')}`,
    );
  };

  // 1. LEVEL_GOAL_UNREACHABLE (enclosed high vault with no jump height)
  const unreachable = makeValidLevel();
  unreachable.solids.push({ id: 'vault_floor', x: 500, y: 80, w: 120, h: 16 });
  unreachable.solids.push({ id: 'vault_wall', x: 484, y: 16, w: 16, h: 80 });
  unreachable.goals.push({ id: 'goal_impossible', x: 560, y: 80 });
  unreachable.actor.maxJumpHeight = 80;
  expectCode(unreachable, 'LEVEL_GOAL_UNREACHABLE');

  // 2. LEVEL_SOFTLOCK_POCKET (deep pit reachable by dropping in, cannot jump out or reach any goal)
  const softlock = makeValidLevel();
  softlock.solids = [
    { id: 'ceiling', x: 0, y: 0, w: 640, h: 16 },
    { id: 'wall_left', x: 0, y: 0, w: 16, h: 320 },
    { id: 'wall_right', x: 624, y: 0, w: 16, h: 320 },
    { id: 'floor_left', x: 0, y: 160, w: 256, h: 160 },
    { id: 'trap_floor', x: 256, y: 304, w: 128, h: 16 }, // 144px deep, jumpHeight=112 -> stuck!
    { id: 'floor_right', x: 384, y: 160, w: 256, h: 160 },
  ];
  softlock.hazards = [];
  softlock.occluders = [];
  softlock.spawns = [{ id: 's', x: 64, y: 160 }];
  softlock.goals = [{ id: 'g', x: 192, y: 160 }];
  expectCode(softlock, 'LEVEL_SOFTLOCK_POCKET');

  // 3a. LEVEL_BOUNDARY_LEAK (missing bottom floor without hazard)
  const leakBottom = makeValidLevel();
  leakBottom.hazards = [];
  expectCode(leakBottom, 'LEVEL_BOUNDARY_LEAK');

  // 3b. LEVEL_BOUNDARY_LEAK (missing left wall)
  const leakLeft = makeValidLevel();
  leakLeft.solids = leakLeft.solids.filter((s) => s.id !== 'wall_left');
  leakLeft.occluders = [];
  expectCode(leakLeft, 'LEVEL_BOUNDARY_LEAK');

  // 4. LEVEL_EMBEDDED_IN_SOLID
  const embedded = makeValidLevel();
  embedded.spawns = [{ id: 'spawn_bad', x: 4, y: 272 }]; // overlaps wall_left
  expectCode(embedded, 'LEVEL_EMBEDDED_IN_SOLID');

  // 5. LEVEL_OCCLUDER_OPEN
  const openOcc = makeValidLevel();
  openOcc.occluders.push({ id: 'bad_open', points: [[10, 10], [40, 10], [40, 40]], closed: false });
  expectCode(openOcc, 'LEVEL_OCCLUDER_OPEN');

  // 6. LEVEL_OCCLUDER_SELF_INTERSECT (bowtie polygon)
  const bowTie = makeValidLevel();
  bowTie.occluders.push({
    id: 'bad_bowtie',
    points: [[100, 100], [160, 160], [160, 100], [100, 160]],
    closed: true,
  });
  expectCode(bowTie, 'LEVEL_OCCLUDER_SELF_INTERSECT');

  // 7. LEVEL_OCCLUDER_DANGLING_LINK
  const dangling = makeValidLevel();
  dangling.occluders.push({
    id: 'bad_link',
    points: [[100, 100], [140, 100], [140, 140]],
    closed: true,
    linkedSolid: 'does_not_exist',
  });
  expectCode(dangling, 'LEVEL_OCCLUDER_DANGLING_LINK');

  // 8. DoS complexity limits -> exit 2 LEVEL_COMPLEXITY_LIMIT
  const tooManySolids = makeValidLevel();
  tooManySolids.solids = Array.from({ length: 5001 }, (_, i) => ({
    id: `s${i}`, x: 0, y: 0, w: 4, h: 4,
  }));
  assert.throws(() => lintLevelCollision(tooManySolids), (err) => err.exitCode === 2 && err.code === 'LEVEL_COMPLEXITY_LIMIT');

  const tooManyCells = makeValidLevel();
  tooManyCells.bounds = { x: 0, y: 0, w: 8000, h: 8000 };
  tooManyCells.gridSize = 8; // 1,000,000 cells > 250,000
  assert.throws(() => lintLevelCollision(tooManyCells), (err) => err.exitCode === 2 && err.code === 'LEVEL_COMPLEXITY_LIMIT');
});

test('A4: --from-tscn extracts StaticBody2D/LightOccluder2D/Marker2D and blocks symlink .tscn', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-tscn-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-tscn-ext-'));
  try {
    const tscn = [
      '[gd_scene load_steps=4 format=3]',
      '',
      '[sub_resource type="RectangleShape2D" id="Rect_floor"]',
      'size = Vector2(320, 32)',
      '[sub_resource type="RectangleShape2D" id="Rect_wall"]',
      'size = Vector2(16, 200)',
      '[sub_resource type="OccluderPolygon2D" id="Occ_wall"]',
      'closed = true',
      'polygon = PackedVector2Array(-8, -100, 8, -100, 8, 100, -8, 100)',
      '',
      '[node name="Level" type="Node2D"]',
      '[node name="Floor" type="StaticBody2D" parent="."]',
      'position = Vector2(160, 184)',
      '[node name="Col" type="CollisionShape2D" parent="Floor"]',
      'shape = SubResource("Rect_floor")',
      '[node name="WallL" type="StaticBody2D" parent="."]',
      'position = Vector2(8, 100)',
      '[node name="Col" type="CollisionShape2D" parent="WallL"]',
      'shape = SubResource("Rect_wall")',
      '[node name="WallR" type="StaticBody2D" parent="."]',
      'position = Vector2(312, 100)',
      '[node name="Col" type="CollisionShape2D" parent="WallR"]',
      'shape = SubResource("Rect_wall")',
      '[node name="OccL" type="LightOccluder2D" parent="."]',
      'position = Vector2(8, 100)',
      'occluder = SubResource("Occ_wall")',
      '[node name="SpawnMain" type="Marker2D" parent="."]',
      'position = Vector2(64, 168)',
      '[node name="GoalMain" type="Marker2D" parent="."]',
      'position = Vector2(240, 168)',
      '',
    ].join('\n');

    const scenePath = path.join(tmp, 'stage.tscn');
    const emittedJson = path.join(tmp, 'extracted.json');
    fs.writeFileSync(scenePath, tscn, 'utf8');

    const extracted = extractLevelFromTscn(scenePath);
    assert.equal(extracted.solids.length, 3);
    assert.equal(extracted.occluders.length, 1);
    assert.equal(extracted.spawns.length, 1);
    assert.equal(extracted.goals.length, 1);
    assert.equal(validateLevelCollision(extracted).ok, true);

    const cliRes = runCliProc(['level', 'lint', '--from-tscn', scenePath, '--emit-json', emittedJson, '--json']);
    assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.inputMode, 'tscn');
    assert.equal(parsed.goalStatus[0].status, 'static');
    assert.equal(fs.existsSync(emittedJson), true);

    // Symlink .tscn blocked exit 2
    const extScene = path.join(outside, 'ext.tscn');
    fs.writeFileSync(extScene, tscn, 'utf8');
    const symScene = path.join(tmp, 'sym.tscn');
    fs.symlinkSync(extScene, symScene);
    const symRes = runCliProc(['level', 'lint', '--from-tscn', symScene, '--json']);
    assert.equal(symRes.status, 2);
    assert.equal(JSON.parse(symRes.stdout).error.code, 'SYMLINK_ESCAPE');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// =========================================================================
// A5 — Live Lima VM E2E (gated behind PILOT2D_TEST_LINUX_VM=1)
// =========================================================================

test(
  'A5 (live linux-vm): replay/v2 Input-Tape + --debug-overlay --debug-collisions + frame-pacing advisory & --strict-fps',
  { skip: process.env.PILOT2D_TEST_LINUX_VM !== '1' },
  () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4a-vm-'));
    try {
      const projDir = path.join(tmp, 'proj');
      const initRes = runCliProc(['init', projDir, '--template', 'godot4-2d', '--resolution', '960x540', '--json']);
      assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);

      // Add a minimal action test scene that moves a visible sprite on D/right and draws a CollisionShape2D
      const sceneGd = [
        'extends Node2D',
        '',
        'var _player_pos := Vector2(180, 320)',
        'var _action_flash := 0',
        'var _body: StaticBody2D',
        '',
        'func _ready() -> void:',
        '\t_body = StaticBody2D.new()',
        '\t_body.position = Vector2(480, 440)',
        '\tvar col := CollisionShape2D.new()',
        '\tvar rect := RectangleShape2D.new()',
        '\trect.size = Vector2(760, 48)',
        '\tcol.shape = rect',
        '\t_body.add_child(col)',
        '\tadd_child(_body)',
        '',
        'func _physics_process(_delta: float) -> void:',
        '\tif Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT):',
        '\t\t_player_pos.x += 14.0',
        '\tif Input.is_key_pressed(KEY_SPACE):',
        '\t\t_action_flash = 8',
        '\telif _action_flash > 0:',
        '\t\t_action_flash -= 1',
        '\tqueue_redraw()',
        '',
        'func _draw() -> void:',
        '\tdraw_rect(Rect2(0, 0, 960, 540), Color(0.09, 0.11, 0.15, 1.0))',
        '\tdraw_rect(Rect2(100, 416, 760, 48), Color(0.28, 0.34, 0.42, 1.0))',
        '\tvar actor_col := Color(0.95, 0.72, 0.25, 1.0) if _action_flash > 0 else Color(0.32, 0.78, 0.88, 1.0)',
        '\tdraw_rect(Rect2(_player_pos.x - 28, _player_pos.y - 64, 56, 64), actor_col)',
        '\tvar aim := Pilot2DRunner.get_aim_vec()',
        '\tdraw_line(_player_pos + Vector2(0, -32), _player_pos + Vector2(0, -32) + aim * 80.0, Color(1.0, 0.35, 0.3, 1.0), 4.0)',
        '',
      ].join('\n');
      const sceneTscn = [
        '[gd_scene load_steps=2 format=3]',
        '[ext_resource type="Script" path="res://scenes/p4a_action.gd" id="1"]',
        '[node name="P4AAction" type="Node2D"]',
        'script = ExtResource("1")',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(projDir, 'scenes/p4a_action.gd'), sceneGd, 'utf8');
      fs.writeFileSync(path.join(projDir, 'scenes/p4a_action.tscn'), sceneTscn, 'utf8');

      // Point project.godot main_scene to p4a_action.tscn
      const pgodotPath = path.join(projDir, 'project.godot');
      const pgodot = fs.readFileSync(pgodotPath, 'utf8').replace(
        /run\/main_scene="[^"]+"/,
        'run/main_scene="res://scenes/p4a_action.tscn"',
      );
      fs.writeFileSync(pgodotPath, pgodot, 'utf8');

      const replay = {
        $schema: REPLAY_SCHEMA_V2,
        schemaVersion: 2,
        name: 'p4a-vm-tape',
        seed: 2026,
        resolution: [960, 540],
        fixedFps: 30,
        fixedPhysicsFps: 60,
        warmupFrames: 6,
        debugOverlay: true,
        debugCollisions: true,
        checkpoints: [
          {
            id: 'idle',
            waitFrames: 4,
            capture: '01-idle.png',
            assert: { nonBlank: true, zeroErrors: true },
          },
          {
            id: 'moved',
            continueFrom: 'idle',
            inputTape: [
              { frame: 0, holdKeys: ['d'], aimVec: [1.0, -0.35] },
              { frame: 10, pressKeys: ['space'], holdKeys: ['d'], aimVec: [0.8, -0.6] },
              { frame: 18, holdKeys: [] },
            ],
            capture: '02-moved.png',
            assert: {
              nonBlank: true,
              zeroErrors: true,
              frameDiffFrom: 'idle',
              minDiffRatio: 0.005,
            },
          },
        ],
      };
      // Deliberately tight frame-pacing thresholds to exercise advisory vs --strict-fps
      const gate = {
        $schema: 'pilot2d://schemas/gate/v1',
        name: 'p4a-vm-gate',
        runtime: {
          minAvgFps: 1,
          min1PctLowFps: 1,
          maxRuntimeErrors: 0,
          maxStartupMs: 30000,
          maxDrawCalls: 500,
          maxFrameSpikeMs: 0.5,
          maxP99FrameMs: 0.5,
        },
        visual: {
          nonBlankMinVariance: 10,
          paletteMinCompliantRatio: 0,
          maxUnauthorizedChromaPct: 100,
          roiMinContrastRatio: 1,
          timelineSwitchMinDiffRatio: 0.005,
        },
        outputs: { contactSheet: true, htmlReport: true, videoClipSec: 0 },
      };

      const replayPath = path.join(tmp, 'replay-v2.json');
      const gatePath = path.join(tmp, 'gate.json');
      const outDir = path.join(tmp, 'vm-out');
      fs.writeFileSync(replayPath, JSON.stringify(replay, null, 2));
      fs.writeFileSync(gatePath, JSON.stringify(gate, null, 2));

      // 1. Advisory PASS (softwareRenderer + tight maxFrameSpikeMs/maxP99FrameMs)
      const advRes = runCliProc([
        'verify',
        '--project', projDir,
        '--script', replayPath,
        '--gate', gatePath,
        '--out', outDir,
        '--backend', 'linux-vm',
        '--debug-overlay',
        '--debug-collisions',
        '--no-de-ai',
        '--json',
      ]);
      assert.equal(advRes.status, 0, advRes.stderr || advRes.stdout);
      const advJson = JSON.parse(advRes.stdout);
      assert.equal(advJson.ok, true);
      assert.equal(typeof advJson.telemetry.maxFrameSpikeMs, 'number');
      assert.ok(advJson.telemetry.maxFrameSpikeMs > 0);
      assert.equal(typeof advJson.telemetry.p99FrameMs, 'number');
      assert.ok(advJson.telemetry.p99FrameMs > 0);
      assert.ok(advJson.advisories.some((a) => a.metric === 'maxFrameSpikeMs'));
      assert.ok(advJson.advisories.some((a) => a.metric === 'maxP99FrameMs'));

      // Archive artifacts if requested by caller env
      const archiveDir = process.env.PILOT2D_P4A_ARCHIVE_DIR;
      if (archiveDir) {
        fs.mkdirSync(archiveDir, { recursive: true });
        for (const fn of ['contact-sheet.png', 'telemetry.json', 'gate-result.json', '01-idle.png', '02-moved.png']) {
          const src = path.join(outDir, fn);
          if (fs.existsSync(src)) fs.copyFileSync(src, path.join(archiveDir, fn));
        }
      }

      // 2. --strict-fps hard FAIL on same telemetry
      const strictRes = runCliProc([
        'evaluate',
        path.join(outDir, 'telemetry.json'),
        '--gate', gatePath,
        '--replay', replayPath,
        '--frames-dir', outDir,
        '--strict-fps',
        '--json',
      ]);
      assert.equal(strictRes.status, 1, strictRes.stderr || strictRes.stdout);
      const strictJson = JSON.parse(strictRes.stdout);
      assert.equal(strictJson.ok, false);
      assert.ok(strictJson.failures.some((f) => f.includes('Max frame spike')));
      assert.ok(strictJson.failures.some((f) => f.includes('P99 frame time')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
