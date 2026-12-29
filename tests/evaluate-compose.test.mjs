import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createImage, encodePng, fillRect } from '../src/imaging/png.mjs';
import { evaluateRun } from '../src/gate/evaluate.mjs';
import { composeReport } from '../src/visual/contact-sheet.mjs';

const DEMO_DIR = path.resolve('examples/stylized-noir-demo');
const ART_BIBLE = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'art-bible.json'), 'utf8'));
const GATE = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'gate.json'), 'utf8'));
const REPLAY = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'replay.json'), 'utf8'));

function baseTelemetry() {
  return {
    $schema: 'pilot2d://schemas/telemetry/v1',
    runner: 'unit-test',
    engineVersion: 'node',
    seed: 1001,
    resolution: [320, 180],
    fixedFps: 60,
    startupMs: 500,
    runtimeErrors: 0,
    warnings: 0,
    avgFps: 60,
    onePercentLowFps: 55,
    maxDrawCalls: 40,
    checkpoints: [
      { id: 'cp1_title', frameFile: '01.png', frameIndex: 10, avgFps: 60, drawCalls: 10, errors: 0 },
      { id: 'cp2_hallway_a', frameFile: '02.png', frameIndex: 30, avgFps: 60, drawCalls: 20, errors: 0 },
      { id: 'cp3_hallway_b', frameFile: '03.png', frameIndex: 54, avgFps: 60, drawCalls: 20, errors: 0 },
    ],
  };
}

function writeGoodFrames(dir) {
  const f1 = createImage(320, 180, [16, 18, 24, 255]);
  fillRect(f1, 40, 40, 240, 100, [220, 215, 200, 255]);
  fs.writeFileSync(path.join(dir, '01.png'), encodePng(f1));

  const f2 = createImage(320, 180, [20, 22, 28, 255]);
  // High-contrast neutral + subtle crimson + amber accents inside ROI
  fillRect(f2, 112, 36, 64, 72, [235, 228, 214, 255]);
  fillRect(f2, 130, 50, 16, 16, [200, 40, 56, 255]);
  fillRect(f2, 240, 40, 30, 30, [224, 168, 56, 255]);
  fs.writeFileSync(path.join(dir, '02.png'), encodePng(f2));

  // Shift panel (>8% pixels differ from f2)
  const f3 = createImage(320, 180, [20, 22, 28, 255]);
  fillRect(f3, 40, 36, 140, 110, [200, 195, 180, 255]);
  fs.writeFileSync(path.join(dir, '03.png'), encodePng(f3));
}

test('evaluate + compose --video succeeds on valid dual-accent frames and enforces CSP', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-eval-ok-'));
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });
    writeGoodFrames(framesDir);

    const telemetry = baseTelemetry();
    const res = evaluateRun({ telemetry, gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(res.ok, true, JSON.stringify(res.failures));

    const composed = composeReport({
      telemetry,
      framesDir,
      outDir,
      gateResult: res,
      replay: REPLAY,
      video: true,
    });
    assert.equal(composed.ok, true);
    assert.ok(fs.existsSync(path.join(outDir, 'contact-sheet.svg')));
    assert.ok(fs.existsSync(path.join(outDir, 'contact-sheet.png')));
    assert.ok(fs.existsSync(path.join(outDir, 'report.html')));
    assert.ok(fs.existsSync(path.join(outDir, 'replay.mp4')));

    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    assert.ok(
      html.includes(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline';"`),
      'report.html must contain exact CSP meta tag',
    );
    assert.doesNotMatch(html, /<script/i, 'report.html must not contain scripts');
    assert.doesNotMatch(html, /https?:\/\//i, 'report.html must not contain external URLs');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluate catches blank frame, green bleed, low ROI contrast, failed minDiffRatio, and runtime breaches', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-eval-neg-'));
  try {
    const framesDir = path.join(tmp, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    writeGoodFrames(framesDir);

    // 1. Blank frame
    fs.writeFileSync(path.join(framesDir, '01.png'), encodePng(createImage(320, 180, [10, 10, 10, 255])));
    let res = evaluateRun({ telemetry: baseTelemetry(), gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => /blank/i.test(f)));

    // 2. Restore 01, inject unauthorized green bleed into 02
    writeGoodFrames(framesDir);
    const green = createImage(320, 180, [20, 22, 28, 255]);
    fillRect(green, 0, 0, 120, 120, [10, 220, 60, 255]);
    fillRect(green, 112, 36, 64, 72, [235, 228, 214, 255]);
    fs.writeFileSync(path.join(framesDir, '02.png'), encodePng(green));
    res = evaluateRun({ telemetry: baseTelemetry(), gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => /unauthorized chroma|palette compliance/i.test(f)));

    // 3. Low ROI contrast in 02
    writeGoodFrames(framesDir);
    const flatRoi = createImage(320, 180, [30, 30, 34, 255]);
    fillRect(flatRoi, 112, 36, 64, 72, [34, 34, 38, 255]);
    fillRect(flatRoi, 0, 0, 40, 40, [230, 220, 200, 255]); // keeps frame non-blank
    fs.writeFileSync(path.join(framesDir, '02.png'), encodePng(flatRoi));
    res = evaluateRun({ telemetry: baseTelemetry(), gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => /ROI "beacon_a" contrast/i.test(f)));

    // 4. Failed minDiffRatio (03 identical to 02)
    writeGoodFrames(framesDir);
    fs.copyFileSync(path.join(framesDir, '02.png'), path.join(framesDir, '03.png'));
    res = evaluateRun({ telemetry: baseTelemetry(), gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => /diff from "cp2_hallway_a"/i.test(f)));

    // 5. Runtime breaches (FPS, 1% low, errors, startup, draw calls)
    writeGoodFrames(framesDir);
    const badTel = baseTelemetry();
    badTel.avgFps = 30;
    badTel.onePercentLowFps = 20;
    badTel.runtimeErrors = 2;
    badTel.startupMs = 9999;
    badTel.maxDrawCalls = 500;
    res = evaluateRun({ telemetry: badTel, gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(res.ok, false);
    assert.ok(res.failures.length >= 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluate enforces palette compliance by default when --art-bible is passed without --replay', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-eval-noreplay-'));
  try {
    const framesDir = path.join(tmp, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    // Non-blank unauthorized green + dark frame (would pass nonBlank but must fail palette!)
    const green = createImage(160, 90, [20, 22, 28, 255]);
    fillRect(green, 0, 0, 80, 90, [10, 220, 60, 255]);
    fs.writeFileSync(path.join(framesDir, '01.png'), encodePng(green));

    const telemetry = {
      $schema: 'pilot2d://schemas/telemetry/v1',
      runner: 'unit-test',
      engineVersion: 'node',
      seed: 1,
      resolution: [160, 90],
      fixedFps: 60,
      startupMs: 100,
      runtimeErrors: 0,
      warnings: 0,
      avgFps: 60,
      onePercentLowFps: 58,
      maxDrawCalls: 10,
      checkpoints: [
        { id: 'only_cp', frameFile: '01.png', frameIndex: 1, avgFps: 60, drawCalls: 10, errors: 0 },
      ],
    };

    const resNoReplay = evaluateRun({ telemetry, gate: GATE, artBible: ART_BIBLE, replay: null, framesDir });
    assert.equal(resNoReplay.ok, false, 'must fail palette compliance when artBible is supplied without replay');
    assert.ok(resNoReplay.failures.some((f) => /unauthorized chroma|palette compliance/i.test(f)));

    // When replay IS supplied and explicitly omits paletteCheck, honor replay assert config
    const replaySkipPalette = {
      $schema: 'pilot2d://schemas/replay/v1',
      name: 'skip-pal',
      seed: 1,
      resolution: [160, 90],
      fixedFps: 60,
      checkpoints: [
        { id: 'only_cp', waitFrames: 1, capture: '01.png', assert: { nonBlank: true, zeroErrors: true } },
      ],
    };
    const resWithReplay = evaluateRun({
      telemetry,
      gate: GATE,
      artBible: ART_BIBLE,
      replay: replaySkipPalette,
      framesDir,
    });
    assert.equal(resWithReplay.ok, true, 'when replay is provided without paletteCheck:true, skip palette check');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
