import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateArtBible } from '../src/schema/art-bible.mjs';
import { validateReplay } from '../src/schema/replay.mjs';
import { validateGate } from '../src/schema/gate.mjs';
import { validateTelemetry } from '../src/schema/telemetry.mjs';
import { parseSafeJson } from '../src/security/safe-io.mjs';

const DEMO_DIR = path.resolve('examples/stylized-noir-demo');

test('validates generic demo art-bible, replay, and gate contracts', () => {
  const artBible = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'art-bible.json'), 'utf8'));
  const replay = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'replay.json'), 'utf8'));
  const gate = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'gate.json'), 'utf8'));

  assert.deepEqual(validateArtBible(artBible), { ok: true, errors: [] });
  assert.deepEqual(validateReplay(replay), { ok: true, errors: [] });
  assert.deepEqual(validateGate(gate), { ok: true, errors: [] });
});

test('accepts array baseTones and wrap-around hue ranges in art-bible', () => {
  const artBible = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'art-bible.json'), 'utf8'));
  artBible.baseTones = ['#0A0B0E', '#606060', '#EFEFEF'];
  artBible.accents[0].hueRangeDeg = [350, 10];
  assert.equal(validateArtBible(artBible).ok, true);
});

test('rejects invalid art-bible fields with JSON Pointer errors', () => {
  const bad = {
    $schema: 'pilot2d://schemas/art-bible/v1',
    project: '',
    style: 'noir',
    resolution: { width: -1, height: 1080 },
    colorMode: 'invalid-mode',
    baseTones: { dark: '#000', light: '#FFFFFF' },
    accents: [{ id: 'dup', hex: '#D91E36', hueRangeDeg: [342, 400] }],
    paletteGate: { maxDeltaE: 18, minCompliantPixelRatio: 1.5, forbiddenUnauthorizedChromaMaxPct: -1 },
    valueHierarchy: { backgroundLumaRange: [0.8, 0.2], interactiveRoiMinContrastRatio: 0.5, uiTextMinContrastRatio: 7 },
    normalMapDefaults: { convention: 'vulkan', sdfBevelPx: 6, microReliefWeight: 2 },
  };
  const res = validateArtBible(bad);
  assert.equal(res.ok, false);
  const paths = new Set(res.errors.map((e) => e.path));
  assert.ok(paths.has('/project'));
  assert.ok(paths.has('/resolution/width'));
  assert.ok(paths.has('/colorMode'));
  assert.ok(paths.has('/baseTones/dark'));
  assert.ok(paths.has('/accents/0/hueRangeDeg/1'));
  assert.ok(paths.has('/paletteGate/minCompliantPixelRatio'));
  assert.ok(paths.has('/valueHierarchy/backgroundLumaRange'));
  assert.ok(paths.has('/normalMapDefaults/convention'));
});

test('rejects invalid replay forward references, bad rects, and traversal capture paths', () => {
  const bad = {
    $schema: 'pilot2d://schemas/replay/v1',
    name: 'bad-replay',
    seed: 1,
    resolution: [1920, 1080],
    fixedFps: 60,
    checkpoints: [
      {
        id: 'cp1',
        continueFrom: 'cp2',
        capture: '../escape.png',
        roiCheck: [{ id: 'r1', rectNorm: [0.9, 0.1, 0.5, 0.2] }],
        assert: { frameDiffFrom: 'missing' },
      },
    ],
  };
  const res = validateReplay(bad);
  assert.equal(res.ok, false);
  const paths = new Set(res.errors.map((e) => e.path));
  assert.ok(paths.has('/checkpoints/0/continueFrom'));
  assert.ok(paths.has('/checkpoints/0/capture'));
  assert.ok(paths.has('/checkpoints/0/roiCheck/0/rectNorm'));
  assert.ok(paths.has('/checkpoints/0/assert/frameDiffFrom'));
});

test('validates telemetry and rejects NaN/out-of-range values', () => {
  const ok = {
    $schema: 'pilot2d://schemas/telemetry/v1',
    runner: 'test',
    engineVersion: 'v1',
    seed: 7,
    resolution: [640, 360],
    fixedFps: 60,
    startupMs: 120,
    runtimeErrors: 0,
    warnings: 0,
    avgFps: 60,
    onePercentLowFps: 58,
    maxDrawCalls: 12,
    checkpoints: [
      { id: 'c1', frameFile: '01.png', frameIndex: 1, avgFps: 60, drawCalls: 10, errors: 0 },
    ],
  };
  assert.equal(validateTelemetry(ok).ok, true);

  const bad = structuredClone(ok);
  bad.avgFps = Number.NaN;
  bad.checkpoints[0].frameFile = '/etc/passwd';
  const res = validateTelemetry(bad);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.path === '/avgFps'));
  assert.ok(res.errors.some((e) => e.path === '/checkpoints/0/frameFile'));
});

test('blocks prototype pollution keys in JSON parser and validators', () => {
  assert.throws(
    () => parseSafeJson('{"__proto__":{"polluted":true}}', 'evil.json'),
    /prototype-pollution/i,
  );
  assert.throws(
    () => parseSafeJson('{"a":{"constructor":{"prototype":{"x":1}}}}', 'evil2.json'),
    /prototype-pollution/i,
  );
  const direct = JSON.parse('{"__proto__":{"polluted":true}}');
  const res = validateGate(direct);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.path.includes('__proto__')));
});
