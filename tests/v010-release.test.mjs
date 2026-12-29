import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createImage, encodePng, fillRect } from '../src/imaging/png.mjs';
import { applyFloodMatte, applyMatte } from '../src/imaging/matte.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');
const DEMO_ART_BIBLE = path.resolve('examples/stylized-noir-demo/art-bible.json');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliSub(args) {
  const env = { ...process.env };
  delete env.PILOT2D_ALLOW_LOCAL_GUI;
  const stdout = execFileSync(process.execPath, [BIN, ...args], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  return JSON.parse(stdout);
}

test('R1: flood matte --clean-pockets clears enclosed flat #8FA69A pocket while preserving white bowtie and is off by default', () => {
  const img = createImage(80, 80, [143, 166, 154, 255]); // #8FA69A sage background
  // Dark torso / armor silhouette
  fillRect(img, 14, 10, 52, 60, [36, 42, 54, 255]);
  // Enclosed flat #8FA69A arm-waist pocket (12x16 = 192px)
  fillRect(img, 20, 32, 12, 16, [143, 166, 154, 255]);
  // Enclosed pure-white #FFFFFF bowtie (14x10 = 140px)
  fillRect(img, 42, 22, 14, 10, [255, 255, 255, 255]);
  // Small 2x2 = 4px enclosed dot (< 6px threshold) -> must stay opaque
  fillRect(img, 50, 50, 2, 2, [143, 166, 154, 255]);
  // Enclosed shaded interior patch with high variance -> must stay opaque
  for (let y = 50; y < 60; y += 1) {
    for (let x = 22; x < 34; x += 1) {
      const i = (y * 80 + x) * 4;
      const wave = ((x + y) % 2 === 0) ? 20 : -20;
      img.data[i] = 143 + wave;
      img.data[i + 1] = 166 + wave;
      img.data[i + 2] = 154 + wave;
      img.data[i + 3] = 255;
    }
  }

  // Default (backwards-compatible): cleanPockets omitted
  const off = applyFloodMatte(img, { keyColor: '#8FA69A', tolerance: 24, feather: 18 });
  assert.equal(off.meta.cleanedPocketCount, 0);
  assert.equal(off.meta.cleanedPocketPixels, 0);
  assert.equal(off.image.data[3], 0, 'exterior background removed');
  assert.equal(off.image.data[(40 * 80 + 26) * 4 + 3], 255, 'pocket preserved when cleanPockets is off');
  assert.equal(off.image.data[(26 * 80 + 48) * 4 + 3], 255, 'white bowtie preserved when off');

  // Enabled via applyMatte wrapper
  const on = applyMatte(img, 'flood', { keyColor: '#8FA69A', tolerance: 24, feather: 18, cleanPockets: true });
  assert.equal(on.meta.cleanedPocketCount, 1);
  assert.equal(on.meta.cleanedPocketPixels, 192);
  assert.equal(on.image.data[(40 * 80 + 26) * 4 + 3], 0, 'enclosed #8FA69A pocket cleared');
  assert.equal(on.image.data[(26 * 80 + 48) * 4 + 3], 255, 'white bowtie 100% opaque');
  assert.equal(on.image.data[(26 * 80 + 48) * 4], 255, 'white bowtie R intact');
  assert.equal(on.image.data[(26 * 80 + 48) * 4 + 1], 255, 'white bowtie G intact');
  assert.equal(on.image.data[(26 * 80 + 48) * 4 + 2], 255, 'white bowtie B intact');
  assert.equal(on.image.data[(50 * 80 + 50) * 4 + 3], 255, 'tiny 4px enclosed dot preserved');
  assert.equal(on.image.data[(55 * 80 + 28) * 4 + 3], 255, 'high-variance shaded patch preserved');
  assert.ok(on.meta.residualHaloPct < 1.0, `expected residualHaloPct < 1%, got ${on.meta.residualHaloPct}`);
});

test('R1: pilot2d asset prep CLI forwards --clean-pockets cleanly and defaults off', () => {
  const tmp = makeTempDir('pilot2d-v010-prep-');
  try {
    const img = createImage(64, 64, [143, 166, 154, 255]);
    fillRect(img, 10, 8, 44, 48, [32, 36, 48, 255]);
    fillRect(img, 18, 28, 10, 12, [143, 166, 154, 255]); // 120px enclosed pocket
    fillRect(img, 36, 18, 10, 8, [255, 255, 255, 255]); // white bowtie
    const inputPath = path.join(tmp, 'fighter.png');
    fs.writeFileSync(inputPath, encodePng(img));

    const offRes = runCliSub([
      'asset', 'prep', inputPath,
      '--art-bible', DEMO_ART_BIBLE,
      '--out', path.join(tmp, 'out-off'),
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--tolerance', '24',
      '--feather', '18',
      '--json',
    ]);
    assert.equal(offRes.ok, true);
    assert.equal(offRes.matte.cleanedPocketCount, 0);
    assert.equal(offRes.matte.cleanedPocketPixels, 0);

    const onRes = runCliSub([
      'asset', 'prep', inputPath,
      '--art-bible', DEMO_ART_BIBLE,
      '--out', path.join(tmp, 'out-on'),
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--tolerance', '24',
      '--feather', '18',
      '--clean-pockets',
      '--json',
    ]);
    assert.equal(onRes.ok, true);
    assert.equal(onRes.matte.cleanedPocketCount, 1);
    assert.equal(onRes.matte.cleanedPocketPixels, 120);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R2: v0.1.0 package metadata, bilingual READMEs, CHANGELOG, LICENSE, and GitHub workflows are consistent', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.equal(pkg.name, 'pilot2d');
  assert.match(String(pkg.version), /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.author, 'tony-sha');
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});
  assert.equal(pkg.repository?.type, 'git');
  assert.match(String(pkg.repository?.url), /github\.com\/tony-sha\/pilot2d\.git$/);
  assert.match(String(pkg.homepage), /github\.com\/tony-sha\/pilot2d/);
  assert.match(String(pkg.bugs?.url), /github\.com\/tony-sha\/pilot2d\/issues$/);
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length >= 8);
  for (const entry of ['bin/', 'src/', 'templates/', 'examples/', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(entry), `package.json files missing ${entry}`);
  }

  const license = fs.readFileSync(path.resolve('LICENSE'), 'utf8');
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2026 tony-sha/);

  const changelog = fs.readFileSync(path.resolve('CHANGELOG.md'), 'utf8');
  assert.match(changelog, /^## \[0\.1\.0\]/m);
  assert.match(changelog, /--clean-pockets/);

  const expectedAssets = [
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-animated.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-lancer-before-after-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/portrait-lock-studio-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/dojo-action-filmstrip.png',
  ];
  for (const docFile of ['README.md', 'README.zh-CN.md']) {
    const content = fs.readFileSync(path.resolve(docFile), 'utf8');
    assert.match(content, /README\.md/);
    assert.match(content, /README\.zh-CN\.md/);
    assert.match(content, /img\.shields\.io/);
    assert.match(content, /--clean-pockets/);
    for (const url of expectedAssets) {
      assert.ok(content.includes(url), `${docFile} missing release asset URL ${url}`);
    }
    for (const timingKey of ['spriteGenMs', 'pilot2dBuildMs', 'godotPreflightMs', 'vmVerifyMs']) {
      assert.ok(content.includes(timingKey), `${docFile} missing separate timing key ${timingKey}`);
    }
  }

  const ciYml = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
  assert.match(ciYml, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(ciYml, /\[20,\s*22\]/);
  assert.match(ciYml, /env -u PILOT2D_ALLOW_LOCAL_GUI npm test/);
  assert.match(ciYml, /npm pack --dry-run/);

  const relYml = fs.readFileSync(path.resolve('.github/workflows/release.yml'), 'utf8');
  assert.match(relYml, /permissions:\s*\n\s*contents:\s*write\s*\n\s*id-token:\s*write/);
  assert.match(relYml, /tags:/);
  assert.match(relYml, /v\*/);
  assert.match(relYml, /NPM_TOKEN/);
  assert.match(relYml, /gh release create/);
  assert.match(relYml, /env -u PILOT2D_ALLOW_LOCAL_GUI npm test/);
});

test('R5: new release docs, workflows, and test pass strict privacy and unsafe-exec hygiene', () => {
  const files = [
    'package.json',
    'LICENSE',
    'CHANGELOG.md',
    'README.md',
    'README.zh-CN.md',
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
    'tests/v010-release.test.mjs',
  ];
  const forbidden = [
    new RegExp('/Use' + 'rs/'),
    new RegExp('byte' + 'dance', 'i'),
    new RegExp('crimson' + '-fog', 'i'),
    new RegExp('\\u7ea2\\u96fe\\u5e84\\u56ed'),
    new RegExp('shell\\s*:\\s*true'),
    new RegExp('exec' + 'Sync\\s*\\('),
    new RegExp('\\bex' + 'ec\\s*\\('),
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.resolve(rel), 'utf8');
    for (const re of forbidden) {
      assert.equal(re.test(content), false, `Forbidden pattern ${re} found in ${rel}`);
    }
  }
});
