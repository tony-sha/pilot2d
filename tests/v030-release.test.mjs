import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve('bin/pilot2d.mjs');
const PLUGIN_CFG = path.resolve('templates/godot4-2d/addons/pilot2d_runtime/plugin.cfg');

function runCli(args, envOverrides = {}) {
  const env = { ...process.env, ...envOverrides };
  delete env.PILOT2D_ALLOW_LOCAL_GUI;
  return spawnSync(process.execPath, [BIN, ...args], {
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
}

test('V030-A1: package.json, plugin.cfg, and CLI --version/-v/--json align on 0.3.0 with zero dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.equal(pkg.name, 'pilot2d');
  assert.equal(pkg.version, '0.3.0');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.engines?.node, '>=20.0.0');
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});
  for (const entry of ['bin/', 'src/', 'templates/', 'examples/', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(entry), `package.json files missing ${entry}`);
  }

  const pluginCfg = fs.readFileSync(PLUGIN_CFG, 'utf8');
  assert.match(pluginCfg, /^version="0\.3\.0"$/m, `expected plugin.cfg version="0.3.0", got:\n${pluginCfg}`);

  const verRes = runCli(['--version']);
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.equal(verRes.stdout.trim(), '0.3.0');

  const shortVerRes = runCli(['-v']);
  assert.equal(shortVerRes.status, 0, shortVerRes.stderr);
  assert.equal(shortVerRes.stdout.trim(), '0.3.0');

  const jsonVerRes = runCli(['--version', '--json']);
  assert.equal(jsonVerRes.status, 0, jsonVerRes.stderr);
  assert.deepEqual(JSON.parse(jsonVerRes.stdout), { version: '0.3.0' });

  // Export subcommand --version must NOT be hijacked by top-level --version
  const exportHelpRes = runCli(['export', '--version', '1.0.0', '--help']);
  assert.equal(exportHelpRes.status, 0);
  assert.match(exportHelpRes.stdout, /Usage:/);
});

test('V030-A2: CHANGELOG.md and bilingual READMEs document v0.3.0 cleanly and preserve v0.1.0 release assets', () => {
  const changelog = fs.readFileSync(path.resolve('CHANGELOG.md'), 'utf8');
  const firstHeading = changelog.match(/^## \[[^\]]+\]/m);
  assert.ok(firstHeading && firstHeading[0] === '## [0.3.0]', `expected top heading ## [0.3.0], got ${firstHeading?.[0]}`);
  assert.match(changelog, /^## \[0\.3\.0\] - 2026-12-31$/m);
  assert.match(changelog, /^## \[0\.2\.0\]/m);
  assert.match(changelog, /^## \[0\.1\.0\]/m);
  for (const token of [
    'web smoke --actions',
    'audio sfx',
    '--loop-check',
    'sheet-ingest',
    '--strict-joints',
    'asset normal-map',
    'pilot2d_cinema_grade.gdshader',
    'pilot2d_sprite_rim_light.gdshader',
    'pilot2d_transition.gdshader',
    'v_modulate',
    'Mach-O',
    'hasBeenActive',
    'PipeWrap',
    'g_gl + g_dx === 255',
  ]) {
    assert.ok(changelog.includes(token), `CHANGELOG.md missing expected v0.3.0 token: ${token}`);
  }

  const v010Assets = [
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-animated.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-lancer-before-after-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/portrait-lock-studio-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/dojo-action-filmstrip.png',
  ];

  const readmeEn = fs.readFileSync(path.resolve('README.md'), 'utf8');
  assert.match(readmeEn, /^## What's New in `v0\.3\.0`$/m);
  assert.match(readmeEn, /release history \(`v0\.3\.0`, `v0\.2\.0`, `v0\.1\.0`\)/);

  const readmeZh = fs.readFileSync(path.resolve('README.zh-CN.md'), 'utf8');
  assert.match(readmeZh, /^## `v0\.3\.0` 新增能力$/m);
  assert.match(readmeZh, /发布日志（`v0\.3\.0`、`v0\.2\.0`、`v0\.1\.0`）/);

  for (const [docFile, content] of [['README.md', readmeEn], ['README.zh-CN.md', readmeZh]]) {
    for (const url of v010Assets) {
      assert.ok(content.includes(url), `${docFile} missing v0.1.0 asset URL ${url}`);
    }
    for (const token of [
      'web smoke --actions',
      'audio sfx',
      '--loop-check',
      'sheet-ingest',
      '--strict-joints',
      'normal-map',
      'pilot2d_sprite_rim_light.gdshader',
      'v_modulate',
      'hasBeenActive',
      'Mach-O',
    ]) {
      assert.ok(content.includes(token), `${docFile} missing expected v0.3.0 token: ${token}`);
    }
  }

  // Presentation & shader assets referenced by v0.3.0 release notes must exist
  const requiredAssets = [
    'templates/godot4-2d/shaders/pilot2d_cinema_grade.gdshader',
    'templates/godot4-2d/shaders/pilot2d_sprite_rim_light.gdshader',
    'templates/godot4-2d/shaders/pilot2d_transition.gdshader',
    'templates/godot4-2d/scripts/pilot2d_presentation/atmosphere_2d.gd',
    'templates/godot4-2d/scripts/pilot2d_presentation/camera_rig_2d.gd',
    'templates/godot4-2d/scripts/pilot2d_presentation/foley_player_2d.gd',
    'templates/godot4-2d/scripts/pilot2d_presentation/juice_director_2d.gd',
    'templates/godot4-2d/scripts/pilot2d_presentation/portrait_stage_2d.gd',
    'templates/godot4-2d/scripts/pilot2d_presentation/transition_layer.gd',
    'templates/godot4-2d/scripts/pilot2d_presentation/ui_polish.gd',
    'templates/godot4-2d/scripts/pilot2d_presentation/vfx_burst_2d.gd',
  ];
  for (const rel of requiredAssets) {
    assert.ok(fs.existsSync(path.resolve(rel)), `missing presentation asset ${rel}`);
  }
  const rimShader = fs.readFileSync(path.resolve('templates/godot4-2d/shaders/pilot2d_sprite_rim_light.gdshader'), 'utf8');
  assert.match(rimShader, /varying vec4 v_modulate;/);
  assert.match(rimShader, /void vertex\(\)\s*\{[\s\S]*?v_modulate\s*=\s*COLOR;/);
});

test('V030-A4: tracked repo has zero binaries, zero privacy leaks, and clean npm pack manifest', () => {
  const lsRes = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8', shell: false });
  assert.equal(lsRes.status, 0, lsRes.stderr);
  const tracked = lsRes.stdout.split('\0').filter(Boolean);
  assert.ok(tracked.length > 0);

  const binaryExtRe = /\.(?:png|apng|jpe?g|webp|gif|bmp|ico|mp4|mov|webm|mp3|wav|ogg|zip|tar|gz|tgz|wasm|pck|exe|dll|dylib|so|dmg|apk|aab|ttf|otf|woff2?)$/i;
  const hostPathRe = new RegExp('/Use' + 'rs/');
  const hostPathExemptTests = new Set([
    'tests/e2e-godot4.test.mjs',
    'tests/init-driver.test.mjs',
    'tests/p3a-lint-font.test.mjs',
    'tests/p4b-shader-audio-fuzz-perf.test.mjs',
    'tests/p4c-combat-motion.test.mjs',
    'tests/p5a-matte-portrait-aesthetic.test.mjs',
  ]);
  const forbiddenTextPatterns = [
    new RegExp('byte' + 'dance', 'i'),
    new RegExp('sha' + 'qiutong', 'i'),
    new RegExp('xia' + 'kexing', 'i'),
    new RegExp('\\u971e\\u5ba2\\u884c'),
    new RegExp('blame' + '-the-dog', 'i'),
    new RegExp('\\u72d7\\u5e72\\u7684'),
    new RegExp('crimson' + '-fog', 'i'),
    new RegExp('\\u7ea2\\u96fe\\u5e84\\u56ed'),
    new RegExp('dun' + 'huang', 'i'),
    new RegExp('\\[MET' + 'RIC\\]'),
    new RegExp('tier' + '=L3'),
    new RegExp('ghp_[A-Za-z0-9]{20,}'),
    new RegExp('github_pat_[A-Za-z0-9_]{20,}'),
    new RegExp('npm_[A-Za-z0-9]{20,}'),
    new RegExp('AKIA[0-9A-Z]{16}'),
    new RegExp('\\b(?:10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3})\\b'),
  ];

  const badBinaries = [];
  const hits = [];
  for (const rel of tracked) {
    if (binaryExtRe.test(rel)) {
      badBinaries.push(rel);
      continue;
    }
    const raw = fs.readFileSync(path.resolve(rel));
    if (raw.includes(0)) {
      badBinaries.push(`${rel} (contains NUL byte)`);
      continue;
    }
    const content = raw.toString('utf8');
    if (!hostPathExemptTests.has(rel) && hostPathRe.test(content)) {
      hits.push(`${rel}: ${hostPathRe}`);
    }
    for (const re of forbiddenTextPatterns) {
      if (re.test(content)) {
        hits.push(`${rel}: ${re}`);
      }
    }
  }
  assert.deepEqual(badBinaries, [], `tracked binary files found: ${badBinaries.join(', ')}`);
  assert.deepEqual(hits, [], `hygiene hits found:\n${hits.join('\n')}`);

  // Verify npm pack --dry-run manifest integrity
  const packRes = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
  assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);
  const packList = JSON.parse(packRes.stdout);
  assert.ok(Array.isArray(packList) && packList.length === 1);
  const packInfo = packList[0];
  assert.equal(packInfo.name, 'pilot2d');
  assert.equal(packInfo.version, '0.3.0');
  assert.equal(packInfo.filename, 'pilot2d-0.3.0.tgz');
  assert.deepEqual(packInfo.bundled, []);

  const packedPaths = new Set((packInfo.files || []).map((f) => f.path));
  for (const required of [
    'package.json',
    'bin/pilot2d.mjs',
    'CHANGELOG.md',
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    'templates/godot4-2d/addons/pilot2d_runtime/plugin.cfg',
    'templates/godot4-2d/shaders/pilot2d_cinema_grade.gdshader',
    'templates/godot4-2d/shaders/pilot2d_sprite_rim_light.gdshader',
    'templates/godot4-2d/shaders/pilot2d_transition.gdshader',
    'templates/godot4-2d/scripts/pilot2d_presentation/juice_director_2d.gd',
  ]) {
    assert.ok(packedPaths.has(required), `npm pack manifest missing ${required}`);
  }

  for (const filePath of packedPaths) {
    assert.equal(binaryExtRe.test(filePath), false, `npm pack contains binary file: ${filePath}`);
    assert.equal(filePath.startsWith('tests/'), false, `npm pack must exclude tests/: ${filePath}`);
    assert.equal(filePath.startsWith('docs/'), false, `npm pack must exclude docs/: ${filePath}`);
    assert.equal(filePath.startsWith('.github/'), false, `npm pack must exclude .github/: ${filePath}`);
    const content = fs.readFileSync(path.resolve(filePath), 'utf8');
    assert.equal(hostPathRe.test(content), false, `shipped file ${filePath} contains host path`);
    for (const re of forbiddenTextPatterns) {
      assert.equal(re.test(content), false, `shipped file ${filePath} matched forbidden pattern ${re}`);
    }
  }
});
