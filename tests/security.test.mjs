import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { escapeMarkup, resolveContainedPath, writeFileContained } from '../src/security/safe-io.mjs';
import { createImage, encodePng } from '../src/imaging/png.mjs';
import { buildPairedAtlas } from '../src/imaging/atlas.mjs';
import { formatAtlasTextureTres, formatCanvasTextureTres } from '../src/imaging/godot-resources.mjs';
import { prepAudioAsset } from '../src/audio/prep.mjs';
import { composeReport } from '../src/visual/contact-sheet.mjs';

test('path containment blocks .. traversal, absolute override, NUL bytes, and symlink escapes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-sec-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-outside-'));
  try {
    const secretFile = path.join(outside, 'secret.png');
    fs.writeFileSync(secretFile, 'secret');
    fs.symlinkSync(secretFile, path.join(tmp, 'link.png'));

    assert.throws(() => resolveContainedPath(tmp, '../etc/passwd'), /PATH_TRAVERSAL|traversal/i);
    assert.throws(() => resolveContainedPath(tmp, '/etc/passwd'), /absolute/i);
    assert.throws(() => resolveContainedPath(tmp, 'a\0b.png'), /NUL/i);
    assert.throws(() => resolveContainedPath(tmp, 'link.png'), /symlink/i);

    // Dangling symlink pointing outside root (must be rejected even when mustExist=false!)
    const danglingOutside = path.join(outside, 'does-not-exist.png');
    fs.symlinkSync(danglingOutside, path.join(tmp, 'dangling.png'));
    assert.throws(
      () => resolveContainedPath(tmp, 'dangling.png', { mustExist: false }),
      /dangling symlink/i,
    );
    assert.throws(
      () => writeFileContained(tmp, 'dangling.png', 'pwn'),
      /symlink/i,
    );
    assert.equal(fs.existsSync(danglingOutside), false);

    // Dangling ancestor directory symlink pointing outside root
    const danglingDir = path.join(outside, 'nonexistent-dir');
    fs.symlinkSync(danglingDir, path.join(tmp, 'bad-dir'));
    assert.throws(
      () => writeFileContained(tmp, 'bad-dir/out.png', 'pwn'),
      /dangling symlink/i,
    );

    // Leaf symlink pointing INSIDE root is still rejected when writing
    const insideTarget = path.join(tmp, 'real.txt');
    fs.writeFileSync(insideTarget, 'orig');
    fs.symlinkSync(insideTarget, path.join(tmp, 'inside-link.txt'));
    assert.throws(
      () => writeFileContained(tmp, 'inside-link.txt', 'overwrite'),
      /refusing to write through symlink/i,
    );
    assert.equal(fs.readFileSync(insideTarget, 'utf8'), 'orig');

    assert.equal(resolveContainedPath(tmp, 'sub/ok.png'), path.join(path.resolve(tmp), 'sub/ok.png'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('SVG and HTML XSS payloads are strictly escaped in contact-sheet.svg and report.html', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-xss-'));
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.writeFileSync(path.join(framesDir, '01.png'), encodePng(createImage(32, 24, [40, 40, 40, 255])));

    const xss = `<script>alert("xss")</script>&'`;
    assert.equal(escapeMarkup(xss), '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&amp;&#39;');

    const telemetry = {
      runner: xss,
      engineVersion: 'v1',
      seed: 1,
      resolution: [32, 24],
      fixedFps: 60,
      startupMs: 1,
      runtimeErrors: 0,
      warnings: 0,
      avgFps: 60,
      onePercentLowFps: 60,
      maxDrawCalls: 1,
      checkpoints: [
        { id: xss, frameFile: '01.png', frameIndex: 0, avgFps: 60, drawCalls: 1, errors: 0 },
      ],
    };
    composeReport({ telemetry, framesDir, outDir });
    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    const svg = fs.readFileSync(path.join(outDir, 'contact-sheet.svg'), 'utf8');
    assert.doesNotMatch(html, /<script>/i);
    assert.doesNotMatch(svg, /<script>/i);
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(svg.includes('&lt;script&gt;'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shell metacharacters in filenames never execute commands', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-shell-'));
  try {
    const marker = path.join(tmp, 'pwned');
    const nastyName = `clip;touch ${marker.replaceAll('/', '_')}$(id).wav`;
    const nastyPath = path.join(tmp, nastyName);
    const outDir = path.join(tmp, 'out');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.1',
      '-c:a', 'pcm_s16le', nastyPath,
    ]);
    execFileSync(process.execPath, [
      path.resolve('bin/pilot2d.mjs'),
      'audio', 'prep', nastyPath, '--role', 'sfx', '--out', outDir, '--json',
    ]);
    assert.equal(fs.existsSync(marker), false);
    assert.ok(fs.existsSync(path.join(outDir, 'audio-manifest.json')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dangling and escaping symlinks are blocked across asset prep, atlas, audio prep, and compose', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-sym-e2e-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-sym-ext-'));
  try {
    const sprite = encodePng(createImage(16, 16, [200, 180, 150, 255]));
    const inDir = path.join(tmp, 'in');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    const srcPng = path.join(tmp, 'item.png');
    fs.writeFileSync(srcPng, sprite);

    // 1. asset prep: dangling symlink on output diffuse/normal/.tres
    const prepOut = path.join(tmp, 'prep-out');
    fs.mkdirSync(prepOut, { recursive: true });
    const extPrep = path.join(outside, 'escaped.png');
    fs.symlinkSync(extPrep, path.join(prepOut, 'item.png'));
    let prepExit = 0;
    try {
      execFileSync(process.execPath, [
        path.resolve('bin/pilot2d.mjs'),
        'asset', 'prep', srcPng,
        '--art-bible', path.resolve('examples/stylized-noir-demo/art-bible.json'),
        '--out', prepOut, '--matte', 'none', '--godot-tres', '--json',
      ], { stdio: 'pipe' });
    } catch (err) {
      prepExit = err.status;
    }
    assert.equal(prepExit, 2);
    assert.equal(fs.existsSync(extPrep), false);

    // 2. asset atlas: escaping input diffuse symlink
    const extDiffuse = path.join(outside, 'ext_sprite.png');
    fs.writeFileSync(extDiffuse, sprite);
    fs.symlinkSync(extDiffuse, path.join(inDir, 'ext_sprite.png'));
    assert.throws(
      () => buildPairedAtlas({ inputDir: inDir, outDir, extrude: 2, format: 'godot' }),
      /symlink/i,
    );
    fs.unlinkSync(path.join(inDir, 'ext_sprite.png'));

    // 2b. asset atlas: escaping input normal map symlink
    fs.writeFileSync(path.join(inDir, 'ok.png'), sprite);
    const extNormal = path.join(outside, 'ok_n.png');
    fs.writeFileSync(extNormal, sprite);
    fs.symlinkSync(extNormal, path.join(inDir, 'ok_n.png'));
    assert.throws(
      () => buildPairedAtlas({ inputDir: inDir, outDir, extrude: 2, format: 'godot' }),
      /symlink/i,
    );
    fs.unlinkSync(path.join(inDir, 'ok_n.png'));

    // 2c. asset atlas: dangling symlink on output atlas.png or .tres
    const extAtlas = path.join(outside, 'atlas.png');
    fs.symlinkSync(extAtlas, path.join(outDir, 'atlas.png'));
    assert.throws(
      () => buildPairedAtlas({ inputDir: inDir, outDir, extrude: 2, format: 'godot' }),
      /symlink/i,
    );
    assert.equal(fs.existsSync(extAtlas), false);
    fs.unlinkSync(path.join(outDir, 'atlas.png'));

    const extTres = path.join(outside, 'ok.tres');
    fs.symlinkSync(extTres, path.join(outDir, 'ok.tres'));
    assert.throws(
      () => buildPairedAtlas({ inputDir: inDir, outDir, extrude: 2, format: 'godot' }),
      /symlink/i,
    );
    assert.equal(fs.existsSync(extTres), false);
    assert.equal(fs.existsSync(path.join(outDir, 'atlas.png')), false, 'pre-validation must prevent partial writes');

    // 3. audio prep: dangling symlink on ffmpeg output & manifest
    const audioIn = path.join(tmp, 'tone.wav');
    const audioOut = path.join(tmp, 'audio-out');
    fs.mkdirSync(audioOut, { recursive: true });
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.1',
      '-c:a', 'pcm_s16le', audioIn,
    ], { stdio: 'pipe' });
    const extWav = path.join(outside, 'tone.wav');
    fs.symlinkSync(extWav, path.join(audioOut, 'tone.wav'));
    assert.throws(
      () => prepAudioAsset({ inputPath: audioIn, role: 'sfx', outDir: audioOut }),
      /symlink/i,
    );
    assert.equal(fs.existsSync(extWav), false);
    fs.unlinkSync(path.join(audioOut, 'tone.wav'));

    const extManifest = path.join(outside, 'audio-manifest.json');
    fs.symlinkSync(extManifest, path.join(audioOut, 'audio-manifest.json'));
    assert.throws(
      () => prepAudioAsset({ inputPath: audioIn, role: 'sfx', outDir: audioOut }),
      /symlink/i,
    );
    assert.equal(fs.existsSync(extManifest), false);

    // 4. compose: dangling symlink on report.html & replay.mp4
    const framesDir = path.join(tmp, 'frames');
    const repOut = path.join(tmp, 'rep-out');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.mkdirSync(repOut, { recursive: true });
    fs.writeFileSync(path.join(framesDir, '01.png'), sprite);
    const extHtml = path.join(outside, 'report.html');
    fs.symlinkSync(extHtml, path.join(repOut, 'report.html'));
    const telemetry = {
      runner: 'r', engineVersion: 'v1', seed: 1, resolution: [16, 16],
      fixedFps: 60, startupMs: 1, runtimeErrors: 0, warnings: 0,
      avgFps: 60, onePercentLowFps: 60, maxDrawCalls: 1,
      checkpoints: [{ id: 'c1', frameFile: '01.png', frameIndex: 0, avgFps: 60, drawCalls: 1, errors: 0 }],
    };
    assert.throws(
      () => composeReport({ telemetry, framesDir, outDir: repOut }),
      /symlink/i,
    );
    assert.equal(fs.existsSync(extHtml), false);
    fs.unlinkSync(path.join(repOut, 'report.html'));

    const extMp4 = path.join(outside, 'replay.mp4');
    fs.symlinkSync(extMp4, path.join(repOut, 'replay.mp4'));
    assert.throws(
      () => composeReport({ telemetry, framesDir, outDir: repOut, video: true }),
      /symlink/i,
    );
    assert.equal(fs.existsSync(extMp4), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Godot .tres rejects newline, carriage return, quote, NUL, and non-finite coordinates', () => {
  for (const evil of [
    'res://a\n[sub_resource].png',
    'res://a\rb.png',
    'res://a"b.png',
    'res://a\0b.png',
    'res://a\\b.png',
    'res://../secret.png',
  ]) {
    assert.throws(
      () => formatCanvasTextureTres({ diffuseResPath: evil, normalResPath: 'res://n.png' }),
      /Unsafe Godot resource path/i,
    );
    assert.throws(
      () => formatAtlasTextureTres({ atlasResPath: evil, x: 0, y: 0, w: 10, h: 10 }),
      /Unsafe Godot resource path/i,
    );
  }
  assert.throws(
    () => formatAtlasTextureTres({ atlasResPath: 'res://atlas.png', x: Number.NaN, y: 0, w: 10, h: 10 }),
    /Invalid AtlasTexture/i,
  );
});

test('package.json has zero runtime dependencies and repo files pass privacy hygiene', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});

  const walk = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
  const files = [
    path.resolve('package.json'),
    path.resolve('README.md'),
    ...walk(path.resolve('bin')),
    ...walk(path.resolve('src')),
    ...walk(path.resolve('examples')),
  ];
  const forbidden = [
    new RegExp('/Use' + 'rs/'),
    new RegExp('byte' + 'dance', 'i'),
    new RegExp('crimson' + '-fog', 'i'),
    new RegExp('\\u7ea2\\u96fe\\u5e84\\u56ed'),
    /execSync\s*\(/,
    /\bexec\s*\(/,
  ];
  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8');
    for (const re of forbidden) {
      assert.equal(re.test(content), false, `Forbidden pattern ${re} found in ${path.relative(process.cwd(), f)}`);
    }
  }
});
