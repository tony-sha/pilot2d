import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import {
  createImage,
  decodePng,
  encodePng,
  fillRect,
  setPixel,
} from '../src/imaging/png.mjs';
import {
  applyChromaMatte,
  applyFloodMatte,
  normalizeKeyColorHex,
} from '../src/imaging/matte.mjs';
import { parseFaceRoi, runPortraitLock } from '../src/asset/portrait-lock.mjs';
import { validatePortraitLockReport } from '../src/schema/portrait-lock.mjs';
import { runAestheticAudit } from '../src/lint/aesthetic-audit.mjs';
import { validateAestheticAuditReport } from '../src/schema/aesthetic-audit.mjs';
import {
  buildBrandedWebShellHtml,
  exportGodot4Project,
} from '../src/export/godot4-export.mjs';
import {
  buildOpaqueOriginSandboxShimJs,
  bundleSingleHtml,
  injectPersistentPathsGuard,
  injectSandboxShimIntoWebExport,
} from '../src/export/single-html.mjs';
import {
  runWebSmoke,
  SANDBOX_HOST_ROUTE,
  startStaticWebServer,
} from '../src/export/web-smoke.mjs';
import { scaffoldProject } from '../src/init/scaffold.mjs';

const CLI = path.resolve('bin/pilot2d.mjs');
const ART_BIBLE = path.resolve('examples/stylized-noir-demo/art-bible.json');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliSub(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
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

function blendRgb(fg, bg, alpha) {
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function drawAntialiasedDisc(img, cx, cy, radius, fillRgb, bgRgb, aaWidth = 1.6) {
  for (let y = 0; y < img.height; y += 1) {
    for (let x = 0; x < img.width; x += 1) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (dist <= radius - aaWidth * 0.5) {
        setPixel(img, x, y, fillRgb[0], fillRgb[1], fillRgb[2], 255);
      } else if (dist < radius + aaWidth * 0.5) {
        const cov = 1 - (dist - (radius - aaWidth * 0.5)) / aaWidth;
        const [r, g, b] = blendRgb(fillRgb, bgRgb, Math.max(0, Math.min(1, cov)));
        setPixel(img, x, y, r, g, b, 255);
      }
    }
  }
}

// =============================================================================
// E1 — Arbitrary Key-Color Soft Anti-Aliased Matting & De-Halo Spill Suppression
// =============================================================================

test('E1a: flood matte on #FFFFFF preserves enclosed white bowtie, smooth AA edges, low halo', () => {
  const bg = [255, 255, 255];
  const outline = [24, 26, 30];
  const img = createImage(96, 96, [...bg, 255]);
  drawAntialiasedDisc(img, 48, 48, 30, outline, bg, 1.8);
  // Enclosed pure-white bowtie inside dark outline
  fillRect(img, 36, 44, 24, 8, [255, 255, 255, 255]);

  const { image, meta } = applyFloodMatte(img, { keyColor: '#FFFFFF', feather: 18 });
  assert.equal(image.data[3], 0, 'outer white corner must be transparent');
  assert.equal(image.data[(48 * 96 + 48) * 4 + 3], 255, 'enclosed white bowtie stays opaque');
  assert.ok(meta.semiTransparentEdgePixels > 0, 'must preserve smooth AA edge pixels');
  assert.ok(meta.residualHaloPct < 1.0, `expected residualHaloPct < 1%, got ${meta.residualHaloPct}`);
  assert.equal(meta.keyColorHex, '#FFFFFF');
});

test('E1b: flood matte on muted sage-green #8FA69A preserves white veil with zero green fringe', () => {
  const bg = [143, 166, 154]; // #8FA69A
  const veil = [250, 250, 246];
  const outline = [28, 32, 34];
  const img = createImage(96, 96, [...bg, 255]);
  drawAntialiasedDisc(img, 48, 48, 32, outline, bg, 1.8);
  drawAntialiasedDisc(img, 48, 46, 20, veil, outline, 1.4);

  const resExplicit = applyFloodMatte(img, { keyColor: '#8FA69A', feather: 18 });
  assert.equal(resExplicit.image.data[3], 0, 'outer sage corner must be transparent');
  assert.equal(resExplicit.image.data[(46 * 96 + 48) * 4 + 3], 255, 'white veil must stay opaque');
  assert.ok(resExplicit.meta.semiTransparentEdgePixels > 0, 'expected AA edge pixels');
  assert.equal(resExplicit.meta.residualSpillPct, 0, 'expected 0% green spill');
  assert.ok(resExplicit.meta.residualHaloPct < 1.0, `expected halo < 1%, got ${resExplicit.meta.residualHaloPct}`);

  // Auto-detect should also pick #8FA69A cleanly
  const resAuto = applyFloodMatte(img, { keyColor: 'auto', feather: 18 });
  assert.equal(resAuto.image.data[3], 0);
  assert.equal(resAuto.image.data[(46 * 96 + 48) * 4 + 3], 255);
  assert.ok(resAuto.meta.semiTransparentEdgePixels > 0);
});

test('E1c: chroma matte on hollow #FF00FF viewfinder removes outer + inner cutout with 0% spill', () => {
  const bg = [255, 0, 255]; // #FF00FF
  const brass = [196, 152, 74];
  const img = createImage(96, 96, [...bg, 255]);
  // Outer brass camera frame with anti-aliased bevel edge
  for (let y = 14; y < 82; y += 1) {
    for (let x = 14; x < 82; x += 1) {
      const distOut = Math.min(x - 14, 81 - x, y - 14, 81 - y);
      if (distOut === 0) {
        const [r, g, b] = blendRgb(brass, bg, 0.52);
        setPixel(img, x, y, r, g, b, 255);
      } else {
        setPixel(img, x, y, brass[0], brass[1], brass[2], 255);
      }
    }
  }
  // Hollow enclosed #FF00FF viewfinder window with anti-aliased inner rim
  for (let y = 30; y < 66; y += 1) {
    for (let x = 30; x < 66; x += 1) {
      const distIn = Math.min(x - 30, 65 - x, y - 30, 65 - y);
      if (distIn === 0) {
        const [r, g, b] = blendRgb(brass, bg, 0.48);
        setPixel(img, x, y, r, g, b, 255);
      } else {
        setPixel(img, x, y, bg[0], bg[1], bg[2], 255);
      }
    }
  }

  const { image, meta } = applyChromaMatte(img, { keyColor: '#FF00FF', feather: 18 });
  assert.equal(image.data[3], 0, 'outer magenta corner must be transparent');
  assert.equal(image.data[(48 * 96 + 48) * 4 + 3], 0, 'inner hollow viewfinder must be transparent');
  assert.equal(image.data[(22 * 96 + 48) * 4 + 3], 255, 'brass frame must stay opaque');
  assert.equal(meta.residualSpillPct, 0, `expected 0% magenta spill, got ${meta.residualSpillPct}`);
  assert.ok(meta.semiTransparentEdgePixels > 0, 'must keep smooth AA pixels on outer/inner rims');
  assert.equal(meta.keyColorHex, '#FF00FF');
});

test('E1d: asset prep CLI validates --key-color and --feather and returns new metrics', () => {
  const tmp = makeTempDir('pilot2d-p5a-e1-');
  try {
    const src = path.join(tmp, 'sage_orb.png');
    const outDir = path.join(tmp, 'out');
    const bg = [143, 166, 154];
    const img = createImage(64, 64, [...bg, 255]);
    drawAntialiasedDisc(img, 32, 32, 20, [30, 30, 34], bg, 1.8);
    drawAntialiasedDisc(img, 32, 32, 12, [245, 245, 242], [30, 30, 34], 1.2);
    fs.writeFileSync(src, encodePng(img));

    const badColor = runCliSub(['asset', 'prep', src, '--art-bible', ART_BIBLE, '--out', outDir, '--key-color', 'not-a-color']);
    assert.equal(badColor.status, 2);

    const badFeather = runCliSub(['asset', 'prep', src, '--art-bible', ART_BIBLE, '--out', outDir, '--feather', '200']);
    assert.equal(badFeather.status, 2);

    const okRes = runCliSub([
      'asset', 'prep', src, '--art-bible', ART_BIBLE, '--out', outDir,
      '--matte', 'flood', '--key-color', '8fa69a', '--feather', '18', '--json',
    ]);
    assert.equal(okRes.status, 0, okRes.stderr);
    const parsed = JSON.parse(okRes.stdout);
    assert.equal(parsed.matte.keyColorHex, '#8FA69A');
    assert.ok(parsed.matte.semiTransparentEdgePixels > 0);
    assert.ok(parsed.matte.residualHaloPct < 1.0);
    assert.equal(normalizeKeyColorHex('aabbcc'), '#AABBCC');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// E2 — Multi-Variant Character Portrait Normalization & Pixel-Lock
// =============================================================================

function makePortraitSprite(w, h, eyeShiftX = 0, outsideNoise = false, tallHat = false) {
  const img = createImage(w, h, [0, 0, 0, 0]);
  const cx = Math.floor(w / 2);
  const footY = h - 6;
  // Torso / shoulders
  fillRect(img, cx - 24, footY - 46, 48, 46, [44, 48, 56, 255]);
  // Coat collar
  fillRect(img, cx - 10, footY - 46, 20, 12, [216, 212, 200, 255]);
  // Head
  fillRect(img, cx - 16, footY - 78, 32, 32, [230, 204, 184, 255]);
  // Tall hat if requested (extends upward without squashing body)
  if (tallHat) {
    fillRect(img, cx - 20, footY - 86, 40, 8, [30, 30, 36, 255]);
    fillRect(img, cx - 12, footY - 106, 24, 20, [30, 30, 36, 255]);
  }
  // Eyes inside upper head ROI
  fillRect(img, cx - 9 + eyeShiftX, footY - 64, 5, 5, [22, 24, 30, 255]);
  fillRect(img, cx + 4 + eyeShiftX, footY - 64, 5, 5, [22, 24, 30, 255]);
  if (outsideNoise) {
    // Unauthorized edit on shoulder outside face ROI
    fillRect(img, cx - 22, footY - 24, 10, 10, [255, 40, 40, 255]);
  }
  return img;
}

test('E2: portrait-lock patch guarantees maxOutsideDelta=0, eye-line alignment, verify catches drift, rejects symlinks/bad ROI', () => {
  const tmp = makeTempDir('pilot2d-p5a-e2-');
  const outside = makeTempDir('pilot2d-p5a-e2-ext-');
  try {
    const basePath = path.join(tmp, 'center.png');
    const leftPath = path.join(tmp, 'look_left.png');
    const rightPath = path.join(tmp, 'look_right.png');
    const outDir = path.join(tmp, 'patched');
    const verifyOkDir = path.join(tmp, 'verify-ok');
    const verifyBadDir = path.join(tmp, 'verify-bad');

    fs.writeFileSync(basePath, encodePng(makePortraitSprite(96, 128, 0, false, true)));
    fs.writeFileSync(leftPath, encodePng(makePortraitSprite(96, 128, -3, true, true))); // has outside noise!
    fs.writeFileSync(rightPath, encodePng(makePortraitSprite(96, 128, 3, true, true)));

    // Normalized ROI 0..1 ratio test
    const normRoi = parseFaceRoi('0.25,0.20,0.50,0.35', 120, 140);
    assert.deepEqual(normRoi, [30, 28, 60, 49]);
    assert.throws(() => parseFaceRoi('0.8,0.8,0.5,0.5', 100, 100), (err) => err.exitCode === 2);
    assert.throws(() => parseFaceRoi('-1,0,10,10', 100, 100), (err) => err.exitCode === 2);

    // Patch mode with explicit --canvas and --eye-line-y fraction + normalized --face-roi
    const patchRes = runCliSub([
      'asset', 'portrait-lock',
      '--base', basePath,
      '--variants', `${leftPath},${rightPath}`,
      '--out', outDir,
      '--mode', 'patch',
      '--canvas', '128x140',
      '--eye-line-y', '0.35',
      '--face-roi', '0.32,0.28,0.36,0.28',
      '--feather', '3',
      '--json',
    ]);
    assert.equal(patchRes.status, 0, patchRes.stderr);
    const patchReport = JSON.parse(patchRes.stdout);
    assert.equal(validatePortraitLockReport(patchReport).ok, true);
    assert.equal(JSON.stringify(patchReport).includes('/Users/'), false);
    assert.deepEqual(patchReport.canvas, [128, 140]);
    assert.equal(patchReport.eyeLineY, 49);
    assert.equal(patchReport.faceRoiSource, 'explicit');
    for (const v of patchReport.variants) {
      assert.equal(v.maxOutsideDelta, 0);
      assert.equal(v.outsideChangedPixels, 0);
      assert.equal(v.silhouetteDriftPx, 0);
      assert.ok(v.insideChangedPct > 0);
    }
    assert.ok(fs.existsSync(path.join(outDir, 'portrait-lock-zoom-400.png')));
    assert.ok(fs.existsSync(path.join(outDir, 'portrait-lock-report.json')));

    // Validate report via CLI
    const valRes = runCliSub(['validate', 'portrait-lock-report', path.join(outDir, 'portrait-lock-report.json')]);
    assert.equal(valRes.status, 0, valRes.stderr);

    // Verify mode passes cleanly on patched outputs
    const verifyOkRes = runCliSub([
      'asset', 'portrait-lock',
      '--base', path.join(outDir, 'center.png'),
      '--variants', `${path.join(outDir, 'look_left.png')},${path.join(outDir, 'look_right.png')}`,
      '--out', verifyOkDir,
      '--mode', 'verify',
      '--face-roi', patchReport.faceRoi.join(','),
      '--json',
    ]);
    assert.equal(verifyOkRes.status, 0, verifyOkRes.stderr);

    // Verify mode fails exit 1 on unpatched noisy variant
    const verifyBadRes = runCliSub([
      'asset', 'portrait-lock',
      '--base', basePath,
      '--variants', leftPath,
      '--out', verifyBadDir,
      '--mode', 'verify',
      '--face-roi', '30,36,36,36',
      '--json',
    ]);
    assert.equal(verifyBadRes.status, 1);
    const badReport = JSON.parse(verifyBadRes.stdout);
    assert.equal(badReport.ok, false);
    assert.ok(badReport.findings.some((f) => f.code === 'PORTRAIT_OUTSIDE_ROI_DRIFT'));

    // Auto ROI fallback works when --face-roi is omitted
    const autoRes = runPortraitLock({
      basePath,
      variantPaths: [leftPath],
      outDir: path.join(tmp, 'auto-out'),
      noZoom: true,
    });
    assert.equal(autoRes.exitCode, 0);
    assert.equal(autoRes.report.faceRoiSource, 'auto');
    assert.equal(autoRes.report.variants[0].maxOutsideDelta, 0);

    // Symlink containment rejected exit 2
    const extPng = path.join(outside, 'secret.png');
    fs.writeFileSync(extPng, encodePng(makePortraitSprite(32, 32)));
    const linkPng = path.join(tmp, 'sym.png');
    fs.symlinkSync(extPng, linkPng);
    const symRes = runCliSub([
      'asset', 'portrait-lock',
      '--base', linkPng,
      '--variants', leftPath,
      '--out', path.join(tmp, 'sym-out'),
    ]);
    assert.equal(symRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// =============================================================================
// E3 — Pixel-Level Anti-Ugly Audit & 400% Zoom Sheet
// =============================================================================

test('E3: aesthetic audit catches all 5 defect types, passes clean assets, respects --pixel-art and symlinks', () => {
  const tmp = makeTempDir('pilot2d-p5a-e3-');
  const outside = makeTempDir('pilot2d-p5a-e3-ext-');
  try {
    // Build defective project
    const badProj = path.join(tmp, 'bad-proj');
    const shotsDir = path.join(tmp, 'bad-shots');
    const badOut = path.join(tmp, 'bad-out');
    fs.mkdirSync(path.join(badProj, 'sprites'), { recursive: true });
    fs.mkdirSync(path.join(badProj, 'backgrounds'), { recursive: true });
    fs.mkdirSync(shotsDir, { recursive: true });

    // 1. Sticker halo + 1-bit aliased sprite (64x64 transparent cutout with white rim and 0 semi-transparent pixels)
    const haloSprite = createImage(64, 64, [0, 0, 0, 0]);
    fillRect(haloSprite, 14, 14, 36, 36, [252, 252, 252, 255]); // white halo outer rim
    fillRect(haloSprite, 17, 17, 30, 30, [32, 34, 38, 255]); // dark interior
    fs.writeFileSync(path.join(badProj, 'sprites', 'bad_prop.png'), encodePng(haloSprite));

    // 2. Dead normal map (no Light2D/void light() in project)
    fs.writeFileSync(path.join(badProj, 'sprites', 'bad_prop_n.png'), encodePng(createImage(32, 32, [128, 128, 255, 255])));
    fs.writeFileSync(path.join(badProj, 'main.tscn'), '[gd_scene format=3]\n[node name="Root" type="Node2D"]\n', 'utf8');

    // 3. Horizontal seam jump background
    const seamBg = createImage(64, 64, [30, 40, 50, 255]);
    fillRect(seamBg, 0, 0, 32, 64, [20, 25, 30, 255]);
    fillRect(seamBg, 32, 0, 32, 64, [210, 190, 170, 255]);
    fs.writeFileSync(path.join(badProj, 'backgrounds', 'hallway_bg.png'), encodePng(seamBg));

    // 4. Screenshot with dead-black top void
    const voidShot = createImage(128, 96, [120, 110, 100, 255]);
    fillRect(voidShot, 0, 0, 128, 28, [4, 4, 6, 255]);
    fs.writeFileSync(path.join(shotsDir, 'frame_01.png'), encodePng(voidShot));

    const badRes = runCliSub([
      'aesthetic', 'audit',
      '--project', badProj,
      '--screenshots', shotsDir,
      '--backgrounds-dir', 'backgrounds',
      '--out', badOut,
      '--json',
    ]);
    assert.equal(badRes.status, 1);
    const badReport = JSON.parse(badRes.stdout);
    assert.equal(validateAestheticAuditReport(badReport).ok, true);
    assert.equal(JSON.stringify(badReport).includes('/Users/'), false);
    const codes = new Set(badReport.findings.map((f) => f.code));
    assert.ok(codes.has('AESTHETIC_STICKER_HALO'), 'expected AESTHETIC_STICKER_HALO');
    assert.ok(codes.has('AESTHETIC_DEAD_NORMAL_MAP'), 'expected AESTHETIC_DEAD_NORMAL_MAP');
    assert.ok(codes.has('AESTHETIC_1BIT_ALIASED_CLASH'), 'expected AESTHETIC_1BIT_ALIASED_CLASH');
    assert.ok(codes.has('AESTHETIC_HORIZONTAL_SEAM_JUMP'), 'expected AESTHETIC_HORIZONTAL_SEAM_JUMP');
    assert.ok(codes.has('AESTHETIC_TOP_VOID_RATIO'), 'expected AESTHETIC_TOP_VOID_RATIO');
    assert.ok(fs.existsSync(path.join(badOut, 'aesthetic-zoom-400.png')));
    assert.equal(runCliSub(['validate', 'aesthetic-audit-report', path.join(badOut, 'aesthetic-audit-report.json')]).status, 0);

    // --pixel-art skips AESTHETIC_1BIT_ALIASED_CLASH
    const pixelRes = runAestheticAudit({
      inputPath: path.join(badProj, 'sprites', 'bad_prop.png'),
      pixelArt: true,
    });
    assert.equal(pixelRes.report.findings.some((f) => f.code === 'AESTHETIC_1BIT_ALIASED_CLASH'), false);

    // Build clean project (passes exit 0)
    const cleanProj = path.join(tmp, 'clean-proj');
    const cleanShots = path.join(tmp, 'clean-shots');
    fs.mkdirSync(path.join(cleanProj, 'sprites'), { recursive: true });
    fs.mkdirSync(path.join(cleanProj, 'backgrounds'), { recursive: true });
    fs.mkdirSync(cleanShots, { recursive: true });

    const cleanSprite = createImage(64, 64, [0, 0, 0, 0]);
    for (let y = 12; y < 52; y += 1) {
      for (let x = 12; x < 52; x += 1) {
        const edge = Math.min(x - 12, 51 - x, y - 12, 51 - y);
        const a = edge === 0 ? 132 : 255;
        setPixel(cleanSprite, x, y, 60, 62, 68, a);
      }
    }
    fs.writeFileSync(path.join(cleanProj, 'sprites', 'clean_prop.png'), encodePng(cleanSprite));
    fs.writeFileSync(path.join(cleanProj, 'sprites', 'clean_prop_n.png'), encodePng(createImage(32, 32, [128, 128, 255, 255])));
    fs.writeFileSync(path.join(cleanProj, 'main.tscn'), '[node name="KeyLight" type="PointLight2D"]\n', 'utf8');
    fs.writeFileSync(path.join(cleanProj, 'backgrounds', 'wall_bg.png'), encodePng(createImage(64, 64, [82, 78, 72, 255])));
    fs.writeFileSync(path.join(cleanShots, 'shot.png'), encodePng(createImage(128, 96, [74, 72, 68, 255])));

    const cleanRes = runAestheticAudit({
      projectDir: cleanProj,
      screenshotsDir: cleanShots,
      backgroundsDir: 'backgrounds',
      outDir: path.join(tmp, 'clean-out'),
    });
    assert.equal(cleanRes.exitCode, 0, JSON.stringify(cleanRes.report.findings));
    assert.equal(cleanRes.report.ok, true);

    // Symlink rejected exit 2
    const extPng = path.join(outside, 'ext.png');
    fs.writeFileSync(extPng, encodePng(createImage(16, 16, [80, 80, 80, 255])));
    fs.symlinkSync(extPng, path.join(cleanProj, 'sprites', 'link.png'));
    const symRes = runCliSub(['aesthetic', 'audit', '--project', cleanProj]);
    assert.equal(symRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// =============================================================================
// E4 — Opaque-Origin Sandbox <iframe> Web Export Compatibility
// =============================================================================

test('E4: sandbox iframe shim injected idempotently into standard web & single-html exports, smoke server serves sandbox host', async () => {
  const tmp = makeTempDir('pilot2d-p5a-e4-');
  try {
    const shell = buildBrandedWebShellHtml({ theme: 'noir', title: 'Sandbox Demo' });
    assert.match(shell, /GODOT_CONFIG\.persistentPaths\s*=\s*\[\]/);

    const webDir = path.join(tmp, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    const fakeIndexHtml = `<!doctype html><html><body><script src="index.js"></script><script>const GODOT_CONFIG = {"persistentPaths":["/userfs"]};</script></body></html>`;
    const fakeWorklet = Buffer.from('class W extends AudioWorkletProcessor { process() { return true; } } registerProcessor("w", W);', 'utf8');
    fs.writeFileSync(path.join(webDir, 'index.html'), fakeIndexHtml, 'utf8');
    fs.writeFileSync(path.join(webDir, 'index.js'), 'console.log("$& $$ safe");', 'utf8');
    fs.writeFileSync(path.join(webDir, 'index.wasm'), Buffer.from('\0asm\x01\0\0\0', 'binary'));
    fs.writeFileSync(path.join(webDir, 'index.pck'), Buffer.from('GDPC', 'ascii'));
    fs.writeFileSync(path.join(webDir, 'index.audio.worklet.js'), fakeWorklet);

    const inj1 = injectSandboxShimIntoWebExport({ webDir });
    assert.equal(inj1.injected, true);
    assert.deepEqual(inj1.inlinedWorklets, ['index.audio.worklet.js']);
    const shimmed = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    assert.match(shimmed, /id="pilot2d-sandbox-shim"/);
    assert.match(shimmed, /ensureStorageFallback\('localStorage'\)/);
    assert.match(shimmed, /ensureStorageFallback\('sessionStorage'\)/);
    assert.match(shimmed, /data:application\/javascript;base64,/);
    assert.match(shimmed, /GODOT_CONFIG\.persistentPaths\s*=\s*\[\]/);

    // Idempotent second call
    const inj2 = injectSandboxShimIntoWebExport({ webDir });
    assert.equal(inj2.injected, false);

    // Single HTML bundle preserves sandbox shim + worklets + $&/$$
    const single = bundleSingleHtml({ webDir, slug: 'sandbox-demo' });
    const singleHtml = fs.readFileSync(single.filePath, 'utf8');
    assert.match(singleHtml, /ensureStorageFallback\('localStorage'\)/);
    assert.match(singleHtml, /AudioWorklet\.prototype\.addModule/);
    assert.match(singleHtml, /data:application\/javascript;base64,/);
    assert.match(singleHtml, /\$& \$\$/);

    // Smoke dry-run recognizes --sandbox-iframe
    const dryRes = await runWebSmoke({ webDir, sandboxIframe: true, dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.sandboxIframe, true);

    // Loopback static server serves opaque-origin <iframe sandbox="allow-scripts"> (NO allow-same-origin)
    const srv = await startStaticWebServer({ rootDir: webDir, sandboxIframe: true });
    try {
      const resp = await fetch(`${srv.url.replace(/\/$/, '')}${SANDBOX_HOST_ROUTE}`);
      assert.equal(resp.status, 200);
      const html = await resp.text();
      assert.match(html, /<iframe[^>]*sandbox="allow-scripts"[^>]*src="\/"/i);
      assert.doesNotMatch(html, /allow-same-origin/i);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  'E4-live: real Godot 4.8 WebGL2 export boots inside <iframe sandbox="allow-scripts"> with 0 errors',
  { skip: process.env.PILOT2D_TEST_WEB_SMOKE !== '1' },
  async () => {
    const tmp = makeTempDir('pilot2d-p5a-e4-live-');
    try {
      const projDir = path.join(tmp, 'proj');
      const expDir = path.join(tmp, 'export');
      const smokeDir = path.join(tmp, 'smoke');
      scaffoldProject({ targetDir: projDir, template: 'godot4-2d', resolution: '1280x720' });

      const expRes = exportGodot4Project({
        projectDir: projDir,
        targets: 'web',
        outDir: expDir,
        mode: 'release',
        slug: 'p5a-sandbox',
        webTheme: 'noir',
        singleHtml: true,
      });
      assert.equal(expRes.ok, true, JSON.stringify(expRes.targets));

      const smokeRes = await runWebSmoke({
        webDir: path.join(expDir, 'web'),
        outDir: smokeDir,
        sandboxIframe: true,
        timeoutMs: 45_000,
        settleMs: 2_000,
      });
      assert.equal(smokeRes.sandboxIframe, true);
      assert.equal(smokeRes.canvasFound, true, 'expected canvas inside sandboxed iframe');
      assert.ok(smokeRes.webglDrawCalls > 0, `expected webglDrawCalls > 0, got ${smokeRes.webglDrawCalls}`);
      assert.equal(smokeRes.loadingOverlayHidden, true, 'expected loading overlay hidden');
      assert.equal(smokeRes.nonBlank, true, 'expected non-blank WebGL2 frame');
      assert.deepEqual(smokeRes.consoleErrors, [], `console errors: ${smokeRes.consoleErrors.join('; ')}`);
      assert.deepEqual(smokeRes.pageErrors, [], `page errors: ${smokeRes.pageErrors.join('; ')}`);
      assert.deepEqual(smokeRes.webglErrors, [], `webgl errors: ${smokeRes.webglErrors.join('; ')}`);
      assert.deepEqual(smokeRes.httpErrors, [], `http errors: ${JSON.stringify(smokeRes.httpErrors)}`);
      assert.equal(smokeRes.ok, true);

      // P2-1 live verification: single-html bundle embeds sandbox shim and each worklet at most once
      const singlePath = path.join(expDir, 'web', 'p5a-sandbox-single.html');
      const singleContent = fs.readFileSync(singlePath, 'utf8');
      const shimCount = (singleContent.match(/id="pilot2d-sandbox-shim"/g) ?? []).length;
      assert.equal(shimCount, 1, `expected exactly 1 sandbox shim in single-html, got ${shimCount}`);
      const workletFile = path.join(expDir, 'web', 'index.audio.worklet.js');
      if (fs.existsSync(workletFile)) {
        const b64 = `data:application/javascript;base64,${fs.readFileSync(workletFile).toString('base64')}`;
        assert.equal(singleContent.split(b64).length - 1, 1, 'expected audio worklet data URL embedded exactly once');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

// =============================================================================
// Rework #1 Regressions — P1-1..P1-3 & P2-1..P2-3
// =============================================================================

test('P1-1: commented Light2D / void light() still trigger AESTHETIC_DEAD_NORMAL_MAP', () => {
  const tmp = makeTempDir('pilot2d-p5a-p11-');
  try {
    const proj = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(proj, 'sprites'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'sprites', 'lamp_n.png'), encodePng(createImage(32, 32, [128, 128, 255, 255])));

    // Only commented-out lighting references across .gdshader, .gd, and .tscn
    fs.writeFileSync(
      path.join(proj, 'fx.gdshader'),
      'shader_type canvas_item;\n// void light() { COLOR = vec4(1.0); }\n/* void light() {\n  COLOR = vec4(0.5);\n} */\nvoid fragment() { COLOR = vec4(1.0); }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(proj, 'helper.gd'),
      'extends Node2D\n# var l = PointLight2D.new()\nvar note = "# not a comment"\nvar ml = """\n# still inside multiline string\n"""\n# DirectionalLight2D disabled\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(proj, 'main.tscn'),
      '[gd_scene format=3]\n; [node name="L" type="PointLight2D"]\n# Light2D removed\n[node name="Root" type="Node2D"]\n',
      'utf8',
    );

    const failRes = runAestheticAudit({ projectDir: proj });
    assert.equal(failRes.exitCode, 1);
    assert.ok(failRes.report.findings.some((f) => f.code === 'AESTHETIC_DEAD_NORMAL_MAP'));
    assert.equal(failRes.report.summary.lightConsumersFound, 0);

    // Uncommented void light() passes exit 0
    fs.writeFileSync(
      path.join(proj, 'fx.gdshader'),
      'shader_type canvas_item;\nvoid light() { LIGHT = vec4(1.0); }\n',
      'utf8',
    );
    const passShader = runAestheticAudit({ projectDir: proj });
    assert.equal(passShader.exitCode, 0);
    assert.equal(passShader.report.summary.lightConsumersFound, 1);

    // Remove shader light, add active PointLight2D in .tscn -> passes exit 0
    fs.unlinkSync(path.join(proj, 'fx.gdshader'));
    fs.writeFileSync(
      path.join(proj, 'main.tscn'),
      '[gd_scene format=3]\n[node name="Root" type="Node2D"]\n[node name="Lamp" type="PointLight2D" parent="."]\n',
      'utf8',
    );
    const passTscn = runAestheticAudit({ projectDir: proj });
    assert.equal(passTscn.exitCode, 0);
    assert.equal(passTscn.report.summary.lightConsumersFound, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-2: cleanly matted white-veil sprite on #8FA69A passes aesthetic audit (no false halo)', () => {
  const tmp = makeTempDir('pilot2d-p5a-p12-');
  try {
    const bg = [143, 166, 154]; // #8FA69A
    const veil = [250, 249, 245];
    const ink = [26, 28, 34];
    const dress = [36, 40, 48];
    const img = createImage(96, 96, [...bg, 255]);
    // Dark lower dress
    fillRect(img, 24, 52, 48, 38, [...dress, 255]);
    // White veil overlapping dark dress/outline with AA edges against sage-green bg
    drawAntialiasedDisc(img, 48, 38, 28, veil, bg, 1.8);
    drawAntialiasedDisc(img, 48, 40, 14, ink, veil, 1.4);
    drawAntialiasedDisc(img, 48, 40, 11, [230, 204, 184], ink, 1.2);

    const matted = applyFloodMatte(img, { keyColor: '#8FA69A', feather: 18 });
    assert.equal(matted.meta.residualSpillPct, 0);
    assert.ok(matted.meta.residualHaloPct < 1.0, `expected matte residualHaloPct < 1%, got ${matted.meta.residualHaloPct}`);

    const spritePath = path.join(tmp, 'white_veil.png');
    fs.writeFileSync(spritePath, encodePng(matted.image));

    const audit = runAestheticAudit({ inputPath: spritePath });
    assert.equal(audit.exitCode, 0, JSON.stringify(audit.report.findings));
    assert.ok(audit.report.metrics[0].haloPct <= 2.5, `expected haloPct <= 2.5%, got ${audit.report.metrics[0].haloPct}`);

    // Genuine 1-2px white sticker halo around dark square STILL fails loudly
    const sticker = createImage(64, 64, [0, 0, 0, 0]);
    fillRect(sticker, 14, 14, 36, 36, [252, 252, 252, 255]);
    fillRect(sticker, 16, 16, 32, 32, [28, 30, 36, 255]);
    const stickerPath = path.join(tmp, 'sticker_halo.png');
    fs.writeFileSync(stickerPath, encodePng(sticker));
    const badAudit = runAestheticAudit({ inputPath: stickerPath, pixelArt: true });
    assert.equal(badAudit.exitCode, 1);
    assert.ok(badAudit.report.findings.some((f) => f.code === 'AESTHETIC_STICKER_HALO'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-3 & P2-1 & P2-2: brace-depth GODOT_CONFIG guard, single-html dedup, and opaque indexedDB stub', () => {
  // P1-3: embedded "};" inside string and nested object must parse and clear persistentPaths
  const trickyScript = 'const GODOT_CONFIG = {"title":"a};b","nested":{"x":"c};d"},"fileSizes":{"index.pck":123},"persistentPaths":["/user"]};';
  const patched = injectPersistentPathsGuard(`<script>${trickyScript}</script>`);
  const scriptBody = patched.replace(/^<script>/, '').replace(/<\/script>$/, '');
  const ctx = { window: { __pilot2dOpaqueOrigin: true } };
  vm.createContext(ctx);
  new vm.Script(`${scriptBody}\nglobalThis.__cfg = GODOT_CONFIG;`).runInContext(ctx);
  assert.equal(ctx.__cfg.title, 'a};b');
  assert.equal(ctx.__cfg.nested.x, 'c};d');
  assert.deepEqual(Array.from(ctx.__cfg.persistentPaths), []);

  // P2-1: single-html deduplicates pre-existing pilot2d-sandbox-shim and base64 worklet payloads
  const tmp = makeTempDir('pilot2d-p5a-p21-');
  try {
    const webDir = path.join(tmp, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    const fakeWorklet = Buffer.from('class P extends AudioWorkletProcessor { process() { return true; } } registerProcessor("p", P);', 'utf8');
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      `<!doctype html><html><body><script src="index.js"></script><script>${trickyScript}</script></body></html>`,
      'utf8',
    );
    fs.writeFileSync(path.join(webDir, 'index.js'), 'window.__ok = "$& $$";', 'utf8');
    fs.writeFileSync(path.join(webDir, 'index.wasm'), Buffer.from('\0asm\x01\0\0\0', 'binary'));
    fs.writeFileSync(path.join(webDir, 'index.pck'), Buffer.from('GDPC', 'ascii'));
    fs.writeFileSync(path.join(webDir, 'index.audio.worklet.js'), fakeWorklet);

    injectSandboxShimIntoWebExport({ webDir });
    const bundled = bundleSingleHtml({ webDir, slug: 'dedup-demo' });
    const html = fs.readFileSync(bundled.filePath, 'utf8');
    assert.equal((html.match(/id="pilot2d-sandbox-shim"/g) ?? []).length, 1);
    const b64 = `data:application/javascript;base64,${fakeWorklet.toString('base64')}`;
    assert.equal(html.split(b64).length - 1, 1);
    // Validate injected GODOT_CONFIG script parses cleanly
    const cfgScriptMatch = html.match(/<script>(const GODOT_CONFIG[\s\S]*?)<\/script>/);
    assert.ok(cfgScriptMatch, 'expected GODOT_CONFIG script tag');
    assert.doesNotThrow(() => new vm.Script(cfgScriptMatch[1]));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // P2-2: indexedDB getter succeeds, .open() throws SecurityError under origin === 'null'
  const shimJs = buildOpaqueOriginSandboxShimJs({});
  class FakeDOMException extends Error {
    constructor(msg, name) {
      super(msg);
      this.name = name;
    }
  }
  const win = {
    origin: 'null',
    indexedDB: {
      open() {
        throw new FakeDOMException('blocked', 'SecurityError');
      },
    },
  };
  const sandbox = {
    window: win,
    location: { protocol: 'http:' },
    navigator: {},
    DOMException: FakeDOMException,
    setTimeout: (fn) => { fn(); return 0; },
    Object,
    Promise,
  };
  vm.createContext(sandbox);
  new vm.Script(shimJs).runInContext(sandbox);
  assert.equal(win.__pilot2dOpaqueOrigin, true);
  let sawOnError = false;
  assert.doesNotThrow(() => {
    const req = win.indexedDB.open('db', 1);
    req.onerror = (ev) => {
      sawOnError = ev?.target?.error?.name === 'SecurityError';
    };
  });
  // Synchronous setTimeout ran onerror immediately before handler assignment; verify request error field
  const req2 = win.indexedDB.open('db', 1);
  assert.equal(req2.error.name, 'SecurityError');
  assert.equal(sawOnError, false);
});

test('P2-3: programmatic runPortraitLock validates mode, feather, maxOutsideDeltaLimit, canvas, eyeLineY, faceRoi, variants', () => {
  const tmp = makeTempDir('pilot2d-p5a-p23-');
  try {
    const basePath = path.join(tmp, 'base.png');
    const varPath = path.join(tmp, 'v.png');
    const outDir = path.join(tmp, 'out');
    fs.writeFileSync(basePath, encodePng(makePortraitSprite(64, 64)));
    fs.writeFileSync(varPath, encodePng(makePortraitSprite(64, 64, 2)));

    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, mode: 'bad' }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, feather: 121 }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, feather: Number.NaN }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, maxOutsideDeltaLimit: -1 }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, maxOutsideDeltaLimit: 1.5 }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, canvas: [0, 64] }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, canvas: [5000, 64] }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, eyeLineY: 999 }),
      (err) => err.exitCode === 2,
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: [varPath], outDir, faceRoi: [50, 50, 30, 30] }),
      (err) => err.exitCode === 2 && err.code === 'INVALID_ROI',
    );
    assert.throws(
      () => runPortraitLock({ basePath, variantPaths: Array(33).fill(varPath), outDir }),
      (err) => err.exitCode === 2 && err.code === 'DOS_LIMIT',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P83-A3: sandbox shim guards canvas.focus() with navigator.userActivation.hasBeenActive', () => {
  const shimJs = buildOpaqueOriginSandboxShimJs({});

  function runWithEnv({ origin, isFramed = false, userActivation }) {
    let nativeCalls = 0;
    function HTMLElement() {}
    HTMLElement.prototype.focus = function () {
      nativeCalls += 1;
      return 'focused';
    };
    const win = { origin };
    if (isFramed) {
      win.self = win;
      win.top = {};
    } else {
      win.self = win;
      win.top = win;
    }
    const nav = userActivation === undefined ? {} : { userActivation };
    const sandbox = {
      window: win,
      location: { protocol: 'http:' },
      navigator: nav,
      HTMLElement,
      DOMException: Error,
      setTimeout: () => 0,
      Object,
      Promise,
    };
    vm.createContext(sandbox);
    new vm.Script(shimJs).runInContext(sandbox);
    const canvas = Object.create(HTMLElement.prototype);
    canvas.tagName = 'CANVAS';
    const input = Object.create(HTMLElement.prototype);
    input.tagName = 'INPUT';
    return {
      callCanvasFocus: () => canvas.focus(),
      callInputFocus: () => input.focus(),
      getNativeCalls: () => nativeCalls,
    };
  }

  // Opaque origin, NOT activated -> canvas.focus() blocked, input.focus() allowed
  const unactivated = runWithEnv({ origin: 'null', userActivation: { hasBeenActive: false, isActive: false } });
  unactivated.callCanvasFocus();
  assert.equal(unactivated.getNativeCalls(), 0);
  unactivated.callInputFocus();
  assert.equal(unactivated.getNativeCalls(), 1);

  // Opaque origin, activated previously (isActive expired to false!) -> canvas.focus() allowed
  const activated = runWithEnv({ origin: 'null', userActivation: { hasBeenActive: true, isActive: false } });
  assert.equal(activated.callCanvasFocus(), 'focused');
  assert.equal(activated.getNativeCalls(), 1);

  // No userActivation API -> canvas.focus() allowed
  const noApi = runWithEnv({ origin: 'null', userActivation: undefined });
  assert.equal(noApi.callCanvasFocus(), 'focused');
  assert.equal(noApi.getNativeCalls(), 1);

  // Same-origin framed iframe (origin non-null, self !== top) -> still guarded before activation
  const framedUnactivated = runWithEnv({
    origin: 'https://example.com',
    isFramed: true,
    userActivation: { hasBeenActive: false, isActive: false },
  });
  framedUnactivated.callCanvasFocus();
  assert.equal(framedUnactivated.getNativeCalls(), 0);
});
