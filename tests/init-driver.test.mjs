import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseResolution, scaffoldProject } from '../src/init/scaffold.mjs';
import {
  aggregateStartupMs,
  buildOverrideCfgContent,
  DEFAULT_WARMUP_FRAMES,
  partitionSessions,
  resolveWarmupFrames,
} from '../src/drivers/godot4.mjs';
import { getDriver, listDrivers } from '../src/drivers/index.mjs';
import { validateGate } from '../src/schema/gate.mjs';
import { validateReplay } from '../src/schema/replay.mjs';
import { validateTelemetry } from '../src/schema/telemetry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/pilot2d.mjs');

function runCliProc(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseResolution accepts valid WxH and rejects invalid sizes', () => {
  assert.deepEqual(parseResolution('1920x1080'), [1920, 1080]);
  assert.deepEqual(parseResolution('1280X720'), [1280, 720]);
  assert.throws(() => parseResolution('bad'), /Invalid --resolution/);
  assert.throws(() => parseResolution('10x10'), /width and height/);
  assert.throws(() => parseResolution('99999x1080'), /Invalid --resolution|width and height/);
});

test('driver registry exposes godot4 and rejects unknown drivers', () => {
  assert.ok(listDrivers().includes('godot4'));
  assert.equal(getDriver('godot4').name, 'godot4');
  assert.throws(() => getDriver('nonexistent-driver'), /Unknown driver/);
});

test('partitionSessions groups continueFrom checkpoints into a single live session', () => {
  const replay = {
    seed: 42,
    checkpoints: [
      { id: 'cp1', launchArgs: ['--scene=title'], capture: '01.png' },
      { id: 'cp2', launchArgs: ['--scene=stage_a'], capture: '02.png' },
      { id: 'cp3', continueFrom: 'cp2', actions: [{ type: 'key', key: 'Tab' }], capture: '03.png' },
      { id: 'cp4', continueFrom: 'cp3', actions: [{ type: 'waitFrames', frames: 5 }], capture: '04.png' },
      { id: 'cp5', launchArgs: ['--scene=board', '--seed=99'], capture: '05.png' },
    ],
  };
  const sessions = partitionSessions(replay);
  assert.equal(sessions.length, 3);
  assert.deepEqual(sessions[0].checkpoints.map((c) => c.id), ['cp1']);
  assert.ok(sessions[0].launchArgs.includes('--seed=42'));
  assert.deepEqual(sessions[1].checkpoints.map((c) => c.id), ['cp2', 'cp3', 'cp4']);
  assert.deepEqual(sessions[2].checkpoints.map((c) => c.id), ['cp5']);
  assert.ok(sessions[2].launchArgs.includes('--seed=99'));
  assert.ok(!sessions[2].launchArgs.includes('--seed=42'));
});

test('buildOverrideCfgContent locks B1 display keys and preserves unrelated overrides', () => {
  const fresh = buildOverrideCfgContent(1920, 1080, '');
  assert.match(fresh, /window\/size\/viewport_width=1920/);
  assert.match(fresh, /window\/size\/viewport_height=1080/);
  assert.match(fresh, /window\/size\/no_focus=true/);
  assert.match(fresh, /window\/size\/hidden=true/);

  const merged = buildOverrideCfgContent(
    1280,
    720,
    '[application]\nconfig/name="custom"\n\n[display]\nwindow/size/viewport_width=800\nwindow/vsync/vsync_mode=0\n',
  );
  assert.match(merged, /config\/name="custom"/);
  assert.match(merged, /window\/vsync\/vsync_mode=0/);
  assert.ok(!merged.includes('viewport_width=800'));
  assert.match(merged, /window\/size\/viewport_width=1280/);
});

test('init enforces non-empty dir guard, --force, resolution, and blocks symlink target dir', () => {
  const root = makeTempDir('pilot2d-init-');
  try {
    const target = path.join(root, 'game-proj');
    const r1 = scaffoldProject({ targetDir: target, template: 'godot4-2d', resolution: '1280x720' });
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.resolution, [1280, 720]);
    assert.ok(r1.filesWritten.includes('project.godot'));
    assert.ok(r1.filesWritten.includes('addons/pilot2d_runtime/pilot2d_runner.gd'));
    assert.ok(r1.filesWritten.includes('shaders/woodcut_accent_post.gdshader'));
    assert.ok(r1.filesWritten.includes('shaders/timeline_ripple.gdshader'));
    assert.ok(r1.filesWritten.includes('shaders/normal_lit_sprite.gdshader'));
    assert.ok(r1.filesWritten.includes('scripts/pilot2d_feel/hitstop.gd'));
    assert.ok(r1.filesWritten.includes('scripts/pilot2d_feel/spring2d.gd'));
    assert.ok(r1.filesWritten.includes('scripts/pilot2d_feel/camera_trauma_2d.gd'));
    assert.ok(r1.filesWritten.includes('.gitignore'));
    assert.ok(!r1.filesWritten.includes('gitignore.tmpl'));

    const gitignore = fs.readFileSync(path.join(target, '.gitignore'), 'utf8');
    assert.match(gitignore, /\.godot\//);
    assert.match(gitignore, /override\.cfg/);
    assert.match(gitignore, /\.pilot2d-tmp\//);
    assert.match(gitignore, /\.uid/);

    const rippleShader = fs.readFileSync(path.join(target, 'shaders/timeline_ripple.gdshader'), 'utf8');
    assert.match(rippleShader, /hint_screen_texture,\s*filter_linear\b/);
    assert.ok(!rippleShader.includes('filter_linear_mipmap'));

    const godotCfg = fs.readFileSync(path.join(target, 'project.godot'), 'utf8');
    assert.match(godotCfg, /window\/size\/viewport_width=1280/);
    assert.match(godotCfg, /window\/size\/viewport_height=720/);
    assert.ok(!godotCfg.includes('/Users/'));

    // Non-empty refuses without --force (exit 1)
    const nonEmpty = runCliProc(['init', target, '--template', 'godot4-2d', '--json']);
    assert.equal(nonEmpty.status, 1);

    // Works with --force (exit 0)
    const forced = runCliProc(['init', target, '--template', 'godot4-2d', '--force', '--json']);
    assert.equal(forced.status, 0);

    // Symlink target dir is blocked (exit 2)
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(outsideDir);
    const linkDir = path.join(root, 'sym-target');
    fs.symlinkSync(outsideDir, linkDir);
    const symInit = runCliProc(['init', linkDir, '--template', 'godot4-2d', '--json']);
    assert.equal(symInit.status, 2);
    const symPayload = JSON.parse(symInit.stdout);
    assert.equal(symPayload.error.code, 'SYMLINK_ESCAPE');

    // Unknown template blocked (exit 2)
    const badTpl = runCliProc(['init', path.join(root, 'x'), '--template', '../evil', '--json']);
    assert.equal(badTpl.status, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verify blocks symlinked override.cfg, symlinked --out, and traversal capture filename', () => {
  const root = makeTempDir('pilot2d-vsec-');
  try {
    const proj = path.join(root, 'proj');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const outsideFile = path.join(root, 'secret.cfg');
    fs.writeFileSync(outsideFile, 'DO_NOT_TOUCH=1\n');
    const outsideDir = path.join(root, 'outside-out');
    fs.mkdirSync(outsideDir);

    // 1. Symlinked override.cfg
    fs.symlinkSync(outsideFile, path.join(proj, 'override.cfg'));
    const rOv = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out1'),
      '--json',
    ]);
    assert.equal(rOv.status, 2);
    assert.equal(JSON.parse(rOv.stdout).error.code, 'SYMLINK_ESCAPE');
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'DO_NOT_TOUCH=1\n');
    fs.unlinkSync(path.join(proj, 'override.cfg'));

    // 2. Symlinked --out dir
    const symOut = path.join(root, 'sym-out');
    fs.symlinkSync(outsideDir, symOut);
    const rOut = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', symOut,
      '--json',
    ]);
    assert.equal(rOut.status, 2);
    assert.equal(JSON.parse(rOut.stdout).error.code, 'SYMLINK_ESCAPE');

    // 3. Traversal capture filename in replay script (schema rejects with exit 1)
    const badReplay = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-replay.json'), 'utf8'));
    badReplay.checkpoints[0].capture = '../escaped.png';
    const badReplayPath = path.join(root, 'bad-replay.json');
    fs.writeFileSync(badReplayPath, JSON.stringify(badReplay));
    const rTrav = runCliProc([
      'verify',
      '--project', proj,
      '--script', badReplayPath,
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out2'),
      '--json',
    ]);
    assert.equal(rTrav.status, 1);

    // 4. Unknown driver rejected (exit 2)
    const rDrv = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--driver', 'bogus',
      '--json',
    ]);
    assert.equal(rDrv.status, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('warmupFrames schema bounds, precedence, and CLI validation', () => {
  const baseGate = {
    $schema: 'pilot2d://schemas/gate/v1',
    name: 'g',
    runtime: { minAvgFps: 55, min1PctLowFps: 45, maxRuntimeErrors: 0, maxStartupMs: 3000, maxDrawCalls: 250 },
    visual: { nonBlankMinVariance: 10, paletteMinCompliantRatio: 0.9, maxUnauthorizedChromaPct: 3, roiMinContrastRatio: 3, timelineSwitchMinDiffRatio: 0.08 },
    outputs: { contactSheet: true, htmlReport: true, videoClipSec: 0 },
  };
  assert.equal(validateGate(baseGate).ok, true);
  assert.equal(validateGate({ ...baseGate, runtime: { ...baseGate.runtime, warmupFrames: 0 } }).ok, true);
  assert.equal(validateGate({ ...baseGate, runtime: { ...baseGate.runtime, warmupFrames: 600 } }).ok, true);
  assert.equal(validateGate({ ...baseGate, runtime: { ...baseGate.runtime, warmupFrames: -1 } }).ok, false);
  assert.equal(validateGate({ ...baseGate, runtime: { ...baseGate.runtime, warmupFrames: 601 } }).ok, false);
  assert.equal(validateGate({ ...baseGate, runtime: { ...baseGate.runtime, warmupFrames: 12.5 } }).ok, false);

  const baseReplay = {
    $schema: 'pilot2d://schemas/replay/v1',
    name: 'r',
    seed: 1,
    resolution: [1920, 1080],
    fixedFps: 60,
    checkpoints: [{ id: 'cp1', capture: '01.png' }],
  };
  assert.equal(validateReplay(baseReplay).ok, true);
  assert.equal(validateReplay({ ...baseReplay, warmupFrames: 0 }).ok, true);
  assert.equal(validateReplay({ ...baseReplay, warmupFrames: 600 }).ok, true);
  assert.equal(validateReplay({ ...baseReplay, warmupFrames: -1 }).ok, false);
  assert.equal(validateReplay({ ...baseReplay, warmupFrames: 601 } ).ok, false);
  assert.equal(validateReplay({ ...baseReplay, warmupFrames: 4.2 }).ok, false);

  const baseTelemetry = {
    $schema: 'pilot2d://schemas/telemetry/v1',
    runner: 'godot4',
    engineVersion: 'godot-4.8.0.stable',
    seed: 1,
    resolution: [1920, 1080],
    fixedFps: 60,
    startupMs: 650,
    runtimeErrors: 0,
    warnings: 0,
    avgFps: 60,
    onePercentLowFps: 58,
    maxDrawCalls: 10,
    checkpoints: [{ id: 'cp1', frameFile: '01.png', frameIndex: 20, avgFps: 60, drawCalls: 10, errors: 0 }],
  };
  assert.equal(validateTelemetry(baseTelemetry).ok, true);
  assert.equal(
    validateTelemetry({
      ...baseTelemetry,
      warmupFrames: 12,
      maxStartupMs: 4200,
      sessionStartupMs: [600, 650, 4200],
    }).ok,
    true,
  );
  assert.equal(validateTelemetry({ ...baseTelemetry, warmupFrames: -1 }).ok, false);
  assert.equal(validateTelemetry({ ...baseTelemetry, warmupFrames: 1.5 }).ok, false);
  assert.equal(validateTelemetry({ ...baseTelemetry, maxStartupMs: -5 }).ok, false);
  assert.equal(validateTelemetry({ ...baseTelemetry, sessionStartupMs: [100, -1] }).ok, false);
  assert.equal(validateTelemetry({ ...baseTelemetry, sessionStartupMs: ['bad'] }).ok, false);

  // Precedence: CLI > replay > gate > default(12)
  assert.equal(DEFAULT_WARMUP_FRAMES, 12);
  assert.equal(resolveWarmupFrames({}), 12);
  assert.equal(resolveWarmupFrames({ gate: { runtime: { warmupFrames: 20 } } }), 20);
  assert.equal(
    resolveWarmupFrames({ replay: { warmupFrames: 8 }, gate: { runtime: { warmupFrames: 20 } } }),
    8,
  );
  assert.equal(
    resolveWarmupFrames({
      cliWarmupFrames: 0,
      replay: { warmupFrames: 8 },
      gate: { runtime: { warmupFrames: 20 } },
    }),
    0,
  );

  // CLI invalid --warmup-frames rejected with exit 2
  const root = makeTempDir('pilot2d-warmup-cli-');
  try {
    const proj = path.join(root, 'proj');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    for (const badVal of ['-1', '601', '12.5', 'abc']) {
      const res = runCliProc([
        'verify',
        '--project', proj,
        '--script', path.join(proj, 'pilot2d/demo-replay.json'),
        '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
        '--warmup-frames', badVal,
        '--json',
      ]);
      assert.equal(res.status, 2, `Expected exit 2 for --warmup-frames ${badVal}, got ${res.status}`);
    }
    const missingVal = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--warmup-frames',
      '--json',
    ]);
    assert.equal(missingVal.status, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aggregateStartupMs uses median for >=3 sessions and max for <3 sessions', () => {
  assert.deepEqual(aggregateStartupMs([]), { startupMs: 0, maxStartupMs: 0, sessionStartupMs: [] });
  assert.deepEqual(aggregateStartupMs([850]), {
    startupMs: 850,
    maxStartupMs: 850,
    sessionStartupMs: [850],
  });
  assert.deepEqual(aggregateStartupMs([800, 1400]), {
    startupMs: 1400,
    maxStartupMs: 1400,
    sessionStartupMs: [800, 1400],
  });

  // 1-of-5 outlier filtered from startupMs, preserved in maxStartupMs/sessionStartupMs
  const oneOutlier = aggregateStartupMs([620, 640, 4800, 650, 670]);
  assert.equal(oneOutlier.startupMs, 650);
  assert.equal(oneOutlier.maxStartupMs, 4800);
  assert.deepEqual(oneOutlier.sessionStartupMs, [620, 640, 4800, 650, 670]);
  assert.ok(oneOutlier.startupMs <= 3000);

  // >=3 slow sessions still exceed maxStartupMs
  const majoritySlow = aggregateStartupMs([620, 640, 3200, 3400, 4800]);
  assert.equal(majoritySlow.startupMs, 3200);
  assert.equal(majoritySlow.maxStartupMs, 4800);
  assert.ok(majoritySlow.startupMs > 3000);

  // Even count >= 4 averages middle two
  const evenFour = aggregateStartupMs([600, 700, 900, 4000]);
  assert.equal(evenFour.startupMs, 800);
  assert.equal(evenFour.maxStartupMs, 4000);
});

test('template shaders and scripts contain no hardcoded sample story text or host paths', () => {
  const tplDir = path.resolve(__dirname, '../templates/godot4-2d');
  const forbidden = [/lorem\s+ipsum/i, /placeholder[\s_-]?story/i, /\/Users\//, /\/home\/[a-z]/i];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        for (const re of forbidden) {
          assert.ok(!re.test(text), `Forbidden pattern ${re} found in ${path.relative(tplDir, full)}`);
        }
      }
    }
  }
  walk(tplDir);
});
