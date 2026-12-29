import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  createImage,
  decodePng,
  encodePng,
  fillRect,
} from '../src/imaging/png.mjs';
import {
  ANIM_RIG_SCHEMA_URI,
  validateAnimFrameData,
  validateAnimReport,
  validateAnimRig,
  validateAnimRigReport,
} from '../src/schema/anim.mjs';
import { validateLevelCollision } from '../src/schema/level-collision.mjs';
import { validateReplay } from '../src/schema/replay.mjs';
import { validateTelemetry } from '../src/schema/telemetry.mjs';
import { validateArtGenSpec } from '../src/schema/art-gen.mjs';
import { buildAnimRig, validateAnimResRoot } from '../src/asset/anim.mjs';
import { buildSmearArtifacts, SMEAR_MAX_DIM, synthesizeHitFlashImage, synthesizeSmearImage } from '../src/asset/anim-smear.mjs';
import { composeFilmstrip } from '../src/visual/filmstrip.mjs';
import { composeReport } from '../src/visual/contact-sheet.mjs';
import { mergeSessionTelemetry } from '../src/drivers/godot4-common.mjs';
import { scaffoldProject } from '../src/init/scaffold.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');

function runCliRaw(args) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PILOT2D_ALLOW_LOCAL_GUI: undefined },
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

function makePoseImage({ w = 48, h = 56, bodyX = 18, bodyY = 14, bodyW = 12, bodyH = 38, color = [62, 74, 96, 255], sword = null } = {}) {
  const img = createImage(w, h, [0, 0, 0, 0]);
  fillRect(img, bodyX, bodyY, bodyW, bodyH, color);
  // Head
  fillRect(img, bodyX + 2, Math.max(2, bodyY - 9), Math.max(6, bodyW - 4), 9, [214, 186, 152, 255]);
  // Accent sash
  fillRect(img, bodyX, bodyY + Math.floor(bodyH * 0.45), bodyW, 5, [196, 62, 54, 255]);
  if (sword) {
    fillRect(img, sword.x, sword.y, sword.w, sword.h, sword.color ?? [224, 232, 240, 255]);
  }
  return img;
}

function writeClipFrames(dir, frames) {
  fs.mkdirSync(dir, { recursive: true });
  frames.forEach((img, idx) => {
    fs.writeFileSync(path.join(dir, `f_${String(idx).padStart(2, '0')}.png`), encodePng(img));
  });
}

test('carryover P2s: validateAnimResRoot rejects literal ] and level-collision/v1 accepts optional metadata strings', () => {
  assert.throws(() => validateAnimResRoot('res://assets/sprites]bad'), /INVALID_RES_PATH|Invalid --res-root/i);
  assert.equal(validateAnimResRoot('res://assets/sprites/'), 'res://assets/sprites');

  const level = {
    $schema: 'pilot2d://schemas/level-collision/v1',
    schemaVersion: 1,
    levelId: 'arena-01',
    title: 'Training Courtyard',
    name: 'stage_alpha',
    bounds: { x: 0, y: 0, w: 640, h: 360 },
    gridSize: 16,
    actor: { width: 24, height: 48, maxJumpHeight: 96, maxJumpDistance: 120, maxStepHeight: 8 },
    spawns: [{ id: 's0', x: 64, y: 300 }],
    goals: [{ id: 'g0', x: 560, y: 300 }],
    solids: [{ id: 'floor', x: 0, y: 320, w: 640, h: 40 }],
  };
  assert.equal(validateLevelCollision(level).ok, true);

  const tooLong = { ...level, title: 'x'.repeat(129) };
  assert.equal(validateLevelCollision(tooLong).ok, false);
});

test('M1: templates/specs/anim-strip.json passes art-gen-spec validation', () => {
  const spec = JSON.parse(fs.readFileSync(path.resolve('templates/specs/anim-strip.json'), 'utf8'));
  const res = validateArtGenSpec(spec);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  const cli = runCliRaw(['validate', 'art-gen-spec', path.resolve('templates/specs/anim-strip.json'), '--json']);
  assert.equal(cli.status, 0);
});

test('M1: pilot2d anim build compiles multi-clip rig into sheets, hitflash, unified SpriteFrames .tres, frame-data, and report', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-rig-'));
  try {
    const outDir = path.join(tmp, 'out');
    writeClipFrames(path.join(tmp, 'clips/idle'), [
      makePoseImage({ bodyY: 14, bodyH: 38 }),
      makePoseImage({ bodyY: 15, bodyH: 37 }),
      makePoseImage({ bodyY: 14, bodyH: 38 }),
      makePoseImage({ bodyY: 13, bodyH: 39 }),
    ]);
    writeClipFrames(path.join(tmp, 'clips/run'), [
      makePoseImage({ bodyX: 16, bodyY: 14, bodyH: 38 }),
      makePoseImage({ bodyX: 19, bodyY: 13, bodyH: 39 }),
      makePoseImage({ bodyX: 20, bodyY: 14, bodyH: 38 }),
      makePoseImage({ bodyX: 18, bodyY: 15, bodyH: 37 }),
    ]);
    writeClipFrames(path.join(tmp, 'clips/slash'), [
      makePoseImage({ bodyX: 16, bodyY: 14, bodyH: 38, sword: { x: 10, y: 12, w: 6, h: 18 } }),
      makePoseImage({ bodyX: 18, bodyY: 14, bodyH: 38, sword: { x: 28, y: 18, w: 18, h: 5 } }),
      makePoseImage({ bodyX: 19, bodyY: 15, bodyH: 37, sword: { x: 26, y: 26, w: 16, h: 5 } }),
    ]);

    const rig = {
      $schema: ANIM_RIG_SCHEMA_URI,
      schemaVersion: 1,
      name: 'fighter',
      resRoot: 'res://assets/fighter',
      pivot: 'bottom-center',
      padding: 2,
      clips: {
        idle: { input: 'clips/idle', fps: 8, loop: true, role: 'idle' },
        run: { input: 'clips/run', fps: 12, loop: true, role: 'locomotion' },
        slash: {
          input: 'clips/slash',
          fps: 15,
          loop: false,
          role: 'attack',
          autoSmear: {
            enabled: true,
            insertAfterFrame: 0,
            direction: 'right',
            streakPx: 14,
            trailAlpha: 0.6,
            arcTint: '#FFF3D6',
          },
          autoHitFlash: true,
          phases: {
            windupFrames: [0],
            activeFrames: [1, 2],
            recoveryFrames: [3],
          },
          cancelWindows: [{ fromFrame: 2, toFrame: 3, allowActions: ['idle', 'run'] }],
          hitboxes: [{ frame: 2, rect: [24, 12, 22, 18], damage: 15, knockback: [120, -40], hitstopFrames: 3 }],
          hitstopFrames: 3,
        },
      },
    };
    const rigPath = path.join(tmp, 'fighter-rig.json');
    fs.writeFileSync(rigPath, JSON.stringify(rig, null, 2));

    assert.equal(validateAnimRig(rig).ok, true);
    const valRig = runCliRaw(['validate', 'anim-rig', rigPath, '--json']);
    assert.equal(valRig.status, 0);

    const cli = runCliRaw(['anim', 'build', '--rig', rigPath, '--out', outDir, '--max-jitter-px', '14', '--json']);
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);

    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'fighter-rig-report.json'), 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(validateAnimRigReport(report).ok, true);
    const valRep = runCliRaw(['validate', 'anim-rig-report', path.join(outDir, 'fighter-rig-report.json'), '--json']);
    assert.equal(valRep.status, 0);

    const frameData = JSON.parse(fs.readFileSync(path.join(outDir, 'fighter-frame-data.json'), 'utf8'));
    assert.equal(validateAnimFrameData(frameData).ok, true);
    assert.equal(frameData.clips.slash.frameCount, 4);
    assert.deepEqual(frameData.clips.slash.smearFrames, [1]);
    assert.equal(frameData.clips.slash.hitFlashFile, 'fighter-slash-hitflash.png');

    const tres = fs.readFileSync(path.join(outDir, 'fighter.tres'), 'utf8');
    assert.ok(tres.includes('[gd_resource type="SpriteFrames"'));
    assert.ok(tres.includes('"name": &"idle"'));
    assert.ok(tres.includes('"name": &"run"'));
    assert.ok(tres.includes('"name": &"slash"'));
    assert.ok(fs.existsSync(path.join(outDir, 'fighter-slash-hitflash.png')));
    assert.equal(tres.includes('/Users/'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M1: anti-stiff gates exit 1 for MIN_FRAMES_BREACH, CENTROID_JITTER_PX, HEIGHT_VARIANCE, and PHASE_INVALID', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-gates-'));
  try {
    writeClipFrames(path.join(tmp, 'short'), [makePoseImage()]);
    writeClipFrames(path.join(tmp, 'jitter'), [
      makePoseImage({ bodyX: 4, bodyW: 10, sword: { x: 2, y: 12, w: 4, h: 12 } }),
      makePoseImage({ bodyX: 34, bodyW: 10, sword: { x: 1, y: 12, w: 4, h: 12 } }),
      makePoseImage({ bodyX: 4, bodyW: 10, sword: { x: 2, y: 12, w: 4, h: 12 } }),
      makePoseImage({ bodyX: 34, bodyW: 10, sword: { x: 1, y: 12, w: 4, h: 12 } }),
    ]);
    writeClipFrames(path.join(tmp, 'scale'), [
      makePoseImage({ bodyH: 40, bodyY: 12 }),
      makePoseImage({ bodyH: 18, bodyY: 34 }),
      makePoseImage({ bodyH: 40, bodyY: 12 }),
      makePoseImage({ bodyH: 18, bodyY: 34 }),
    ]);

    const rig = {
      $schema: ANIM_RIG_SCHEMA_URI,
      schemaVersion: 1,
      name: 'bad',
      resRoot: 'res://assets/bad',
      pivot: 'bottom-center',
      padding: 2,
      clips: {
        short_run: { input: 'short', fps: 10, loop: true, role: 'locomotion' },
        jitter_atk: {
          input: 'jitter',
          fps: 12,
          loop: false,
          role: 'attack',
          phases: { windupFrames: [0, 1], activeFrames: [1, 2], recoveryFrames: [9] },
        },
        scale_atk: { input: 'scale', fps: 12, loop: false, role: 'attack' },
      },
    };
    const rigPath = path.join(tmp, 'bad.json');
    fs.writeFileSync(rigPath, JSON.stringify(rig, null, 2));

    const res = buildAnimRig({ rigPath, outDir: path.join(tmp, 'out'), maxJitterPx: 4, maxHeightVariance: 0.2 });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    const codes = new Set(res.report.errors.map((e) => e.code));
    assert.ok(codes.has('ANIM_MIN_FRAMES_BREACH'), `missing ANIM_MIN_FRAMES_BREACH in ${[...codes]}`);
    assert.ok(codes.has('ANIM_CENTROID_JITTER_PX'), `missing ANIM_CENTROID_JITTER_PX in ${[...codes]}`);
    assert.ok(codes.has('ANIM_HEIGHT_VARIANCE'), `missing ANIM_HEIGHT_VARIANCE in ${[...codes]}`);
    assert.ok(codes.has('ANIM_PHASE_INVALID'), `missing ANIM_PHASE_INVALID in ${[...codes]}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M1: symlink input and resRoot injection rejected with exit 2', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-sec-'));
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-ext-'));
  try {
    writeClipFrames(path.join(ext, 'real'), [makePoseImage(), makePoseImage()]);
    fs.symlinkSync(path.join(ext, 'real'), path.join(tmp, 'sym'));
    const rigSym = {
      $schema: ANIM_RIG_SCHEMA_URI,
      schemaVersion: 1,
      name: 'sym',
      resRoot: 'res://assets/sym',
      pivot: 'bottom-center',
      padding: 2,
      clips: { idle: { input: 'sym', fps: 8, loop: true, role: 'idle' } },
    };
    const rigPath = path.join(tmp, 'sym-rig.json');
    fs.writeFileSync(rigPath, JSON.stringify(rigSym));
    const cliSym = runCliRaw(['anim', 'build', '--rig', rigPath, '--out', path.join(tmp, 'out'), '--json']);
    assert.equal(cliSym.status, 2);

    const rigInj = { ...rigSym, resRoot: 'res://ok]\n[evil' };
    const rigInjPath = path.join(tmp, 'inj.json');
    fs.writeFileSync(rigInjPath, JSON.stringify(rigInj));
    const cliInj = runCliRaw(['anim', 'build', '--rig', rigInjPath, '--out', path.join(tmp, 'out2'), '--json']);
    assert.equal(cliInj.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(ext, { recursive: true, force: true });
  }
});

test('M2: pilot2d anim smear produces smear.png, inbetween.png, pure-white hit-flash.png and enforces DoS/symlink guards', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-smear-'));
  try {
    const poseA = path.join(tmp, 'a.png');
    const poseB = path.join(tmp, 'b.png');
    const imgA = makePoseImage({ bodyX: 8, sword: { x: 4, y: 12, w: 6, h: 18 } });
    const imgB = makePoseImage({ bodyX: 22, sword: { x: 30, y: 20, w: 16, h: 5 } });
    fs.writeFileSync(poseA, encodePng(imgA));
    fs.writeFileSync(poseB, encodePng(imgB));

    const outDir = path.join(tmp, 'smear-out');
    const cli = runCliRaw([
      'anim', 'smear',
      '--from', poseA,
      '--to', poseB,
      '--out', outDir,
      '--direction', 'auto',
      '--streak-px', '16',
      '--trail-alpha', '0.6',
      '--arc-tint', '#FFF3D6',
      '--emit-inbetween',
      '--emit-hit-flash',
      '--json',
    ]);
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    const smearImg = decodePng(fs.readFileSync(path.join(outDir, 'smear.png')));
    const inbImg = decodePng(fs.readFileSync(path.join(outDir, 'inbetween.png')));
    const flashImg = decodePng(fs.readFileSync(path.join(outDir, 'hit-flash.png')));

    assert.equal(smearImg.width, 48);
    assert.equal(inbImg.height, 56);
    // Verify hit-flash is exact pure-white silhouette
    let whiteCount = 0;
    for (let i = 0; i < flashImg.data.length; i += 4) {
      if (flashImg.data[i + 3] > 0) {
        assert.equal(flashImg.data[i], 255);
        assert.equal(flashImg.data[i + 1], 255);
        assert.equal(flashImg.data[i + 2], 255);
        whiteCount += 1;
      }
    }
    assert.ok(whiteCount > 0);

    // Oversized DoS dimension guard
    const big = createImage(SMEAR_MAX_DIM + 1, 16, [255, 0, 0, 255]);
    assert.throws(() => synthesizeSmearImage({ fromImage: big, toImage: imgB }), /SMEAR_DIM_LIMIT|exceeds|must be in/i);
    assert.throws(() => synthesizeHitFlashImage(big), /SMEAR_DIM_LIMIT|must be in/i);

    // Symlink rejection
    const symA = path.join(tmp, 'symA.png');
    fs.symlinkSync(poseA, symA);
    assert.throws(
      () => buildSmearArtifacts({ fromPath: symA, toPath: poseB, outDir: path.join(tmp, 's2') }),
      /symlink/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M3: Godot 4.8 headless preflight + GDScript unit test for ActionFSM, MotionJuice2D, and SlashArc2D', () => {
  const godotBin = fs.existsSync('/opt/homebrew/bin/godot')
    ? '/opt/homebrew/bin/godot'
    : fs.existsSync('/Applications/Godot.app/Contents/MacOS/Godot')
      ? '/Applications/Godot.app/Contents/MacOS/Godot'
      : null;
  if (!godotBin) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-gd-'));
  try {
    const projDir = path.join(tmp, 'proj');
    scaffoldProject({ targetDir: projDir, template: 'godot4-2d', resolution: '640x360', force: true });

    // 1. preflight-only check across all scaffolded scripts incl. pilot2d_runner.gd + pilot2d_feel/*
    const dummyReplay = path.join(tmp, 'replay.json');
    fs.writeFileSync(dummyReplay, JSON.stringify({
      $schema: 'pilot2d://schemas/replay/v2',
      schemaVersion: 2,
      name: 'preflight',
      seed: 1,
      resolution: [640, 360],
      fixedFps: 60,
      checkpoints: [{ id: 'cp0', capture: 'cp0.png' }],
    }));
    const dummyGate = path.join(projDir, 'pilot2d/demo-gate.json');
    const pf = runCliRaw([
      'verify', '--project', projDir, '--script', dummyReplay, '--gate', dummyGate,
      '--preflight-only', '--godot-bin', godotBin, '--json',
    ]);
    assert.equal(pf.status, 0, pf.stdout + pf.stderr);
    const pfJson = JSON.parse(pf.stdout);
    assert.equal(pfJson.ok, true);
    assert.ok(pfJson.preflight.checkedFiles >= 8);

    // 2. Headless unit test runner for ActionFSM, MotionJuice2D, SlashArc2D
    const unitScript = `extends SceneTree

func _init() -> void:
\t_run.call_deferred()

func _run() -> void:
\tvar fsm_script = load("res://scripts/pilot2d_feel/action_fsm.gd")
\tvar juice_script = load("res://scripts/pilot2d_feel/motion_juice_2d.gd")
\tvar slash_script = load("res://scripts/pilot2d_feel/slash_arc_2d.gd")
\tvar fsm = fsm_script.new()
\tfsm.register_clip("idle", { "role": "idle", "fps": 10.0, "loop": true, "frameCount": 2 })
\tfsm.register_clip("slash", {
\t\t"role": "attack",
\t\t"fps": 10.0,
\t\t"loop": false,
\t\t"frameCount": 4,
\t\t"phases": { "windupFrames": [0], "activeFrames": [1, 2], "recoveryFrames": [3] },
\t\t"cancelWindows": [{ "fromFrame": 3, "toFrame": 3, "allowActions": ["dash"] }],
\t\t"hitboxes": [{ "frame": 1, "rect": [10, 10, 40, 24] }]
\t})
\tfsm.register_clip("dash", { "role": "locomotion", "fps": 15.0, "loop": false, "frameCount": 3 })

\tfsm.play_clip("slash", true)
\tif fsm.get_current_phase() != "WINDUP":
\t\tprinterr("FAIL: expected WINDUP, got " + fsm.get_current_phase())
\t\tquit(1); return
\t# Buffer dash during windup (cannot cancel yet!)
\tvar started_now: bool = fsm.request_action("dash")
\tif started_now or fsm.get_buffered_action() != "dash":
\t\tprinterr("FAIL: expected dash buffered during windup")
\t\tquit(1); return
\t# Step 6 ticks at 60 Hz = 0.1s -> frame 1 (ACTIVE, hitbox present)
\tfor _i in range(6):
\t\tfsm.step_physics(1.0 / 60.0)
\tif fsm.get_current_phase() != "ACTIVE" or fsm.get_current_hitboxes().size() != 1:
\t\tprinterr("FAIL: expected ACTIVE with 1 hitbox, got " + str(fsm.get_debug_state()))
\t\tfsm.free(); quit(1); return
\t# Buffer from windup survives 0.10s and expires after 2 more ticks (> 0.12s)
\tfor _i in range(2):
\t\tfsm.step_physics(1.0 / 60.0)
\tif fsm.get_buffered_action() != "":
\t\tprinterr("FAIL: expected 120ms input buffer to expire, got " + fsm.get_buffered_action())
\t\tfsm.free(); quit(1); return
\t# Step to frame 2 (4 more ticks = 0.20s total) then buffer dash within 120ms of frame 3 recovery
\tfor _i in range(4):
\t\tfsm.step_physics(1.0 / 60.0)
\tfsm.buffer_action("dash")
\tfor _i in range(6):
\t\tfsm.step_physics(1.0 / 60.0)
\tif fsm.get_current_clip() != "dash":
\t\tprinterr("FAIL: expected buffered dash cancel on recovery, got " + str(fsm.get_debug_state()))
\t\tfsm.free(); quit(1); return

\t# Coyote time check
\tfsm.update_grounded(true, 1.0 / 60.0)
\tfsm.update_grounded(false, 0.04)
\tif not fsm.can_coyote_jump():
\t\tprinterr("FAIL: expected coyote jump allowed at 40ms")
\t\tquit(1); return
\tif not fsm.trigger_jump():
\t\tprinterr("FAIL: trigger_jump failed")
\t\tquit(1); return
\tif fsm.can_coyote_jump():
\t\tprinterr("FAIL: coyote jump must clear after jumping")
\t\tquit(1); return

\t# MotionJuice2D squash return + afterimage pool cap <= 12 + non-white self_modulate restore + re-bind cleanup
\tvar target := Node2D.new()
\tvar orig_tint := Color(0.6, 0.8, 0.95, 1.0)
\ttarget.self_modulate = orig_tint
\tvar juice = juice_script.new()
\tjuice.auto_process = false
\tjuice.bind(target)
\tjuice.on_land(1.0)
\tvar initial_sx := target.scale.x
\tfor _i in range(60):
\t\tjuice.step(1.0 / 60.0)
\tif absf(target.scale.x - 1.0) > 0.05 or initial_sx <= 1.1:
\t\tprinterr("FAIL: squash did not spring back: initial=" + str(initial_sx) + " final=" + str(target.scale.x))
\t\tquit(1); return
\tfor _i in range(20):
\t\tjuice.spawn_afterimage()
\tif juice.get_pool_capacity() != 12 or juice.get_active_afterimage_count() > 12:
\t\tprinterr("FAIL: afterimage pool cap breached")
\t\tquit(1); return
\t# Double-trigger hit-flash must still restore original non-white self_modulate
\tjuice.trigger_hit_flash(0.05)
\tjuice.trigger_hit_flash(0.05)
\tif not juice.is_hit_flashing():
\t\tprinterr("FAIL: hit flash not active")
\t\tquit(1); return
\tfor _i in range(5):
\t\tjuice.step(1.0 / 60.0)
\tif juice.is_hit_flashing():
\t\tprinterr("FAIL: hit flash did not expire")
\t\tquit(1); return
\tif not target.self_modulate.is_equal_approx(orig_tint):
\t\tprinterr("FAIL: expected self_modulate restored to " + str(orig_tint) + ", got " + str(target.self_modulate))
\t\tquit(1); return
\t# Re-bind inside a parent node must clean up previous afterimage pool root (zero orphan nodes)
\tvar parent_node := Node2D.new()
\tget_root().add_child(parent_node)
\tvar target_a := Sprite2D.new()
\tvar target_b := Sprite2D.new()
\ttarget_a.self_modulate = orig_tint
\tparent_node.add_child(target_a)
\tparent_node.add_child(target_b)
\tvar tree_juice = juice_script.new()
\ttree_juice.auto_process = false
\tparent_node.add_child(tree_juice)
\ttree_juice.bind(target_a)
\tvar children_after_first := parent_node.get_child_count()
\ttree_juice.trigger_hit_flash(0.1)
\ttree_juice.bind(target_b)
\tawait process_frame
\tvar children_after_rebind := parent_node.get_child_count()
\tif children_after_rebind != children_after_first:
\t\tprinterr("FAIL: re-bind leaked pool nodes (" + str(children_after_first) + " -> " + str(children_after_rebind) + ")")
\t\tquit(1); return
\tif not target_a.self_modulate.is_equal_approx(orig_tint):
\t\tprinterr("FAIL: re-bind did not restore previous target self_modulate")
\t\tquit(1); return
\tparent_node.queue_free()
\tawait process_frame

\t# SlashArc2D lifecycle
\tvar slash = slash_script.new()
\tslash.auto_process = false
\tslash.trigger_slash({ "radius": 64.0, "duration_sec": 0.1 })
\tslash.trigger_parry_burst(Vector2.ZERO, Color.WHITE, 0.1)
\tif slash.get_active_slash_count() != 1 or slash.get_active_burst_count() != 1:
\t\tprinterr("FAIL: expected 1 slash and 1 parry burst")
\t\tquit(1); return
\tslash.step(0.15)
\tif slash.is_active():
\t\tprinterr("FAIL: expected slash/burst expired after 0.15s")
\t\tquit(1); return

\tprint("PILOT2D_FEEL_TESTS_OK")
\tfsm.free(); juice.free(); target.free(); slash.free()
\tquit(0)
`;
    const unitPath = path.join(tmp, 'unit_feel.gd');
    fs.writeFileSync(unitPath, unitScript, 'utf8');
    const unitRes = spawnSync(godotBin, [
      '--headless', '--audio-driver', 'Dummy', '--path', projDir, '--script', unitPath,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(unitRes.status, 0, `${unitRes.stdout}\n${unitRes.stderr}`);
    assert.ok(unitRes.stdout.includes('PILOT2D_FEEL_TESTS_OK'), unitRes.stdout);
    assert.doesNotMatch(unitRes.stderr, /ERROR:|remove_child/i, unitRes.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M4: replay/v2 filmstrips[], telemetry merge, annotated action-filmstrip.png, and CSP report.html integration', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-fs-'));
  try {
    const replay = {
      $schema: 'pilot2d://schemas/replay/v2',
      schemaVersion: 2,
      name: 'combo_test',
      seed: 42,
      resolution: [320, 180],
      fixedFps: 60,
      filmstrips: [
        {
          id: 'slash_combo',
          output: 'action-filmstrip.png',
          startFrame: 0,
          endFrame: 20,
          stepFrames: 4,
          maxFrames: 12,
          annotate: true,
        },
      ],
      checkpoints: [{ id: 'cp0', capture: 'cp0.png' }],
    };
    assert.equal(validateReplay(replay).ok, true);

    // Reject invalid range and unsafe output
    const badReplay = structuredClone(replay);
    badReplay.filmstrips[0].endFrame = 0;
    assert.equal(validateReplay(badReplay).ok, false);
    const evilReplay = structuredClone(replay);
    evilReplay.filmstrips[0].output = '../evil.png';
    assert.equal(validateReplay(evilReplay).ok, false);

    // Build synthetic captured frames
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(path.join(framesDir, '.filmstrip/slash_combo'), { recursive: true });
    fs.writeFileSync(path.join(framesDir, 'cp0.png'), encodePng(createImage(320, 180, [28, 32, 42, 255])));

    const sampleMeta = [
      { frame: 0, state: 'idle', clip: 'idle', phase: 'IDLE', hitboxRects: [], centroid: [120, 110] },
      { frame: 4, state: 'attack', clip: 'slash', phase: 'WINDUP', hitboxRects: [], centroid: [124, 108] },
      { frame: 8, state: 'attack', clip: 'slash', phase: 'ACTIVE', hitboxRects: [[148, 84, 68, 48]], centroid: [142, 106] },
      { frame: 12, state: 'attack', clip: 'slash', phase: 'RECOVERY', hitboxRects: [], centroid: [134, 109] },
    ].map((m) => {
      const rel = `.filmstrip/slash_combo/f_${String(m.frame).padStart(5, '0')}.png`;
      const img = createImage(320, 180, [24, 28, 38, 255]);
      fillRect(img, m.centroid[0] - 12, m.centroid[1] - 24, 24, 48, [180, 190, 210, 255]);
      fs.writeFileSync(path.join(framesDir, rel), encodePng(img));
      return { ...m, file: rel };
    });

    const merged = mergeSessionTelemetry({
      replay,
      sessionResults: [{
        telemetry: {
          engineVersion: 'godot-4.8.stable',
          startupMs: 100,
          runtimeErrors: 0,
          avgFps: 60,
          onePercentLowFps: 58,
          maxDrawCalls: 4,
          checkpoints: [{ id: 'cp0', frameFile: 'cp0.png', frameIndex: 16, avgFps: 60, drawCalls: 4, errors: 0 }],
          filmstrips: [{
            id: 'slash_combo',
            output: 'action-filmstrip.png',
            checkpointId: 'cp0',
            frameCount: sampleMeta.length,
            frames: sampleMeta,
          }],
        },
      }],
    });
    assert.equal(merged.ok, true);
    assert.equal(validateTelemetry(merged.telemetry).ok, true);
    const telJson = JSON.stringify(merged.telemetry);
    assert.equal(telJson.includes('/Users/'), false);

    // Direct composeFilmstrip + full composeReport into CSP report.html
    const single = composeFilmstrip({ filmstrip: merged.telemetry.filmstrips[0], framesDir, outDir });
    assert.ok(fs.existsSync(path.join(outDir, 'action-filmstrip.png')));
    assert.ok(fs.existsSync(path.join(outDir, 'slash_combo-filmstrip.json')));
    assert.equal(single.frameCount, 4);

    composeReport({ telemetry: merged.telemetry, framesDir, outDir, replay });
    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    assert.ok(html.includes('Action Filmstrip'));
    assert.ok(html.includes('slash_combo'));
    assert.doesNotMatch(html, /<script/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Rework #1 P1-1: composeFilmstrip handles NaN/Infinity centroid and hitboxRects without hanging', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-nan-'));
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.writeFileSync(path.join(framesDir, 'f0.png'), encodePng(createImage(64, 36, [20, 24, 32, 255])));

    const t0 = Date.now();
    const res = composeFilmstrip({
      filmstrip: {
        id: 'nan_guard',
        output: 'nan-filmstrip.png',
        annotate: true,
        frames: [
          {
            frame: 0,
            file: 'f0.png',
            state: 'attack',
            clip: 'slash',
            phase: 'ACTIVE',
            centroid: [Number.NaN, Number.POSITIVE_INFINITY],
            hitboxRects: [
              [Number.NaN, Number.NEGATIVE_INFINITY, 10, 10],
              [10, 10, 0, 5],
            ],
          },
          {
            frame: 1,
            file: 'f0.png',
            state: 'attack',
            clip: 'slash',
            phase: 'RECOVERY',
            centroid: [1e9, -1e9],
            hitboxRects: [[12, 8, 20, 14]],
          },
        ],
      },
      framesDir,
      outDir,
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 200, `composeFilmstrip took too long: ${elapsedMs}ms`);
    assert.equal(res.frameCount, 2);
    const decoded = decodePng(fs.readFileSync(path.join(outDir, 'nan-filmstrip.png')));
    assert.ok(decoded.width > 0 && decoded.height > 0);
    const sidecar = JSON.parse(fs.readFileSync(path.join(outDir, 'nan_guard-filmstrip.json'), 'utf8'));
    assert.equal(sidecar.frames[0].centroid, null);
    assert.equal(sidecar.frames[0].hitboxCount, 0);
    assert.equal(sidecar.frames[1].hitboxCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Rework #1 P2-2..P2-5: duplicate filmstrip id/output, symlinked --rig, phase index 257, and empty inputTape filmstrip hook', () => {
  // P2-2: duplicate filmstrip id and output across top-level + checkpoint
  const baseReplay = {
    $schema: 'pilot2d://schemas/replay/v2',
    schemaVersion: 2,
    name: 'dup_fs',
    seed: 1,
    resolution: [320, 180],
    fixedFps: 60,
    filmstrips: [
      { id: 'strip_a', output: 'action-filmstrip.png', startFrame: 0, endFrame: 10, stepFrames: 2 },
    ],
    checkpoints: [
      {
        id: 'cp0',
        capture: 'cp0.png',
        filmstrips: [
          { id: 'strip_a', output: 'other.png', startFrame: 0, endFrame: 10, stepFrames: 2 },
        ],
      },
    ],
  };
  assert.equal(validateReplay(baseReplay).ok, false, 'duplicate filmstrip id across scopes must fail');

  const dupOutReplay = structuredClone(baseReplay);
  dupOutReplay.checkpoints[0].filmstrips[0].id = 'strip_b';
  dupOutReplay.checkpoints[0].filmstrips[0].output = './Action-Filmstrip.png';
  assert.equal(validateReplay(dupOutReplay).ok, false, 'duplicate filmstrip output across scopes must fail');

  // P2-3: symlinked --rig file rejected with exit 2
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-r1-'));
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c-r1-ext-'));
  try {
    const extRig = path.join(ext, 'rig.json');
    fs.writeFileSync(extRig, JSON.stringify({
      $schema: ANIM_RIG_SCHEMA_URI,
      schemaVersion: 1,
      name: 'symrig',
      resRoot: 'res://assets/symrig',
      pivot: 'bottom-center',
      padding: 2,
      clips: { idle: { input: 'idle', fps: 8, loop: true, role: 'idle' } },
    }));
    const symRig = path.join(tmp, 'rig-link.json');
    fs.symlinkSync(extRig, symRig);
    const cli = runCliRaw(['anim', 'build', '--rig', symRig, '--out', path.join(tmp, 'out'), '--json']);
    assert.equal(cli.status, 2, cli.stdout + cli.stderr);
    assert.match(cli.stdout + cli.stderr, /SYMLINK_ESCAPE|symlink/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(ext, { recursive: true, force: true });
  }

  // P2-4: phase indices 256 and 257 allowed (256 key frames + inbetween + smear)
  const bigRig = {
    $schema: ANIM_RIG_SCHEMA_URI,
    schemaVersion: 1,
    name: 'bigrig',
    resRoot: 'res://assets/bigrig',
    pivot: 'bottom-center',
    padding: 2,
    clips: {
      combo: {
        input: 'combo',
        fps: 15,
        loop: false,
        role: 'attack',
        phases: {
          windupFrames: [0],
          activeFrames: [256],
          recoveryFrames: [257],
        },
      },
    },
  };
  assert.equal(validateAnimRig(bigRig).ok, true, JSON.stringify(validateAnimRig(bigRig).errors));

  // P2-5: runner triggers _execute_input_tape when active_filmstrips is non-empty even with empty inputTape
  const runnerSrc = fs.readFileSync(
    path.resolve('templates/godot4-2d/addons/pilot2d_runtime/pilot2d_runner.gd'),
    'utf8',
  );
  assert.ok(
    runnerSrc.includes('if not input_tape.is_empty() or not active_filmstrips.is_empty():'),
    'pilot2d_runner.gd must step filmstrips even when inputTape is empty',
  );
});

test('P4-C.1 F1: MotionJuice2D scene-tree teardown with active pooled afterimages emits zero ERROR/remove_child on stderr', () => {
  const godotBin = fs.existsSync('/opt/homebrew/bin/godot')
    ? '/opt/homebrew/bin/godot'
    : fs.existsSync('/Applications/Godot.app/Contents/MacOS/Godot')
      ? '/Applications/Godot.app/Contents/MacOS/Godot'
      : null;
  if (!godotBin) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c1-f1-'));
  try {
    const projDir = path.join(tmp, 'proj');
    scaffoldProject({ targetDir: projDir, template: 'godot4-2d', resolution: '640x360', force: true });

    const teardownScript = `extends SceneTree

func _init() -> void:
\t_run.call_deferred()

func _run() -> void:
\tvar juice_script = load("res://scripts/pilot2d_feel/motion_juice_2d.gd")
\tvar holder := Node2D.new()
\tvar sprite := Sprite2D.new()
\tvar juice = juice_script.new()
\tholder.add_child(sprite)
\tholder.add_child(juice)
\tget_root().add_child(holder)
\tawait process_frame
\tjuice.bind(sprite)
\tfor _i in range(4):
\t\tjuice.spawn_afterimage(Color(0.9, 0.8, 0.5, 0.6), 0.3)
\tif juice.get_active_afterimage_count() != 4:
\t\tprinterr("FAIL: expected 4 active afterimages")
\t\tquit(1); return
\tholder.queue_free()
\tawait process_frame
\tawait process_frame
\tprint("PILOT2D_F1_TEARDOWN_OK")
\tquit(0)
`;
    const scriptPath = path.join(tmp, 'f1_teardown.gd');
    fs.writeFileSync(scriptPath, teardownScript, 'utf8');

    const res = spawnSync(godotBin, [
      '--headless', '--audio-driver', 'Dummy', '--path', projDir, '--script', scriptPath,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.ok(res.stdout.includes('PILOT2D_F1_TEARDOWN_OK'), res.stdout);
    assert.doesNotMatch(res.stderr, /ERROR:|remove_child/i, `unexpected stderr: ${res.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P4-C.1 F2: alignMode preserve-cell preserves exact horizontal torso anchor on asymmetric long-weapon swings', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c1-f2-'));
  try {
    const makeWeaponStrip = (dir, { bg = [0, 0, 0, 0] } = {}) => {
      const frames = [0, 1, 2, 3].map((i) => {
        const img = createImage(64, 56, bg);
        // Stationary torso at x=[16..27], y=[14..51] across all 4 frames
        fillRect(img, 16, 14, 12, 38, [62, 74, 96, 255]);
        // Long thin blade extending right on strike frame (index 2)
        if (i === 2) {
          fillRect(img, 28, 28, 32, 4, [224, 232, 240, 255]);
        }
        return img;
      });
      writeClipFrames(dir, frames);
    };

    const stripDir = path.join(tmp, 'clips/swing');
    makeWeaponStrip(stripDir);

    // 1. Invalid --align-mode exits 2
    const badCli = runCliRaw([
      'anim', '--input', stripDir, '--out', path.join(tmp, 'bad'), '--align-mode', 'bogus', '--json',
    ]);
    assert.equal(badCli.status, 2, badCli.stdout + badCli.stderr);

    // 2. Compare tight-bbox vs preserve-cell on pilot2d anim
    const tightOut = path.join(tmp, 'tight');
    const tightCli = runCliRaw([
      'anim', '--input', stripDir, '--out', tightOut, '--name', 'swing', '--align-mode', 'tight-bbox', '--json',
    ]);
    assert.equal(tightCli.status, 0, tightCli.stdout + tightCli.stderr);
    const tightRep = JSON.parse(tightCli.stdout);
    assert.equal(validateAnimReport(tightRep).ok, true);
    assert.equal(tightRep.alignMode, 'tight-bbox');

    const preserveOut = path.join(tmp, 'preserve');
    const preserveCli = runCliRaw([
      'anim', '--input', stripDir, '--out', preserveOut, '--name', 'swing', '--align-mode', 'preserve-cell', '--json',
    ]);
    assert.equal(preserveCli.status, 0, preserveCli.stdout + preserveCli.stderr);
    const preserveRep = JSON.parse(preserveCli.stdout);
    assert.equal(validateAnimReport(preserveRep).ok, true);
    assert.equal(preserveRep.alignMode, 'preserve-cell');

    // Measure actual placed torso left X on each frame inside both sheets
    const findColorLeftX = (sheetImg, region, targetRgb) => {
      const [rx, ry, rw, rh] = region;
      for (let x = 0; x < rw; x += 1) {
        for (let y = 0; y < rh; y += 1) {
          const off = ((ry + y) * sheetImg.width + (rx + x)) * 4;
          if (
            sheetImg.data[off + 3] > 200 &&
            sheetImg.data[off] === targetRgb[0] &&
            sheetImg.data[off + 1] === targetRgb[1] &&
            sheetImg.data[off + 2] === targetRgb[2]
          ) {
            return x;
          }
        }
      }
      return -1;
    };
    const tightSheet = decodePng(fs.readFileSync(path.join(tightOut, 'swing-sheet.png')));
    const tightTorsoXs = tightRep.frames.map((f) => findColorLeftX(tightSheet, f.sheetRegion, [62, 74, 96]));
    assert.ok(Math.abs(tightTorsoXs[2] - tightTorsoXs[0]) >= 12, `expected tight-bbox shift, got ${tightTorsoXs}`);

    const preserveSheet = decodePng(fs.readFileSync(path.join(preserveOut, 'swing-sheet.png')));
    const preserveTorsoXs = preserveRep.frames.map((f) => findColorLeftX(preserveSheet, f.sheetRegion, [62, 74, 96]));
    assert.deepEqual(preserveTorsoXs, [preserveTorsoXs[0], preserveTorsoXs[0], preserveTorsoXs[0], preserveTorsoXs[0]]);

    // 3. Verify chroma matte + preserve-cell works and pivot=center centers vertically
    const chromaDir = path.join(tmp, 'clips/swing_chroma');
    makeWeaponStrip(chromaDir, { bg: [0, 255, 0, 255] });
    const chromaCli = runCliRaw([
      'anim', '--input', chromaDir, '--out', path.join(tmp, 'preserve-chroma'),
      '--name', 'swing_c', '--matte', 'chroma', '--matte-color', '#00ff00',
      '--pivot', 'center', '--align-mode', 'preserve-cell', '--json',
    ]);
    assert.equal(chromaCli.status, 0, chromaCli.stdout + chromaCli.stderr);
    const chromaRep = JSON.parse(chromaCli.stdout);
    assert.equal(chromaRep.alignMode, 'preserve-cell');
    assert.equal(chromaRep.cellSize[1], 56 + 4);
    assert.equal(chromaRep.frames[0].placement[1], 2 + 14);

    // 4. Verify pilot2d anim build --rig: tight-bbox fails ANIM_CENTROID_JITTER_PX (maxJitterPx=8), preserve-cell passes
    const rigBase = {
      $schema: ANIM_RIG_SCHEMA_URI,
      schemaVersion: 1,
      name: 'lancer',
      resRoot: 'res://assets/lancer',
      pivot: 'bottom-center',
      padding: 2,
      clips: {
        swing: { input: 'clips/swing', fps: 12, loop: false, role: 'attack' },
      },
    };
    const tightRigPath = path.join(tmp, 'rig-tight.json');
    fs.writeFileSync(tightRigPath, JSON.stringify({ ...rigBase, alignMode: 'tight-bbox' }));
    const tightRigRes = buildAnimRig({ rigPath: tightRigPath, outDir: path.join(tmp, 'rig-tight-out'), maxJitterPx: 8 });
    assert.equal(tightRigRes.ok, false);
    assert.equal(tightRigRes.exitCode, 1);
    assert.ok(tightRigRes.report.errors.some((e) => e.code === 'ANIM_CENTROID_JITTER_PX'));

    const preserveRigPath = path.join(tmp, 'rig-preserve.json');
    fs.writeFileSync(preserveRigPath, JSON.stringify({
      ...rigBase,
      alignMode: 'tight-bbox',
      clips: {
        swing: { input: 'clips/swing', fps: 12, loop: false, role: 'attack', alignMode: 'preserve-cell' },
      },
    }));
    const preserveRigRes = buildAnimRig({ rigPath: preserveRigPath, outDir: path.join(tmp, 'rig-preserve-out'), maxJitterPx: 8 });
    assert.equal(preserveRigRes.ok, true, JSON.stringify(preserveRigRes.report.errors));
    assert.equal(preserveRigRes.report.alignMode, 'tight-bbox');
    assert.equal(preserveRigRes.report.clips[0].alignMode, 'preserve-cell');
    assert.equal(validateAnimRigReport(preserveRigRes.report).ok, true);

    // Schema rejects invalid alignMode
    assert.equal(validateAnimRig({ ...rigBase, alignMode: 'invalid' }).ok, false);
    assert.equal(validateAnimReport({ ...preserveRep, alignMode: 'invalid' }).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P4-C.1 F3: autoSmear remaps natural key-frame indices cleanly and respects explicit remapIndices: false', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p4c1-f3-'));
  try {
    writeClipFrames(path.join(tmp, 'clips/slash_light'), [
      makePoseImage({ bodyX: 18, sword: { x: 10, y: 12, w: 6, h: 18 } }),
      makePoseImage({ bodyX: 18, sword: { x: 28, y: 18, w: 16, h: 5 } }),
      makePoseImage({ bodyX: 18, sword: { x: 26, y: 24, w: 14, h: 5 } }),
      makePoseImage({ bodyX: 18, sword: { x: 20, y: 14, w: 6, h: 16 } }),
    ]);

    // 1. Auto-remap default (all authored indices in 0..keyFrameCount-1)
    const rigAuto = {
      $schema: ANIM_RIG_SCHEMA_URI,
      schemaVersion: 1,
      name: 'blade',
      resRoot: 'res://assets/blade',
      pivot: 'bottom-center',
      padding: 2,
      clips: {
        slash_light: {
          input: 'clips/slash_light',
          fps: 15,
          loop: false,
          role: 'attack',
          autoSmear: {
            enabled: true,
            insertAfterFrame: 0,
            emitInbetween: true,
            direction: 'right',
            streakPx: 12,
          },
          phases: {
            windupFrames: [0],
            activeFrames: [1],
            recoveryFrames: [2, 3],
          },
          hitboxes: [{ frame: 1, rect: [24, 12, 22, 18], damage: 15 }],
          cancelWindows: [{ fromFrame: 2, toFrame: 3, allowActions: ['idle'] }],
        },
      },
    };
    const rigAutoPath = path.join(tmp, 'rig-auto.json');
    fs.writeFileSync(rigAutoPath, JSON.stringify(rigAuto));
    const resAuto = buildAnimRig({ rigPath: rigAutoPath, outDir: path.join(tmp, 'out-auto'), maxJitterPx: 18 });
    assert.equal(resAuto.ok, true, JSON.stringify(resAuto.report.errors));
    assert.equal(validateAnimRigReport(resAuto.report).ok, true);
    assert.equal(validateAnimFrameData(resAuto.frameData).ok, true);
    assert.equal(resAuto.report.clips[0].frameCount, 6);
    assert.equal(resAuto.report.clips[0].keyFrameCount, 4);
    assert.equal(resAuto.report.clips[0].indicesRemapped, true);

    const clipFd = resAuto.frameData.clips.slash_light;
    assert.deepEqual(clipFd.phases.windupFrames, [0]);
    assert.deepEqual(clipFd.phases.activeFrames, [1, 2, 3]);
    assert.deepEqual(clipFd.phases.recoveryFrames, [4, 5]);
    assert.equal(clipFd.hitboxes[0].frame, 3);
    assert.equal(clipFd.cancelWindows[0].fromFrame, 4);
    assert.equal(clipFd.cancelWindows[0].toFrame, 5);

    // 2. Explicit remapIndices: false keeps raw authored indices untouched
    const rigNoRemap = structuredClone(rigAuto);
    rigNoRemap.clips.slash_light.autoSmear.remapIndices = false;
    rigNoRemap.clips.slash_light.phases = {
      windupFrames: [0],
      activeFrames: [1, 2, 3],
      recoveryFrames: [4, 5],
    };
    rigNoRemap.clips.slash_light.hitboxes = [{ frame: 3, rect: [24, 12, 22, 18], damage: 15 }];
    rigNoRemap.clips.slash_light.cancelWindows = [{ fromFrame: 4, toFrame: 5, allowActions: ['idle'] }];
    const rigNoRemapPath = path.join(tmp, 'rig-noremap.json');
    fs.writeFileSync(rigNoRemapPath, JSON.stringify(rigNoRemap));
    const resNoRemap = buildAnimRig({ rigPath: rigNoRemapPath, outDir: path.join(tmp, 'out-noremap'), maxJitterPx: 18 });
    assert.equal(resNoRemap.ok, true, JSON.stringify(resNoRemap.report.errors));
    assert.equal(resNoRemap.report.clips[0].indicesRemapped, false);
    assert.deepEqual(resNoRemap.frameData.clips.slash_light.phases.activeFrames, [1, 2, 3]);
    assert.deepEqual(resNoRemap.frameData.clips.slash_light.phases.recoveryFrames, [4, 5]);

    // 3. Same-phase insertion assigns synthesized frame into shared phase without overlap
    const rigSharedPhase = structuredClone(rigAuto);
    rigSharedPhase.clips.slash_light.autoSmear = {
      enabled: true,
      insertAfterFrame: 2,
      emitInbetween: false,
      direction: 'right',
      streakPx: 10,
    };
    const rigSharedPath = path.join(tmp, 'rig-shared.json');
    fs.writeFileSync(rigSharedPath, JSON.stringify(rigSharedPhase));
    const resShared = buildAnimRig({ rigPath: rigSharedPath, outDir: path.join(tmp, 'out-shared'), maxJitterPx: 18 });
    assert.equal(resShared.ok, true, JSON.stringify(resShared.report.errors));
    assert.equal(resShared.report.clips[0].indicesRemapped, true);
    assert.deepEqual(resShared.frameData.clips.slash_light.phases.windupFrames, [0]);
    assert.deepEqual(resShared.frameData.clips.slash_light.phases.activeFrames, [1]);
    assert.deepEqual(resShared.frameData.clips.slash_light.phases.recoveryFrames, [2, 3, 4]);
    assert.equal(resShared.frameData.clips.slash_light.cancelWindows[0].fromFrame, 2);
    assert.equal(resShared.frameData.clips.slash_light.cancelWindows[0].toFrame, 4);

    // 4. Schema rejects non-boolean remapIndices / indicesRemapped
    const badRig = structuredClone(rigAuto);
    badRig.clips.slash_light.autoSmear.remapIndices = 'yes';
    assert.equal(validateAnimRig(badRig).ok, false);
    const badRep = structuredClone(resAuto.report);
    badRep.clips[0].indicesRemapped = 'true';
    assert.equal(validateAnimRigReport(badRep).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
