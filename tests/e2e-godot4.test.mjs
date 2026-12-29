import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodePng } from '../src/imaging/png.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/pilot2d.mjs');

function hasGodot() {
  const candidates = ['/Applications/Godot.app/Contents/MacOS/Godot', '/opt/homebrew/bin/godot', 'godot'];
  for (const c of candidates) {
    if (c.startsWith('/') && !fs.existsSync(c)) continue;
    const r = spawnSync(c, ['--version'], { shell: false, encoding: 'utf8', timeout: 5000 });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

function runCli(args, timeout = 90_000) {
  return spawnSync(process.execPath, [CLI, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMinimalVerifyProject(rootDir, stageScriptBody, { replay, gate, artBible } = {}) {
  const projDir = path.join(rootDir, 'proj');
  const initRes = runCli(['init', projDir, '--template', 'godot4-2d', '--resolution', '1920x1080', '--json']);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);

  if (stageScriptBody !== null) {
    fs.writeFileSync(path.join(projDir, 'scripts/demo_stage.gd'), stageScriptBody, 'utf8');
  }

  const defaultGate = {
    $schema: 'pilot2d://schemas/gate/v1',
    name: 'neg-test-gate',
    runtime: { minAvgFps: 30, min1PctLowFps: 15, maxRuntimeErrors: 0, maxStartupMs: 10000, maxDrawCalls: 500 },
    visual: { nonBlankMinVariance: 12.0, paletteMinCompliantRatio: 0.92, maxUnauthorizedChromaPct: 3.0, roiMinContrastRatio: 3.5, timelineSwitchMinDiffRatio: 0.08 },
    outputs: { contactSheet: true, htmlReport: true, videoClipSec: 0 },
  };
  const gatePath = path.join(rootDir, 'gate.json');
  fs.writeFileSync(gatePath, JSON.stringify(gate ?? defaultGate, null, 2));

  const defaultReplay = {
    $schema: 'pilot2d://schemas/replay/v1',
    name: 'neg-test-replay',
    seed: 7,
    resolution: [1920, 1080],
    fixedFps: 60,
    checkpoints: [
      {
        id: 'cp1',
        launchArgs: ['--scene=stage_a', '--seed=7'],
        waitFrames: 8,
        capture: '01-cp1.png',
        assert: { nonBlank: true, zeroErrors: true, paletteCheck: true },
      },
    ],
  };
  const replayPath = path.join(rootDir, 'replay.json');
  fs.writeFileSync(replayPath, JSON.stringify(replay ?? defaultReplay, null, 2));

  const artBiblePath = artBible
    ? path.join(rootDir, 'art-bible.json')
    : path.join(projDir, 'pilot2d/demo-art-bible.json');
  if (artBible) {
    fs.writeFileSync(artBiblePath, JSON.stringify(artBible, null, 2));
  }

  const outDir = path.join(rootDir, 'out');
  return { projDir, gatePath, replayPath, artBiblePath, outDir };
}

const ALLOW_LOCAL_GUI = process.platform !== 'darwin' || process.env.PILOT2D_ALLOW_LOCAL_GUI === '1';
const SKIP = !ALLOW_LOCAL_GUI || !hasGodot();

test('E2E positive: init -> verify --driver godot4 --video passes 6 checkpoints on real GPU', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-pos-');
  try {
    const proj = path.join(root, 'game');
    const out = path.join(root, 'verify-out');

    // Init project
    const initRes = runCli(['init', proj, '--template', 'godot4-2d', '--resolution', '1920x1080', '--json']);
    assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);

    // Put a pre-existing override.cfg to prove exact byte-for-byte restoration
    const origOverride = '[application]\nconfig/description="preserve-me"\n';
    fs.writeFileSync(path.join(proj, 'override.cfg'), origOverride, 'utf8');

    // Run full verify with --video
    const vRes = runCli([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--art-bible', path.join(proj, 'pilot2d/demo-art-bible.json'),
      '--out', out,
      '--driver', 'godot4',
      '--video',
      '--json',
    ]);
    assert.equal(vRes.status, 0, vRes.stdout + vRes.stderr);
    const payload = JSON.parse(vRes.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.phase, 'done');
    assert.equal(payload.telemetry.runtimeErrors, 0);
    assert.equal(payload.telemetry.warmupFrames, 12);
    assert.equal(payload.telemetry.checkpoints.length, 6);
    assert.ok(Array.isArray(payload.telemetry.sessionStartupMs));
    assert.equal(payload.telemetry.sessionStartupMs.length, payload.sessionsExecuted);
    assert.ok(payload.telemetry.maxStartupMs >= payload.telemetry.startupMs);
    assert.ok(payload.telemetry.avgFps >= 55);
    assert.ok(payload.telemetry.onePercentLowFps >= 45);
    assert.ok(payload.telemetry.maxDrawCalls <= 250);

    // Verify all 6 1920x1080 PNGs
    for (const file of ['01-title.png', '02-stage-a.png', '03-stage-b.png', '04-closeup.png', '05-board.png', '06-solved.png']) {
      const p = path.join(out, file);
      assert.ok(fs.existsSync(p), `Missing captured frame ${file}`);
      const img = decodePng(fs.readFileSync(p));
      assert.equal(img.width, 1920);
      assert.equal(img.height, 1080);
    }

    // Verify continueFrom Tab diff & solved diff
    const cp3 = payload.gateResult.checkpoints.find((c) => c.id === 'cp3_stage_b_switch');
    assert.ok(cp3.frameDiffRatio >= 0.08, `Expected cp3 diff >= 0.08, got ${cp3.frameDiffRatio}`);
    const cp6 = payload.gateResult.checkpoints.find((c) => c.id === 'cp6_solved');
    assert.ok(cp6.frameDiffRatio >= 0.05, `Expected cp6 diff >= 0.05, got ${cp6.frameDiffRatio}`);

    // Verify artifacts + CSP + zero absolute paths
    for (const art of ['contact-sheet.svg', 'contact-sheet.png', 'report.html', 'replay.mp4', 'telemetry.json', 'gate-result.json']) {
      assert.ok(fs.existsSync(path.join(out, art)), `Missing output artifact ${art}`);
    }
    const html = fs.readFileSync(path.join(out, 'report.html'), 'utf8');
    assert.match(html, /Content-Security-Policy/);
    assert.ok(!/<script\b/i.test(html));
    assert.ok(!html.includes('/Users/'));

    for (const jsonName of ['telemetry.json', 'gate-result.json', 'contact-sheet.svg']) {
      const text = fs.readFileSync(path.join(out, jsonName), 'utf8');
      assert.ok(!text.includes('/Users/'), `Host absolute path leaked in ${jsonName}`);
    }

    // Verify replay.mp4 is readable via ffprobe
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', path.join(out, 'replay.mp4')], {
      shell: false,
      encoding: 'utf8',
    });
    assert.equal(probe.status, 0);
    const streams = JSON.parse(probe.stdout).streams;
    assert.equal(streams[0].codec_name, 'h264');

    // Verify original override.cfg restored byte-for-byte
    assert.equal(fs.readFileSync(path.join(proj, 'override.cfg'), 'utf8'), origOverride);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E negative 1: injected GDScript syntax error fails preflight (exit 1)', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-syntax-');
  try {
    const { projDir, gatePath, replayPath, outDir } = writeMinimalVerifyProject(root, null);
    fs.writeFileSync(path.join(projDir, 'scripts/broken_orphan.gd'), 'extends Node\nfunc bad(:\n\tvar x =\n', 'utf8');

    const res = runCli(['verify', '--project', projDir, '--script', replayPath, '--gate', gatePath, '--out', outDir, '--json']);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.phase, 'preflight');
    assert.ok(payload.failures.some((f) => /Parse Error|SCRIPT ERROR/i.test(f)));
    assert.equal(fs.existsSync(path.join(projDir, 'override.cfg')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E negative 2: injected push_error runtime error fails gate (exit 1)', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-rt-');
  try {
    const script = `extends Node2D
func _ready() -> void:
\tif has_node("/root/Pilot2DRunner"):
\t\tget_node("/root/Pilot2DRunner").register_scene_router(Callable(self, "_route"))
func _route(_s: String, _seed: int, _ctx: Dictionary) -> void:
\tpush_error("SIMULATED_RUNTIME_ERROR")
func _draw() -> void:
\tdraw_rect(Rect2(0, 0, 1920, 1080), Color(0.1, 0.1, 0.12), true)
\tdraw_rect(Rect2(400, 200, 400, 400), Color(0.9, 0.88, 0.82), true)
`;
    const { projDir, gatePath, replayPath, artBiblePath, outDir } = writeMinimalVerifyProject(root, script);
    const res = runCli(['verify', '--project', projDir, '--script', replayPath, '--gate', gatePath, '--art-bible', artBiblePath, '--out', outDir, '--json']);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.ok(payload.telemetry.runtimeErrors >= 1);
    assert.ok(payload.failures.some((f) => /error/i.test(f)));
    assert.equal(fs.existsSync(path.join(projDir, 'override.cfg')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E negative 3: blank black scene fails nonBlankMinVariance (exit 1)', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-blank-');
  try {
    const script = `extends Node2D
func _ready() -> void:
\tif has_node("/root/Pilot2DRunner"):
\t\tget_node("/root/Pilot2DRunner").register_scene_router(Callable(self, "_route"))
func _route(_s: String, _seed: int, _ctx: Dictionary) -> void:
\tpass
func _draw() -> void:
\tdraw_rect(Rect2(0, 0, 1920, 1080), Color(0.0, 0.0, 0.0, 1.0), true)
`;
    const { projDir, gatePath, replayPath, outDir } = writeMinimalVerifyProject(root, script);
    const res = runCli(['verify', '--project', projDir, '--script', replayPath, '--gate', gatePath, '--out', outDir, '--json']);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.ok(payload.failures.some((f) => /blank/i.test(f)));
    assert.equal(fs.existsSync(path.join(projDir, 'override.cfg')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E negative 4: unauthorized bright green frame fails art-bible palette gate (exit 1)', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-green-');
  try {
    const script = `extends Node2D
func _ready() -> void:
\tif has_node("/root/Pilot2DRunner"):
\t\tget_node("/root/Pilot2DRunner").register_scene_router(Callable(self, "_route"))
func _route(_s: String, _seed: int, _ctx: Dictionary) -> void:
\tpass
func _draw() -> void:
\tdraw_rect(Rect2(0, 0, 1920, 1080), Color(0.08, 0.95, 0.15, 1.0), true)
\tdraw_rect(Rect2(100, 100, 300, 300), Color(0.95, 0.95, 0.95, 1.0), true)
`;
    const { projDir, gatePath, replayPath, artBiblePath, outDir } = writeMinimalVerifyProject(root, script);
    const res = runCli(['verify', '--project', projDir, '--script', replayPath, '--gate', gatePath, '--art-bible', artBiblePath, '--out', outDir, '--json']);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.ok(payload.failures.some((f) => /unauthorized chroma|palette compliance/i.test(f)));
    assert.equal(fs.existsSync(path.join(projDir, 'override.cfg')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E negative 5: unchanged continueFrom scene fails minDiffRatio (exit 1)', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-diff-');
  try {
    const script = `extends Node2D
func _ready() -> void:
\tif has_node("/root/Pilot2DRunner"):
\t\tget_node("/root/Pilot2DRunner").register_scene_router(Callable(self, "_route"))
func _route(_s: String, _seed: int, _ctx: Dictionary) -> void:
\tpass
func _draw() -> void:
\tdraw_rect(Rect2(0, 0, 1920, 1080), Color(0.08, 0.09, 0.11, 1.0), true)
\tdraw_rect(Rect2(400, 260, 600, 420), Color(0.85, 0.82, 0.76, 1.0), true)
`;
    const replay = {
      $schema: 'pilot2d://schemas/replay/v1',
      name: 'unchanged-diff-replay',
      seed: 11,
      resolution: [1920, 1080],
      fixedFps: 60,
      checkpoints: [
        { id: 'cp_a', launchArgs: ['--scene=stage_a', '--seed=11'], waitFrames: 6, capture: 'a.png', assert: { nonBlank: true, zeroErrors: true } },
        {
          id: 'cp_b',
          continueFrom: 'cp_a',
          actions: [
            { type: 'key', key: 'Tab' },
            { type: 'mouseMove', x: 0.5, y: 0.5 },
            { type: 'mouseClick', x: 0.5, y: 0.5, button: 'left' },
            { type: 'mouseDrag', fromX: 0.4, fromY: 0.4, toX: 0.6, toY: 0.6, steps: 4 },
            { type: 'waitFrames', frames: 6 },
          ],
          capture: 'b.png',
          assert: { nonBlank: true, zeroErrors: true, frameDiffFrom: 'cp_a', minDiffRatio: 0.08 },
        },
      ],
    };
    const { projDir, gatePath, replayPath, outDir } = writeMinimalVerifyProject(root, script, { replay });
    const res = runCli(['verify', '--project', projDir, '--script', replayPath, '--gate', gatePath, '--out', outDir, '--json']);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.telemetry.runtimeErrors, 0);
    assert.ok(payload.failures.some((f) => /diff from "cp_a"/i.test(f)));
    assert.equal(fs.existsSync(path.join(projDir, 'override.cfg')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E C2: active .wav and .mp3 audio players drain cleanly and pre-quit hook fires', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-audio-');
  try {
    const markerPath = path.join(root, 'pre-quit-marker.txt');
    const wavPath = path.join(root, 'loop.wav');
    const mp3Path = path.join(root, 'loop.mp3');

    const ffWav = spawnSync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-ar', '44100', '-ac', '1', wavPath,
    ], { shell: false, encoding: 'utf8' });
    assert.equal(ffWav.status, 0, ffWav.stderr);

    const ffMp3 = spawnSync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=1',
      '-ar', '44100', '-ac', '1', '-b:a', '96k', mp3Path,
    ], { shell: false, encoding: 'utf8' });
    assert.equal(ffMp3.status, 0, ffMp3.stderr);

    const script = `extends Node2D
var _wav_player: AudioStreamPlayer
var _mp3_player: AudioStreamPlayer2D
var _hook_calls: int = 0
var _marker_path: String = ""

func _ready() -> void:
\tfor arg in OS.get_cmdline_user_args():
\t\tvar s := str(arg)
\t\tif s.begins_with("--marker="):
\t\t\t_marker_path = s.substr(9)
\tif has_node("/root/Pilot2DRunner"):
\t\tvar runner = get_node("/root/Pilot2DRunner")
\t\trunner.register_scene_router(Callable(self, "_route"))
\t\tvar hook := Callable(self, "_on_pre_quit")
\t\trunner.register_pre_quit_hook(hook)
\t\trunner.register_pre_quit_hook(hook)
\t\trunner.register_pre_quit_hook(Callable())

func _route(_s: String, _seed: int, _ctx: Dictionary) -> void:
\tvar wav := AudioStreamWAV.load_from_file(${JSON.stringify(wavPath)})
\tif wav != null:
\t\twav.loop_mode = AudioStreamWAV.LOOP_FORWARD
\t\twav.loop_begin = 0
\t\twav.loop_end = 22050
\t\t_wav_player = AudioStreamPlayer.new()
\t\t_wav_player.stream = wav
\t\t_wav_player.volume_db = -40.0
\t\tadd_child(_wav_player)
\t\t_wav_player.play()
\tvar mp3 := AudioStreamMP3.load_from_file(${JSON.stringify(mp3Path)})
\tif mp3 != null:
\t\tmp3.loop = true
\t\t_mp3_player = AudioStreamPlayer2D.new()
\t\t_mp3_player.stream = mp3
\t\t_mp3_player.volume_db = -40.0
\t\tadd_child(_mp3_player)
\t\t_mp3_player.play()

func _on_pre_quit() -> void:
\t_hook_calls += 1
\tif not _marker_path.is_empty():
\t\tvar f := FileAccess.open(_marker_path, FileAccess.WRITE)
\t\tif f != null:
\t\t\tf.store_string("calls=%d wav=%s mp3=%s" % [
\t\t\t\t_hook_calls,
\t\t\t\tstr(_wav_player != null and _wav_player.playing),
\t\t\t\tstr(_mp3_player != null and _mp3_player.playing),
\t\t\t])
\t\t\tf.close()

func _draw() -> void:
\tdraw_rect(Rect2(0, 0, 1920, 1080), Color(0.08, 0.09, 0.11, 1.0), true)
\tdraw_rect(Rect2(400, 260, 600, 420), Color(0.85, 0.82, 0.76, 1.0), true)
`;

    const replay = {
      $schema: 'pilot2d://schemas/replay/v1',
      name: 'audio-drain-replay',
      seed: 13,
      resolution: [1920, 1080],
      fixedFps: 60,
      checkpoints: [
        {
          id: 'cp_audio',
          launchArgs: ['--scene=stage_a', '--seed=13', `--marker=${markerPath}`],
          waitFrames: 12,
          capture: 'audio.png',
          assert: { nonBlank: true, zeroErrors: true },
        },
      ],
    };

    const { projDir, gatePath, replayPath, outDir } = writeMinimalVerifyProject(root, script, { replay });
    const res = runCli(['verify', '--project', projDir, '--script', replayPath, '--gate', gatePath, '--out', outDir, '--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.telemetry.runtimeErrors, 0);
    assert.equal(payload.telemetry.warmupFrames, 12);
    assert.ok(!/resources still in use at exit/i.test(`${res.stderr || ''}\n${res.stdout || ''}`));
    assert.ok(!payload.gateResult.stderrErrors?.some((e) => /resources still in use/i.test(e)));
    assert.ok(fs.existsSync(markerPath), 'Pre-quit hook marker file was not written');
    const marker = fs.readFileSync(markerPath, 'utf8').trim();
    assert.equal(marker, 'calls=1 wav=true mp3=true');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E C1: post-warmup 40ms hitch still fails min1PctLowFps (exit 1)', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-hitch-');
  try {
    const script = `extends Node2D
var _tick: int = 0
var _armed: bool = false

func _ready() -> void:
\tif has_node("/root/Pilot2DRunner"):
\t\tget_node("/root/Pilot2DRunner").register_scene_router(Callable(self, "_route"))

func _route(_s: String, _seed: int, _ctx: Dictionary) -> void:
\t_armed = true
\t_tick = 0

func _process(_delta: float) -> void:
\tif _armed:
\t\t_tick += 1
\t\t# Inject deterministic hitch strictly after default 12-frame warmup
\t\tif _tick >= 18 and _tick <= 20:
\t\t\tOS.delay_msec(40)

func _draw() -> void:
\tdraw_rect(Rect2(0, 0, 1920, 1080), Color(0.08, 0.09, 0.11, 1.0), true)
\tdraw_rect(Rect2(400, 260, 600, 420), Color(0.85, 0.82, 0.76, 1.0), true)
`;

    const gate = {
      $schema: 'pilot2d://schemas/gate/v1',
      name: 'hitch-gate',
      runtime: { minAvgFps: 30, min1PctLowFps: 45, maxRuntimeErrors: 0, maxStartupMs: 10000, maxDrawCalls: 500 },
      visual: { nonBlankMinVariance: 12.0, paletteMinCompliantRatio: 0.92, maxUnauthorizedChromaPct: 3.0, roiMinContrastRatio: 3.5, timelineSwitchMinDiffRatio: 0.08 },
      outputs: { contactSheet: true, htmlReport: true, videoClipSec: 0 },
    };

    const replay = {
      $schema: 'pilot2d://schemas/replay/v1',
      name: 'hitch-replay',
      seed: 17,
      resolution: [1920, 1080],
      fixedFps: 60,
      warmupFrames: 12,
      checkpoints: [
        {
          id: 'cp_hitch',
          launchArgs: ['--scene=stage_a', '--seed=17'],
          waitFrames: 24,
          capture: 'hitch.png',
          assert: { nonBlank: true, zeroErrors: true },
        },
      ],
    };

    const { projDir, gatePath, replayPath, outDir } = writeMinimalVerifyProject(root, script, { replay, gate });
    const res = runCli(['verify', '--project', projDir, '--script', replayPath, '--gate', gatePath, '--out', outDir, '--json']);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.telemetry.warmupFrames, 12);
    assert.ok(payload.telemetry.onePercentLowFps < 45, `Expected 1% low < 45, got ${payload.telemetry.onePercentLowFps}`);
    assert.ok(payload.failures.some((f) => /1% low FPS/i.test(f)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('E2E C1: 3 consecutive verify runs pass with default warmupFrames=12 and min1PctLowFps=45', { skip: SKIP }, () => {
  const root = makeTempDir('pilot2d-e2e-3x-');
  try {
    const proj = path.join(root, 'game');
    const initRes = runCli(['init', proj, '--template', 'godot4-2d', '--resolution', '1920x1080', '--json']);
    assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);

    for (let run = 1; run <= 3; run += 1) {
      const out = path.join(root, `out-${run}`);
      const res = runCli([
        'verify',
        '--project', proj,
        '--script', path.join(proj, 'pilot2d/demo-replay.json'),
        '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
        '--art-bible', path.join(proj, 'pilot2d/demo-art-bible.json'),
        '--out', out,
        '--driver', 'godot4',
        '--json',
      ]);
      assert.equal(res.status, 0, `Run ${run} failed: ${res.stdout}\n${res.stderr}`);
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.ok, true);
      assert.equal(payload.telemetry.warmupFrames, 12);
      assert.equal(payload.telemetry.runtimeErrors, 0);
      assert.ok(payload.telemetry.onePercentLowFps >= 45, `Run ${run} 1% low FPS ${payload.telemetry.onePercentLowFps} < 45`);
      assert.ok(Array.isArray(payload.telemetry.sessionStartupMs));
      assert.equal(payload.telemetry.sessionStartupMs.length, payload.sessionsExecuted);
      assert.ok(payload.telemetry.maxStartupMs >= payload.telemetry.startupMs);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
