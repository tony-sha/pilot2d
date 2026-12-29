import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createImage,
  decodePng,
  encodePng,
  fillRect,
} from '../src/imaging/png.mjs';
import { runPortraitLock } from '../src/asset/portrait-lock.mjs';
import { deriveDefaultAppIdFromSlug } from '../src/export/godot4-export.mjs';
import { validateAppId } from '../src/schema/export.mjs';
import { runShowcase } from '../examples/combat-motion-showcase/run-showcase.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliSub(args) {
  const env = { ...process.env };
  delete env.PILOT2D_ALLOW_LOCAL_GUI;
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    };
  }
}

test('G1.1: portrait-lock-zoom-400.png clips cyan ROI overlay strictly inside tile interiors on edge-touching and oversized ROIs', () => {
  const tmp = makeTempDir('pilot2d-preopen-plock-');
  try {
    const baseImg = createImage(128, 128, [0, 0, 0, 0]);
    fillRect(baseImg, 16, 16, 96, 104, [44, 52, 68, 255]);
    fillRect(baseImg, 0, 0, 28, 28, [220, 198, 180, 255]); // corner feature touching x=0,y=0
    fillRect(baseImg, 100, 100, 28, 28, [220, 198, 180, 255]); // corner feature touching bottom-right

    const varImg = { width: 128, height: 128, data: new Uint8Array(baseImg.data) };
    // Change a pixel inside top-left ROI and inside oversized ROI
    fillRect(varImg, 4, 4, 12, 12, [245, 224, 190, 255]);
    fillRect(varImg, 104, 104, 12, 12, [245, 224, 190, 255]);

    const basePath = path.join(tmp, 'base.png');
    const varPath = path.join(tmp, 'variant.png');
    fs.writeFileSync(basePath, encodePng(baseImg));
    fs.writeFileSync(varPath, encodePng(varImg));

    const cases = [
      { name: 'top-left-edge', roi: '0,0,40,40' },
      { name: 'bottom-right-edge', roi: '88,88,40,40' },
      { name: 'oversized-touching-border', roi: '0,0,96,96' },
    ];

    for (const tc of cases) {
      const outDir = path.join(tmp, tc.name);
      const res = runPortraitLock({
        basePath,
        variantPaths: [varPath],
        outDir,
        mode: 'patch',
        faceRoi: tc.roi,
        feather: 0,
      });
      assert.equal(res.exitCode, 0, `${tc.name} failed`);
      const sheet = decodePng(fs.readFileSync(path.join(outDir, 'portrait-lock-zoom-400.png')));

      // Reconstruct exact adaptive tile rectangles from V3 composePortraitZoomSheet layout
      const [, , rw, rh] = res.report.faceRoi;
      const maxRoiDim = Math.max(rw, rh);
      const scale = maxRoiDim <= 64 ? 4 : maxRoiDim <= 88 ? 3 : maxRoiDim <= 128 ? 2 : 1;
      const pad = 12;
      const headerH = 44;
      const labelH = 26;
      const cropW = Math.min(256, Math.min(128, rw + 16));
      const cropH = Math.min(256, Math.min(128, rh + 16));
      if (tc.name === 'oversized-touching-border') {
        assert.equal(scale, 2, '96x96 ROI should render at 2x integer nearest scale');
        assert.ok(cropW >= rw && cropH >= rh, `96x96 ROI must not clip (crop=${cropW}x${cropH})`);
      }
      const cellW = cropW * scale;
      const cellH = cropH * scale;
      const tileY = headerH + pad + labelH;
      const tiles = [0, 1, 2].map((i) => ({
        x0: pad + i * (cellW + pad),
        y0: tileY,
        x1: pad + i * (cellW + pad) + cellW - 1,
        y1: tileY + cellH - 1,
      }));

      let overflowCount = 0;
      for (let y = 0; y < sheet.height; y += 1) {
        for (let x = 0; x < sheet.width; x += 1) {
          const i = (y * sheet.width + x) * 4;
          const r = sheet.data[i];
          const g = sheet.data[i + 1];
          const b = sheet.data[i + 2];
          if (r === 80 && g === 220 && b === 255) {
            const insideTile = tiles.some((t) => x >= t.x0 && x <= t.x1 && y >= t.y0 && y <= t.y1);
            if (!insideTile) {
              overflowCount += 1;
            }
          }
        }
      }
      assert.equal(overflowCount, 0, `${tc.name}: expected 0 cyan pixels outside tile interiors, found ${overflowCount}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('G1.2: export default --app-id uses Apple-safe hyphenated reverse-DNS without underscores', () => {
  assert.equal(deriveDefaultAppIdFromSlug('look-here'), 'com.pilot2d.look-here');
  assert.equal(deriveDefaultAppIdFromSlug('my_2d_game'), 'com.pilot2d.my-2d-game');
  assert.equal(deriveDefaultAppIdFromSlug('123-demo'), 'com.pilot2d.app-123-demo');
  assert.equal(deriveDefaultAppIdFromSlug(''), 'com.pilot2d.app');
  assert.equal(deriveDefaultAppIdFromSlug('a___b--c!'), 'com.pilot2d.a-b-c');
  assert.equal(deriveDefaultAppIdFromSlug('a'.repeat(50)), `com.pilot2d.${'a'.repeat(32)}`);

  for (const id of [
    'com.pilot2d.look-here',
    'com.pilot2d.my-2d-game',
    'com.pilot2d.app-123-demo',
    'com.pilot2d.app',
  ]) {
    assert.equal(validateAppId(id), id);
    assert.equal(id.includes('_'), false);
  }

  // Real CLI dry-run check with --slug look-here and NO --app-id
  const tmp = makeTempDir('pilot2d-preopen-export-');
  try {
    const projDir = path.join(tmp, 'look-here-proj');
    const initRes = runCliSub(['init', projDir, '--template', 'godot4-2d', '--force', '--json']);
    assert.equal(initRes.status, 0, initRes.stderr);

    const expRes = runCliSub([
      'export',
      '--project', projDir,
      '--targets', 'web',
      '--slug', 'look-here',
      '--dry-run',
      '--json',
    ]);
    assert.equal(expRes.status, 0, expRes.stderr || expRes.stdout);
    const parsed = JSON.parse(expRes.stdout);
    assert.equal(parsed.appId, 'com.pilot2d.look-here');
    assert.equal(parsed.appId.includes('_'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('G1.3: package.json ships templates and examples with zero runtime deps', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.ok(pkg.files.includes('bin/'));
  assert.ok(pkg.files.includes('src/'));
  assert.ok(pkg.files.includes('templates/'));
  assert.ok(pkg.files.includes('examples/'));
  assert.ok(pkg.files.includes('README.md'));
  assert.ok(pkg.files.includes('LICENSE'));
});

test('G2: MIT combat motion showcase runs end-to-end offline with >= 3x drift reduction for both characters', () => {
  const tmp = makeTempDir('pilot2d-preopen-showcase-');
  try {
    const metrics = runShowcase({ outDir: tmp, secondCharacter: true, useVm: false });
    assert.equal(metrics.license, 'MIT');
    assert.equal(metrics.mattePrep.auditOk, true);
    assert.ok(metrics.mattePrep.haloPct <= 2.5, `haloPct=${metrics.mattePrep.haloPct}`);
    assert.ok(metrics.heroA.driftReductionRatio >= 3, `Hero A drift ratio=${metrics.heroA.driftReductionRatio}`);
    assert.equal(metrics.heroA.indicesRemapped, true);
    assert.equal(metrics.heroA.aestheticAuditOk, true);
    assert.ok(metrics.heroB, 'expected heroB metrics when secondCharacter=true');
    assert.ok(metrics.heroB.driftReductionRatio >= 3, `Hero B drift ratio=${metrics.heroB.driftReductionRatio}`);
    assert.equal(metrics.godotPreflight.ok, true);
    assert.equal(metrics.godotPreflight.localGuiGodotSpawned, false);
    assert.ok(
      metrics.godotPreflight.checkedScripts >= 1 || metrics.godotPreflight.skipped === true,
      `expected checkedScripts >= 1 or skipped === true, got ${JSON.stringify(metrics.godotPreflight)}`,
    );
    assert.equal(typeof metrics.timings.spriteGenMs, 'number');
    assert.equal(typeof metrics.timings.pilot2dBuildMs, 'number');
    assert.equal(typeof metrics.timings.godotPreflightMs, 'number');

    const rawMetrics = fs.readFileSync(path.join(tmp, 'showcase-metrics.json'), 'utf8');
    assert.equal(/\/(?:Users|home)\//i.test(rawMetrics), false, 'metrics must not leak host paths');
    assert.equal(fs.existsSync(path.join(tmp, 'before-after-slash-compare.png')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'lancer-before-after-compare.png')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'hero-after', 'hero.tres')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'lancer-after', 'lancer.tres')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
