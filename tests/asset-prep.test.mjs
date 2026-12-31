import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createImage, fillRect } from '../src/imaging/png.mjs';
import { applyChromaMatte, applyFloodMatte, applyMatte, getMattingVenvDir } from '../src/imaging/matte.mjs';
import { applyPaletteCalibration } from '../src/imaging/palette.mjs';
import { generateNormalMap } from '../src/imaging/normal-map.mjs';
import { formatCanvasTextureTres } from '../src/imaging/godot-resources.mjs';

const DEMO_ART_BIBLE = JSON.parse(
  fs.readFileSync(path.resolve('examples/stylized-noir-demo/art-bible.json'), 'utf8'),
);

test('chroma matte removes outer + enclosed holes, despills, and dilates RGB edges', () => {
  const img = createImage(64, 64, [0, 200, 80, 255]); // green screen
  // Dark outer ring with enclosed green hole in center
  fillRect(img, 12, 12, 40, 40, [20, 20, 22, 255]);
  fillRect(img, 24, 24, 16, 16, [0, 200, 80, 255]); // enclosed green hole
  // Add dual accent patches
  fillRect(img, 14, 14, 8, 8, [217, 30, 54, 255]); // crimson
  fillRect(img, 42, 14, 8, 8, [242, 180, 65, 255]); // amber
  // Add green-spilled AA pixel next to edge
  const edgeIdx = (12 * 64 + 11) * 4;
  img.data[edgeIdx] = 10;
  img.data[edgeIdx + 1] = 110;
  img.data[edgeIdx + 2] = 40;

  const { image, meta } = applyChromaMatte(img);
  assert.equal(image.data[3], 0, 'outer green corner must be transparent');
  assert.equal(image.data[(30 * 64 + 30) * 4 + 3], 0, 'enclosed green hole must be transparent');
  assert.equal(image.data[(16 * 64 + 16) * 4 + 3], 255, 'crimson patch stays opaque');
  assert.equal(image.data[(16 * 64 + 44) * 4 + 3], 255, 'amber patch stays opaque');
  assert.ok(meta.residualSpillPct === 0, `expected 0% spill, got ${meta.residualSpillPct}`);
  assert.ok(meta.edgeDilatedPixels > 0);

  // Check dilated neighbor RGB is no longer pure bright green
  const adj = (11 * 64 + 16) * 4;
  assert.equal(image.data[adj + 3], 0);
  assert.ok(image.data[adj + 1] < 100, 'dilated transparent edge RGB must not retain green screen');
});

test('flood matte preserves enclosed matching interior region', () => {
  const img = createImage(32, 32, [0, 200, 80, 255]);
  fillRect(img, 6, 6, 20, 20, [20, 20, 20, 255]);
  fillRect(img, 12, 12, 8, 8, [0, 200, 80, 255]); // enclosed same color
  const { image } = applyFloodMatte(img);
  assert.equal(image.data[3], 0, 'outer border removed');
  assert.equal(image.data[(15 * 32 + 15) * 4 + 3], 255, 'enclosed area preserved by flood fill');
});

test('ai matte fails cleanly with actionable error when venv is absent', () => {
  const img = createImage(4, 4, [0, 0, 0, 255]);
  const absentDir = path.join(os.tmpdir(), `pilot2d-no-venv-${process.pid}-${Date.now()}`);
  const prev = process.env.PILOT2D_MATTING_VENV_DIR;
  process.env.PILOT2D_MATTING_VENV_DIR = absentDir;
  try {
    assert.equal(getMattingVenvDir(), absentDir);
    assert.throws(
      () => applyMatte(img, 'ai', { inputFilePath: 'x.png', tempOutPath: '/tmp/unused.png' }),
      /pilot2d setup matting/i,
    );
  } finally {
    if (prev === undefined) delete process.env.PILOT2D_MATTING_VENV_DIR;
    else process.env.PILOT2D_MATTING_VENV_DIR = prev;
  }
});

test('palette calibration preserves multiple accents and neutralizes unauthorized hues', () => {
  const img = createImage(30, 10, [100, 100, 100, 255]);
  fillRect(img, 0, 0, 10, 10, [217, 30, 54, 255]); // crimson accent
  fillRect(img, 10, 0, 10, 10, [242, 180, 65, 255]); // amber accent
  fillRect(img, 20, 0, 10, 10, [40, 120, 230, 255]); // unauthorized blue

  const { image, meta } = applyPaletteCalibration(img, DEMO_ART_BIBLE);
  assert.ok(meta.accents.every((a) => a.pixels > 0), 'both accents preserved');
  assert.ok(meta.neutralizedPixels >= 100, 'unauthorized blue pixels neutralized');
  const bluePx = (5 * 30 + 25) * 4;
  const spread = Math.max(image.data[bluePx], image.data[bluePx + 1], image.data[bluePx + 2]) -
    Math.min(image.data[bluePx], image.data[bluePx + 1], image.data[bluePx + 2]);
  assert.ok(spread < 25, `expected blue to be desaturated, got RGB spread ${spread}`);

  // harmonize & quantize smoke tests
  const h = applyPaletteCalibration(img, { ...DEMO_ART_BIBLE, colorMode: 'harmonize' });
  assert.equal(h.meta.mode, 'harmonize');
  const q = applyPaletteCalibration(img, { ...DEMO_ART_BIBLE, colorMode: 'quantize' }, { dither: true });
  assert.equal(q.meta.mode, 'quantize');
});

test('normal map respects opengl vs directx Y-convention and keeps outside neutral', () => {
  const img = createImage(32, 32, [0, 0, 0, 0]);
  fillRect(img, 8, 8, 16, 16, [200, 200, 200, 255]);
  const gl = generateNormalMap(img, { convention: 'opengl', sdfBevelPx: 4, microReliefWeight: 0.2 });
  const dx = generateNormalMap(img, { convention: 'directx', sdfBevelPx: 4, microReliefWeight: 0.2 });

  // Outside alpha stays neutral (128, 128, 255, 255)
  assert.deepEqual([gl.image.data[0], gl.image.data[1], gl.image.data[2], gl.image.data[3]], [128, 128, 255, 255]);

  // Top edge inside square: OpenGL +Y > 128, DirectX -Y < 128
  const topIdx = (9 * 32 + 16) * 4;
  assert.ok(gl.image.data[topIdx + 1] > 128, `expected OpenGL top G > 128, got ${gl.image.data[topIdx + 1]}`);
  assert.ok(dx.image.data[topIdx + 1] < 128, `expected DirectX top G < 128, got ${dx.image.data[topIdx + 1]}`);
});

test('Godot CanvasTexture .tres uses clean res:// paths and rejects traversal', () => {
  const tres = formatCanvasTextureTres({
    diffuseResPath: 'res://assets/sprites/coin.png',
    normalResPath: 'res://assets/sprites/coin_n.png',
  });
  assert.match(tres, /type="CanvasTexture"/);
  assert.match(tres, /res:\/\/assets\/sprites\/coin\.png/);
  assert.match(tres, /res:\/\/assets\/sprites\/coin_n\.png/);
  assert.doesNotMatch(tres, /\/Users\//);
  assert.throws(
    () => formatCanvasTextureTres({ diffuseResPath: 'res://../secret.png', normalResPath: 'res://n.png' }),
    /Unsafe Godot resource path/i,
  );
});
