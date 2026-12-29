import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createImage, decodePng, encodePng } from '../src/imaging/png.mjs';
import { buildPairedAtlas } from '../src/imaging/atlas.mjs';

test('paired MaxRects atlas packs diffuse + normal with identical non-overlapping UVs and extrude', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-atlas-test-'));
  try {
    const inDir = path.join(tmp, 'in');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(inDir, { recursive: true });

    const a = createImage(40, 30, [200, 50, 50, 255]);
    const an = createImage(40, 30, [140, 128, 250, 255]);
    const b = createImage(24, 50, [50, 150, 200, 255]);
    const bn = createImage(24, 50, [120, 160, 240, 255]);

    fs.writeFileSync(path.join(inDir, 'sprite_a.png'), encodePng(a));
    fs.writeFileSync(path.join(inDir, 'sprite_a_n.png'), encodePng(an));
    fs.writeFileSync(path.join(inDir, 'sprite_b.png'), encodePng(b));
    fs.writeFileSync(path.join(inDir, 'sprite_b_n.png'), encodePng(bn));

    const manifest = buildPairedAtlas({ inputDir: inDir, outDir, extrude: 2, format: 'godot' });
    assert.equal(manifest.frames.length, 2);
    assert.equal(manifest.extrude, 2);
    assert.ok(fs.existsSync(path.join(outDir, 'atlas.png')));
    assert.ok(fs.existsSync(path.join(outDir, 'atlas_n.png')));
    assert.ok(fs.existsSync(path.join(outDir, 'sprite_a.tres')));
    assert.ok(fs.existsSync(path.join(outDir, 'sprite_b.tres')));

    const atlasD = decodePng(fs.readFileSync(path.join(outDir, 'atlas.png')));
    const atlasN = decodePng(fs.readFileSync(path.join(outDir, 'atlas_n.png')));
    assert.equal(atlasD.width, atlasN.width);
    assert.equal(atlasD.height, atlasN.height);

    // Check zero overlap between packed rects
    const [f1, f2] = manifest.frames;
    const overlap =
      f1.packedRect.x < f2.packedRect.x + f2.packedRect.w &&
      f1.packedRect.x + f1.packedRect.w > f2.packedRect.x &&
      f1.packedRect.y < f2.packedRect.y + f2.packedRect.h &&
      f1.packedRect.y + f1.packedRect.h > f2.packedRect.y;
    assert.equal(overlap, false, 'atlas packed rects must not overlap');

    // Verify 2px extruded border copies edge color of sprite_a
    const fa = manifest.frames.find((f) => f.id === 'sprite_a');
    const exIdx = ((fa.rect.y - 2) * atlasD.width + (fa.rect.x - 2)) * 4;
    assert.deepEqual([atlasD.data[exIdx], atlasD.data[exIdx + 1], atlasD.data[exIdx + 2]], [200, 50, 50]);
    const exNIdx = ((fa.rect.y - 2) * atlasN.width + (fa.rect.x - 2)) * 4;
    assert.deepEqual([atlasN.data[exNIdx], atlasN.data[exNIdx + 1], atlasN.data[exNIdx + 2]], [140, 128, 250]);

    // Ensure zero host paths inside manifest or .tres
    const rawManifest = fs.readFileSync(path.join(outDir, 'atlas-manifest.json'), 'utf8');
    const rawTres = fs.readFileSync(path.join(outDir, 'sprite_a.tres'), 'utf8');
    assert.doesNotMatch(rawManifest, /\/Users\//);
    assert.doesNotMatch(rawTres, /\/Users\//);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
