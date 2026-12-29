import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createImage, encodePng, fillRect } from '../src/imaging/png.mjs';
import { locateGodotBinary } from '../src/drivers/godot4.mjs';
import { validateAestheticAuditReport } from '../src/schema/aesthetic-audit.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

function makeSmoothSpritePng(size = 80) {
  const img = createImage(size, size, [0, 0, 0, 0]);
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size * 0.36;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (dist <= rOuter - 1.5) {
        const idx = (y * size + x) * 4;
        img.data[idx] = 48;
        img.data[idx + 1] = 74;
        img.data[idx + 2] = 112;
        img.data[idx + 3] = 255;
      } else if (dist < rOuter + 1.5) {
        const t = Math.max(0, Math.min(1, (rOuter + 1.5 - dist) / 3.0));
        const idx = (y * size + x) * 4;
        img.data[idx] = 48;
        img.data[idx + 1] = 74;
        img.data[idx + 2] = 112;
        img.data[idx + 3] = Math.round(t * 255);
      }
    }
  }
  return encodePng(img);
}

function makeJagged1BitPropPng(size = 80) {
  const img = createImage(size, size, [0, 0, 0, 0]);
  // Strictly binary alpha (0 or 255) rectangle >= 64x64 -> triggers AESTHETIC_1BIT_ALIASED_CLASH
  fillRect(img, 12, 12, size - 24, size - 24, [82, 64, 54, 255]);
  return encodePng(img);
}

function makeSeamlessBgPng(w = 64, h = 64) {
  const img = createImage(w, h, [42, 58, 72, 255]);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      img.data[idx] = 40 + (y % 8);
      img.data[idx + 1] = 56 + (y % 8);
      img.data[idx + 2] = 70 + (y % 8);
      img.data[idx + 3] = 255;
    }
  }
  return encodePng(img);
}

function makeOpaqueShotPng(w = 640, h = 360) {
  const img = createImage(w, h, [58, 72, 92, 255]);
  // Dead-black top 25% band to verify screenshot top-void detection
  fillRect(img, 0, 0, w, Math.floor(h * 0.25), [2, 2, 2, 255]);
  return encodePng(img);
}

test('V1a: --project with identical --sprites-dir and --props-dir classifies as sprite, not bg, and catches AESTHETIC_1BIT_ALIASED_CLASH', () => {
  const tmp = makeTempDir('pilot2d-v020-v1a-');
  try {
    const rigDir = path.join(tmp, 'assets/art/rig');
    fs.mkdirSync(rigDir, { recursive: true });
    fs.writeFileSync(path.join(rigDir, 'hero_smooth.png'), makeSmoothSpritePng(80));
    fs.writeFileSync(path.join(rigDir, 'prop_jagged.png'), makeJagged1BitPropPng(80));

    const outDir = path.join(tmp, 'out');
    const res = runCli([
      'aesthetic', 'audit',
      '--project', tmp,
      '--sprites-dir', 'assets/art/rig',
      '--props-dir', 'assets/art/rig',
      '--out', outDir,
      '--json',
    ]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(validateAestheticAuditReport(report).ok, true);
    assert.equal(report.summary.filesScanned, 2);
    assert.equal(report.summary.spritesChecked, 2);
    assert.equal(report.summary.backgroundsChecked, 0);
    const jagged = report.findings.find(
      (f) => f.code === 'AESTHETIC_1BIT_ALIASED_CLASH' && f.file === 'assets/art/rig/prop_jagged.png',
    );
    assert.ok(jagged, `expected AESTHETIC_1BIT_ALIASED_CLASH on prop_jagged.png, got ${JSON.stringify(report.findings)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1b: --project enforces strict bucket precedence screenshots > sprites > props > backgrounds even with nested dirs', () => {
  const tmp = makeTempDir('pilot2d-v020-v1b-');
  try {
    const artDir = path.join(tmp, 'assets/art');
    const rigDir = path.join(artDir, 'rig');
    const propsDir = path.join(artDir, 'props');
    const shotsDir = path.join(artDir, 'shots');
    fs.mkdirSync(rigDir, { recursive: true });
    fs.mkdirSync(propsDir, { recursive: true });
    fs.mkdirSync(shotsDir, { recursive: true });

    // Direct child of --backgrounds-dir -> background
    fs.writeFileSync(path.join(artDir, 'forest.png'), makeSeamlessBgPng(64, 64));
    // Child inside --sprites-dir (also contains "backdrop" hint!) -> must stay sprite
    fs.writeFileSync(path.join(rigDir, 'backdrop_hero.png'), makeSmoothSpritePng(80));
    // Child inside --props-dir (nested under --backgrounds-dir) -> must stay sprite & catch 1-bit jaggedness
    fs.writeFileSync(path.join(propsDir, 'barrel_jagged.png'), makeJagged1BitPropPng(80));
    // Child inside --screenshots (nested under --backgrounds-dir) -> must stay screenshot, no double-count
    fs.writeFileSync(path.join(shotsDir, 'frame01.png'), makeOpaqueShotPng(640, 360));

    const res = runCli([
      'aesthetic', 'audit',
      '--project', tmp,
      '--backgrounds-dir', 'assets/art',
      '--sprites-dir', 'assets/art/rig',
      '--props-dir', 'assets/art/props',
      '--screenshots', shotsDir,
      '--json',
    ]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(validateAestheticAuditReport(report).ok, true);
    assert.equal(report.summary.filesScanned, 4, 'must deduplicate overlapping screenshots dir');
    assert.equal(report.summary.screenshotsChecked, 1);
    assert.equal(report.summary.spritesChecked, 2);
    assert.equal(report.summary.backgroundsChecked, 1);

    const byFile = new Map(report.metrics.map((m) => [m.file, m.category]));
    assert.equal(byFile.get('assets/art/forest.png'), 'background');
    assert.equal(byFile.get('assets/art/rig/backdrop_hero.png'), 'sprite');
    assert.equal(byFile.get('assets/art/props/barrel_jagged.png'), 'sprite');
    assert.equal(byFile.get('assets/art/shots/frame01.png'), 'screenshot');

    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has('AESTHETIC_1BIT_ALIASED_CLASH'), 'expected prop 1-bit jaggedness check');
    assert.ok(codes.has('AESTHETIC_TOP_VOID_RATIO'), 'expected screenshot top-void check');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1c: --input preserves opaque viewport screenshot auto-classification and <640x360 sprite tile behavior', () => {
  const tmp = makeTempDir('pilot2d-v020-v1c-');
  try {
    const shotPath = path.join(tmp, 'capture.png');
    const tilePath = path.join(tmp, 'tile.png');
    fs.writeFileSync(shotPath, makeOpaqueShotPng(640, 360));
    fs.writeFileSync(tilePath, makeSeamlessBgPng(64, 64));

    const shotRes = runCli(['aesthetic', 'audit', '--input', shotPath, '--json']);
    assert.equal(shotRes.status, 1);
    const shotReport = JSON.parse(shotRes.stdout);
    assert.equal(shotReport.summary.screenshotsChecked, 1);
    assert.equal(shotReport.summary.spritesChecked, 0);

    const tileRes = runCli(['aesthetic', 'audit', '--input', tilePath, '--json']);
    assert.equal(tileRes.status, 0);
    const tileReport = JSON.parse(tileRes.stdout);
    assert.equal(tileReport.summary.spritesChecked, 1);
    assert.equal(tileReport.summary.screenshotsChecked, 0);

    const forcedRes = runCli(['aesthetic', 'audit', '--input', tilePath, '--as-screenshots', '--json']);
    assert.equal(forcedRes.status, 0);
    const forcedReport = JSON.parse(forcedRes.stdout);
    assert.equal(forcedReport.summary.screenshotsChecked, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V2: Pilot2DQuadrupedRig shoulder_max_offset_x clamp verified live in headless Godot 4', (t) => {
  let godot = null;
  try {
    godot = locateGodotBinary();
  } catch {
    godot = null;
  }
  if (!godot || !godot.binary) {
    t.skip('Godot binary not available in this environment');
    return;
  }

  const tmp = makeTempDir('pilot2d-v020-v2-');
  try {
    const projDir = path.join(tmp, 'proj');
    const initRes = runCli(['init', projDir, '--template', 'godot4-2d', '--json']);
    assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);

    const gdScript = `extends SceneTree

func _run_case(quad_script, limit_val: float) -> Dictionary:
\tvar q = quad_script.new()
\tq.shoulder_max_offset_x = limit_val
\tvar body := Node2D.new()
\tvar fl := Node2D.new()
\tvar fr := Node2D.new()
\tvar bl := Node2D.new()
\tvar br := Node2D.new()
\tfl.position = Vector2(18.0, 12.0)
\tfr.position = Vector2(16.0, 12.0)
\tbl.position = Vector2(-18.0, 12.0)
\tbr.position = Vector2(-16.0, 12.0)
\tvar rest := { "fl": fl.position, "fr": fr.position, "bl": bl.position, "br": br.position }
\troot.add_child(q)
\tfor n in [body, fl, fr, bl, br]:
\t\troot.add_child(n)
\tq.bind_limbs({ "fl": fl, "fr": fr, "bl": bl, "br": br }, body)
\tq.set_gait_preset("run")
\tvar max_abs_dx := 0.0
\tvar max_abs_dy := 0.0
\tvar max_abs_rot := 0.0
\tvar all_finite := true
\tfor _i in range(80):
\t\tq.update_gait(Vector2(260.0, 0.0), 0.016)
\t\tvar map := { "fl": fl, "fr": fr, "bl": bl, "br": br }
\t\tfor k in map.keys():
\t\t\tvar node: Node2D = map[k]
\t\t\tif not is_finite(node.position.x) or not is_finite(node.position.y) or not is_finite(node.rotation):
\t\t\t\tall_finite = false
\t\t\tvar rp: Vector2 = rest[k]
\t\t\tmax_abs_dx = maxf(max_abs_dx, absf(node.position.x - rp.x))
\t\t\tmax_abs_dy = maxf(max_abs_dy, absf(node.position.y - rp.y))
\t\t\tmax_abs_rot = maxf(max_abs_rot, absf(node.rotation))
\tfor n in [body, fl, fr, bl, br, q]:
\t\tn.free()
\treturn { "max_dx": max_abs_dx, "max_dy": max_abs_dy, "max_rot": max_abs_rot, "all_finite": all_finite }

func _init() -> void:
\tvar quad_script := load("res://scripts/pilot2d_feel/quadruped_rig_2d.gd")
\tvar c_default := _run_case(quad_script, -1.0)
\tassert(c_default["all_finite"] and float(c_default["max_dx"]) > 3.0, "default -1.0 must stay unclamped (>3.0), got %s" % str(c_default))

\tvar c_clamped := _run_case(quad_script, 3.0)
\tassert(c_clamped["all_finite"] and float(c_clamped["max_dx"]) <= 3.001 and float(c_clamped["max_dx"]) > 2.0, "clamp 3.0 failed: %s" % str(c_clamped))
\tassert(float(c_clamped["max_dy"]) > 5.0 and float(c_clamped["max_rot"]) > 0.2, "clamp 3.0 must preserve lift & rot: %s" % str(c_clamped))

\tvar c_zero := _run_case(quad_script, 0.0)
\tassert(c_zero["all_finite"] and float(c_zero["max_dx"]) <= 0.001, "clamp 0.0 must lock horizontal offset: %s" % str(c_zero))
\tassert(float(c_zero["max_dy"]) > 5.0 and float(c_zero["max_rot"]) > 0.2, "clamp 0.0 must preserve lift & rot: %s" % str(c_zero))

\tvar c_nan := _run_case(quad_script, NAN)
\tassert(c_nan["all_finite"] and float(c_nan["max_dx"]) > 3.0, "NAN must disable clamp cleanly: %s" % str(c_nan))

\tvar c_inf := _run_case(quad_script, INF)
\tassert(c_inf["all_finite"] and float(c_inf["max_dx"]) > 3.0, "INF must disable clamp cleanly: %s" % str(c_inf))

\tprint("PILOT2D_V020_SHOULDER_CLAMP_OK default_dx=%.2f clamp3_dx=%.2f zero_dx=%.4f zero_dy=%.2f zero_rot=%.2f nan_dx=%.2f inf_dx=%.2f" % [
\t\tfloat(c_default["max_dx"]), float(c_clamped["max_dx"]), float(c_zero["max_dx"]),
\t\tfloat(c_zero["max_dy"]), float(c_zero["max_rot"]), float(c_nan["max_dx"]), float(c_inf["max_dx"])
\t])
\tquit(0)
`;
    const scriptPath = path.join(projDir, 'scripts/v020_shoulder_clamp.gd');
    fs.writeFileSync(scriptPath, gdScript, 'utf8');

    const godotRes = spawnSync(
      godot.binary,
      ['--headless', '--audio-driver', 'Dummy', '--path', projDir, '--script', 'res://scripts/v020_shoulder_clamp.gd'],
      { encoding: 'utf8', shell: false, timeout: 30_000 },
    );
    assert.equal(godotRes.status, 0, godotRes.stdout + godotRes.stderr);
    assert.match(godotRes.stdout, /PILOT2D_V020_SHOULDER_CLAMP_OK/);
    assert.equal(godotRes.stderr.includes('SCRIPT ERROR'), false, godotRes.stderr);
    assert.equal(godotRes.stderr.includes('ERROR:'), false, godotRes.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V3: v0.2.0 metadata, CLI --version/-v, CHANGELOG, and bilingual READMEs stay consistent', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.equal(pkg.name, 'pilot2d');
  assert.equal(pkg.version, '0.2.0');
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});

  const verRes = runCli(['--version']);
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.equal(verRes.stdout.trim(), '0.2.0');

  const shortVerRes = runCli(['-v']);
  assert.equal(shortVerRes.status, 0, shortVerRes.stderr);
  assert.equal(shortVerRes.stdout.trim(), '0.2.0');

  const jsonVerRes = runCli(['--version', '--json']);
  assert.equal(jsonVerRes.status, 0, jsonVerRes.stderr);
  assert.deepEqual(JSON.parse(jsonVerRes.stdout), { version: '0.2.0' });

  // Export subcommand --version must NOT be hijacked by top-level --version
  const exportHelpRes = runCli(['export', '--version', '1.0.0', '--help']);
  assert.equal(exportHelpRes.status, 0);
  assert.match(exportHelpRes.stdout, /Usage:/);

  const changelog = fs.readFileSync(path.resolve('CHANGELOG.md'), 'utf8');
  const firstHeading = changelog.match(/^## \[[^\]]+\]/m);
  assert.ok(firstHeading && firstHeading[0] === '## [0.2.0]', `expected top heading ## [0.2.0], got ${firstHeading?.[0]}`);
  assert.match(changelog, /sheet-ingest/);
  assert.match(changelog, /audit-motion/);
  assert.match(changelog, /shoulder_max_offset_x/);
  assert.match(changelog, /AESTHETIC_1BIT_ALIASED_CLASH/);

  const v010Assets = [
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-animated.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-lancer-before-after-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/portrait-lock-studio-card.png',
    'https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/dojo-action-filmstrip.png',
  ];
  for (const docFile of ['README.md', 'README.zh-CN.md']) {
    const content = fs.readFileSync(path.resolve(docFile), 'utf8');
    for (const url of v010Assets) {
      assert.ok(content.includes(url), `${docFile} missing v0.1.0 asset URL ${url}`);
    }
    assert.match(content, /sheet-ingest/);
    assert.match(content, /audit-motion/);
    assert.match(content, /shoulder_max_offset_x/);
    assert.match(content, /v0\.2\.0/);
  }
});

test('V5: full tracked-repo privacy, binary, and unsafe-exec hygiene gate', () => {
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
    new RegExp('crimson' + '-fog', 'i'),
    new RegExp('\\u7ea2\\u96fe\\u5e84\\u56ed'),
    new RegExp('\\u72d7\\u5e72\\u7684'),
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
    const content = fs.readFileSync(path.resolve(rel), 'utf8');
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
});
