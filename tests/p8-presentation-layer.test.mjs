import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  analyzeNormalMap,
  generateNormalMap,
  generateVolumeNormalMap,
  NORMAL_MAP_REPORT_SCHEMA_URI,
  runAssetNormalMap,
  runShaderAudit,
  validateNormalMapReport,
} from '../src/index.mjs';
import { scaffoldProject } from '../src/init/scaffold.mjs';
import { createImage, encodePng, fillRect } from '../src/imaging/png.mjs';

const CLI = path.resolve('bin/pilot2d.mjs');
const REPO_ROOT = path.resolve('.');

function makeTempDir(prefix = 'pilot2d-p8-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliProc(args, env = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    shell: false,
    encoding: 'utf8',
    env,
    timeout: 120_000,
  });
}

function makeOpaqueRgbPng(width = 16, height = 16) {
  // Minimal PNG colorType=2 (RGB, no alpha, no tRNS) using Node zlib
  const zlib = fs.readFileSync ? null : null; // placeholder to avoid top-level import
  void zlib;
  // Build RGBA image then strip alpha manually via raw chunk rewrite? Better: import zlib via createRequire or ES import below.
  const img = createImage(width, height, [180, 120, 80, 255]);
  return img;
}

import zlib from 'node:zlib';

function crc32Buf(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Buf(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbNoAlphaPng(width = 16, height = 16) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB without alpha
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const pi = rowStart + 1 + x * 3;
      raw[pi] = 200;
      raw[pi + 1] = 140;
      raw[pi + 2] = 90;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeTestSprite(w = 64, h = 64) {
  const img = createImage(w, h, [0, 0, 0, 0]);
  const cx = w / 2;
  const cy = h / 2;
  const r = 20;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const d = Math.hypot(x - cx, y - cy);
      if (d <= r) {
        const i = (y * w + x) * 4;
        // Subtle interior shading ripple for Sobel detail testing
        const ridge = (x % 4 < 2) ? 20 : -20;
        img.data[i] = Math.max(0, Math.min(255, 180 + ridge));
        img.data[i + 1] = Math.max(0, Math.min(255, 120 + ridge));
        img.data[i + 2] = Math.max(0, Math.min(255, 95 + ridge));
        img.data[i + 3] = 255;
      }
    }
  }
  return img;
}

function findGodotBinary() {
  if (process.env.PILOT2D_GODOT_BIN) {
    return fs.existsSync(process.env.PILOT2D_GODOT_BIN) ? process.env.PILOT2D_GODOT_BIN : null;
  }
  const candidates = [
    '/Applications/Godot.app/Contents/MacOS/Godot',
    '/usr/local/bin/godot',
    '/usr/bin/godot',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

test('P8-A1: zero runtime/dev dependencies preserved in package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});
});

test('P8-A1: generateVolumeNormalMap emits unit normals, minZ > 0.55, neutral exterior, and --invert-y flip', () => {
  const sprite = makeTestSprite(64, 64);
  const gl = generateVolumeNormalMap(sprite, {
    volume: 0.65,
    detail: 0.35,
    strength: 2.2,
    bevelPx: 16,
    invertY: false,
    preserveAlpha: true,
  });
  const dx = generateVolumeNormalMap(sprite, {
    volume: 0.65,
    detail: 0.35,
    strength: 2.2,
    bevelPx: 16,
    invertY: true,
    preserveAlpha: true,
  });

  assert.ok(gl.meta.minZ > 0.55, `Expected minZ > 0.55, got ${gl.meta.minZ}`);
  assert.equal(gl.meta.unitNormalPct, 100);
  assert.equal(gl.meta.transparentNeutralPct, 100);
  assert.ok(gl.meta.nonFlatPct > 60, `Expected nonFlatPct > 60%, got ${gl.meta.nonFlatPct}`);

  // Exact neutral exterior with preserved source alpha (0)
  assert.deepEqual([gl.image.data[0], gl.image.data[1], gl.image.data[2], gl.image.data[3]], [128, 128, 255, 0]);

  // Top edge inside circle: OpenGL G > 128, DirectX invert-y G < 128
  const topIdx = (15 * 64 + 32) * 4;
  assert.ok(gl.image.data[topIdx + 1] > 128, `Expected OpenGL top G > 128, got ${gl.image.data[topIdx + 1]}`);
  assert.ok(dx.image.data[topIdx + 1] < 128, `Expected DirectX top G < 128, got ${dx.image.data[topIdx + 1]}`);

  // Analyze independently
  const recheck = analyzeNormalMap(gl.image, sprite);
  assert.equal(recheck.unitNormalPct, 100);
  assert.equal(recheck.transparentNeutralPct, 100);
  assert.ok(recheck.minZ > 0.55);

  // Legacy API remains backwards-compatible
  const legacy = generateNormalMap(makeOpaqueRgbPng(16, 16), { convention: 'opengl', sdfBevelPx: 4 });
  assert.equal(legacy.meta.convention, 'opengl');

  // P8.2-A9: every opaque pixel satisfies g_gl + g_dx === 255; transparent stays neutral (128, 128, 255)
  let checkedOpaque = 0;
  let checkedTransparent = 0;
  for (let i = 0; i < sprite.width * sprite.height; i += 1) {
    const pi = i * 4;
    if (sprite.data[pi + 3] < 16) {
      assert.equal(gl.image.data[pi], 128);
      assert.equal(gl.image.data[pi + 1], 128);
      assert.equal(gl.image.data[pi + 2], 255);
      assert.equal(dx.image.data[pi], 128);
      assert.equal(dx.image.data[pi + 1], 128);
      assert.equal(dx.image.data[pi + 2], 255);
      checkedTransparent += 1;
    } else {
      assert.equal(
        gl.image.data[pi + 1] + dx.image.data[pi + 1],
        255,
        `Opaque pixel ${i}: g_gl=${gl.image.data[pi + 1]}, g_dx=${dx.image.data[pi + 1]}`,
      );
      checkedOpaque += 1;
    }
  }
  assert.ok(checkedOpaque > 1000 && checkedTransparent > 1000);
});

test('P8-A1: CLI asset normal-map supports batch dir mode, validates report, and rejects host path leaks', () => {
  const dir = makeTempDir('p8-norm-');
  try {
    const inDir = path.join(dir, 'in');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(path.join(inDir, 'hero.png'), encodePng(makeTestSprite(48, 48)));
    const sq = createImage(48, 48, [0, 0, 0, 0]);
    fillRect(sq, 10, 10, 28, 28, [190, 160, 130, 255]);
    fs.writeFileSync(path.join(inDir, 'crate.png'), encodePng(sq));

    const res = runCliProc([
      'asset', 'normal-map',
      '--input', inDir,
      '--out', outDir,
      '--volume', '0.7',
      '--detail', '0.3',
      '--strength', '2.0',
      '--bevel-px', '14',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.$schema, NORMAL_MAP_REPORT_SCHEMA_URI);
    assert.equal(report.ok, true);
    assert.equal(report.mode, 'batch');
    assert.equal(report.totalFiles, 2);
    assert.equal(report.unitNormalPct, 100);
    assert.equal(report.transparentNeutralPct, 100);
    assert.ok(report.minZ > 0.55);
    assert.ok(fs.existsSync(path.join(outDir, 'hero_n.png')));
    assert.ok(fs.existsSync(path.join(outDir, 'crate_n.png')));
    assert.doesNotMatch(res.stdout, /\/Users\//);

    // Custom --suffix and explicit --out file path
    const customOutDir = path.join(dir, 'custom-out');
    const customRes = runCliProc([
      'asset', 'normal-map',
      '--input', inDir,
      '--out', customOutDir,
      '--suffix', '_norm',
      '--json',
    ]);
    assert.equal(customRes.status, 0, customRes.stderr || customRes.stdout);
    assert.ok(fs.existsSync(path.join(customOutDir, 'hero_norm.png')));
    assert.ok(fs.existsSync(path.join(customOutDir, 'crate_norm.png')));

    const explicitFile = path.join(dir, 'exact-target.png');
    const singleFileRes = runCliProc([
      'asset', 'normal-map',
      '--input', path.join(inDir, 'hero.png'),
      '--out', explicitFile,
      '--json',
    ]);
    assert.equal(singleFileRes.status, 0, singleFileRes.stderr || singleFileRes.stdout);
    assert.ok(fs.existsSync(explicitFile));

    const singleDir = path.join(dir, 'single-dir');
    const singleDirRes = runCliProc([
      'asset', 'normal-map',
      '--input', path.join(inDir, 'hero.png'),
      '--out', singleDir,
      '--json',
    ]);
    assert.equal(singleDirRes.status, 0, singleDirRes.stderr || singleDirRes.stdout);
    assert.ok(fs.existsSync(path.join(singleDir, 'hero_n.png')));

    // CLI validate normal-map-report
    const reportPath = path.join(outDir, 'normal-map-report.json');
    const valRes = runCliProc(['validate', 'normal-map-report', reportPath, '--json']);
    assert.equal(valRes.status, 0, valRes.stderr || valRes.stdout);
    const valJson = JSON.parse(valRes.stdout);
    assert.equal(valJson.ok, true);

    // Negative schema checks: host path leak & unknown key & totalFiles mismatch & prototype pollution
    assert.equal(validateNormalMapReport({ ...report, extraKey: 1 }).ok, false);
    assert.equal(validateNormalMapReport({ ...report, totalFiles: report.outputs.length + 1 }).ok, false);
    const leaked = structuredClone(report);
    leaked.outputs[0].sourceFile = ['', 'Us' + 'ers', 'alice', 'secret.png'].join('/');
    assert.equal(validateNormalMapReport(leaked).ok, false);
    const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
    assert.equal(validateNormalMapReport(polluted).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P8-A1: CLI asset normal-map & validate reject missing alpha, non-PNG, traversal, and symlinks with exit 2', () => {
  const dir = makeTempDir('p8-norm-adv-');
  try {
    const validPng = path.join(dir, 'ok.png');
    fs.writeFileSync(validPng, encodePng(makeTestSprite(32, 32)));

    // Missing alpha PNG (RGB colorType 2)
    const noAlpha = path.join(dir, 'rgb.png');
    fs.writeFileSync(noAlpha, encodeRgbNoAlphaPng(16, 16));
    const rNoAlpha = runCliProc(['asset', 'normal-map', '--input', noAlpha, '--out', path.join(dir, 'n1.png')]);
    assert.equal(rNoAlpha.status, 2);

    // Non-PNG file
    const txt = path.join(dir, 'bad.txt');
    fs.writeFileSync(txt, 'not a png');
    const rTxt = runCliProc(['asset', 'normal-map', '--input', txt, '--out', path.join(dir, 'n2.png')]);
    assert.equal(rTxt.status, 2);

    // Path traversal (..)
    const rTrav = runCliProc(['asset', 'normal-map', '--input', `${dir}/../ok.png`, '--out', path.join(dir, 'n3.png')]);
    assert.equal(rTrav.status, 2);

    // Symlink input
    const symIn = path.join(dir, 'sym-in.png');
    fs.symlinkSync(validPng, symIn);
    const rSymIn = runCliProc(['asset', 'normal-map', '--input', symIn, '--out', path.join(dir, 'n4.png')]);
    assert.equal(rSymIn.status, 2);

    // Symlink ancestor directory
    const realSub = path.join(dir, 'real-sub');
    fs.mkdirSync(realSub);
    fs.writeFileSync(path.join(realSub, 'ok.png'), encodePng(makeTestSprite(24, 24)));
    const symDir = path.join(dir, 'sym-dir');
    fs.symlinkSync(realSub, symDir);
    const rSymAnc = runCliProc(['asset', 'normal-map', '--input', path.join(symDir, 'ok.png'), '--out', path.join(dir, 'n5.png')]);
    assert.equal(rSymAnc.status, 2);

    // Symlink --report rejected BEFORE writing any output PNGs
    const preOutDir = path.join(dir, 'pre-out-no-write');
    const realReportTarget = path.join(dir, 'target.json');
    fs.writeFileSync(realReportTarget, '{}');
    const symReportOut = path.join(dir, 'sym-report-out.json');
    fs.symlinkSync(realReportTarget, symReportOut);
    const rSymReportOut = runCliProc([
      'asset', 'normal-map',
      '--input', validPng,
      '--out', preOutDir,
      '--report', symReportOut,
    ]);
    assert.equal(rSymReportOut.status, 2);
    assert.equal(fs.existsSync(preOutDir), false, '--report symlink must fail before creating/writing output PNGs');

    // Invalid --suffix rejected with exit 2
    for (const badSuffix of ['../bad', 'a/b', '-bad', 'bad\\sep', 'a'.repeat(33)]) {
      const rBadSuf = runCliProc([
        'asset', 'normal-map',
        '--input', validPng,
        '--out', path.join(dir, 'suf-out'),
        '--suffix', badSuffix,
      ]);
      assert.equal(rBadSuf.status, 2, `Expected exit 2 for --suffix ${badSuffix}, got ${rBadSuf.status}`);
    }

    // Symlink JSON rejected by validate normal-map-report
    const validOut = path.join(dir, 'valid-out');
    runAssetNormalMap({ inputPath: validPng, outPath: validOut });
    const symReport = path.join(dir, 'sym-report.json');
    fs.symlinkSync(path.join(validOut, 'normal-map-report.json'), symReport);
    const rSymVal = runCliProc(['validate', 'normal-map-report', symReport]);
    assert.equal(rSymVal.status, 2);

    // P8.2-A2: single mode input == output rejected with exit 2 (PATH_COLLISION) leaving source intact
    const origBytes = fs.readFileSync(validPng);
    assert.throws(
      () => runAssetNormalMap({ inputPath: validPng, outPath: validPng }),
      (err) => err && err.exitCode === 2 && err.code === 'PATH_COLLISION',
    );
    assert.deepEqual(fs.readFileSync(validPng), origBytes);
    const rSelfCli = runCliProc(['asset', 'normal-map', '--input', validPng, '--out', validPng]);
    assert.equal(rSelfCli.status, 2);
    assert.match(rSelfCli.stderr + rSelfCli.stdout, /PATH_COLLISION|overwrite input/i);

    // P8.2-A2: batch mode late MISSING_ALPHA leaves 0 partial PNGs in output dir
    const lateBatchIn = path.join(dir, 'late-batch-in');
    const lateBatchOut = path.join(dir, 'late-batch-out');
    fs.mkdirSync(lateBatchIn, { recursive: true });
    fs.writeFileSync(path.join(lateBatchIn, 'a_valid.png'), encodePng(makeTestSprite(24, 24)));
    fs.writeFileSync(path.join(lateBatchIn, 'z_no_alpha.png'), encodeRgbNoAlphaPng(16, 16));
    assert.throws(
      () => runAssetNormalMap({ inputPath: lateBatchIn, outPath: lateBatchOut }),
      (err) => err && err.exitCode === 2 && err.code === 'MISSING_ALPHA',
    );
    assert.equal(fs.existsSync(lateBatchOut), false, 'Late batch error must not create output dir or partial PNGs');

    // P8.2-A2: batch mode duplicate normalized output collision (darwin/win32 case folding)
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const dupIn = path.join(dir, 'dup-batch-in');
      const dupOut = path.join(dir, 'dup-batch-out');
      fs.mkdirSync(dupIn, { recursive: true });
      fs.writeFileSync(path.join(dupIn, 'Hero.png'), encodePng(makeTestSprite(24, 24)));
      // Only create lowercase alias if filesystem allows distinct names (case-sensitive APFS)
      let hasDistinctCase = false;
      try {
        fs.writeFileSync(path.join(dupIn, 'hero.png'), encodePng(makeTestSprite(24, 24)), { flag: 'wx' });
        hasDistinctCase = true;
      } catch {
        hasDistinctCase = false;
      }
      if (hasDistinctCase) {
        assert.throws(
          () => runAssetNormalMap({ inputPath: dupIn, outPath: dupOut }),
          (err) => err && err.exitCode === 2 && err.code === 'PATH_COLLISION',
        );
        assert.equal(fs.existsSync(dupOut), false, 'Duplicate batch collision must write 0 files');
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P8-A2/A3/A4: pilot2d init installs all P8 shaders and presentation scripts adhering to consumer guardrails', () => {
  const dir = makeTempDir('p8-init-');
  try {
    const out = scaffoldProject({ targetDir: dir, template: 'godot4-2d', resolution: '1280x720' });
    assert.equal(out.ok, true);

    const expectedShaders = [
      'shaders/pilot2d_cinema_grade.gdshader',
      'shaders/pilot2d_sprite_rim_light.gdshader',
      'shaders/pilot2d_transition.gdshader',
    ];
    const expectedScripts = [
      'scripts/pilot2d_presentation/atmosphere_2d.gd',
      'scripts/pilot2d_presentation/camera_rig_2d.gd',
      'scripts/pilot2d_presentation/juice_director_2d.gd',
      'scripts/pilot2d_presentation/vfx_burst_2d.gd',
      'scripts/pilot2d_presentation/transition_layer.gd',
      'scripts/pilot2d_presentation/ui_polish.gd',
      'scripts/pilot2d_presentation/portrait_stage_2d.gd',
      'scripts/pilot2d_presentation/foley_player_2d.gd',
    ];

    for (const rel of [...expectedShaders, ...expectedScripts]) {
      assert.ok(fs.existsSync(path.join(dir, rel)), `Missing scaffolded file: ${rel}`);
    }

    // Consumer Amendment #1 + P83-A1: directional rim only + real void light() + varying v_modulate captured in vertex() (no fragment COLOR read / tex^2)
    const rimSrc = fs.readFileSync(path.join(dir, 'shaders/pilot2d_sprite_rim_light.gdshader'), 'utf8');
    assert.match(rimSrc, /void\s+light\s*\(\)/);
    assert.match(rimSrc, /varying\s+vec4\s+v_modulate\s*;/);
    const vertexMatch = rimSrc.match(/void\s+vertex\s*\(\)\s*\{([\s\S]*?)\}/);
    assert.ok(vertexMatch, 'Expected void vertex() block in pilot2d_sprite_rim_light.gdshader');
    assert.match(vertexMatch[1], /v_modulate\s*=\s*COLOR\s*;/);
    const fragMatch = rimSrc.match(/void\s+fragment\s*\(\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(fragMatch, 'Expected void fragment() block in pilot2d_sprite_rim_light.gdshader');
    const fragBody = fragMatch[1];
    assert.doesNotMatch(fragBody, /=\s*COLOR\b/, 'fragment() must not read COLOR (Godot 4 pre-multiplies texture into fragment COLOR)');
    // Every COLOR token in fragment() must only appear as the LHS of the final assignment (`COLOR = vec4(...)`)
    const colorLines = fragBody.split('\n').filter((line) => /\bCOLOR\b/.test(line.replace(/\/\/.*$/, '')));
    assert.equal(colorLines.length, 1, `Expected exactly 1 COLOR write line in fragment(), found: ${JSON.stringify(colorLines)}`);
    assert.match(colorLines[0], /^\s*COLOR\s*=\s*vec4\(/);
    assert.match(rimSrc, /rgb\s*\*=\s*v_modulate\.rgb;/);
    assert.match(rimSrc, /a\s*\*\s*v_modulate\.a\s*\*\s*tint_color\.a/);
    assert.doesNotMatch(rimSrc, /omni_edge/);
    assert.doesNotMatch(rimSrc, /pow\s*\(\s*edge\s*,\s*0\.5\s*\)/);
    // P8.2-A1: Godot 4 2D +Y down normal-map & alpha-gradient orientation
    assert.match(rimSrc, /vec2\s+grad_alpha\s*=\s*vec2\s*\(\s*a_l\s*-\s*a_r\s*,\s*a_u\s*-\s*a_d\s*\)/);
    assert.match(rimSrc, /normalize\s*\(\s*vec3\s*\(\s*nm\.x\s*,\s*-nm\.y\s*,/);
    assert.match(rimSrc, /uniform\s+vec2\s+light_dir\s*=\s*vec2\s*\(\s*-0\.78\s*,\s*-0\.62\s*\)/);

    // P8.2-A6: iris transition shrinks radius to -soft and guarantees mask=0 at p<=0, mask=1 at p>=1
    const transSrc = fs.readFileSync(path.join(dir, 'shaders/pilot2d_transition.gdshader'), 'utf8');
    assert.match(transSrc, /radius\s*=\s*mix\s*\(\s*max_r\s*,\s*-soft\s*,\s*p\s*\)/);
    assert.match(transSrc, /if\s*\(\s*p\s*<=\s*0\.0\s*\)\s*\{\s*mask\s*=\s*0\.0;/);
    assert.match(transSrc, /else\s+if\s*\(\s*p\s*>=\s*1\.0\s*\)\s*\{\s*mask\s*=\s*1\.0;/);

    // Consumer Amendment #4: 5th mood darkroom_safelight + flash_exposure()
    const atmoSrc = fs.readFileSync(path.join(dir, 'scripts/pilot2d_presentation/atmosphere_2d.gd'), 'utf8');
    assert.match(atmoSrc, /darkroom_safelight/);
    const juiceSrc = fs.readFileSync(path.join(dir, 'scripts/pilot2d_presentation/juice_director_2d.gd'), 'utf8');
    assert.match(juiceSrc, /func\s+flash_exposure\s*\(/);

    // Consumer Amendment #5: FOCUS_NONE, MOUSE_FILTER_IGNORE, idempotency guard, zero missing-glyph triangle char, high disabled bg alpha
    const uiSrc = fs.readFileSync(path.join(dir, 'scripts/pilot2d_presentation/ui_polish.gd'), 'utf8');
    assert.match(uiSrc, /Control\.FOCUS_NONE/);
    assert.match(uiSrc, /Control\.MOUSE_FILTER_IGNORE/);
    assert.match(uiSrc, /pilot2d_spring_bound/);
    assert.doesNotMatch(uiSrc, /▾/);
    assert.doesNotMatch(uiSrc, /set_pivot_offset/);
    const disabledBgMatches = [...uiSrc.matchAll(/"btn_disabled_bg":\s*Color\([^,]+,\s*[^,]+,\s*[^,]+,\s*([0-9.]+)\)/g)];
    assert.equal(disabledBgMatches.length, 2, 'Expected btn_disabled_bg in both palettes');
    for (const m of disabledBgMatches) {
      assert.ok(Number(m[1]) >= 0.80, `Expected btn_disabled_bg alpha >= 0.80, got ${m[1]}`);
    }

    // Validate usage text includes normal-map-report
    const valUsage = runCliProc(['validate']);
    assert.equal(valUsage.status, 2);
    assert.match(valUsage.stderr + valUsage.stdout, /normal-map-report/);

    // Cinema grade restrained highlight-safe bloom defaults + P8.2-A3 flash_tint clamp
    const gradeSrc = fs.readFileSync(path.join(dir, 'shaders/pilot2d_cinema_grade.gdshader'), 'utf8');
    assert.match(gradeSrc, /highlight_shoulder/);
    assert.match(gradeSrc, /clamp\s*\(\s*flash_tint\.rgb\s*,\s*vec3\s*\(\s*0\.0\s*\)\s*,\s*vec3\s*\(\s*1\.0\s*\)\s*\)/);
    assert.match(gradeSrc, /bloom_threshold\s*:\s*hint_range\([^)]*\)\s*=\s*0\.8[5-9]|0\.9/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P8-A2: pilot2d shader audit passes with 0 errors and 0 warnings on every P8 shader', () => {
  const cases = [
    { file: 'templates/godot4-2d/shaders/pilot2d_cinema_grade.gdshader', expectScreen: 1, maxTaps: 16 },
    { file: 'templates/godot4-2d/shaders/pilot2d_sprite_rim_light.gdshader', expectScreen: 0, maxTaps: 16 },
    { file: 'templates/godot4-2d/shaders/pilot2d_transition.gdshader', expectScreen: 0, maxTaps: 0 },
  ];
  for (const c of cases) {
    const res = runShaderAudit({ inputPath: path.join(REPO_ROOT, c.file) });
    assert.equal(res.report.ok, true, `Shader audit failed for ${c.file}: ${JSON.stringify(res.report.findings)}`);
    assert.equal(res.report.summary.errorCount, 0);
    assert.equal(res.report.summary.warningCount, 0);
    assert.equal(res.report.summary.screenTexturePasses, c.expectScreen);
    assert.ok(res.report.summary.maxShaderTextureTaps <= c.maxTaps);
  }

  // Project-level CLI audit on templates/godot4-2d must pass with exit 0 and errorCount: 0 (P81-A6)
  const projProc = runCliProc(['shader', 'audit', '--project', path.join(REPO_ROOT, 'templates/godot4-2d'), '--json']);
  assert.equal(projProc.status, 0, projProc.stderr || projProc.stdout);
  const projRep = JSON.parse(projProc.stdout);
  assert.equal(projRep.ok, true);
  assert.equal(projRep.summary.errorCount, 0);
  assert.equal(projRep.summary.warningCount, 0);
  assert.equal(projRep.summary.screenTexturePasses, 1);
});

test('P8-A2/A3/A4: headless Godot 4.8 preflight and P8 runtime script suite pass (skips cleanly without Godot)', (t) => {
  const godotBin = findGodotBinary();
  if (!godotBin) {
    t.skip('Godot binary unavailable in this environment');
    return;
  }
  const dir = makeTempDir('p8-godot-rt-');
  try {
    scaffoldProject({ targetDir: dir, template: 'godot4-2d', resolution: '1280x720' });
    const preflight = runCliProc([
      'verify',
      '--project', dir,
      '--script', path.join(dir, 'pilot2d/demo-replay.json'),
      '--gate', path.join(dir, 'pilot2d/demo-gate.json'),
      '--preflight-only',
      '--godot-bin', godotBin,
      '--json',
    ]);
    assert.equal(preflight.status, 0, preflight.stderr || preflight.stdout);

    const imp = spawnSync(godotBin, ['--headless', '--path', dir, '--import', '--quit'], {
      shell: false,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(imp.status, 0, imp.stderr || imp.stdout);

    const probePath = path.join(dir, 'p8_rt_probe.gd');
    fs.writeFileSync(
      probePath,
      `extends SceneTree
func _init() -> void:
\tcall_deferred("_run")
func _check(ok: bool, msg: String) -> void:
\tif not ok:
\t\tpush_error(msg)
\t\tquit(1)
func _run() -> void:
\tvar r := Node2D.new()
\troot.add_child(r)
\tvar atmo := Pilot2DAtmosphere2D.new()
\tr.add_child(atmo)
\t_check(Pilot2DAtmosphere2D.get_available_moods().size() == 5, "moods != 5")
\t_check(atmo.apply_mood(&"darkroom_safelight", 0.0), "darkroom_safelight failed")
\tvar j := Pilot2DJuiceDirector2D.new()
\tr.add_child(j)
\tj.trigger_hitstop(0.2, 0.05)
\t_check(Engine.time_scale < 0.2, "hitstop failed")
\tj.free()
\t_check(absf(Engine.time_scale - 1.0) < 0.001, "hitstop restore failed")
\tvar j_off := Pilot2DJuiceDirector2D.new()
\tj_off.trigger_hitstop(0.2, 0.05)
\t_check(Engine.time_scale < 0.2, "off-tree hitstop failed")
\tj_off.free()
\t_check(absf(Engine.time_scale - 1.0) < 0.001, "off-tree NOTIFICATION_PREDELETE hitstop restore failed")
\t# P81-A2: overlapping hitstops across 2 instances with global ref-counting
\tvar j_a := Pilot2DJuiceDirector2D.new()
\tvar j_b := Pilot2DJuiceDirector2D.new()
\tr.add_child(j_a)
\tr.add_child(j_b)
\tEngine.time_scale = 0.75
\tj_a.trigger_hitstop(0.5, 0.20)
\t_check(absf(Engine.time_scale - 0.20) < 0.001, "j_a hitstop scale != 0.20")
\tj_b.trigger_hitstop(0.5, 0.05)
\t_check(absf(Engine.time_scale - 0.05) < 0.001, "min hitstop scale != 0.05")
\tj_a.free()
\t_check(absf(Engine.time_scale - 0.05) < 0.001, "freeing j_a must keep j_b scale 0.05")
\tj_b.free()
\t_check(absf(Engine.time_scale - 0.75) < 0.001, "freeing last owner must restore base time_scale 0.75")
\tEngine.time_scale = 1.0
\tvar j_c := Pilot2DJuiceDirector2D.new()
\tvar j_d := Pilot2DJuiceDirector2D.new()
\tr.add_child(j_c)
\tr.add_child(j_d)
\tj_c.trigger_hitstop(0.5, 0.08)
\tj_d.trigger_hitstop(0.5, 0.30)
\t_check(absf(Engine.time_scale - 0.08) < 0.001, "j_c+j_d min scale != 0.08")
\tj_c.clear_hitstop()
\t_check(absf(Engine.time_scale - 0.30) < 0.001, "clearing j_c must lift to j_d scale 0.30")
\tj_d.free()
\t_check(absf(Engine.time_scale - 1.0) < 0.001, "freeing j_d must restore 1.0")
\tvar sp := Pilot2DJuiceDirector2D.create_spring(Vector2.ZERO, 3.2, 0.72, 0.25)
\tsp.target = Vector2(50.0, 25.0)
\t_check(is_finite(sp.step(NAN).x) and is_finite(sp.step(10.0).x), "spring NaN/spike failed")
\tfor _i in range(180): sp.step(0.016)
\t_check(sp.position.distance_to(Vector2(50.0, 25.0)) < 2.0, "spring did not converge")
\tvar btn := Button.new()
\tPilot2DUIPolish.attach_spring_button(btn)
\tvar conn_count := btn.mouse_entered.get_connections().size()
\tPilot2DUIPolish.attach_spring_button(btn)
\t_check(btn.mouse_entered.get_connections().size() == conn_count, "duplicate spring binding")
\t_check(btn.focus_mode == Control.FOCUS_NONE, "FOCUS_NONE missing")
\tvar tw := Pilot2DUIPolish.create_typewriter_box(&"ink_slate")
\tr.add_child(tw)
\ttw.set_caret_visible(false)
\ttw.set_dialogue("NPC", "Hello, world.", 60.0)
\ttw.skip_to_end()
\t_check(tw.is_finished() and not tw._caret_icon.visible, "typewriter skip/hide caret failed")
\tvar stage := Pilot2DPortraitStage2D.new()
\tr.add_child(stage)
\t_check(stage.mouse_filter == Control.MOUSE_FILTER_IGNORE, "portrait mouse filter")
\tvar foley := Pilot2DFoleyPlayer2D.new()
\tr.add_child(foley)
\tvar wav := AudioStreamWAV.new()
\tvar p_base := foley.play_varied([wav], 0.0, 0.0, 0.0, &"ui_a", -9.5)
\t_check(p_base != null and absf(p_base.volume_db - (-9.5)) < 0.01, "play_varied base_volume_db failed")
\tvar p_cd := foley.play_varied([wav], 0.0, 0.0, 1.0, &"ui_a", -3.0)
\t_check(p_cd == null, "play_varied group_key cooldown failed")
\tvar p_other := foley.play_varied([wav], 0.0, 0.0, 1.0, &"ui_b", -4.2)
\t_check(p_other != null and absf(p_other.volume_db - (-4.2)) < 0.01, "play_varied separate group_key failed")
\tvar tr := Pilot2DTransitionLayer.new()
\tr.add_child(tr)
\ttr.set_letterbox(true, 0.0, 48.0)
\t_check(tr.is_letterbox_active(), "letterbox failed")
\t# P8.2-A3: flash_tint clamped strictly to [0.0, 1.0]
\tvar j_flash := Pilot2DJuiceDirector2D.new()
\tr.add_child(j_flash)
\tj_flash.flash_exposure(0.5, 0.35, Color(2.0, -0.5, 3.0, 1.5))
\t_check(absf(j_flash._flash_tint.r - 1.0) < 0.001 and absf(j_flash._flash_tint.g) < 0.001 and absf(j_flash._flash_tint.b - 1.0) < 0.001 and absf(j_flash._flash_tint.a - 1.0) < 0.001, "juice flash_tint clamp failed")
\tj_flash.free()
\tatmo.set_exposure_flash(0.5, Color(2.0, 2.0, 2.0, 1.5))
\tvar ft_param: Color = atmo.get_grade_material().get_shader_parameter("flash_tint")
\t_check(absf(ft_param.r - 1.0) < 0.001 and absf(ft_param.g - 1.0) < 0.001 and absf(ft_param.b - 1.0) < 0.001 and absf(ft_param.a - 1.0) < 0.001, "atmo flash_tint clamp failed")
\t# P8.2-A4: PortraitStage2D.set_slot sets non-zero custom_minimum_size and size
\tvar p_img := Image.create(64, 64, false, Image.FORMAT_RGBA8)
\tp_img.fill(Color(0.8, 0.6, 0.4, 1.0))
\tvar p_tex := ImageTexture.create_from_image(p_img)
\tvar p_rect := stage.set_slot(&"hero", p_tex, &"left", Vector2(20, 30))
\t_check(p_rect.custom_minimum_size == Vector2(64, 64) and p_rect.size == Vector2(64, 64), "PortraitStage2D slot size mismatch")
\t# P8.2-A5: apply_editorial_theme applies theme & sets FOCUS_NONE recursively on BaseButtons
\tvar panel := PanelContainer.new()
\tvar t_btn_a := Button.new()
\tvar nested := VBoxContainer.new()
\tvar t_btn_b := Button.new()
\tnested.add_child(t_btn_b)
\tpanel.add_child(t_btn_a)
\tpanel.add_child(nested)
\tr.add_child(panel)
\tvar applied_theme := Pilot2DUIPolish.apply_editorial_theme(panel)
\t_check(applied_theme != null and panel.theme == applied_theme, "apply_editorial_theme did not assign theme")
\t_check(t_btn_a.focus_mode == Control.FOCUS_NONE and t_btn_b.focus_mode == Control.FOCUS_NONE, "apply_editorial_theme missed descendant BaseButton FOCUS_NONE")
\tvar root_btn := Button.new()
\tr.add_child(root_btn)
\tPilot2DUIPolish.apply_editorial_theme(root_btn)
\t_check(root_btn.focus_mode == Control.FOCUS_NONE, "apply_editorial_theme missed root BaseButton FOCUS_NONE")
\t# P8.2-A7: VFX spawn global_position under translated parent + MotionRibbon point aging
\tvar vfx_parent := Node2D.new()
\tvfx_parent.position = Vector2(200.0, 150.0)
\tr.add_child(vfx_parent)
\tvar ring := Pilot2DVfx2D.spawn_impact_ring(vfx_parent, Vector2(50.0, 40.0))
\tvar sparks := Pilot2DVfx2D.spawn_spark_burst(vfx_parent, Vector2(50.0, 40.0))
\tvar dust := Pilot2DVfx2D.spawn_dust_puff(vfx_parent, Vector2(50.0, 40.0))
\t_check(ring.global_position.distance_to(Vector2(50.0, 40.0)) < 0.01, "spawn_impact_ring global_position wrong: " + str(ring.global_position))
\t_check(sparks.global_position.distance_to(Vector2(50.0, 40.0)) < 0.01, "spawn_spark_burst global_position wrong: " + str(sparks.global_position))
\t_check(dust.global_position.distance_to(Vector2(50.0, 40.0)) < 0.01, "spawn_dust_puff global_position wrong: " + str(dust.global_position))
\tvar ribbon := Pilot2DVfx2D.create_motion_ribbon(vfx_parent)
\tribbon.max_point_age = 0.25
\tribbon.push_point(Vector2(0, 0))
\tribbon._process(0.15)
\tribbon.push_point(Vector2(10, 0))
\tribbon._process(0.15)
\t_check(ribbon.get_point_count() == 1, "MotionRibbon did not prune aged point, count=" + str(ribbon.get_point_count()))
\tribbon.clear_ribbon()
\t_check(ribbon.get_point_count() == 0 and ribbon._elapsed == 0.0, "MotionRibbon.clear_ribbon did not reset timestamps")
\t# P8.2-A8: AnalyticalSpring single 0.04 step advances positively and matches two 0.02 substeps within 1e-4
\tvar sp1 := Pilot2DJuiceDirector2D.create_spring(Vector2.ZERO, 3.2, 0.72, 0.25)
\tvar sp2 := Pilot2DJuiceDirector2D.create_spring(Vector2.ZERO, 3.2, 0.72, 0.25)
\tvar p_one := sp1.step(0.04, Vector2(100.0, 0.0))
\tsp2.step(0.02, Vector2(100.0, 0.0))
\tvar p_two := sp2.step(0.02, Vector2(100.0, 0.0))
\t_check(p_one.x > 0.0, "AnalyticalSpring 0.04 step did not advance positively")
\t_check(p_one.distance_to(p_two) < 1e-4, "AnalyticalSpring 0.04 vs 2x0.02 diff=" + str(p_one.distance_to(p_two)))
\tprint("P8_UNIT_GODOT_OK")
\tquit(0)
`,
      'utf8',
    );
    const rt = spawnSync(godotBin, ['--headless', '--path', dir, '--script', 'res://p8_rt_probe.gd'], {
      shell: false,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(rt.status, 0, rt.stderr || rt.stdout);
    assert.match(rt.stdout, /P8_UNIT_GODOT_OK/);
    assert.doesNotMatch(rt.stderr, /SCRIPT ERROR/);

    // P81-A4: vendor pilot2d_presentation/ + shaders/ into res://addons/custom_vendor/p8/...
    const vendorDir = makeTempDir('p81-vendor-');
    try {
      const vendorBase = path.join(vendorDir, 'addons', 'custom_vendor', 'p8');
      fs.cpSync(path.join(dir, 'scripts', 'pilot2d_presentation'), path.join(vendorBase, 'scripts', 'pilot2d_presentation'), { recursive: true });
      fs.cpSync(path.join(dir, 'shaders'), path.join(vendorBase, 'shaders'), { recursive: true });
      fs.writeFileSync(path.join(vendorDir, 'project.godot'), '[application]\nconfig/name="VendorTest"\n', 'utf8');
      const vImp = spawnSync(godotBin, ['--headless', '--path', vendorDir, '--import', '--quit'], {
        shell: false,
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.equal(vImp.status, 0, vImp.stderr || vImp.stdout);
      const vProbe = path.join(vendorDir, 'vendor_probe.gd');
      fs.writeFileSync(
        vProbe,
        `extends SceneTree
func _init() -> void:
\tcall_deferred("_run")
func _check(ok: bool, msg: String) -> void:
\tif not ok:
\t\tpush_error(msg)
\t\tquit(1)
func _run() -> void:
\tvar r := Node2D.new()
\troot.add_child(r)
\t# P8.2-A10: attach_lit_sprite MUST load vendored shader BEFORE any Pilot2DAtmosphere2D.new()
\tvar sp_pre := Sprite2D.new()
\tr.add_child(sp_pre)
\tvar img_pre := Image.create(8, 8, false, Image.FORMAT_RGBA8)
\timg_pre.fill(Color(1, 1, 1, 1))
\tvar rim_pre := Pilot2DAtmosphere2D.attach_lit_sprite(sp_pre, ImageTexture.create_from_image(img_pre))
\t_check(rim_pre != null and rim_pre.shader != null, "vendored pre-_init rim shader missing")
\t_check(rim_pre.shader.resource_path.begins_with("res://addons/custom_vendor/p8/"), "pre-_init rim shader not loaded from vendor path: " + rim_pre.shader.resource_path)
\tvar atmo := Pilot2DAtmosphere2D.new()
\tr.add_child(atmo)
\tvar gm := atmo.get_grade_material()
\t_check(gm != null and gm.shader != null, "vendored cinema shader missing")
\t_check(gm.shader.resource_path.begins_with("res://addons/custom_vendor/p8/"), "cinema shader not loaded from vendor path: " + gm.shader.resource_path)
\tvar sp := Sprite2D.new()
\tr.add_child(sp)
\tvar img := Image.create(8, 8, false, Image.FORMAT_RGBA8)
\timg.fill(Color(1, 1, 1, 1))
\tvar rim_mat := Pilot2DAtmosphere2D.attach_lit_sprite(sp, ImageTexture.create_from_image(img))
\t_check(rim_mat != null and rim_mat.shader != null, "vendored rim shader missing")
\t_check(rim_mat.shader.resource_path.begins_with("res://addons/custom_vendor/p8/"), "rim shader not loaded from vendor path: " + rim_mat.shader.resource_path)
\tvar tr := Pilot2DTransitionLayer.new()
\tr.add_child(tr)
\ttr.set_progress(0.5, &"iris")
\t_check(tr._mat != null and tr._mat.shader != null, "vendored transition shader missing")
\t_check(tr._mat.shader.resource_path.begins_with("res://addons/custom_vendor/p8/"), "transition shader not loaded from vendor path: " + tr._mat.shader.resource_path)
\tvar j := Pilot2DJuiceDirector2D.new()
\tr.add_child(j)
\tvar vfx_s := j._get_vfx_script()
\t_check(vfx_s != null, "vendored vfx_burst_2d.gd missing")
\t_check(vfx_s.resource_path.begins_with("res://addons/custom_vendor/p8/"), "vfx script not loaded from vendor path: " + vfx_s.resource_path)
\tvar vfx_parent := Node2D.new()
\tr.add_child(vfx_parent)
\tj.impact_punch(sp, Vector2(10, 10), Vector2.RIGHT, 0.5, vfx_parent)
\t_check(vfx_parent.get_child_count() >= 1, "vendored impact_punch did not spawn VFX")
\tj.clear_hitstop()
\tprint("P81_VENDOR_OK")
\tquit(0)
`,
        'utf8',
      );
      const vRt = spawnSync(godotBin, ['--headless', '--path', vendorDir, '--script', 'res://vendor_probe.gd'], {
        shell: false,
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.equal(vRt.status, 0, vRt.stderr || vRt.stdout);
      assert.match(vRt.stdout, /P81_VENDOR_OK/);
      assert.doesNotMatch(vRt.stderr, /SCRIPT ERROR|ERROR:/);
    } finally {
      fs.rmSync(vendorDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
